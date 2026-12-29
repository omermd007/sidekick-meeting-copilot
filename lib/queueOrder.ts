// Today's Queue ordering: meetings that are over sink to an "Earlier today" section so the
// top of the list is always what's happening now or next.
import type { MeetingBrief } from '../types.ts';

const DEFAULT_DURATION_MS = 45 * 60_000;

function startMs(b: MeetingBrief): number | null {
  if (!b.startTime) return null;
  const t = Date.parse(b.startTime);
  return Number.isNaN(t) ? null : t;
}

/** A meeting is over once its end (or start + 45 min when unknown) has passed. */
export function isMeetingOver(b: MeetingBrief, nowMs: number): boolean {
  const start = startMs(b);
  if (start === null) return false; // ad-hoc / untimed briefs stay on top
  const parsedEnd = b.endTime ? Date.parse(b.endTime) : NaN;
  const end = Number.isNaN(parsedEnd) ? start + DEFAULT_DURATION_MS : parsedEnd;
  return nowMs > end;
}

export interface QueueSplit {
  /** In progress or still ahead, soonest first (untimed briefs last). */
  remaining: MeetingBrief[];
  /** Already finished, most recently ended first. */
  past: MeetingBrief[];
  /** The one to highlight: the first remaining meeting. */
  nextId: string | null;
}

export function splitQueue(briefs: readonly MeetingBrief[], nowMs: number): QueueSplit {
  const remaining: MeetingBrief[] = [];
  const past: MeetingBrief[] = [];
  for (const b of briefs) (isMeetingOver(b, nowMs) ? past : remaining).push(b);
  const byStart = (a: MeetingBrief, b: MeetingBrief) =>
    (startMs(a) ?? Number.POSITIVE_INFINITY) - (startMs(b) ?? Number.POSITIVE_INFINITY);
  remaining.sort(byStart);
  past.sort((a, b) => byStart(b, a));
  return { remaining, past, nextId: remaining[0]?.id ?? null };
}
