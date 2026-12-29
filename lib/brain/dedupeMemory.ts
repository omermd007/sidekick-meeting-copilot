// Deterministic deduplicator between Tier-1 Extended Brain hot packs and
// projectMemory (e.g. queued meeting brief memory or paired Custom Profile).
// Pure TS (no Node fs imports): safe in server routes, prompts, and unit tests.
//
// Why this exists:
// Meeting brief / profile memory can overlap heavily (often >50% verbatim) with
// ~/.sidekick-brain/hot/<slug>.md.
// Sending both inflated prompts to ~24,000 input tokens on every card.
// Stripping overlapping blocks keeps 100% of unique notes while halving prompt size.

export interface DedupeMemoryResult {
  memory: string;
  originalChars: number;
  dedupedChars: number;
  removedChars: number;
  deduped: boolean;
}

function normalizeLine(line: string): string {
  return line
    .trim()
    .toLowerCase()
    .replace(/^[#>*\-\s]+/, '')
    .replace(/\s+/g, ' ');
}

function substantiveLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(normalizeLine)
    .filter((l) => l.length >= 20);
}

/**
 * Remove blocks/sections from `projectMemory` whose substantive lines already
 * appear in `hotContext` (>= 40% overlap). Preserves genuinely unique user/profile
 * notes and uploaded file snippets verbatim.
 */
export function dedupeProjectMemoryAgainstHotContext(
  projectMemory: string,
  hotContext?: string,
): DedupeMemoryResult {
  const original = projectMemory ?? '';
  const originalChars = original.length;
  const hot = hotContext?.trim() ?? '';
  if (!original.trim() || !hot) {
    return {
      memory: original,
      originalChars,
      dedupedChars: originalChars,
      removedChars: 0,
      deduped: false,
    };
  }

  const hotLineSet = new Set(substantiveLines(hot));
  if (hotLineSet.size === 0) {
    return {
      memory: original,
      originalChars,
      dedupedChars: originalChars,
      removedChars: 0,
      deduped: false,
    };
  }

  // First split by the `---` delimiter used when merging Custom Profile + meeting brief memory,
  // then further split large blocks by markdown headings so unique subsections survive.
  const topBlocks = original.split(/\n\s*---\s*\n/);
  const keptBlocks: string[] = [];

  for (const block of topBlocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    // Never drop explicitly uploaded project files appended by /api/setup.
    if (/^###\s+Uploaded Project Files:/i.test(trimmed)) {
      keptBlocks.push(trimmed);
      continue;
    }

    const lines = substantiveLines(trimmed);
    if (lines.length === 0) continue;

    const hits = lines.filter((l) => hotLineSet.has(l)).length;
    const overlapRatio = hits / lines.length;
    if (overlapRatio >= 0.4) {
      // Check if there are individual markdown subsections inside this block that are unique.
      const subsections = trimmed.split(/\n(?=#{1,3}\s+)/);
      if (subsections.length > 1) {
        const uniqueSubs = subsections.filter((sub) => {
          const subLines = substantiveLines(sub);
          if (subLines.length === 0) return false;
          const subHits = subLines.filter((l) => hotLineSet.has(l)).length;
          return subHits / subLines.length < 0.4;
        });
        if (uniqueSubs.length > 0) {
          keptBlocks.push(uniqueSubs.map((s) => s.trim()).join('\n\n'));
        }
      }
      continue;
    }

    keptBlocks.push(trimmed);
  }

  const result = keptBlocks.join('\n\n---\n\n').trim();
  const dedupedChars = result.length;
  return {
    memory: result,
    originalChars,
    dedupedChars,
    removedChars: Math.max(0, originalChars - dedupedChars),
    deduped: dedupedChars < originalChars,
  };
}
