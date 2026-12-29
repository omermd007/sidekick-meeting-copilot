// Speaker attribution from Accessibility call-watch readings, adapted from FrigadeHQ/yogurt (MIT License).
// Conservative rule: names a remote speaker ONLY when that one person was marked speaking for > 50%
// of the transcript segment span, OR when the call clearly has just one other person.

export interface CallSample {
  /** Wall clock epoch ms when reading was captured. */
  ms: number;
  speaking: string[];
  participants: string[];
  me: string | null;
  ok?: boolean;
}

export const HOLD_MS = 2_000;
const MOST = 0.5;

const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();

export interface AttributeOpts {
  myNames?: readonly string[];
}

function isMe(name: string, s: CallSample, o: AttributeOpts): boolean {
  const n = norm(name);
  if (n === 'you') return true;
  return (s.me != null && norm(s.me) === n) || (o.myNames ?? []).some((m) => m && norm(m) === n);
}

function whoAt(s: CallSample, o: AttributeOpts): string | null {
  if (s.ok === false) return null;
  const people = [...new Map(s.participants.map((p) => [norm(p), p])).values()];
  const roster = new Set(people.map(norm));
  const speakerOutsideRoster = s.speaking.some((p) => !isMe(p, s, o) && !roster.has(norm(p)));
  // 1-on-1 call: the only other participant is unambiguously the remote speaker.
  if (people.length === 2 && !speakerOutsideRoster) {
    const mine = people.filter((p) => isMe(p, s, o));
    if (mine.length === 1) return people.find((p) => !isMe(p, s, o)) ?? null;
  }
  const others = [...new Set(s.speaking.filter((p) => !isMe(p, s, o)))];
  return others.length === 1 ? others[0]! : null;
}

/** Determine the remote speaker's real name for a segment [startMs, endMs], or null if uncertain. */
export function nameFor(span: { startMs: number; endMs: number }, samples: readonly CallSample[], o: AttributeOpts = {}): string | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a.ms - b.ms);
  const interval = (i: number) => [sorted[i]!.ms, Math.min(sorted[i + 1]?.ms ?? Infinity, sorted[i]!.ms + HOLD_MS)] as const;

  if (span.endMs <= span.startMs) {
    for (let i = sorted.length - 1; i >= 0; i--) {
      const [a, b] = interval(i);
      if (a <= span.startMs) return span.startMs < b ? whoAt(sorted[i]!, o) : null;
    }
    return null;
  }

  const time = new Map<string, number>();
  for (let i = 0; i < sorted.length; i++) {
    const [a, b] = interval(i);
    const overlap = Math.min(b, span.endMs) - Math.max(a, span.startMs);
    if (overlap <= 0) continue;
    const who = whoAt(sorted[i]!, o);
    if (who) time.set(who, (time.get(who) ?? 0) + overlap);
  }
  const best = [...time.entries()].sort((x, y) => y[1] - x[1])[0];
  return best && best[1] > MOST * (span.endMs - span.startMs) ? best[0] : null;
}
