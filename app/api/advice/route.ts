// Live cards: streams the model's TYPE/GIST/REPLYING_TO/GROUNDING/MODE protocol as plain text.
// Supports:
//   - Verified Mode (`verified: true`, scoped strictly to `question_detected` & `manual`):
//     uses native @google/genai + Gemini 4 + Google Search grounding + [[SIDEKICK_SOURCES]] trailer.
//   - Proactive Mode (`trigger: 'proactive'`):
//     uses native @google/genai + Gemini 4 Hydrogen (no Search latency, tight 2-second scan cap).
//   - Direct Native Fast Mode (all `google/*` models when GEMINI_API_KEY is present):
//     uses native @google/genai with per-model lowest ThinkingLevel (MINIMAL on Flash-Lite, LOW on 4/3.8)
//     and emits [[SIDEKICK_META]] with server TTFT + implicit cache hits.
//   - OpenRouter Fallback: non-Google models (Claude / GPT / DeepSeek) or missing GEMINI_API_KEY.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { ThinkingLevel } from '@google/genai';
import type { CardType, RoomSignalKind, TriggerReason } from '@/types';
import { searchColdBrain } from '@/lib/brain/coldSearch';
import { formatMetaTrailer, formatSourcesTrailer } from '@/lib/cardProtocol';
import {
  extractGroundedSourceLabel,
  geminiClient,
  hasGeminiApiKey,
  mapGeminiError,
  needsLiveDocsSearch,
  QUICK_CLARIFY_MODEL,
  resolveNativeThinkingLevel,
  resolveProactiveGeminiModel,
  resolveReactiveGeminiModel,
  resolveVerifiedGeminiModel,
} from '@/lib/gemini';
import { buildChatBody, MAX_TOKENS, openRouterFetch, openRouterTextStream, resolveServerModel, STREAM_HEADERS } from '@/lib/openrouter';
import { CARD_TYPES, normalizeTopicKey, RECENT_CARDS_LIMIT } from '@/lib/proactivePolicy';
import {
  adviceSystemPrompt,
  adviceUserPrompt,
  PROMPT_CAPS,
  quickClarifySystemPrompt,
  quickClarifyUserPrompt,
  type RecentCard,
} from '@/lib/prompts';
import { handleRouteError, readJsonBody } from '@/lib/http';
import { arr, identityFromBody, obj, oneOf, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

const TRIGGERS: readonly TriggerReason[] = ['timer', 'question_detected', 'room_signal', 'proactive', 'manual'];
const SIGNAL_KINDS: readonly RoomSignalKind[] = ['newcomer', 'context_request', 'lost', 'roster_request', 'self_framing', 'coach_nudge'];
/** Gemini 4 LOW thinking shares maxOutputTokens (~250-400 thought tokens); prompt caps proactive script to <= 85 words (2 short paragraphs). */
const PROACTIVE_MAX_OUTPUT_TOKENS = 1200;

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 500_000);
    const model = resolveServerModel(body.model);
    const verifiedRequested = body.verified === true;
    const quickClarify = body.quickClarify === true;

    const identity = identityFromBody(body);
    const projectGoal = str(body.projectGoal, PROMPT_CAPS.goal);
    const projectMemory = str(body.projectMemory, PROMPT_CAPS.memory);
    const hotContext = str(body.hotContext, PROMPT_CAPS.hotContext);
    const projectSlug = str(body.projectSlug, 120);
    const projectName = str(body.projectName, 160);
    const hotContextFile = str(body.hotContextFile, 160);
    const briefing = str(body.briefing, PROMPT_CAPS.briefing);
    const transcript = tail(body.transcript, 24_000);
    const question = str(body.question, 600) || undefined;
    const askedBy = str(body.askedBy, 80) || undefined;

    // ─── Beat-1 Quick Clarifier (fast triage while Beat 2 searches docs) ──────
    if (quickClarify) {
      const question = str(body.question, 600) || undefined;
      const sys = quickClarifySystemPrompt({ projectGoal, projectMemory, identity });
      const usr = quickClarifyUserPrompt(tail(transcript, 4_000), question, askedBy);

      if (hasGeminiApiKey()) {
        const bareModel = QUICK_CLARIFY_MODEL.replace(/^google\//, '');
        let resp;
        try {
          resp = await geminiClient().models.generateContent({
            model: bareModel,
            contents: usr,
            config: {
              systemInstruction: sys,
              maxOutputTokens: 160,
              thinkingConfig: { thinkingLevel: ThinkingLevel?.MINIMAL ?? ('MINIMAL' as ThinkingLevel) },
              abortSignal: req.signal,
            },
          });
        } catch (err) {
          throw mapGeminiError('advice-clarify', err, bareModel);
        }
        const raw = (resp.text ?? '').trim();
        const prompt = !raw || /^NONE\b/i.test(raw) ? '' : raw.replace(/^["'“”]+|["'“”]+$/g, '').trim().slice(0, 260);
        return Response.json({ prompt }, { headers: { 'Cache-Control': 'no-store' } });
      }

      const fastModel = resolveServerModel('google/gemini-3.5-flash-lite');
      const upstream = await openRouterFetch(
        buildChatBody({
          model: fastModel,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: usr },
          ],
          maxTokens: 140,
          stream: false,
        }),
        req.signal,
      );
      const data = (await upstream.json().catch(() => ({}))) as { choices?: { message?: { content?: unknown } }[] };
      const raw = typeof data.choices?.[0]?.message?.content === 'string' ? data.choices[0].message.content.trim() : '';
      const prompt = !raw || /^NONE\b/i.test(raw) ? '' : raw.replace(/^["'“”]+|["'“”]+$/g, '').trim().slice(0, 260);
      return Response.json({ prompt }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const recentCards: RecentCard[] = arr(body.recentCards, RECENT_CARDS_LIMIT)
      .map((c) => obj(c))
      .map((c) => {
        const ct =
          typeof c.cardType === 'string' && (CARD_TYPES as readonly string[]).includes(c.cardType)
            ? (c.cardType as CardType)
            : undefined;
        const fb: 'up' | 'down' | undefined =
          c.feedback === 'up' ? 'up' : c.feedback === 'down' ? 'down' : undefined;
        const tk = normalizeTopicKey(c.topicKey);
        return {
          gist: str(c.gist, 200),
          script: str(c.script, 1500) || undefined,
          ...(ct ? { cardType: ct } : {}),
          ...(tk ? { topicKey: tk } : {}),
          ...(fb ? { feedback: fb } : {}),
        };
      })
      .filter((c) => c.gist);

    const trigger = oneOf(body.trigger, TRIGGERS, 'timer');
    const cardType =
      typeof body.cardType === 'string' && (CARD_TYPES as readonly string[]).includes(body.cardType)
        ? (body.cardType as CardType)
        : undefined;
    const rawScore = Number(body.score);
    const score = Number.isFinite(rawScore) && rawScore >= 1 && rawScore <= 5 ? Math.round(rawScore) : undefined;
    const triggerAngle = str(body.triggerAngle, 200) || undefined;
    const elapsed = Number(body.elapsedMin);

    // Scope live Google Search strictly to explicit direct questions / manual triggers
    // that actually ask about external specs, quotas, SDKs, standards, or docs (never routine
    // project-status/ownership questions already answered by Extended Brain memory).
    const useGoogleSearch =
      verifiedRequested &&
      model.id.startsWith('google/') &&
      hasGeminiApiKey() &&
      (trigger === 'question_detected' || trigger === 'manual') &&
      needsLiveDocsSearch(transcript, question);

    // Tier-2 sub-10ms local SQLite FTS5 cold retrieval (zero network, strict account isolation).
    const cold = searchColdBrain({
      projectSlug,
      projectName,
      hotContextFile,
      transcript,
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

    const system = adviceSystemPrompt({
      projectGoal,
      projectMemory,
      hotContext,
      briefing,
      verified: useGoogleSearch,
      identity,
    });
    const user = adviceUserPrompt({
      transcript,
      trigger,
      signalKind: trigger === 'room_signal' ? oneOf(body.signalKind, SIGNAL_KINDS, 'context_request') : undefined,
      cardType,
      score,
      triggerAngle,
      askedBy,
      recentCards,
      ledger: str(body.ledger, PROMPT_CAPS.ledger),
      room: str(body.room, PROMPT_CAPS.room),
      coldContext: cold.promptText,
      elapsedMin: Number.isFinite(elapsed) && elapsed >= 0 ? Math.min(elapsed, 600) : undefined,
      identity,
    });

    // ─── Native @google/genai Streaming (Verified, Proactive Hydrogen, & Fast Reactive) ──
    if (model.id.startsWith('google/') && hasGeminiApiKey()) {
      const bareModel = useGoogleSearch
        ? resolveVerifiedGeminiModel(model.id)
        : trigger === 'proactive'
          ? resolveProactiveGeminiModel(model.id)
          : resolveReactiveGeminiModel(model.id);
      const level = useGoogleSearch ? 'LOW' : resolveNativeThinkingLevel(bareModel);
      const thinkingLevel = ThinkingLevel?.[level] ?? (level as ThinkingLevel);
      const maxOutputTokens = useGoogleSearch
        ? 1200
        : trigger === 'proactive'
          ? PROACTIVE_MAX_OUTPUT_TOKENS
          : MAX_TOKENS.card;
      const requestStartMs = Date.now();

      let upstream;
      try {
        upstream = await geminiClient().models.generateContentStream({
          model: bareModel,
          contents: user,
          config: {
            systemInstruction: system,
            ...(useGoogleSearch ? { tools: [{ googleSearch: {} }] } : {}),
            thinkingConfig: { thinkingLevel },
            maxOutputTokens,
            abortSignal: req.signal,
          },
        });
      } catch (err) {
        throw mapGeminiError('advice', err, bareModel);
      }

      const encoder = new TextEncoder();
      const sources = new Set<string>();
      let sawText = false;
      let ttftMs: number | undefined;
      let cachedTokens: number | undefined;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for await (const chunk of upstream) {
              if (req.signal.aborted) break;
              const text = chunk.text;
              if (typeof text === 'string' && text) {
                if (!sawText) {
                  sawText = true;
                  ttftMs = Math.max(0, Date.now() - requestStartMs);
                }
                controller.enqueue(encoder.encode(text));
              }
              const usage = chunk.usageMetadata;
              if (typeof usage?.cachedContentTokenCount === 'number' && usage.cachedContentTokenCount > 0) {
                cachedTokens = usage.cachedContentTokenCount;
              }
              if (typeof usage?.promptTokenCount === 'number' && usage.promptTokenCount > 0) {
                inputTokens = usage.promptTokenCount;
              }
              if (typeof usage?.candidatesTokenCount === 'number' && usage.candidatesTokenCount > 0) {
                outputTokens = usage.candidatesTokenCount;
              }
              if (useGoogleSearch) {
                const chunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
                if (Array.isArray(chunks)) {
                  for (const c of chunks) {
                    const label = extractGroundedSourceLabel(c.web?.uri, c.web?.title);
                    if (label && sources.size < 5) sources.add(label);
                  }
                }
              }
            }
            if (!req.signal.aborted && sawText) {
              if (sources.size > 0) {
                const trailer = formatSourcesTrailer(Array.from(sources));
                if (trailer) controller.enqueue(encoder.encode(trailer));
              }
              const metaTrailer = formatMetaTrailer({
                ttftMs,
                cachedTokens,
                inputTokens,
                outputTokens,
                ...(cold.dbAvailable ? { retrievalMs: cold.latencyMs } : {}),
                searchAttached: useGoogleSearch,
                searchUsed: sources.size > 0,
              });
              if (metaTrailer) controller.enqueue(encoder.encode(metaTrailer));
            }
            controller.close();
          } catch (err) {
            if (req.signal.aborted) {
              controller.close();
              return;
            }
            console.error(`[advice] native gemini stream failed: ${err instanceof Error ? err.name : typeof err}`);
            controller.error(new Error('The advice stream failed. Try again.'));
          }
        },
      });

      return new Response(stream, {
        headers: {
          ...STREAM_HEADERS,
          ...brainHeaders,
          'X-Sidekick-Model': `google/${bareModel}`,
          ...(useGoogleSearch ? { 'X-Sidekick-Verified': '1' } : {}),
        },
      });
    }

    const upstream = await openRouterFetch(
      buildChatBody({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        maxTokens: trigger === 'proactive' ? PROACTIVE_MAX_OUTPUT_TOKENS : MAX_TOKENS.card,
        stream: true,
      }),
      req.signal, // client abort (preempted timer/proactive card, sentinel) cancels generation upstream
    );
    if (!upstream.body) throw new Error('Empty upstream body');

    return new Response(openRouterTextStream(upstream.body), {
      headers: { ...STREAM_HEADERS, ...brainHeaders, 'X-Sidekick-Model': model.id },
    });
  } catch (err) {
    return handleRouteError('advice', err);
  }
}
