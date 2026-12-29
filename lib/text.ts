// Small text utilities shared by the trigger policy, echo de-duplication,
// keyterm suggestion and transcript windowing. Pure; unit-tested.

/** Whitespace-separated words (empty-safe). */
export function words(text: string): string[] {
  const t = text.trim();
  return t ? t.split(/\s+/) : [];
}

export function wordCount(text: string): number {
  return words(text).length;
}

/** Lowercased word tokens without punctuation (inner apostrophes kept: "what's"). */
export function tokens(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? []
  );
}

/** Share of `a`'s distinct tokens that also occur in `b` (0–1). */
export function containment(a: string[], b: string[]): number {
  const setA = new Set(a);
  if (setA.size === 0) return 0;
  const setB = new Set(b);
  let hit = 0;
  for (const t of setA) if (setB.has(t)) hit++;
  return hit / setA.size;
}

/** Jaccard similarity of distinct tokens (0–1). */
export function jaccard(a: string[], b: string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  return inter / (setA.size + setB.size - inter);
}

/**
 * Split into sentences on terminal punctuation followed by whitespace and a
 * likely sentence start. Keeps decimals ("Gemini 2.5") intact.
 */
export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?…])\s+(?=["'“‘(\[]?[\p{Lu}\p{N}])/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Truncate to `max` words, appending an ellipsis when cut. */
export function truncateWords(text: string, max: number): string {
  const w = words(text);
  if (w.length <= max) return w.join(' ');
  return `${w.slice(0, max).join(' ').replace(/[,;:.!?-]+$/, '')}…`;
}

/**
 * Like clampText, but keeps paragraph breaks (blank lines) so multi-paragraph
 * card scripts stay readable in saved telemetry. Spaces inside a paragraph are
 * collapsed; any run of blank lines becomes exactly one.
 */
export function clampParagraphs(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const t = value
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
  return t.length > maxChars ? `${t.slice(0, maxChars - 1)}…` : t;
}

/** Collapse whitespace and cap length (for untrusted strings headed into prompts/UI). */
export function clampText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const t = value.replace(/\s+/g, ' ').trim();
  return t.length > maxChars ? `${t.slice(0, maxChars - 1)}…` : t;
}
