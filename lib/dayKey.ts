// Calendar-day helpers for the "today only — new day, fresh tab" rule.
// Partitioned in the machine's local timezone by default (override via SIDEKICK_TZ, e.g.
// "America/New_York") so the server and UI always agree on YYYY-MM-DD.

/** Resolve the IANA timezone used for day partitioning: SIDEKICK_TZ, else the system timezone. */
export function getDayTimeZone(): string {
  if (typeof process !== 'undefined' && process.env?.SIDEKICK_TZ?.trim()) {
    return process.env.SIDEKICK_TZ.trim();
  }
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) return tz;
  } catch {
    /* fall through */
  }
  return 'UTC';
}

/** Returns calendar date as YYYY-MM-DD in the local timezone (or SIDEKICK_TZ). */
export function localDayKey(input: Date | number | string = Date.now(), timeZone = getDayTimeZone()): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return localDayKey(Date.now(), timeZone);
  try {
    // en-CA reliably formats dates as YYYY-MM-DD.
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (y && m && day) return `${y}-${m}-${day}`;
  } catch {
    /* fallback to local clock */
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDayKey(v: unknown): v is string {
  return typeof v === 'string' && DAY_KEY_RE.test(v);
}

/** True if a dayKey or timestamp belongs to the same local calendar day as `now`. */
export function isToday(dayKeyOrDate: string | number | Date | undefined, now: Date | number = Date.now()): boolean {
  if (dayKeyOrDate === undefined) return false;
  const today = localDayKey(now);
  if (typeof dayKeyOrDate === 'string' && DAY_KEY_RE.test(dayKeyOrDate)) {
    return dayKeyOrDate === today;
  }
  const parsed = dayKeyOrDate instanceof Date ? dayKeyOrDate : new Date(dayKeyOrDate);
  if (Number.isNaN(parsed.getTime())) return false;
  return localDayKey(parsed) === today;
}

/** Milliseconds until the next calendar-day rollover (+500 ms buffer). */
export function msUntilNextMidnight(now: Date | number = Date.now()): number {
  const start = now instanceof Date ? now.getTime() : now;
  const today = localDayKey(start);
  // Step forward in 15-min chunks (max 25h) then refine to the minute; handles DST transitions cleanly.
  let probe = start;
  for (let i = 0; i < 104; i++) {
    probe += 15 * 60_000;
    if (localDayKey(probe) !== today) {
      let lo = probe - 15 * 60_000;
      let hi = probe;
      while (hi - lo > 1_000) {
        const mid = Math.floor((lo + hi) / 2);
        if (localDayKey(mid) === today) lo = mid;
        else hi = mid;
      }
      return Math.max(1_000, hi - start + 500);
    }
  }
  return 60 * 60_000;
}

/** Human-friendly header date like "Wed, Nov 18". */
export function formatTodayLabel(now: Date | number = Date.now(), timeZone = getDayTimeZone()): string {
  const d = now instanceof Date ? now : new Date(now);
  try {
    return d.toLocaleDateString([], { timeZone, weekday: 'short', month: 'short', day: 'numeric' });
  } catch {
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }
}
