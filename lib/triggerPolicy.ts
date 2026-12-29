// Trigger policy: when should Sidekick draft a card? Pure functions only; the
// live trigger engine (lib/live/triggerEngine.ts) wires them to STT events.
import type { TriggerReason, Utterance } from '../types.ts';
import { isDirectlyAddressed } from './identity.ts';
import { containment, jaccard, splitSentences, tokens, wordCount } from './text.ts';

export const PRIORITY: Record<TriggerReason, number> = {
  timer: 0,
  proactive: 1,
  room_signal: 2,
  question_detected: 3,
  manual: 4,
};

export interface TriggerPolicy {
  /** Timer cadence, measured from the last card of ANY kind. */
  timerEverySec: number;
  /** …and only if the conversation moved. */
  timerMinNewWords: number;
  /** Same question echoed or re-phrased within this window fires once. */
  questionDedupeSec: number;
  /** A question queued behind another card is dropped once older than this. */
  pendingQuestionMaxAgeSec: number;
  /** A room cue queued behind another card stays useful for longer than a question. */
  pendingSignalMaxAgeSec: number;
  /** Below this STT confidence a card is flagged "heard unclearly". */
  lowConfidence: number;
}

export const DEFAULT_POLICY: TriggerPolicy = {
  timerEverySec: 120,
  timerMinNewWords: 40,
  questionDedupeSec: 8,
  pendingQuestionMaxAgeSec: 15,
  pendingSignalMaxAgeSec: 45,
  lowConfidence: 0.75,
};

// ─── Question detection ───────────────────────────────────────────────────────

// Discourse markers and a leading vocative ("Alex, how would you…") are skipped
// before checking word order.
const LEADING_FILLER =
  /^(?:(?:so|and|but|okay|ok|alright|all right|right|well|um+|uh+|hmm+|now|also|then|yeah|yes|hey|look|listen|actually|basically|anyway|anyways|quick question|one more thing)\b[,.:]?\s*)+/i;
const VOCATIVE = /^[\p{L}][\p{L}'-]*,\s+/u;

const WH =
  /^(?:what|how|why|when|where|who|which)(?:\s+(?:is|are|was|were|do|does|did|can|could|would|should|will|have|has|about)\b|'s\b|'re\b)/i;
const AUX =
  /^(?:(?:can|could|would|should|do|does|did|is|are|was|were|will|have|has|shall|may|might|must)(?:n't)?|can't|won't)\s+(?:you|we|they|it|this|that|there|i|he|she|someone|anyone|anybody|everyone|these|those|the|our|your|my|any|all)\b/i;
const ASK =
  /^(?:tell me|tell us|walk me through|walk us through|help me understand|help us understand|explain|thoughts on|any thoughts|i'm curious|i am curious|curious|i wonder|i was wondering|do you know|any (?:ideas|suggestions|recommendations|questions))\b/i;
// Auxiliary + proper noun: "Is Gemini 2.5 cheaper…", "Will Priya send the SOW…" (case-sensitive 2nd word).
const AUX_PROPER = /^(?:[Ii]s|[Aa]re|[Dd]oes|[Dd]id|[Cc]an|[Cc]ould|[Ww]ill|[Ww]ould|[Ss]hould|[Ww]as|[Ww]ere|[Hh]as|[Hh]ave)\s+[A-Z]/;
// Imperatives that look like questions: "Do that and we're done."
const IMPERATIVE_DO = /^do\s+(?:this|that)\b/i;

function normalizeApostrophes(s: string): string {
  return s.replace(/[’‘]/g, "'");
}

/** Strip discourse markers / a vocative from the start of a sentence. */
export function stripLead(sentence: string): string {
  let s = normalizeApostrophes(sentence).trim().replace(/^["'“(\[]+/, '');
  s = s.replace(LEADING_FILLER, '');
  s = s.replace(VOCATIVE, '');
  s = s.replace(LEADING_FILLER, '');
  return s;
}

const endsWithQuestionMark = (s: string) => /\?["'”)\]]*$/.test(s.trim());

/** Explicit direct handoff to the user by first name ("So Alex?", "Alex?") always bypasses length/addressee filters. */
const addressedToUser = (text: string, userFirstName?: string) => isDirectlyAddressed(text, userFirstName);

/** Standalone trailing confirmation tags ("Right?", "Yeah?", "Okay?") are rhetorical, not real questions. */
const CONFIRMATION_TAG =
  /^(?:right|yeah|yep|yes|okay|ok|alright|all right|huh|correct|true|fair|fair enough|sure|got it|you know|you know what i mean)\?["'”)\]]*$/i;

/** Social, screen-share, and rhetorical filler questions that never need a teleprompter card (P3). */
const FILLER_QUESTION_RE =
  /^(?:(?:sorry|pardon|excuse\s+me|what|huh|really|seriously|remember\s+that|you\s+remember|who\s+do\s+we\s+ask|oh,?\s+the\s+new\s+way)\??|(?:can|could|do)\s+(?:you|everyone|everybody|y'all)\s+(?:see\s+my\s+screen|hear\s+me|hear\s+us|see\s+that|see\s+this|wanna\s+take\s+a\s+look|want\s+to\s+take\s+a\s+look).*|(?:am\s+i|are\s+you)\s+(?:on\s+mute|muted|still\s+there).*|is\s+my\s+screen\s+(?:sharing|visible).*)$/i;

/** Mid-sentence ASR fragments ending on a dangling article/preposition/auxiliary ("Will you talk to a", "is that still"). */
const DANGLING_END_RE =
  /\b(?:a|an|the|to|of|for|in|on|at|with|from|by|about|still|just|and|or|but|if|whether|is|are|was|were|be|been|have|has|had|will|would|could|should)\s*$/i;

const NON_NAME_VOCATIVES = new Set([
  'so', 'and', 'but', 'okay', 'ok', 'alright', 'right', 'well', 'now', 'also', 'then',
  'yeah', 'yes', 'no', 'hey', 'hi', 'hello', 'look', 'listen', 'actually', 'basically',
  'anyway', 'anyways', 'wait', 'sorry', 'please', 'thanks', 'thank', 'sure', 'great',
  'good', 'guys', 'team', 'everyone', 'everybody', 'folks', 'all',
  'first', 'second', 'third', 'next', 'last', 'finally', 'quick', 'one', 'two', 'maybe',
  'probably', 'honestly', 'frankly', 'obviously', 'clearly', 'essentially', 'specifically',
  'typically', 'generally', 'currently', 'today', 'tomorrow', 'yesterday', 'meanwhile',
  'however', 'otherwise', 'instead', 'alternatively', 'additionally', 'furthermore',
]);

export function isConfirmationTag(sentence: string): boolean {
  return CONFIRMATION_TAG.test(normalizeApostrophes(sentence).trim().replace(/^["'“(\[]+/, ''));
}

/** True for trivial screen-share, social, or rhetorical filler questions ("Sorry?", "Do you wanna take a look...?"). */
export function isFillerQuestion(sentence: string, userFirstName?: string): boolean {
  const cleaned = normalizeApostrophes(sentence).trim().replace(/^["'“(\[]+|["'”)\]]+$/g, '');
  if (!cleaned || addressedToUser(cleaned, userFirstName)) return false;
  const noLead = cleaned.replace(LEADING_FILLER, '').trim();
  return FILLER_QUESTION_RE.test(cleaned) || FILLER_QUESTION_RE.test(noLead);
}

/** True for cut-off ASR fragments that do not form a completed clause ("Will you talk to a", "is that still"). */
export function isIncompleteFragment(sentence: string, userFirstName?: string): boolean {
  const cleaned = normalizeApostrophes(sentence).trim().replace(/^["'“(\[]+|["'”)\]]+$/g, '');
  if (!cleaned || addressedToUser(cleaned, userFirstName)) return false;
  const hasQMark = cleaned.endsWith('?');
  const body = cleaned.replace(/[?.!]+$/, '').trim();
  if (!hasQMark && DANGLING_END_RE.test(body)) return true;
  // Very short fragments (< 3 words) without the user's name are almost always ASR cutoffs or filler ("Wait?", "Oh?").
  if (wordCount(body) < 3) return true;
  return false;
}

/**
 * Lightweight addressee check: suppresses questions explicitly directed at another named
 * participant ("Alex, did you check...?" / "What do you think, Sam?") when the user
 * is not named.
 */
export function isAddressedToOther(sentence: string, userFirstName?: string): boolean {
  const cleaned = normalizeApostrophes(sentence).trim().replace(/^["'“(\[]+/, '');
  if (!cleaned || addressedToUser(cleaned, userFirstName)) return false;
  const afterLead = cleaned.replace(LEADING_FILLER, '').trim();
  // Leading vocative: "Raj, can you..." or "Hey Joon, did you..."
  const leadName = /^([A-Z][a-z]{1,18}),\s+/.exec(afterLead);
  if (leadName?.[1] && !NON_NAME_VOCATIVES.has(leadName[1].toLowerCase())) {
    return true;
  }
  // Trailing vocative: "What do you think, Sam?"
  const trailName = /,\s+([A-Z][a-z]{1,18})\?["'”)\]]*$/.exec(afterLead);
  if (trailName?.[1] && !NON_NAME_VOCATIVES.has(trailName[1].toLowerCase())) {
    return true;
  }
  return false;
}

function isSubstantiveQuestion(sentence: string, userFirstName?: string): boolean {
  if (isConfirmationTag(sentence)) return false;
  if (isFillerQuestion(sentence, userFirstName)) return false;
  if (isIncompleteFragment(sentence, userFirstName)) return false;
  if (isAddressedToOther(sentence, userFirstName)) return false;
  return true;
}

/** Interrogative word order at the start of a sentence (no "?" needed). */
export function hasInterrogativeStart(sentence: string): boolean {
  const core = stripLead(sentence);
  if (IMPERATIVE_DO.test(core)) return false;
  return WH.test(core) || AUX.test(core) || AUX_PROPER.test(core) || ASK.test(core);
}

/**
 * A turn is a question when its last sentence ends with "?" (excluding trailing
 * rhetorical confirmation tags, trivial fillers, mid-sentence fragments, and questions
 * addressed to another named peer) or starts with interrogative word order, or when a
 * real question is followed only by short tags. Pass the user's first name so a direct
 * handoff ("So Alex?") always counts; without it that shortcut is skipped.
 */
export function isQuestion(text: string, userFirstName?: string): boolean {
  const sentences = splitSentences(normalizeApostrophes(text));
  if (sentences.length === 0) return false;
  const last = sentences[sentences.length - 1];
  if (endsWithQuestionMark(last) && isSubstantiveQuestion(last, userFirstName)) return true;
  // Walk back over at most two short trailing tags (including confirmation tags like "Right?").
  for (let i = sentences.length - 2, tags = 1; i >= 0 && tags <= 2; i--, tags++) {
    if (wordCount(sentences[i + 1]) > 12) break;
    if (endsWithQuestionMark(sentences[i]) && isSubstantiveQuestion(sentences[i], userFirstName)) return true;
  }
  return isSubstantiveQuestion(last, userFirstName) && hasInterrogativeStart(last);
}

/** The question sentence(s) to quote back ("QUESTION JUST ASKED"). */
export function extractQuestion(text: string, userFirstName?: string): string {
  const sentences = splitSentences(normalizeApostrophes(text));
  for (let i = sentences.length - 1; i >= Math.max(0, sentences.length - 3); i--) {
    if (!isSubstantiveQuestion(sentences[i], userFirstName)) continue;
    if (endsWithQuestionMark(sentences[i]) || hasInterrogativeStart(sentences[i])) return sentences[i];
  }
  return sentences[sentences.length - 1] ?? text.trim();
}

/** Questions fire only from the meeting (Them) channel; mic-only mode has no split. */
export function canTriggerQuestion(u: Pick<Utterance, 'channel'>, micOnly: boolean): boolean {
  return micOnly || u.channel === 'them';
}

// ─── De-duplication ───────────────────────────────────────────────────────────

export interface RecentQuestion {
  tokens: string[];
  at: number;
}

export function isDuplicateQuestion(
  text: string,
  recent: readonly RecentQuestion[],
  now: number,
  policy: TriggerPolicy = DEFAULT_POLICY,
): boolean {
  const t = tokens(text);
  if (t.length === 0) return true;
  return recent.some(
    (q) =>
      now - q.at <= policy.questionDedupeSec * 1000 &&
      Math.max(jaccard(t, q.tokens), containment(t, q.tokens)) >= 0.5,
  );
}

// ─── Timer gating ─────────────────────────────────────────────────────────────

export interface TimerGateInput {
  now: number;
  /** Last card of any kind (or session start). */
  lastCardAt: number;
  /** Words committed since the last card. */
  wordsSinceLastCard: number;
  /** A draft is in flight. */
  busy: boolean;
}

export function shouldFireTimer(i: TimerGateInput, policy: TriggerPolicy = DEFAULT_POLICY): boolean {
  return (
    !i.busy &&
    i.now - i.lastCardAt >= policy.timerEverySec * 1000 &&
    i.wordsSinceLastCard >= policy.timerMinNewWords
  );
}

// ─── Arbitration while a draft is in flight ───────────────────────────────────

export type TriggerDecision = 'start' | 'preempt' | 'queue' | 'skip';

/**
 * - Nothing in flight → start.
 * - Anything higher than a timer or proactive draft while one drafts → abort and preempt.
 * - Question / room cue while a question, room or manual card drafts → queue (latest only).
 *   A framing card is never cut off mid-stream by a question; the question runs next.
 * - Anything else (timer/proactive while busy, manual while a question drafts) → skip.
 */
export function decideOnTrigger(incoming: TriggerReason, inFlight: TriggerReason | null): TriggerDecision {
  if (!inFlight) return 'start';
  if ((inFlight === 'timer' || inFlight === 'proactive') && PRIORITY[incoming] > PRIORITY[inFlight]) return 'preempt';
  if (incoming === 'question_detected' || incoming === 'room_signal') return 'queue';
  return 'skip';
}

export function isPendingFresh(queuedAt: number, now: number, policy: TriggerPolicy = DEFAULT_POLICY, reason: TriggerReason = 'question_detected'): boolean {
  const maxAge = reason === 'room_signal' ? policy.pendingSignalMaxAgeSec : policy.pendingQuestionMaxAgeSec;
  return now - queuedAt <= maxAge * 1000;
}
