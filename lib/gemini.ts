// Server-side Gemini API helper (@google/genai) for briefing, minutes, verified advice, chat & fact-check.
import { ApiError, GoogleGenAI } from '@google/genai';
import { HttpError } from './http.ts';
export {
  extractGroundedSourceLabel,
  FACTCHECK_MODEL,
  needsLiveDocsSearch,
  PROACTIVE_ADVICE_MODEL,
  PROACTIVE_SCORER_MODEL,
  QUICK_CLARIFY_MODEL,
  REACTIVE_FAST_MODEL,
  resolveNativeThinkingLevel,
  resolveProactiveGeminiModel,
  resolveReactiveGeminiModel,
  resolveVerifiedGeminiModel,
  VERIFIED_ADVICE_MODEL,
} from './grounding.ts';

/** Model for briefings and minutes; override with GEMINI_MODEL in .env.local. */
export const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash';

export function hasGeminiApiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY || process.env.API_KEY);
}

let client: GoogleGenAI | null = null;
let clientKey: string | null = null;

export function geminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) throw new HttpError(500, 'Server is missing GEMINI_API_KEY (.env.local).');
  if (!client || clientKey !== apiKey) {
    client = new GoogleGenAI({ apiKey });
    clientKey = apiKey;
  }
  return client;
}

/** Generic, user-facing mapping; logs status only. */
export function mapGeminiError(route: string, err: unknown, modelName = GEMINI_MODEL): HttpError {
  if (err instanceof HttpError) return err;
  const status = err instanceof ApiError ? err.status : 0;
  console.error(`[${route}] Gemini error${status ? ` ${status}` : ''}: ${err instanceof Error ? err.name : typeof err}`);
  if (status === 429) {
    return new HttpError(
      429,
      'Gemini API rate limit reached (requests or tokens per minute, or the daily quota). Wait a minute and retry; your transcript is safe in this tab.',
    );
  }
  if (status === 401 || status === 403) return new HttpError(502, 'Gemini rejected the API key. Check GEMINI_API_KEY in .env.local.');
  if (status === 404) {
    return new HttpError(502, `Gemini model "${modelName}" is unavailable for this API key/project. Check model settings in .env.local.`);
  }
  if (status === 400) return new HttpError(422, 'Gemini could not process this input (unsupported or oversized content).');
  return new HttpError(502, 'Gemini returned an error. Try again.');
}
