// Session setup: validates uploads in memory (nothing touches disk), auto-loads
// the matching Tier-1 Extended Brain hot pack from local ~/.sidekick-brain/hot/
// (< 2 ms, zero network, zero LLM call when no files are uploaded), and only when
// needed distills PDFs / long text files into a briefing + keyterms with Gemini.
// TODO(security): malware/CDR scanning if this ever accepts third-party uploads.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { Type } from '@google/genai';
import { dedupeProjectMemoryAgainstHotContext } from '@/lib/brain/dedupeMemory';
import { loadHotPack } from '@/lib/brain/hotPack';
import { BRIEFING_MAX_WORDS, briefingPrompt, PROMPT_CAPS } from '@/lib/prompts';
import { GEMINI_MODEL, geminiClient, mapGeminiError } from '@/lib/gemini';
import { HttpError, handleRouteError, jsonOk, readJsonBody } from '@/lib/http';
import { mergeKeyterms } from '@/lib/keyterms';
import { identityFromBody, str } from '@/lib/validate';
import type { UserIdentity } from '@/lib/identity';

export const dynamic = 'force-dynamic';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 14 * 1024 * 1024; // stays under Gemini's ~20 MB inline request limit after base64
const MAX_FILES = 10;
const VERBATIM_TEXT_CHARS = 6_000;
const MAX_BRIEFING_TEXT_CHARS = 400_000;
const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.csv', '.json']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const TEXT_MIME = /^(text\/[\w.+-]+|application\/json|application\/octet-stream)?$/;
const PDF_MIME = /^(application\/pdf|application\/x-pdf|application\/octet-stream)?$/;
const IMAGE_MIME = /^(image\/(png|jpeg|jpg|webp)|application\/octet-stream)?$/;

interface TextDoc {
  name: string;
  text: string;
}
interface MediaDoc {
  name: string;
  mimeType: string;
  base64: string;
}

/** Display label only (never used as a path): strip directories/control chars, cap length. */
function safeLabel(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) || 'file';
}

function extensionOf(name: string): string {
  const m = name.toLowerCase().match(/\.[a-z0-9]+$/);
  return m ? m[0] : '';
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  // The PDF header must appear within the first 1024 bytes.
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  return head.includes('%PDF-');
}

function detectImageMime(ext: string, bytes: Uint8Array): string | null {
  if (
    ext === '.png' &&
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if ((ext === '.jpg' || ext === '.jpeg') && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    ext === '.webp' &&
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

async function readUploads(form: FormData): Promise<{ texts: TextDoc[]; media: MediaDoc[] }> {
  const files = form.getAll('files').filter((v): v is File => typeof v === 'object' && v !== null && 'arrayBuffer' in v);
  if (files.length > MAX_FILES) throw new HttpError(413, `Attach at most ${MAX_FILES} documents.`);

  let total = 0;
  const texts: TextDoc[] = [];
  const media: MediaDoc[] = [];
  for (const file of files) {
    const name = safeLabel(file.name);
    if (file.size > MAX_FILE_BYTES) throw new HttpError(413, `"${name}" is larger than 10 MB.`);
    total += file.size;
    if (total > MAX_TOTAL_BYTES) throw new HttpError(413, 'Attachments exceed 14 MB in total.');

    const ext = extensionOf(name);
    const mime = (file.type || '').toLowerCase();
    const bytes = new Uint8Array(await file.arrayBuffer());

    if (ext === '.pdf') {
      if (!PDF_MIME.test(mime) || !hasPdfMagic(bytes)) throw new HttpError(415, `"${name}" is not a valid PDF.`);
      media.push({ name, mimeType: 'application/pdf', base64: Buffer.from(bytes).toString('base64') });
    } else if (IMAGE_EXTENSIONS.has(ext)) {
      const detectedMime = detectImageMime(ext, bytes);
      if (!IMAGE_MIME.test(mime) || !detectedMime) throw new HttpError(415, `"${name}" is not a valid PNG, JPG or WebP image.`);
      media.push({ name, mimeType: detectedMime, base64: Buffer.from(bytes).toString('base64') });
    } else if (TEXT_EXTENSIONS.has(ext)) {
      if (!TEXT_MIME.test(mime)) throw new HttpError(415, `"${name}" has an unsupported type.`);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new HttpError(415, `"${name}" is not valid UTF-8 text.`);
      }
      if (text.includes('\u0000')) throw new HttpError(415, `"${name}" looks like a binary file.`);
      texts.push({ name, text: text.replace(/^\uFEFF/, '') });
    } else {
      throw new HttpError(415, `"${name}": only PDF, PNG, JPG, WebP, Markdown, TXT, CSV and JSON files are supported.`);
    }
  }
  return { texts, media };
}

async function distill(goal: string, memory: string, texts: TextDoc[], media: MediaDoc[], identity: UserIdentity): Promise<{ briefing: string; keyterms: string[] }> {
  const textBlob = texts
    .map((t) => `--- File: ${t.name} ---\n${t.text}`)
    .join('\n\n')
    .slice(0, MAX_BRIEFING_TEXT_CHARS);
  try {
    const response = await geminiClient().models.generateContent({
      model: GEMINI_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            ...media.map((m) => ({ inlineData: { mimeType: m.mimeType, data: m.base64 } })),
            { text: briefingPrompt(goal, textBlob, memory, identity) },
          ],
        },
      ],
      config: {
        temperature: 0.2,
        maxOutputTokens: 8192,
        thinkingConfig: { thinkingBudget: 1024 },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            briefing: { type: Type.STRING },
            keyterms: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['briefing', 'keyterms'],
        },
      },
    });
    const parsed = JSON.parse(response.text ?? '{}') as { briefing?: unknown; keyterms?: unknown };
    const briefing = str(parsed.briefing, BRIEFING_MAX_WORDS * 10).trim();
    if (!briefing) throw new HttpError(502, 'Gemini returned an empty briefing. Try again or start without documents.');
    const keyterms = mergeKeyterms(Array.isArray(parsed.keyterms) ? (parsed.keyterms as string[]) : []).slice(0, 40);
    return { briefing, keyterms };
  } catch (err) {
    if (err instanceof SyntaxError) throw new HttpError(502, 'Gemini returned a malformed briefing. Try again.');
    throw mapGeminiError('setup', err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const contentType = (req.headers.get('content-type') ?? '').toLowerCase();

    // Fast JSON path (no file uploads): resolves local Tier-1 hot pack in < 2 ms, zero LLM call.
    if (contentType.includes('application/json')) {
      const body = await readJsonBody(req, 200_000);
      const projectGoal = str(body.projectGoal, PROMPT_CAPS.goal).trim();
      const projectMemory = str(body.projectMemory, PROMPT_CAPS.memory);
      const projectSlug = str(body.projectSlug, 120);
      const projectName = str(body.projectName, 160);
      const hotContextFile = str(body.hotContextFile, 160);
      if (!projectGoal) throw new HttpError(400, 'Meeting focus is required.');

      const hotPack = loadHotPack({ hotContextFile, projectSlug, projectName });
      const deduped = hotPack
        ? dedupeProjectMemoryAgainstHotContext(projectMemory, hotPack.content)
        : null;
      return jsonOk({
        projectMemory: deduped ? deduped.memory : projectMemory,
        ...(hotPack
          ? {
              hotContext: hotPack.content,
              hotPackSlug: hotPack.slug,
              brainBuiltAt: hotPack.builtAt,
              brainSyncedAt: hotPack.syncedAt,
            }
          : {}),
        keyterms: [],
      });
    }

    const declared = Number(req.headers.get('content-length') ?? 0);
    if (declared > MAX_TOTAL_BYTES + 1024 * 1024) throw new HttpError(413, 'Attachments exceed 14 MB in total.');

    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new HttpError(400, 'Expected multipart form data.');
    }
    const projectGoal = str(form.get('projectGoal'), PROMPT_CAPS.goal).trim();
    const projectMemory = str(form.get('projectMemory'), PROMPT_CAPS.memory);
    const projectSlug = str(form.get('projectSlug'), 120);
    const projectName = str(form.get('projectName'), 160);
    const hotContextFile = str(form.get('hotContextFile'), 160);
    if (!projectGoal) throw new HttpError(400, 'Meeting focus is required.');

    const hotPack = loadHotPack({ hotContextFile, projectSlug, projectName });
    const hotFields = hotPack
      ? {
          hotContext: hotPack.content,
          hotPackSlug: hotPack.slug,
          brainBuiltAt: hotPack.builtAt,
          brainSyncedAt: hotPack.syncedAt,
        }
      : {};

    const { texts, media } = await readUploads(form);
    const textChars = texts.reduce((n, t) => n + t.text.length, 0);
    const verbatim = textChars <= VERBATIM_TEXT_CHARS; // small text files: appended as-is, like v3

    let memory = hotPack
      ? dedupeProjectMemoryAgainstHotContext(projectMemory, hotPack.content).memory
      : projectMemory;
    if (texts.length && verbatim) {
      memory += `${memory.trim() ? '\n\n' : ''}### Uploaded Project Files:\n${texts
        .map((t) => `--- File: ${t.name} ---\n${t.text}`)
        .join('\n\n')}`;
    }

    const toDistillTexts = verbatim ? [] : texts;
    if (media.length === 0 && toDistillTexts.length === 0) {
      return jsonOk({ projectMemory: memory, ...hotFields, keyterms: [] });
    }

    const { briefing, keyterms } = await distill(projectGoal, memory, toDistillTexts, media, identityFromBody({ userName: form.get('userName'), userRole: form.get('userRole') }));
    return jsonOk({
      projectMemory: memory,
      ...hotFields,
      briefing,
      briefingSources: [...media.map((m) => m.name), ...toDistillTexts.map((t) => t.name)],
      keyterms,
    });
  } catch (err) {
    return handleRouteError('setup', err);
  }
}
