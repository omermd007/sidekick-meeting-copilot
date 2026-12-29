// Mid-call diagram / screenshot distillation: validates PNG, JPG, WebP, and PDF
// uploads strictly in memory (nothing touches disk) and extracts architecture
// topology, labels, and flows via Gemini Vision in ~2-3s.
// TODO(security): malware/CDR scanning if this ever accepts third-party uploads.
// TODO(security): authenticate + rate-limit before any non-localhost use.
// TODO(security): add CSRF protection if cookie-based auth is ever introduced.
import type { NextRequest } from 'next/server';
import { Type } from '@google/genai';
import { DIAGRAM_MAX_WORDS, diagramPrompt } from '@/lib/diagramPrompt';
import { GEMINI_MODEL, geminiClient, mapGeminiError } from '@/lib/gemini';
import { HttpError, handleRouteError, jsonOk } from '@/lib/http';
import { mergeKeyterms } from '@/lib/keyterms';
import { identityFromBody, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 14 * 1024 * 1024;
const MAX_FILES = 5;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const PDF_MIME = /^(application\/pdf|application\/x-pdf|application\/octet-stream)?$/;
const IMAGE_MIME = /^(image\/(png|jpeg|jpg|webp)|application\/octet-stream)?$/;

interface MediaDoc {
  name: string;
  mimeType: string;
  base64: string;
}

/** Display label only (never used as a file path): strip directories/control chars, cap length. */
function safeLabel(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'screenshot';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) || 'screenshot';
}

function extensionOf(name: string): string {
  const m = name.toLowerCase().match(/\.[a-z0-9]+$/);
  return m ? m[0] : '';
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  return head.includes('%PDF-');
}

function detectImageMime(ext: string, mime: string, bytes: Uint8Array): string | null {
  if (
    (ext === '.png' || (!ext && mime === 'image/png')) &&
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
  if (
    (ext === '.jpg' || ext === '.jpeg' || (!ext && (mime === 'image/jpeg' || mime === 'image/jpg'))) &&
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    (ext === '.webp' || (!ext && mime === 'image/webp')) &&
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

async function readDiagrams(form: FormData): Promise<MediaDoc[]> {
  const files = form.getAll('files').filter((v): v is File => typeof v === 'object' && v !== null && 'arrayBuffer' in v);
  if (files.length === 0) throw new HttpError(400, 'Attach or paste at least one screenshot or diagram.');
  if (files.length > MAX_FILES) throw new HttpError(413, `Attach at most ${MAX_FILES} screenshots at once.`);

  let total = 0;
  const media: MediaDoc[] = [];
  for (const file of files) {
    const name = safeLabel(file.name);
    if (file.size === 0) throw new HttpError(400, `"${name}" is empty.`);
    if (file.size > MAX_FILE_BYTES) throw new HttpError(413, `"${name}" is larger than 10 MB.`);
    total += file.size;
    if (total > MAX_TOTAL_BYTES) throw new HttpError(413, 'Screenshots exceed 14 MB in total.');

    const ext = extensionOf(name);
    const mime = (file.type || '').toLowerCase();
    const bytes = new Uint8Array(await file.arrayBuffer());

    if (ext === '.pdf' || (!ext && mime === 'application/pdf')) {
      if (!PDF_MIME.test(mime) || !hasPdfMagic(bytes)) throw new HttpError(415, `"${name}" is not a valid PDF.`);
      media.push({ name: ext ? name : `${name}.pdf`, mimeType: 'application/pdf', base64: Buffer.from(bytes).toString('base64') });
    } else if (IMAGE_EXTENSIONS.has(ext) || (!ext && IMAGE_MIME.test(mime))) {
      const detectedMime = detectImageMime(ext, mime, bytes);
      if (!IMAGE_MIME.test(mime) || !detectedMime) {
        throw new HttpError(415, `"${name}" is not a valid PNG, JPG, or WebP screenshot.`);
      }
      const fallbackExt = detectedMime === 'image/png' ? '.png' : detectedMime === 'image/jpeg' ? '.jpg' : '.webp';
      media.push({ name: ext ? name : `${name}${fallbackExt}`, mimeType: detectedMime, base64: Buffer.from(bytes).toString('base64') });
    } else {
      throw new HttpError(415, `"${name}": only PNG, JPG, WebP screenshots and PDF diagrams are supported.`);
    }
  }
  return media;
}

export async function POST(req: NextRequest) {
  try {
    const declared = Number(req.headers.get('content-length') ?? 0);
    if (declared > MAX_TOTAL_BYTES + 1024 * 1024) throw new HttpError(413, 'Screenshots exceed 14 MB in total.');

    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new HttpError(400, 'Expected multipart form data.');
    }

    const media = await readDiagrams(form);
    const projectGoal = str(form.get('projectGoal'), 4_000);
    const transcriptTail = tail(form.get('transcriptTail'), 4_000);
    const note = str(form.get('note'), 1_000);
    const identity = identityFromBody({ userName: form.get('userName'), userRole: form.get('userRole') });

    let analysis = '';
    let keyterms: string[] = [];
    try {
      const response = await geminiClient().models.generateContent({
        model: GEMINI_MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              ...media.map((m) => ({ inlineData: { mimeType: m.mimeType, data: m.base64 } })),
              { text: diagramPrompt({ projectGoal, transcriptTail, note, identity }) },
            ],
          },
        ],
        config: {
          temperature: 0.2,
          maxOutputTokens: 4096,
          thinkingConfig: { thinkingBudget: 512 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              analysis: { type: Type.STRING },
              keyterms: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['analysis', 'keyterms'],
          },
        },
      });
      const parsed = JSON.parse(response.text ?? '{}') as { analysis?: unknown; keyterms?: unknown };
      analysis = str(parsed.analysis, DIAGRAM_MAX_WORDS * 10).trim();
      if (!analysis) throw new HttpError(502, 'Gemini returned an empty diagram reading. Try again.');
      keyterms = mergeKeyterms(Array.isArray(parsed.keyterms) ? (parsed.keyterms as string[]) : []).slice(0, 25);
    } catch (err) {
      if (err instanceof SyntaxError) throw new HttpError(502, 'Gemini returned a malformed diagram reading. Try again.');
      throw mapGeminiError('diagram', err);
    }

    return jsonOk({
      analysis,
      sources: media.map((m) => m.name),
      keyterms,
    });
  } catch (err) {
    return handleRouteError('diagram', err);
  }
}
