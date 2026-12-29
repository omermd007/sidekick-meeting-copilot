// Two-stage proactive trigger policy & anti-spam controls (pure TS, zero network).
//
// Enforces:
//   1. Fast client-side eligibility gate before calling Stage-1 scorer (channel, word count, spacing).
//   2. Strict 1–5 signal bar with >= 4 threshold.
//   3. Per-topic cooldowns (60–90 s by card type; 300 s when user marked a topic "Noise").
//   4. Stateful deduplication against the last 10 shown cards (topicKey + token similarity).
//   5. Global proactive pacing floor so cards never spam back-to-back.
import type { CardType, Channel, ConsultantCard, SuppressionReason, TriggerReason } from '../types.ts';
import { containment, jaccard, tokens, wordCount } from './text.ts';

export const CARD_TYPES: readonly CardType[] = [
  'direct_question',
  'value_pitch',
  'decision_drift',
  'architecture_risk',
] as const;

export const PROACTIVE_SCORE_THRESHOLD = 4;
export const RECENT_CARDS_LIMIT = 10;

/** Per-topic cooldowns (seconds) after a card fires on a given topic (180 s prevents duplicate storms). */
export const TOPIC_COOLDOWN_SEC: Record<CardType, number> = {
  direct_question: 60,
  value_pitch: 180,
  decision_drift: 180,
  architecture_risk: 180,
};

/** Post-fire automated pacing cooldown (seconds) across all automated triggers (manual stays exempt). */
export const POST_CARD_AUTO_COOLDOWN_SEC = 15;

/** Extended cooldown (seconds) when the user marks a card as Noise (feedback === 'down'). */
export const NOISE_PENALTY_COOLDOWN_SEC = 300;

export interface ProactivePolicy {
  /** Strict minimum 1–5 Stage-1 score required to fire Stage-2. */
  minScore: number;
  /** Minimum words in a single remote utterance to trigger a Stage-1 probe. */
  minUtteranceWords: number;
  /** Accumulated remote words across short turns that also trigger a Stage-1 probe. */
  accumulatedWordsForProbe: number;
  /** Minimum seconds between Stage-1 scorer calls. */
  minProbeIntervalSec: number;
  /** Minimum seconds between two unprompted proactive cards. */
  globalProactiveCooldownSec: number;
  /** Per-topic cooldowns in seconds by card type. */
  topicCooldownSec: Record<CardType, number>;
  /** Extended cooldown in seconds after a Noise click. */
  noiseCooldownSec: number;
  /** Token similarity threshold for topic/card dedupe. */
  similarityThreshold: number;
}

export const DEFAULT_PROACTIVE_POLICY: ProactivePolicy = {
  minScore: PROACTIVE_SCORE_THRESHOLD,
  minUtteranceWords: 12,
  accumulatedWordsForProbe: 35,
  minProbeIntervalSec: 10,
  globalProactiveCooldownSec: 20,
  topicCooldownSec: TOPIC_COOLDOWN_SEC,
  noiseCooldownSec: NOISE_PENALTY_COOLDOWN_SEC,
  similarityThreshold: 0.5,
};

/** Compact history entry passed to both Stage-1 scorer and Stage-2 card generator. */
export interface CompactRecentCard {
  cardType?: CardType;
  topicKey?: string;
  gist: string;
  script?: string;
  feedback?: 'up' | 'down';
}

export interface TopicCooldownEntry {
  topicKey: string;
  tokens: string[];
  cardType: CardType;
  at: number;
  cooldownMs: number;
}

export interface Stage1ScoreResult {
  score: number;
  cardType: CardType | 'none';
  topicKey: string;
  angle: string;
  latencyMs?: number;
}

export interface ProactiveProbeGateInput {
  channel: Channel;
  micOnly: boolean;
  text: string;
  wordsSinceLastProbe: number;
  now: number;
  lastProbeAt: number;
  lastProactiveCardAt: number;
  busy: boolean;
  probeInFlight: boolean;
}

export type ProactiveEvalResult =
  | { fire: true; cardType: CardType; score: number; topicKey: string; angle: string }
  | { fire: false; reason: SuppressionReason };

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could', 'do', 'does',
  'for', 'from', 'get', 'got', 'had', 'has', 'have', 'he', 'her', 'here', 'him', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'like', 'me', 'more', 'my', 'no', 'not',
  'now', 'of', 'on', 'one', 'or', 'our', 'out', 'really', 'right', 'said', 'say', 'she', 'should',
  'so', 'some', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those',
  'to', 'too', 'up', 'us', 'very', 'was', 'we', 'well', 'were', 'what', 'when', 'where', 'which',
  'who', 'will', 'with', 'would', 'yeah', 'yes', 'you', 'your',
]);

/** Content-bearing tokens (stopwords dropped) for sharper topic/card similarity. */
export function contentTokens(text: string): string[] {
  return tokens(text).filter((t) => t.length > 2 && !STOPWORDS.has(t));
}

/** Normalize a Stage-1 topic slug into a stable lowercase hyphenated key. */
export function normalizeTopicKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/**
 * The user's own words are normally never scored. The one exception: they name or
 * agrees to a target date for a milestone ("we're aiming for go-live mid
 * February"). Those are worth a quiet nudge to tie the date to whatever could
 * block it. Deliberately generic: a time cue AND a milestone cue, no project terms.
 */
const SELF_TIME_CUE_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|(?:in|by|mid|early|late|end of)\s+may|q[1-4]|end of (?:the )?(?:week|month|quarter|year|sprint)|next (?:week|month|quarter|sprint|year)|by (?:monday|tuesday|wednesday|thursday|friday|tomorrow)|\d{1,2}(?:st|nd|rd|th)|in (?:two|three|four|\d+) weeks)\b/i;
const SELF_MILESTONE_CUE_RE =
  /\b(?:go[- ]?live|launch(?:ing)?|cut ?over|release|roll ?out|production|prod|ship(?:ping)?|deliver(?:y|ed)?|deadline|migrat(?:e|ion)|deploy(?:ment)?|hand ?over|sign[- ]?off|target(?:ing)?|aim(?:ing)?|complete|finish(?:ed)?|done by|ready by)\b/i;
const SELF_MIN_WORDS = 6;

export function isSelfCommitmentCue(text: string): boolean {
  return wordCount(text) >= SELF_MIN_WORDS && SELF_TIME_CUE_RE.test(text) && SELF_MILESTONE_CUE_RE.test(text);
}

/** Client-side 0 ms pre-filter before calling Stage-1 /api/advice/score. */
export function shouldProbeProactive(
  input: ProactiveProbeGateInput,
  policy: ProactivePolicy = DEFAULT_PROACTIVE_POLICY,
): boolean {
  if (input.busy || input.probeInFlight) return false;
  const ownCommitment = !input.micOnly && input.channel === 'you' && isSelfCommitmentCue(input.text);
  if (!input.micOnly && input.channel !== 'them' && !ownCommitment) return false;
  if (input.lastProbeAt > 0 && input.now - input.lastProbeAt < policy.minProbeIntervalSec * 1000) return false;
  if (
    input.lastProactiveCardAt > 0 &&
    input.now - input.lastProactiveCardAt < policy.globalProactiveCooldownSec * 1000
  ) {
    return false;
  }
  if (ownCommitment) return true;
  const wc = wordCount(input.text);
  return wc >= policy.minUtteranceWords || input.wordsSinceLastProbe >= policy.accumulatedWordsForProbe;
}

function similar(a: string[], b: string[], threshold: number): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return Math.max(jaccard(a, b), containment(a, b)) >= threshold;
}

/** Check whether a candidate utterance/question semantically overlaps any active topic cooldown entry. */
export function matchesTopicCooldown(
  text: string,
  cooldowns: readonly TopicCooldownEntry[],
  now: number,
  threshold = 0.5,
): boolean {
  const candidateTokens = contentTokens(text);
  if (candidateTokens.length === 0) return false;
  for (const entry of cooldowns) {
    if (now - entry.at > entry.cooldownMs) continue;
    // Require symmetric Jaccard overlap or strong containment (>= 0.65) with at least 2 shared tokens
    // so short follow-up questions sharing only 1 domain keyword (e.g. "PII") still fire.
    const j = jaccard(candidateTokens, entry.tokens);
    const c = containment(candidateTokens, entry.tokens);
    const shared = candidateTokens.filter((t) => entry.tokens.includes(t)).length;
    if (j >= threshold || (shared >= 2 && c >= Math.max(0.65, threshold))) return true;
  }
  return false;
}

export interface ProactiveEvalInput {
  result: Stage1ScoreResult;
  now: number;
  lastProactiveCardAt: number;
  topicCooldowns: readonly TopicCooldownEntry[];
  recentCards: readonly CompactRecentCard[];
  policy?: ProactivePolicy;
}

/**
 * Pure gate applied to every Stage-1 score result:
 *   1. Score >= threshold (default 4) and cardType != 'none'
 *   2. Global proactive pacing floor
 *   3. Per-topic cooldown (60–90 s, or 300 s after Noise feedback)
 *   4. Duplicate suppression against the last 10 shown cards
 */
export function evaluateProactiveDecision(input: ProactiveEvalInput): ProactiveEvalResult {
  const policy = input.policy ?? DEFAULT_PROACTIVE_POLICY;
  const { result, now } = input;
  const score = Math.round(result.score);

  if (!Number.isFinite(score) || score < policy.minScore || result.cardType === 'none') {
    return { fire: false, reason: 'below_threshold' };
  }
  if (!CARD_TYPES.includes(result.cardType)) {
    return { fire: false, reason: 'below_threshold' };
  }

  if (
    input.lastProactiveCardAt > 0 &&
    now - input.lastProactiveCardAt < policy.globalProactiveCooldownSec * 1000
  ) {
    return { fire: false, reason: 'global_pacing' };
  }

  const topicKey = normalizeTopicKey(result.topicKey) || normalizeTopicKey(result.angle) || result.cardType;
  const candidateTokens = contentTokens(`${topicKey.replace(/-/g, ' ')} ${result.angle}`);

  // Per-topic cooldown check (exact key or semantic token overlap).
  for (const entry of input.topicCooldowns) {
    if (now - entry.at > entry.cooldownMs) continue;
    if (entry.topicKey === topicKey || similar(candidateTokens, entry.tokens, policy.similarityThreshold)) {
      return { fire: false, reason: 'topic_cooldown' };
    }
  }

  // Deduplicate against the last 10 shown cards (stricter for cards marked Noise).
  const windowCards = input.recentCards.slice(-RECENT_CARDS_LIMIT);
  for (const card of windowCards) {
    const cardKey = normalizeTopicKey(card.topicKey);
    if (cardKey && cardKey === topicKey) {
      return { fire: false, reason: 'duplicate_card' };
    }
    const cardTokens = contentTokens(`${cardKey.replace(/-/g, ' ')} ${card.gist}`);
    const threshold = card.feedback === 'down' ? Math.max(0.35, policy.similarityThreshold - 0.12) : policy.similarityThreshold + 0.05;
    if (similar(candidateTokens, cardTokens, threshold)) {
      return { fire: false, reason: 'duplicate_card' };
    }
  }

  return {
    fire: true,
    cardType: result.cardType,
    score: Math.min(5, Math.max(1, score)),
    topicKey,
    angle: result.angle.trim().slice(0, 180),
  };
}

/** Build the compact last-10 card history sent to Stage-1 and Stage-2. */
export function buildCompactRecentCards(
  cards: readonly ConsultantCard[],
  limit = RECENT_CARDS_LIMIT,
): CompactRecentCard[] {
  const slice = cards.slice(-limit);
  return slice.map((c, idx) => ({
    ...(c.cardType ? { cardType: c.cardType } : {}),
    ...(c.topicKey ? { topicKey: c.topicKey } : {}),
    gist: c.gist,
    ...(idx >= slice.length - 2 ? { script: c.script } : {}),
    ...(c.feedback ? { feedback: c.feedback } : {}),
  }));
}

/** Resolve a card's semantic type when parsed header TYPE is absent. */
export function inferCardType(reason: TriggerReason, explicit?: CardType): CardType | undefined {
  if (explicit && CARD_TYPES.includes(explicit)) return explicit;
  if (reason === 'question_detected') return 'direct_question';
  return undefined;
}
