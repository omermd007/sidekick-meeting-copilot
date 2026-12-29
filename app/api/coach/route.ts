// On-demand Coach: analyzes the live transcript on Gemini 4 Neon, re-verifies
// technical claims/quotas with Google Search grounding, and streams a structured
// tactical readout + ready-to-say talking points.
// TODO(security): authenticate + rate-limit before any non-localhost use.
// TODO(security): add CSRF protection if cookie-based auth is ever introduced.
import type { NextRequest } from 'next/server';
import { ThinkingLevel } from '@google/genai';
import { searchColdBrain } from '@/lib/brain/coldSearch';
import { COACH_PROMPT_CAPS, coachSystemPrompt, coachUserPrompt } from '@/lib/coachPrompt';
import { geminiClient, mapGeminiError } from '@/lib/gemini';
import { handleRouteError, readJsonBody } from '@/lib/http';
import { buildChatBody, MAX_TOKENS, openRouterFetch, openRouterTextStream, resolveServerModel, STREAM_HEADERS } from '@/lib/openrouter';
import { clampText } from '@/lib/text';
import { identityFromBody, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

/** Full transcript tail sent to Coach (same budget as Whisper Chat). */
const TRANSCRIPT_CHARS = 60_000;
/** Default Coach model: Gemini 4 Neon; override via COACH_MODEL in .env.local. */
const COACH_MODEL = process.env.COACH_MODEL?.trim() || 'gemini-4-neon';

/** Extract safe, human-readable source labels from grounded web chunks (https: only). */
function extractSourceTitle(uri: unknown, title: unknown): string | null {
  if (typeof uri !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const label = clampText(title, 120) || parsed.hostname;
  return label || null;
}

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 700_000);
    const transcript = tail(body.transcript, TRANSCRIPT_CHARS);
    const focus = str(body.focus, 1_000);
    const identity = identityFromBody(body);
    const hotContext = str(body.hotContext, COACH_PROMPT_CAPS.hotContext);
    const projectSlug = str(body.projectSlug, 120);
    const projectName = str(body.projectName, 160);
    const hotContextFile = str(body.hotContextFile, 160);

    // Tier-2 sub-10ms local SQLite FTS5 cold retrieval (zero network, strict account isolation).
    const cold = searchColdBrain({
      projectSlug,
      projectName,
      hotContextFile,
      transcript,
      focus,
      maxChunks: 5,
      maxChars: COACH_PROMPT_CAPS.coldContext,
    });
    const brainHeaders: Record<string, string> = cold.dbAvailable
      ? {
          'X-Sidekick-Brain-Ms': String(cold.latencyMs),
          ...(cold.chunks.length > 0
            ? {
                'X-Sidekick-Brain-Chunks': encodeURIComponent(
                  JSON.stringify(cold.chunks.map((c) => c.title.slice(0, 140))),
                ),
              }
            : {}),
        }
      : {};

    const system = coachSystemPrompt({
      identity,
      projectGoal: str(body.projectGoal, COACH_PROMPT_CAPS.goal),
      projectMemory: str(body.projectMemory, COACH_PROMPT_CAPS.memory),
      hotContext,
      briefing: str(body.briefing, COACH_PROMPT_CAPS.briefing),
      ledger: str(body.ledger, COACH_PROMPT_CAPS.ledger),
      room: str(body.room, COACH_PROMPT_CAPS.room),
    });
    const user = coachUserPrompt(transcript, focus, cold.promptText, identity);

    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY || process.env.API_KEY);
    if (hasGeminiKey) {
      const bareModel = COACH_MODEL.replace(/^google\//, '');
      let upstream;
      try {
        upstream = await geminiClient().models.generateContentStream({
          model: bareModel,
          contents: user,
          config: {
            systemInstruction: system,
            tools: [{ googleSearch: {} }],
            thinkingConfig: { thinkingLevel: ThinkingLevel?.LOW ?? ('LOW' as ThinkingLevel) },
            httpOptions: {},
            abortSignal: req.signal,
          },
        });
      } catch (err) {
        throw mapGeminiError('coach', err, bareModel);
      }

      const encoder = new TextEncoder();
      const sources = new Set<string>();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for await (const chunk of upstream) {
              if (req.signal.aborted) break;
              const text = chunk.text;
              if (typeof text === 'string' && text) {
                controller.enqueue(encoder.encode(text));
              }
              const chunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
              if (Array.isArray(chunks)) {
                for (const c of chunks) {
                  const label = extractSourceTitle(c.web?.uri, c.web?.title);
                  if (label && sources.size < 8) sources.add(label);
                }
              }
            }
            if (!req.signal.aborted && sources.size > 0) {
              const footer = `\n\n### Grounded Sources\n${Array.from(sources)
                .map((s) => `- ${s}`)
                .join('\n')}`;
              controller.enqueue(encoder.encode(footer));
            }
            controller.close();
          } catch (err) {
            if (req.signal.aborted) {
              controller.close();
              return;
            }
            console.error(`[coach] stream failed: ${err instanceof Error ? err.name : typeof err}`);
            controller.error(new Error('Coach stream interrupted. Try again.'));
          }
        },
      });

      return new Response(stream, {
        headers: { ...STREAM_HEADERS, ...brainHeaders, 'X-Sidekick-Model': `google/${bareModel}` },
      });
    }

    // Fallback when only OPENROUTER_API_KEY is configured.
    const model = resolveServerModel(COACH_MODEL.startsWith('google/') ? COACH_MODEL : `google/${COACH_MODEL}`);
    const upstream = await openRouterFetch(
      buildChatBody({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        maxTokens: MAX_TOKENS?.coach ?? 4096,
        stream: true,
      }),
      req.signal,
    );
    if (!upstream.body) throw new Error('Empty upstream body');

    return new Response(openRouterTextStream(upstream.body), {
      headers: { ...STREAM_HEADERS, ...brainHeaders, 'X-Sidekick-Model': model.id },
    });
  } catch (err) {
    return handleRouteError('coach', err);
  }
}
