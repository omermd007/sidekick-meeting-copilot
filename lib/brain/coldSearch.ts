// Tier-2 Cold Memory Retriever: sub-10ms local read-only SQLite FTS5 search (server only).
//
// Security & Isolation Guarantees:
// - Uses built-in `node:sqlite` DatabaseSync opened strictly in `{ readOnly: true }` mode.
// - Reopens transparently if `sidekick-brain.sqlite` is atomically swapped on disk (inode/mtime check).
// - Strict account isolation resolved server-side from local `brain-manifest.json`
//   (`account_query_scopes`); never accepts an account filter list from client requests.
// - Parameterized SQL queries ONLY (`?` placeholders); FTS5 query tokens are allow-list sanitized
//   and double-quoted before joining with OR to prevent FTS5 operator injection.
// - Zero network calls; gracefully returns empty hits if the local brain folder is missing.
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { loadLocalBrainManifest, type BrainManifest } from './manifest.ts';
import { resolveHotPackSlug } from './hotPack.ts';
import { getBrainDir, getBrainSqlitePath, sanitizeBrainSlug } from './paths.ts';

export const COLD_DEFAULT_MAX_CHUNKS = 5;
export const COLD_DEFAULT_MAX_CHARS = 1_800;
const MAX_TRANSCRIPT_SCAN_CHARS = 3_000;

export interface ColdChunkHit {
  chunkId: string;
  account: string;
  tier: string;
  sourceType: string;
  title: string;
  docPath: string;
  content: string;
  score: number;
}

export interface ColdSearchResult {
  chunks: ColdChunkHit[];
  /** Compact formatted snippet ready for dynamic user-prompt injection (<= maxChars). */
  promptText: string;
  latencyMs: number;
  scopeAccounts: string[];
  queryTerms: string[];
  dbAvailable: boolean;
}

export interface ColdSearchInput {
  /** Validated project slug or display name (resolved strictly server-side). */
  projectSlug?: unknown;
  projectName?: unknown;
  hotContextFile?: unknown;
  /** Rolling transcript tail (last <= 3,000 chars used). */
  transcript?: string;
  /** Optional Coach question / focus prompt (weighted highest when extracting terms). */
  focus?: string;
  maxChunks?: number;
  maxChars?: number;
  brainDir?: string;
}

interface CachedHandle {
  db: DatabaseSync;
  ino: number;
  mtimeMs: number;
  size: number;
}

const handles = new Map<string, CachedHandle>();

/** Close all cached read-only SQLite handles (useful in tests / shutdown). */
export function closeColdBrainHandles(): void {
  for (const entry of handles.values()) {
    try {
      entry.db.close();
    } catch {
      /* ignore */
    }
  }
  handles.clear();
}

function getReadOnlyDb(dbPath: string): DatabaseSync | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(dbPath);
    if (!st.isFile() || st.size === 0) return null;
  } catch {
    const existing = handles.get(dbPath);
    if (existing) {
      try {
        existing.db.close();
      } catch {
        /* ignore */
      }
      handles.delete(dbPath);
    }
    return null;
  }

  const cached = handles.get(dbPath);
  if (cached && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.db;
  }

  if (cached) {
    try {
      cached.db.close();
    } catch {
      /* ignore */
    }
    handles.delete(dbPath);
  }

  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    handles.set(dbPath, { db, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size });
    return db;
  } catch {
    return null;
  }
}

/**
 * Resolve the strict list of allowed `chunks.account` values for a call.
 * Priority:
 *   1. `manifest.account_query_scopes[slug]` (authoritative isolation map)
 *   2. If `account_query_scopes` lacks `slug` but `slug` exists in `account_counts`,
 *      restrict strictly to `[slug, 'gcp-playbook']` (never another client account).
 *   3. Unknown / generic call -> `['gcp-playbook']` only (zero client leakage).
 */
export function resolveAllowedAccounts(
  slug: string | undefined,
  manifest: BrainManifest | null,
): string[] {
  if (slug && manifest?.account_query_scopes[slug]?.length) {
    return [...manifest.account_query_scopes[slug]!];
  }
  if (slug) {
    if (manifest && Object.keys(manifest.account_counts).length > 0) {
      if (slug in manifest.account_counts) {
        return Array.from(new Set([slug, 'gcp-playbook']));
      }
      if (slug === 'pso-internal') {
        return ['gcp-playbook', 'general'];
      }
      return ['gcp-playbook'];
    }
    // No manifest present (e.g. direct unit test DB): strictly isolate to [slug, 'gcp-playbook'].
    return Array.from(new Set([slug, 'gcp-playbook']));
  }
  return ['gcp-playbook'];
}

const STOPWORDS = new Set([
  'about', 'above', 'actually', 'after', 'again', 'against', 'all', 'also', 'always', 'and',
  'another', 'any', 'are', 'around', 'basically', 'because', 'been', 'before', 'being', 'between',
  'both', 'but', 'call', 'can', 'come', 'could', 'course', 'day', 'did', 'different', 'does',
  'doing', 'done', 'down', 'each', 'even', 'every', 'fine', 'first', 'for', 'from', 'get', 'getting',
  'give', 'going', 'good', 'got', 'great', 'guys', 'had', 'has', 'have', 'having', 'here', 'hey',
  'him', 'his', 'how', 'into', 'its', 'just', 'keep', 'kind', 'know', 'last', 'let', 'lets', 'like',
  'little', 'look', 'lot', 'make', 'making', 'many', 'may', 'maybe', 'mean', 'meeting', 'might',
  'more', 'most', 'much', 'must', 'need', 'needs', 'new', 'next', 'nice', 'not', 'now', 'off',
  'okay', 'one', 'only', 'other', 'our', 'out', 'over', 'part', 'people', 'point', 'pretty',
  'probably', 'put', 'question', 'quick', 'really', 'right', 'said', 'same', 'say', 'saying', 'see',
  'seem', 'she', 'should', 'side', 'since', 'some', 'someone', 'something', 'sort', 'speaker',
  'start', 'still', 'stuff', 'sure', 'take', 'talk', 'talking', 'team', 'tell', 'than', 'thank',
  'thanks', 'that', 'thats', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'thing',
  'things', 'think', 'thinking', 'this', 'those', 'though', 'through', 'time', 'today', 'together',
  'too', 'try', 'two', 'under', 'update', 'use', 'used', 'using', 'very', 'want', 'was', 'way',
  'week', 'well', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'will', 'with',
  'within', 'without', 'work', 'working', 'would', 'yeah', 'yes', 'yesterday', 'yet', 'you', 'your',
  'youre',
]);

const FTS_RESERVED = new Set(['and', 'or', 'not', 'near']);

interface ScoredToken {
  term: string;
  weight: number;
}

function tokenizeIntoMap(
  text: string,
  baseBoost: number,
  scores: Map<string, number>,
): void {
  // Strip transcript timestamps and speaker prefixes like "[00:12] Speaker 2:"
  const cleaned = text
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, ' ')
    .replace(/\b(?:Speaker\s+\d+|You)\s*:/gi, ' ');

  const matches = cleaned.match(/[A-Za-z0-9][A-Za-z0-9_-]{1,39}/g);
  if (!matches) return;

  for (const raw of matches) {
    const lower = raw.toLowerCase().replace(/^[-_]+|[-_]+$/g, '');
    if (lower.length < 2) continue;
    if (/^\d+$/.test(lower)) continue; // skip standalone numbers
    if (STOPWORDS.has(lower) || FTS_RESERVED.has(lower)) continue;
    // Allow 2-letter tokens only if uppercase acronym in source (e.g. BQ, RA, AI, UI, HA, DR)
    const isAcronym = /^[A-Z0-9]{2,8}$/.test(raw) && /[A-Z]/.test(raw);
    if (lower.length === 2 && !isAcronym) continue;

    let w = baseBoost;
    if (isAcronym) w += 3.5;
    else if (/[A-Z]/.test(raw.slice(1)) || /[-_]/.test(raw) || /\d/.test(raw)) w += 3.0; // CamelCase, PSC-I, Gemini4
    else if (raw[0] === raw[0]!.toUpperCase() && raw[0] !== raw[0]!.toLowerCase()) w += 1.5; // Proper noun
    if (lower.length >= 6) w += 1.0;

    scores.set(lower, (scores.get(lower) ?? 0) + w);
  }
}

/** Extract high-signal, FTS5-safe search terms from focus + rolling 3,000-char transcript. */
export function extractSearchTerms(transcript?: string, focus?: string, maxTerms = 10): string[] {
  const scores = new Map<string, number>();
  const trimmedFocus = focus?.trim().slice(0, 1_000) ?? '';
  if (trimmedFocus) {
    tokenizeIntoMap(trimmedFocus, 4.5, scores);
  }

  const trimmedTx = transcript?.trim() ?? '';
  if (trimmedTx) {
    const windowText = trimmedTx.length > MAX_TRANSCRIPT_SCAN_CHARS
      ? trimmedTx.slice(-MAX_TRANSCRIPT_SCAN_CHARS)
      : trimmedTx;
    tokenizeIntoMap(windowText, 1.0, scores);
    // Boost the most recent ~800 chars (active conversational turn).
    const recentTail = windowText.length > 800 ? windowText.slice(-800) : windowText;
    tokenizeIntoMap(recentTail, 2.0, scores);
  }

  const ranked: ScoredToken[] = Array.from(scores.entries())
    .map(([term, weight]) => ({ term, weight }))
    .sort((a, b) => b.weight - a.weight || b.term.length - a.term.length);

  return ranked
    .map((r) => r.term.replace(/[^a-z0-9_-]/g, ''))
    .filter((t) => t.length >= 2 && !FTS_RESERVED.has(t))
    .slice(0, maxTerms);
}

/** Build a strictly quoted FTS5 OR expression from already-sanitized terms. */
export function buildSafeFtsQuery(terms: readonly string[]): string {
  const safe = terms
    .map((t) => t.toLowerCase().replace(/[^a-z0-9_-]/g, ''))
    .filter((t) => t.length >= 2 && !FTS_RESERVED.has(t));
  if (safe.length === 0) return '';
  return safe.map((t) => `"${t}"`).join(' OR ');
}

function formatColdChunks(chunks: readonly ColdChunkHit[], maxChars: number): { kept: ColdChunkHit[]; text: string } {
  if (chunks.length === 0 || maxChars <= 0) return { kept: [], text: '' };
  const kept: ColdChunkHit[] = [];
  const blocks: string[] = [];
  let used = 0;

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    const remaining = maxChars - used - (blocks.length > 0 ? 2 : 0);
    if (remaining < 100) break;

    const header = `[${c.title} | ${c.sourceType}]\n`;
    const remainingChunks = Math.max(1, chunks.length - i);
    const fairShare = Math.max(220, Math.floor(remaining / remainingChunks));
    const maxBody = Math.min(remaining - header.length, Math.max(160, fairShare - header.length));
    if (maxBody < 40) break;

    const cleanBody = c.content.replace(/\s+/g, ' ').trim();
    const snippet = cleanBody.length > maxBody ? `${cleanBody.slice(0, maxBody - 1).trimEnd()}…` : cleanBody;
    const block = `${header}${snippet}`;
    if (used + (blocks.length > 0 ? 2 : 0) + block.length > maxChars) break;

    blocks.push(block);
    kept.push(c);
    used += (blocks.length > 1 ? 2 : 0) + block.length;
  }

  return { kept, text: blocks.join('\n\n') };
}

/**
 * Query local `~/.sidekick-brain/sidekick-brain.sqlite` FTS5 index with strict account isolation.
 * Typical execution time: 1–6 ms (budget < 20 ms). Never throws on missing/corrupt DB.
 */
export function searchColdBrain(input: ColdSearchInput): ColdSearchResult {
  const t0 = performance.now();
  const brainDir = getBrainDir(input.brainDir);
  const manifest = loadLocalBrainManifest(brainDir);

  const resolvedSlug =
    sanitizeBrainSlug(input.projectSlug) ??
    resolveHotPackSlug({
      hotContextFile: input.hotContextFile,
      projectSlug: input.projectSlug,
      projectName: input.projectName,
      brainDir,
    });
  const scopeAccounts = resolveAllowedAccounts(resolvedSlug, manifest);
  const queryTerms = extractSearchTerms(input.transcript, input.focus);
  const ftsQuery = buildSafeFtsQuery(queryTerms);

  const dbPath = getBrainSqlitePath(brainDir);
  const db = getReadOnlyDb(dbPath);
  if (!db || !ftsQuery || scopeAccounts.length === 0) {
    return {
      chunks: [],
      promptText: '',
      latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      scopeAccounts,
      queryTerms,
      dbAvailable: Boolean(db),
    };
  }

  const maxChunks = Math.min(5, Math.max(1, input.maxChunks ?? COLD_DEFAULT_MAX_CHUNKS));
  const maxChars = Math.min(2_400, Math.max(200, input.maxChars ?? COLD_DEFAULT_MAX_CHARS));
  const allowedSet = new Set(scopeAccounts);

  try {
    const placeholders = scopeAccounts.map(() => '?').join(', ');
    const sql = `
      SELECT c.chunk_id, c.account, c.tier, c.source_type, c.title, c.doc_path, c.content,
             bm25(chunks_fts, 0, 0, 0, 0, 4.0, 0, 0, 1.0) AS score
      FROM chunks_fts
      JOIN chunks c ON c.rowid = chunks_fts.rowid
      WHERE chunks_fts MATCH ?
        AND c.account IN (${placeholders})
      ORDER BY score ASC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(ftsQuery, ...scopeAccounts, maxChunks * 4) as Array<{
      chunk_id: string;
      account: string;
      tier: string;
      source_type: string;
      title: string;
      doc_path: string;
      content: string;
      score: number;
    }>;

    // Deduplicate by title and enforce defense-in-depth account filter.
    const seenTitles = new Set<string>();
    const deduped: ColdChunkHit[] = [];
    for (const row of rows) {
      if (!allowedSet.has(row.account)) continue;
      const titleKey = row.title.trim().toLowerCase();
      if (seenTitles.has(titleKey)) continue;
      seenTitles.add(titleKey);
      deduped.push({
        chunkId: String(row.chunk_id),
        account: String(row.account),
        tier: String(row.tier),
        sourceType: String(row.source_type),
        title: String(row.title),
        docPath: String(row.doc_path),
        content: String(row.content),
        score: typeof row.score === 'number' ? row.score : 0,
      });
      if (deduped.length >= maxChunks) break;
    }

    const { kept, text } = formatColdChunks(deduped, maxChars);
    return {
      chunks: kept,
      promptText: text,
      latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      scopeAccounts,
      queryTerms,
      dbAvailable: true,
    };
  } catch {
    return {
      chunks: [],
      promptText: '',
      latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      scopeAccounts,
      queryTerms,
      dbAvailable: true,
    };
  }
}
