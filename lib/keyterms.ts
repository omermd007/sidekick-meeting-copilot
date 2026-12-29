// Deepgram keyterm prompting helpers: suggest names/terms from project memory,
// merge with the user's list and briefing terms, dedupe and cap.
// Deepgram's limit is 500 tokens per request; 50 short terms stays well under.

export const MAX_KEYTERMS = 50;
const MAX_TERM_CHARS = 40;

const STOP = new Set([
  'I', 'A', 'OK', 'AM', 'PM', 'TBD', 'TODO', 'NOTE', 'FYI', 'ETA', 'EOD', 'ASAP', 'THE', 'AND', 'FOR',
  'WITH', 'NOT', 'ALL', 'IT', 'IS', 'OR', 'TO', 'OF', 'IN', 'ON', 'AT', 'BY', 'AN', 'AS', 'BE', 'WE', 'NO',
  'YES', 'README', 'MD', 'URL', 'ID', 'IDS', 'VS', 'ETC', 'EG', 'IE', 'Q', 'N', 'NA',
]);
const COMMON_CAPS = new Set([
  'The', 'This', 'That', 'These', 'Those', 'There', 'Their', 'They', 'What', 'When', 'Where', 'Which', 'While',
  'With', 'Will', 'Would', 'Should', 'Could', 'Phase', 'Project', 'Memory', 'Monday', 'Tuesday', 'Wednesday',
  'Thursday', 'Friday', 'Saturday', 'Sunday', 'January', 'February', 'March', 'April', 'June', 'July',
  'August', 'September', 'October', 'November', 'December', 'Team', 'Customer', 'Client', 'Key', 'Known',
]);

function bump(map: Map<string, number>, term: string, weight = 1) {
  map.set(term, (map.get(term) ?? 0) + weight);
}

/** Acronyms, CamelCase names and capitalized mid-sentence names, most frequent first. */
export function suggestKeyterms(text: string, limit = 30): string[] {
  const strong = new Map<string, number>();
  const weak = new Map<string, number>();

  for (const m of text.matchAll(/\b[A-Z][A-Z0-9&]{1,7}s?\b/g)) {
    const t = m[0].replace(/s$/, '');
    if (STOP.has(t) || /^Q[1-4]$/.test(t) || /^FY\d+$/.test(t) || /^\d/.test(t)) continue;
    bump(strong, t);
  }
  for (const m of text.matchAll(/\b[A-Z][a-z]+(?:[A-Z][a-z0-9]*)+\b/g)) bump(strong, m[0], 2);
  for (const m of text.matchAll(/(?<=[a-z,;]\s)[A-Z][a-z]{3,}\b/g)) {
    if (!COMMON_CAPS.has(m[0])) bump(weak, m[0]);
  }

  const rank = (map: Map<string, number>) =>
    [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  return mergeKeyterms(rank(strong), rank(weak)).slice(0, limit);
}

/** Split free-form input ("GraphQL, Kubernetes\nJordan") into terms. */
export function parseKeytermInput(input: string): string[] {
  return input
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Trim, drop oversize, dedupe case-insensitively (first wins), cap at 50. */
export function mergeKeyterms(...lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list ?? []) {
      if (typeof raw !== 'string') continue;
      const t = raw.replace(/\s+/g, ' ').trim();
      if (!t || t.length > MAX_TERM_CHARS) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
      if (out.length >= MAX_KEYTERMS) return out;
    }
  }
  return out;
}
