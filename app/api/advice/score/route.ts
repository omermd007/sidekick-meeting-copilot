// Stage-1 Proactive Trigger Scorer: fast, strict 1-5 rubric classifier that decides
// whether a live utterance warrants a proactive "shine" / drift / risk / question card.
// Runs on gemini-3.5-flash-lite (MINIMAL thinking, ~250-350 ms) with strict JSON schema.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { ThinkingLevel, Type } from '@google/genai';
import type { CardType } from '@/types';
import {
  geminiClient,
  hasGeminiApiKey,
  mapGeminiError,
  PROACTIVE_SCORER_MODEL,
} from '@/lib/gemini';
import { handleRouteError, readJsonBody } from '@/lib/http';
import { buildChatBody, openRouterFetch, resolveServerModel } from '@/lib/openrouter';
import {
  CARD_TYPES,
  normalizeTopicKey,
  RECENT_CARDS_LIMIT,
} from '@/lib/proactivePolicy';
import {
  proactiveScoreSystemPrompt,
  proactiveScoreUserPrompt,
  type RecentCard,
} from '@/lib/prompts';
import { clampText } from '@/lib/text';
import { arr, identityFromBody, obj, oneOf, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

const ALLOWED_SCORE_TYPES = ['none', ...CARD_TYPES] as const;
type ScoreCardType = (typeof ALLOWED_SCORE_TYPES)[number];

const SCORE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    score: { type: Type.INTEGER },
    card_type: { type: Type.STRING, enum: [...ALLOWED_SCORE_TYPES] },
    topic_key: { type: Type.STRING },
    angle: { type: Type.STRING },
  },
  required: ['score', 'card_type', 'topic_key', 'angle'],
};

const OPENAI_SCORE_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'integer', minimum: 1, maximum: 5 },
    card_type: { type: 'string', enum: [...ALLOWED_SCORE_TYPES] },
    topic_key: { type: 'string' },
    angle: { type: 'string' },
  },
  required: ['score', 'card_type', 'topic_key', 'angle'],
  additionalProperties: false,
} as const;

interface ParsedScore {
  score: number;
  card_type: ScoreCardType;
  topic_key: string;
  angle: string;
}

const FAIL_SAFE_SCORE: ParsedScore = {
  score: 1,
  card_type: 'none',
  topic_key: '',
  angle: '',
};

function parseScoreOutput(raw: string): ParsedScore {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return FAIL_SAFE_SCORE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return FAIL_SAFE_SCORE;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return FAIL_SAFE_SCORE;
  const r = parsed as Record<string, unknown>;
  const rawScore = Number(r.score);
  const score = Number.isFinite(rawScore) ? Math.min(5, Math.max(1, Math.round(rawScore))) : 1;
  const card_type = oneOf(r.card_type, ALLOWED_SCORE_TYPES, 'none');
  const topic_key = normalizeTopicKey(r.topic_key);
  const angle = clampText(r.angle, 180);
  if (card_type === 'none' || score < 1) {
    return { score: Math.min(score, 3), card_type: 'none', topic_key, angle };
  }
  return { score, card_type, topic_key, angle };
}

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  try {
    const body = await readJsonBody(req, 64_000);
    const triggerUtterance = str(body.triggerUtterance, 1_200).trim();
    if (!triggerUtterance) {
      return Response.json(
        { ...FAIL_SAFE_SCORE, latency_ms: 0 },
        { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
      );
    }

    const projectGoal = str(body.projectGoal, 2_400);
    const recentTranscript = tail(body.recentTranscript, 3_200);
    const speaker = str(body.speaker, 80) || 'Speaker';
    const ledgerSnippet = str(body.ledgerSnippet, 1_200);
    const elapsed = Number(body.elapsedMin);
    const elapsedMin = Number.isFinite(elapsed) && elapsed >= 0 ? Math.min(elapsed, 600) : undefined;

    const recentCards: RecentCard[] = arr(body.recentCards, RECENT_CARDS_LIMIT)
      .map((c) => obj(c))
      .map((c) => {
        const ct = typeof c.cardType === 'string' && (CARD_TYPES as readonly string[]).includes(c.cardType)
          ? (c.cardType as CardType)
          : undefined;
        const fb: 'up' | 'down' | undefined =
          c.feedback === 'up' ? 'up' : c.feedback === 'down' ? 'down' : undefined;
        return {
          gist: str(c.gist, 160),
          ...(ct ? { cardType: ct } : {}),
          ...(normalizeTopicKey(c.topicKey) ? { topicKey: normalizeTopicKey(c.topicKey) } : {}),
          ...(fb ? { feedback: fb } : {}),
        };
      })
      .filter((c) => c.gist);

    const system = proactiveScoreSystemPrompt(identityFromBody(body));
    const user = proactiveScoreUserPrompt({
      projectGoal,
      recentTranscript,
      triggerUtterance,
      speaker,
      ledgerSnippet,
      recentCards,
      elapsedMin,
    });

    let rawText = '';
    let modelUsed = `google/${PROACTIVE_SCORER_MODEL.replace(/^google\//, '')}`;

    if (hasGeminiApiKey()) {
      const bareModel = PROACTIVE_SCORER_MODEL.replace(/^google\//, '');
      modelUsed = `google/${bareModel}`;
      try {
        const resp = await geminiClient().models.generateContent({
          model: bareModel,
          contents: user,
          config: {
            systemInstruction: system,
            responseMimeType: 'application/json',
            responseSchema: SCORE_RESPONSE_SCHEMA,
            thinkingConfig: { thinkingLevel: ThinkingLevel?.MINIMAL ?? ('MINIMAL' as ThinkingLevel) },
            maxOutputTokens: 256,
            abortSignal: req.signal,
          },
        });
        rawText = resp.text ?? '';
      } catch (err) {
        throw mapGeminiError('advice-score', err, bareModel);
      }
    } else {
      const fastModel = resolveServerModel('google/gemini-3.5-flash-lite');
      modelUsed = fastModel.id;
      const upstream = await openRouterFetch(
        buildChatBody({
          model: fastModel,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          maxTokens: 256,
          stream: false,
          responseFormat: {
            type: 'json_schema',
            json_schema: { name: 'proactive_score', strict: true, schema: OPENAI_SCORE_SCHEMA },
          },
        }),
        req.signal,
      );
      const data = (await upstream.json().catch(() => ({}))) as { choices?: { message?: { content?: unknown } }[] };
      rawText = typeof data.choices?.[0]?.message?.content === 'string' ? data.choices[0].message.content : '';
    }

    const parsed = parseScoreOutput(rawText);
    const latency_ms = Math.max(0, Date.now() - startedAt);
    return Response.json(
      { ...parsed, latency_ms, model: modelUsed },
      {
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Sidekick-Model': modelUsed,
        },
      },
    );
  } catch (err) {
    return handleRouteError('advice-score', err);
  }
}
