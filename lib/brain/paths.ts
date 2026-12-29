// Path & identifier validators for the local ~/.sidekick-brain/ folder (server only).
// Security: enforces strict allow-list regexes and single-segment safe child path joins
// so untrusted brief fields or request slugs can never escape ~/.sidekick-brain/.
import os from 'node:os';
import path from 'node:path';

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const HOT_FILE_RE = /^(?:hot\/)?([a-z0-9][a-z0-9_-]{0,79}\.md)$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;

export function getBrainDir(overrideDir?: string): string {
  if (overrideDir?.trim()) return path.resolve(overrideDir.trim());
  const envDir = process.env.SIDEKICK_BRAIN_DIR?.trim();
  return envDir ? path.resolve(envDir) : path.resolve(os.homedir(), '.sidekick-brain');
}

export function getBrainHotDir(brainDir = getBrainDir()): string {
  return path.join(path.resolve(brainDir), 'hot');
}

/** Resolve a single path segment strictly inside `parentDir` (trailing path.sep guard). */
export function safeBrainChildPath(parentDir: string, segment: string): string {
  const base = path.basename(segment);
  if (!base || base === '.' || base === '..' || base !== segment || segment.includes('\u0000')) {
    throw new Error('Invalid brain path segment.');
  }
  const resolvedParent = path.resolve(parentDir);
  const resolved = path.resolve(resolvedParent, base);
  if (!resolved.startsWith(resolvedParent + path.sep)) {
    throw new Error('Brain path escapes target directory.');
  }
  return resolved;
}

export function getBrainManifestPath(brainDir = getBrainDir()): string {
  return safeBrainChildPath(brainDir, 'brain-manifest.json');
}

export function getBrainSqlitePath(brainDir = getBrainDir()): string {
  return safeBrainChildPath(brainDir, 'sidekick-brain.sqlite');
}

/** Validate a project/account slug (lowercase alphanumeric, hyphens, underscores). */
export function sanitizeBrainSlug(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || !SLUG_RE.test(cleaned)) return undefined;
  return cleaned;
}

/**
 * Validate `hotContextFile` from a queued meeting brief.
 * Accepts both bare filenames ("acme-ai.md") and "hot/"-prefixed paths
 * ("hot/acme-ai.md") and normalizes to the bare lowercase filename.
 */
export function sanitizeHotContextFile(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\')) return undefined;
  const m = HOT_FILE_RE.exec(trimmed);
  if (!m?.[1]) return undefined;
  return m[1].toLowerCase();
}

export function hotContextFileToSlug(file: unknown): string | undefined {
  const clean = sanitizeHotContextFile(file);
  if (!clean) return undefined;
  return sanitizeBrainSlug(clean.slice(0, -3));
}

export function isValidSha256(raw: unknown): raw is string {
  return typeof raw === 'string' && SHA256_RE.test(raw.trim());
}
