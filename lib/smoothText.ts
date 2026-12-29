// Smooth text reveal for streamed LLM output, adapted from FrigadeHQ/yogurt (MIT License).
// Bursty SSE chunks drain smoothly over ≤ 250 ms at ≤ 5 ms/char, so fast models never lag
// while teleprompter scripts glide smoothly instead of jumping chunk-by-chunk.

export const DRAIN_MS = 100;
export const MAX_CHAR_MS = 5;

function commonPrefixLen(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** Never split a UTF-16 surrogate pair (e.g. emoji). */
function wholeBoundary(text: string, at: number): number {
  if (at <= 0 || at >= text.length) return at;
  const c = text.charCodeAt(at - 1);
  return c >= 0xd800 && c <= 0xdbff ? at + 1 : at;
}

/** Prefix of `shown` still matching `text`. */
export function stillShown(shown: string, text: string): string {
  return text.startsWith(shown) ? shown : text.slice(0, wholeBoundary(text, commonPrefixLen(shown, text)));
}

export class TextSmoother {
  shown: string;
  private target: string;
  private since = 0;

  constructor(text: string, live: boolean, now = 0) {
    this.target = text;
    this.shown = live ? '' : text;
    this.since = now;
  }

  get settled(): boolean {
    return this.shown === this.target;
  }

  update(text: string, live: boolean, now: number, reduced = false): void {
    const wasSettled = this.settled;
    this.target = text;
    if (!live || reduced) {
      this.shown = text;
      return;
    }
    this.shown = stillShown(this.shown, text);
    if (wasSettled) this.since = now;
  }

  tick(now: number): void {
    const left = this.target.length - this.shown.length;
    if (left <= 0) {
      this.since = now;
      return;
    }
    const perChar = Math.min(MAX_CHAR_MS, DRAIN_MS / left);
    const add = Math.min(left, Math.floor((now - this.since) / perChar));
    if (add <= 0) return;
    this.shown = this.target.slice(0, wholeBoundary(this.target, this.shown.length + add));
    this.since = this.settled ? now : this.since + add * perChar;
  }
}
