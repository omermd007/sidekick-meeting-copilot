// Pure, runtime-independent grounding & Verified Mode model helpers
// (no next/server imports, so Node unit tests can import directly).
import { clampText } from './text.ts';

/** Default model for Verified Mode live cards & grounded chat; override via VERIFIED_ADVICE_MODEL. */
export const VERIFIED_ADVICE_MODEL = process.env.VERIFIED_ADVICE_MODEL?.trim() || 'gemini-4-helium';
/** Default fast model for reactive cards when live Google Search is not needed. */
export const REACTIVE_FAST_MODEL = process.env.REACTIVE_FAST_MODEL?.trim() || 'gemini-4-helium';
/** Default Stage-2 model for proactive "shine" cards (intelligent, natural voice, single shared cache). */
export const PROACTIVE_ADVICE_MODEL = process.env.PROACTIVE_ADVICE_MODEL?.trim() || 'gemini-4-helium';
/** Fast Stage-1 classifier/scorer model (1–5 rubric, minimal thinking, ~250–350 ms). */
export const PROACTIVE_SCORER_MODEL = process.env.PROACTIVE_SCORER_MODEL?.trim() || 'gemini-3.5-flash-lite';
/** Fast model for Beat-1 quick clarifying questions while Beat 2 searches GCP docs. */
export const QUICK_CLARIFY_MODEL = process.env.QUICK_CLARIFY_MODEL?.trim() || 'gemini-3.5-flash-lite';
/** Fast, search-grounded model for the cost-gated post-turn safety net. */
export const FACTCHECK_MODEL = process.env.FACTCHECK_MODEL?.trim() || 'gemini-3.8-flash';

/**
 * Picks the bare Gemini model for Verified Mode: keeps any explicit Gemini 4
 * selection (Carbon / Neon / Argon / Hydrogen / Helium), otherwise promotes lighter
 * defaults (e.g. Flash-Lite) to VERIFIED_ADVICE_MODEL for stronger reasoning.
 */
export function resolveVerifiedGeminiModel(requestedModelId: string): string {
  const bare = requestedModelId.replace(/^google\//, '').trim();
  if (/^gemini-4-(?:carbon|neon|argon|hydrogen|helium)/.test(bare) || bare === 'gemini-helium') return bare;
  return VERIFIED_ADVICE_MODEL.replace(/^google\//, '');
}

/**
 * Picks the bare Gemini model for Stage-2 proactive cards: keeps any explicit
 * Gemini 4 choice, otherwise promotes lighter defaults to PROACTIVE_ADVICE_MODEL
 * (gemini-4-helium) so all live cards share one warm implicit cache and sub-second TTFT.
 */
export function resolveProactiveGeminiModel(requestedModelId: string): string {
  const bare = requestedModelId.replace(/^google\//, '').trim();
  if (/^gemini-4-(?:carbon|neon|argon|hydrogen|helium)/.test(bare) || bare === 'gemini-helium') return bare;
  return PROACTIVE_ADVICE_MODEL.replace(/^google\//, '');
}

/**
 * Picks the bare Gemini model for reactive cards (direct questions, manual, room cues)
 * when live Google Search is NOT needed: keeps fast selections (3.5 Flash-Lite, 3.8 Flash)
 * and explicit Gemini 4 choices (including Helium).
 */
export function resolveReactiveGeminiModel(requestedModelId: string): string {
  const bare = requestedModelId.replace(/^google\//, '').trim();
  if (/^gemini-3\.(?:1|5)-flash-lite|^gemini-3\.(?:6|8)-flash/.test(bare)) return bare;
  if (/^gemini-4-(?:carbon|neon|argon|hydrogen|helium)/.test(bare) || bare === 'gemini-helium') return bare;
  return REACTIVE_FAST_MODEL.replace(/^google\//, '');
}

const GCP_TECH_ENTITY_RE =
  /\b(?:gcp|google\s+cloud|vertex(?:\s+ai)?|agent\s+engine|agent\s+builder|discovery\s+engine|gemini(?:\s+enterprise|\s+agent|\s+[234](?:\.\d)?)?|adk|model\s+armor|cloud\s+run|cloud\s+nat|cloud\s+sql|cloud\s+storage|gcs|bigquery|bigtable|pub\/?sub|alloydb|spanner|gke|dataplex|dlp|sensitive\s+data\s+protection|artifact\s+registry|secret\s+manager|vpc(?:-?sc)?|shared\s+vpc|service\s+controls?|psc(?:-?i)?|private\s+service\s+connect|network\s+attachment|direct\s+vpc|egress|ingress|wif|workload\s+identity|cmek|kms|iam|org\s+policy|load\s+balancer|alb|ilb|terraform|jsonl|resumable\s+upload|pre-?signed\s+url|signed\s+url|oauth|oidc|mtls|hipaa|fedramp|soc\s*2)\b/i;

const SPEC_OR_DOC_SIGNAL_RE =
  /\b(?:quota|quotas|limit|limits|pricing|price|cost|sku|skus|sla|ga\b|general\s+availability|preview|deprecated|deprecation|region|regions|multi-?region|support|supports|supported|compatible|compatibility|maximum|max\b|minimum|min\b|how\s+(?:many|much|does|can|do|to|would|should)|can\s+(?:we|it|you|vertex|agent|cloud\s+run|gemini|gcs|bigquery)|does\s+(?:it|vertex|agent|cloud\s+run|gemini|gcs|bigquery|psc|vpc)|is\s+it\s+possible|difference\s+between|versus|\bvs\.?\b|rate\s+limit|token\s+limit|context\s+window|timeout|throughput|resumable|pre-?signed|signed\s+url|docs|documentation|official|sdk|api\s+(?:limit|spec|behavior)|default\s+behavior|best\s+practice|allow|require|permitted|reach|connect|route|routing|integrate|configure|authenticate|encrypt|encryption)\b/i;

const PURE_PROJECT_LOGISTICS_RE =
  /\b(?:who\s+owns|project\s+owner|appeal\s+due|deadline|walk\s+through|walkthrough|send\s+(?:me|us|the)\s+(?:diagram|doc|link|email)|share\s+(?:the\s+)?(?:diagram|folder|link|numbers|slides)|schedule|reschedule|sign-?off|loop\s+in|tomorrow|friday|thursday|monday|tuesday|wednesday|next\s+week|standup|status\s+update|did\s+(?:he|she|they|anyone|[a-z]{2,16})\s+(?:move|finish|send|approve))\b/i;

const HARD_DOC_OVERRIDE_RE =
  /\b(?:quota|quotas|rate\s+limit|token\s+limit|context\s+window|pricing|sku|sla|hipaa|fedramp|resumable\s+upload|pre-?signed\s+url|signed\s+url|official\s+docs|general\s+availability|deprecated)\b/i;

/**
 * Fast deterministic gate deciding whether a Verified Mode turn actually needs
 * live Google Search web grounding (~14 s when triggered) vs answering directly
 * from local Extended Brain memory (~1.5 s).
 *
 * In Dec 14 telemetry, 81/84 verified questions were answered purely from memory;
 * gating Search to genuine GCP technical/spec/quota queries removes ~2-12 s drag
 * on routine project/ownership/status questions while keeping docs grounding for
 * real architecture/quota/SDK questions.
 */
export function needsLiveDocsSearch(transcript: string, question?: string): boolean {
  const focus = question?.trim() || transcript.trim().slice(-600);
  if (!focus) return false;
  if (HARD_DOC_OVERRIDE_RE.test(focus)) return true;
  if (!GCP_TECH_ENTITY_RE.test(focus)) return false;
  if (PURE_PROJECT_LOGISTICS_RE.test(focus)) return false;
  return SPEC_OR_DOC_SIGNAL_RE.test(focus);
}

/**
 * Picks the lowest safe ThinkingLevel supported by a native Gemini model:
 * - Gemini 4 Helium, Flash-Lite (3.1/3.5), and 3.6 Flash support MINIMAL (~350–700 ms TTFT).
 * - Other Gemini 4 models (Hydrogen/Carbon/Neon/Argon) & 3.8 Flash support LOW (MINIMAL is 400).
 */
export function resolveNativeThinkingLevel(bareModel: string): 'MINIMAL' | 'LOW' {
  const m = bareModel.replace(/^google\//, '').trim().toLowerCase();
  if (/^gemini-4-helium|^gemini-helium|^gemini-3\.(?:1|5)-flash-lite|^gemini-3\.6-flash/.test(m)) return 'MINIMAL';
  return 'LOW';
}

/** Extract safe, human-readable source labels from grounded web chunks (https: only). */
export function extractGroundedSourceLabel(uri: unknown, title: unknown): string | null {
  if (typeof uri !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.replace(/^www\./, '');
  const cleanTitle = clampText(title, 80);
  if (cleanTitle && cleanTitle.toLowerCase() !== host.toLowerCase()) {
    return cleanTitle.includes('.') && !cleanTitle.includes(' ') ? cleanTitle : `${host} · ${cleanTitle}`;
  }
  return host || null;
}
