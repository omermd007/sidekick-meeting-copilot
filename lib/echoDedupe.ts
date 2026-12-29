// Echo de-duplication for the speakers case: your mic re-hears the meeting,
// so Deepgram transcribes the same words on channel 0 ("You") and channel 1
// ("Them"). A You segment is an echo when ≥ 50% of its tokens appear in Them
// speech within ±3 s. Echo segments stay stored but are hidden from the UI
// and from prompts.
import type { TranscriptSegment } from '../types.ts';
import { containment, tokens } from './text.ts';

export interface EchoOptions {
  windowMs: number;
  minSimilarity: number;
  /** Very short You lines ("yeah") are never treated as echoes. */
  minTokens: number;
}

export const DEFAULT_ECHO: EchoOptions = { windowMs: 3000, minSimilarity: 0.5, minTokens: 3 };

export function isEcho(
  you: TranscriptSegment,
  others: readonly TranscriptSegment[],
  opts: EchoOptions = DEFAULT_ECHO,
): boolean {
  if (you.channel !== 'you') return false;
  const youTokens = tokens(you.text);
  if (youTokens.length < opts.minTokens) return false;
  const themTokens: string[] = [];
  for (const o of others) {
    if (o.channel !== 'them') continue;
    if (o.startMs <= you.endMs + opts.windowMs && o.endMs >= you.startMs - opts.windowMs) {
      themTokens.push(...tokens(o.text));
    }
  }
  if (themTokens.length === 0) return false;
  return containment(youTokens, themTokens) >= opts.minSimilarity;
}

/**
 * Re-evaluates the recent window (Them lines can arrive after the matching
 * You line) and returns ids whose echo flag must change.
 */
export function echoChanges(
  recent: readonly TranscriptSegment[],
  opts: EchoOptions = DEFAULT_ECHO,
): { id: string; echo: boolean }[] {
  const changes: { id: string; echo: boolean }[] = [];
  for (const s of recent) {
    if (s.channel !== 'you') continue;
    const echo = isEcho(s, recent, opts);
    if (echo !== Boolean(s.echo)) changes.push({ id: s.id, echo });
  }
  return changes;
}
