// Cost-gated post-turn Safety Net: silently verifies the user's off-script factual/technical
// claims using Gemini + Google Search grounding. Returns { ok: true, alert: null }
// on accurate/benign speech, or a compact correction alert when materially wrong.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { ThinkingLevel } from '@google/genai';
import {
  extractGroundedSourceLabel,
  FACTCHECK_MODEL,
  geminiClient,
  hasGeminiApiKey,
  mapGeminiError,
} from '@/lib/gemini';
import { handleRouteError, readJsonBody } from '@/lib/http';
import { factCheckSystemPrompt, factCheckUserPrompt, PROMPT_CAPS } from '@/lib/prompts';
import { clampText } from '@/lib/text';
import { identityFromBody, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

interface ParsedCorrection {
  claim: string;
  correction: string;
  say: string;
}

function parseFactCheckOutput(raw: string): ParsedCorrection | null {
  const trimmed = raw.trim();
  if (!trimmed || /^OK\b/i.test(trimmed)) return null;
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  const claim = clampText(obj.claim, 160);
  const correction = clampText(obj.correction, 260);
  const say = clampText(obj.say, 260);
  if (!correction || !say) return null;
  return { claim: claim || 'Recent technical statement', correction, say };
}

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 200_000);
    const utterance = str(body.utterance, 3_000).trim();
    const identity = identityFromBody(body);
    if (!utterance) {
      return Response.json({ ok: true, alert: null }, { headers: { 'Cache-Control': 'no-store' } });
    }

    // Without a Gemini key we cannot run Search-grounded verification; fail silent cleanly.
    if (!hasGeminiApiKey()) {
      return Response.json({ ok: true, alert: null, skipped: true }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const system = factCheckSystemPrompt({
      identity,
      projectGoal: str(body.projectGoal, PROMPT_CAPS.goal),
      projectMemory: str(body.projectMemory, PROMPT_CAPS.memory),
      briefing: str(body.briefing, PROMPT_CAPS.briefing),
    });
    const user = factCheckUserPrompt(utterance, tail(body.transcript, 12_000), identity);
    const bareModel = FACTCHECK_MODEL.replace(/^google\//, '');

    let resp;
    try {
      resp = await geminiClient().models.generateContent({
        model: bareModel,
        contents: user,
        config: {
          systemInstruction: system,
          tools: [{ googleSearch: {} }],
          thinkingConfig: { thinkingLevel: ThinkingLevel?.LOW ?? ('LOW' as ThinkingLevel) },
          maxOutputTokens: 500,
          abortSignal: req.signal,
        },
      });
    } catch (err) {
      throw mapGeminiError('factcheck', err, bareModel);
    }

    const parsed = parseFactCheckOutput(resp.text ?? '');
    if (!parsed) {
      return Response.json({ ok: true, alert: null }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const sources = new Set<string>();
    const chunks = resp.candidates?.[0]?.groundingMetadata?.groundingChunks;
    if (Array.isArray(chunks)) {
      for (const c of chunks) {
        const label = extractGroundedSourceLabel(c.web?.uri, c.web?.title);
        if (label && sources.size < 4) sources.add(label);
      }
    }

    return Response.json(
      {
        ok: true,
        alert: {
          ...parsed,
          ...(sources.size > 0 ? { sources: Array.from(sources) } : {}),
        },
      },
      { headers: { 'Cache-Control': 'no-store', 'X-Sidekick-Model': `google/${bareModel}` } },
    );
  } catch (err) {
    return handleRouteError('factcheck', err);
  }
}
