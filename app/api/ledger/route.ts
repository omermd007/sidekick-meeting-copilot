// Meeting Ledger update: previous ledger + newest transcript lines → updated
// ledger (content + room + coach) via structured output. Invalid output → 502
// and the client keeps the previous ledger.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { buildChatBody, MAX_TOKENS, openRouterFetch, resolveServerModel } from '@/lib/openrouter';
import { ledgerSystemPrompt, ledgerUserPrompt, PROMPT_CAPS } from '@/lib/prompts';
import { EMPTY_LEDGER, LEDGER_JSON_SCHEMA, validateLedger } from '@/lib/ledger';
import { HttpError, handleRouteError, jsonOk, readJsonBody } from '@/lib/http';
import { identityFromBody, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

/**
 * The ledger is a background JSON pass that runs every ~90 s, so it gets the
 * fastest lightweight Gemini model rather than the card model. Override with
 * LEDGER_MODEL in .env.local; unknown ids fall back to the default card model.
 */
const LEDGER_MODEL_ID = process.env.LEDGER_MODEL?.trim() || 'google/gemini-3.5-flash-lite';

function extractJson(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    return null;
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 200_000);
    const delta = tail(body.transcriptDelta, 24_000);
    if (!delta.trim()) throw new HttpError(400, 'No new transcript to summarize.');
    const previous = validateLedger(body.ledger) ?? EMPTY_LEDGER;

    const model = resolveServerModel(LEDGER_MODEL_ID);
    const res = await openRouterFetch(
      buildChatBody({
        model,
        messages: [
          { role: 'system', content: ledgerSystemPrompt(str(body.projectGoal, PROMPT_CAPS.goal), str(body.projectMemory, PROMPT_CAPS.ledgerMemory), identityFromBody(body)) },
          { role: 'user', content: ledgerUserPrompt(JSON.stringify(previous), delta, str(body.roomOverride, 600)) },
        ],
        maxTokens: MAX_TOKENS.ledger,
        stream: false,
        responseFormat: {
          type: 'json_schema',
          json_schema: { name: 'meeting_ledger', strict: true, schema: LEDGER_JSON_SCHEMA },
        },
      }),
      req.signal,
    );
    const data = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = data.choices?.[0]?.message?.content;
    const ledger = typeof content === 'string' ? validateLedger(extractJson(content)) : null;
    if (!ledger) {
      console.error('[ledger] model output failed validation');
      throw new HttpError(502, 'Ledger update failed validation; keeping the previous ledger.');
    }
    // The summary and the room are cumulative: a blank one from the model must not erase them.
    // The coach note is per pass and may legitimately be empty.
    if (!ledger.summary && previous.summary) ledger.summary = previous.summary;
    if (!ledger.room && previous.room) ledger.room = previous.room;
    return jsonOk({ ledger });
  } catch (err) {
    return handleRouteError('ledger', err);
  }
}
