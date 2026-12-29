// Passive "used-in-speech" adoption tracker (pure TS, zero LLM calls).
//
// Compares the user's finished mic-channel utterances (`channel === 'you'`) against
// recently displayed Consultant Cards (<= 120 s old) using stopword-filtered
// content tokens, bolded **spoken anchors**, and content bigrams.
import type { ConsultantCard, UsedInSpeechMatch, Utterance } from '../types.ts';
import { contentTokens } from './proactivePolicy.ts';
import { clampText, wordCount } from './text.ts';

export const ADOPTION_WINDOW_MS = 120_000;
const MIN_SPOKEN_WORDS = 6;
const MIN_TOKEN_CONTAINMENT = 0.35;
const MIN_SHARED_TOKENS = 4;
const MIN_SHARED_ANCHORS = 2;
const MIN_BIGRAM_OVERLAP = 0.25;

/** Extract **bold** technical anchor phrases from a card's script. */
export function extractBoldAnchors(script: string): string[][] {
  const anchors: string[][] = [];
  const re = /\*\*([^*]{2,80})\*\*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(script)) !== null) {
    const toks = contentTokens(m[1] ?? '');
    if (toks.length > 0) anchors.push(toks);
  }
  return anchors;
}

function bigrams(toks: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < toks.length; i++) {
    out.add(`${toks[i]} ${toks[i + 1]}`);
  }
  return out;
}

export interface AdoptionDetection {
  cardId: string;
  match: UsedInSpeechMatch;
}

/**
 * Checks whether the user's finished mic utterance adopts language from a recent
 * unmatched Consultant Card. Returns the strongest match or null.
 */
export function detectCardAdoption(
  utterance: Pick<Utterance, 'channel' | 'text' | 'startMs'>,
  cards: readonly ConsultantCard[],
  opts: { micOnly?: boolean; windowMs?: number } = {},
): AdoptionDetection | null {
  if (opts.micOnly) return null;
  if (utterance.channel !== 'you') return null;
  const text = utterance.text.trim();
  if (wordCount(text) < MIN_SPOKEN_WORDS) return null;

  const uTokens = contentTokens(text);
  if (uTokens.length < 3) return null;
  const uSet = new Set(uTokens);
  const uBigrams = bigrams(uTokens);
  const windowMs = opts.windowMs ?? ADOPTION_WINDOW_MS;

  let best: { card: ConsultantCard; score: number } | null = null;

  for (let i = cards.length - 1; i >= 0; i--) {
    const card = cards[i]!;
    if (card.usedInSpeech?.matched) continue;
    const deltaMs = utterance.startMs - card.createdAt;
    // Allow tiny negative clock skew (-2 s) between Deepgram word wall-clock and card Date.now().
    if (deltaMs < -2_000) continue;
    if (deltaMs > windowMs) break; // cards are chronological

    const cTokens = contentTokens(`${card.gist} ${card.script}`);
    if (cTokens.length === 0) continue;
    const cSet = new Set(cTokens);

    let shared = 0;
    for (const t of cSet) if (uSet.has(t)) shared++;
    const denom = Math.max(1, Math.min(uSet.size, cSet.size));
    const tokenContainment = shared / denom;

    const anchors = extractBoldAnchors(card.script);
    let sharedAnchors = 0;
    for (const anchorToks of anchors) {
      if (anchorToks.every((t) => uSet.has(t))) sharedAnchors++;
    }

    const cBigrams = bigrams(cTokens);
    let sharedBigrams = 0;
    for (const bg of cBigrams) if (uBigrams.has(bg)) sharedBigrams++;
    const bigramOverlap =
      cBigrams.size > 0 && uBigrams.size > 0
        ? sharedBigrams / Math.min(cBigrams.size, uBigrams.size)
        : 0;

    const matched =
      (tokenContainment >= MIN_TOKEN_CONTAINMENT && shared >= MIN_SHARED_TOKENS) ||
      sharedAnchors >= MIN_SHARED_ANCHORS ||
      (bigramOverlap >= MIN_BIGRAM_OVERLAP && shared >= 3);

    if (!matched) continue;

    const composite = Math.min(1, Math.round(Math.max(tokenContainment, bigramOverlap, sharedAnchors * 0.28) * 100) / 100);
    if (!best || composite > best.score) {
      best = { card, score: composite };
    }
  }

  if (!best) return null;
  const delaySec = Math.max(0, Math.round((utterance.startMs - best.card.createdAt) / 1000));
  return {
    cardId: best.card.id,
    match: {
      matched: true,
      matchedAt: utterance.startMs,
      delaySec,
      overlapScore: best.score,
      matchedExcerpt: clampText(text, 220),
    },
  };
}
