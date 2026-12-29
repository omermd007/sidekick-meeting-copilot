// In-transcript literal search helpers adapted from FrigadeHQ/yogurt (MIT License).
// Pure functions for matching, index stability as new lines stream in, and React-safe highlighting.

export interface TranscriptMatch {
  blockId: string;
  start: number;
  end: number;
}

export interface HighlightSegment {
  text: string;
  matched: boolean;
  matchIndex?: number;
}

/** Case-insensitive literal occurrences across transcript blocks. */
export function transcriptMatches(blocks: ReadonlyArray<{ id: string; text: string }>, query: string): TranscriptMatch[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const pattern = new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const matches: TranscriptMatch[] = [];
  for (const block of blocks) {
    for (const m of block.text.matchAll(pattern)) {
      if (m.index === undefined) continue;
      matches.push({ blockId: block.id, start: m.index, end: m.index + m[0].length });
    }
  }
  return matches;
}

/** Keep focus on the same occurrence when new lines arrive. */
export function keepMatchIndex(matches: readonly TranscriptMatch[], current: TranscriptMatch | null): number {
  if (!matches.length) return 0;
  if (!current) return 0;
  const idx = matches.findIndex((m) => m.blockId === current.blockId && m.start === current.start);
  return idx >= 0 ? idx : 0;
}

export function stepMatchIndex(current: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((current + delta) % count) + count) % count;
}

/** Split one block's text into plain + matched runs for safe JSX rendering (zero innerHTML). */
export function splitHighlightSegments(
  text: string,
  blockMatches: ReadonlyArray<{ start: number; end: number; globalIndex: number }>,
): HighlightSegment[] {
  if (!blockMatches.length) return [{ text, matched: false }];
  const out: HighlightSegment[] = [];
  let cursor = 0;
  for (const m of blockMatches) {
    if (m.start > cursor) {
      out.push({ text: text.slice(cursor, m.start), matched: false });
    }
    out.push({ text: text.slice(m.start, m.end), matched: true, matchIndex: m.globalIndex });
    cursor = m.end;
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor), matched: false });
  }
  return out;
}
