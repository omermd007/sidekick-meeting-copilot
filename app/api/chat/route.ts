// Whisper chat & "Go deeper": streams answers grounded in the Extended Brain
// (Tier-1 hot pack in static system prompt + Tier-2 local SQLite FTS5 cold hits
// and live transcript/ledger/room on the final user turn for implicit prompt caching),
// with gated Google Search grounding.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { ThinkingLevel } from '@google/genai';
import { searchColdBrain } from '@/lib/brain/coldSearch';
import {
  extractGroundedSourceLabel,
  geminiClient,
  hasGeminiApiKey,
  mapGeminiError,
  resolveVerifiedGeminiModel,
} from '@/lib/gemini';
import { needsLiveDocsSearch } from '@/lib/grounding';
import { buildChatBody, MAX_TOKENS, openRouterFetch, openRouterTextStream, resolveServerModel, STREAM_HEADERS, type ChatMsg } from '@/lib/openrouter';
import { chatContextBlock, chatSystemPrompt, PROMPT_CAPS } from '@/lib/prompts';
import { HttpError, handleRouteError, readJsonBody } from '@/lib/http';
import { arr, identityFromBody, obj, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

/** Full transcript, newest part kept; the ledger summarizes anything older. */
const TRANSCRIPT_CHARS = 60_000;

/**
 * Strips boilerplate "Go deeper" formatting instructions so Tier-2 FTS5 cold
 * retrieval and Search gating inspect only the real card/question topic.
 */
function extractChatFocus(lastUserText: string): string {
  const withoutInstruction = lastUserText.replace(/\n\nKeep the top super brief[\s\S]*$/i, '').replace(/^Go deeper on this card:\s*/i, '');
  return withoutInstruction.trim().slice(0, 1_000);
}

/** Zero-buffering em-dash / spaced-en-dash sanitizer for streamed chat & teleprompter scripts. */
function cleanStreamDashes(text: string): string {
  return text
    .replace(/\s*\u2014\s*/g, ', ')
    .replace(/\s+\u2013\s+/g, ', ')
    .replace(/\u2013/g, '-');
}

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 700_000);
    const model = resolveServerModel(body.model);
    const verifiedRequested = body.verified !== false; // default grounded for Google models unless explicitly disabled

    const history: ChatMsg[] = arr(body.messages, 30)
      .map((m) => obj(m))
      .map((m) => ({
        role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
        content: str(m.content, 8_000),
      }))
      .filter((m) => m.content.trim());
    if (history.length === 0 || history[history.length - 1].role !== 'user') {
      throw new HttpError(400, 'No question to answer.');
    }

    const transcript = tail(body.transcript, TRANSCRIPT_CHARS);
    const ledger = str(body.ledger, PROMPT_CAPS.ledger);
    const room = str(body.room, PROMPT_CAPS.room);
    const hotContext = str(body.hotContext, PROMPT_CAPS.hotContext);
    const projectSlug = str(body.projectSlug, 120);
    const projectName = str(body.projectName, 160);
    const hotContextFile = str(body.hotContextFile, 160);
    const lastUserText = history[history.length - 1].content;
    const focus = extractChatFocus(lastUserText);

    // Tier-2 sub-10ms local SQLite FTS5 cold retrieval (zero network, strict account isolation).
    const cold = searchColdBrain({
      projectSlug,
      projectName,
      hotContextFile,
      transcript,
      focus,
      maxChunks: 5,
      maxChars: PROMPT_CAPS.coldContext,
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

    const hasGeminiKey = model.id.startsWith('google/') && hasGeminiApiKey();
    const useGoogleSearch = verifiedRequested && hasGeminiKey && needsLiveDocsSearch(transcript, focus);

    // Static session context only -> preserves Gemini implicit prompt cache across turns.
    const system = chatSystemPrompt({
      identity: identityFromBody(body),
      projectGoal: str(body.projectGoal, PROMPT_CAPS.goal),
      projectMemory: str(body.projectMemory, PROMPT_CAPS.memory),
      hotContext,
      briefing: str(body.briefing, PROMPT_CAPS.briefing),
      verified: useGoogleSearch,
    });

    // Dynamic transcript, ledger, room, and Tier-2 cold hits wrap ONLY the final user turn.
    const dynamicPrefix = chatContextBlock({
      transcript,
      ledger,
      room,
      coldContext: cold.promptText,
    });
    const contextualHistory: ChatMsg[] = history.map((m, idx) =>
      idx === history.length - 1
        ? { ...m, content: `${dynamicPrefix}\n\n---\n\n${m.content}` }
        : m,
    );

    if (hasGeminiKey) {
      const bareModel = resolveVerifiedGeminiModel(model.id);
      const contents = contextualHistory.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
      let upstream;
      try {
        upstream = await geminiClient().models.generateContentStream({
          model: bareModel,
          contents,
          config: {
            systemInstruction: system,
            ...(useGoogleSearch ? { tools: [{ googleSearch: {} }] } : {}),
            thinkingConfig: { thinkingLevel: ThinkingLevel?.LOW ?? ('LOW' as ThinkingLevel) },
            maxOutputTokens: MAX_TOKENS.chat + 800,
            abortSignal: req.signal,
          },
        });
      } catch (err) {
        throw mapGeminiError('chat', err, bareModel);
      }

      const encoder = new TextEncoder();
      const sources = new Set<string>();
      let sawText = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for await (const chunk of upstream) {
              if (req.signal.aborted) break;
              const text = chunk.text;
              if (typeof text === 'string' && text) {
                sawText = true;
                controller.enqueue(encoder.encode(cleanStreamDashes(text)));
              }
              const chunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
              if (Array.isArray(chunks)) {
                for (const c of chunks) {
                  const label = extractGroundedSourceLabel(c.web?.uri, c.web?.title);
                  if (label && sources.size < 5) sources.add(label);
                }
              }
            }
            if (!req.signal.aborted && sawText && sources.size > 0) {
              const footer = `\n\n_Verified via: ${Array.from(sources).join(' · ')}_`;
              controller.enqueue(encoder.encode(footer));
            }
            controller.close();
          } catch (err) {
            if (req.signal.aborted) {
              controller.close();
              return;
            }
            console.error(`[chat] verified stream failed: ${err instanceof Error ? err.name : typeof err}`);
            controller.error(new Error('The verified chat stream failed. Try again.'));
          }
        },
      });

      return new Response(stream, {
        headers: {
          ...STREAM_HEADERS,
          ...brainHeaders,
          'X-Sidekick-Model': `google/${bareModel}`,
          'X-Sidekick-Search': useGoogleSearch ? '1' : '0',
          ...(useGoogleSearch ? { 'X-Sidekick-Verified': '1' } : {}),
        },
      });
    }

    const upstream = await openRouterFetch(
      buildChatBody({
        model,
        messages: [{ role: 'system', content: system }, ...contextualHistory],
        maxTokens: MAX_TOKENS.chat,
        stream: true,
      }),
      req.signal,
    );
    if (!upstream.body) throw new Error('Empty upstream body');

    return new Response(openRouterTextStream(upstream.body), {
      headers: {
        ...STREAM_HEADERS,
        ...brainHeaders,
        'X-Sidekick-Model': model.id,
        'X-Sidekick-Search': '0',
      },
    });
  } catch (err) {
    return handleRouteError('chat', err);
  }
}
