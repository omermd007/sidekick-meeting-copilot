// Tier-1 Hot Context loader: reads ~/.sidekick-brain/hot/<projectSlug>.md locally (< 2 ms).
// Zero network calls — returns null when the folder or hot pack doesn't exist.
import fs from 'node:fs';
import { getLocalBrainStatus, loadLocalBrainManifest } from './manifest.ts';
import {
  getBrainDir,
  getBrainHotDir,
  hotContextFileToSlug,
  safeBrainChildPath,
  sanitizeBrainSlug,
} from './paths.ts';

/** Cap Tier-1 hot pack text (hot packs should target <= 25 KB). */
export const HOT_PACK_MAX_CHARS = 30_000;
const MAX_HOT_FILE_BYTES = 128 * 1024;

export interface LoadedHotPack {
  slug: string;
  content: string;
  chars: number;
  builtAt?: string;
  syncedAt?: string;
}

export interface ResolveHotPackInput {
  hotContextFile?: unknown;
  projectSlug?: unknown;
  projectName?: unknown;
  brainDir?: string;
}

function listInstalledHotSlugs(brainDir: string): string[] {
  const manifest = loadLocalBrainManifest(brainDir);
  if (manifest && Object.keys(manifest.hot_packs).length > 0) {
    return Object.keys(manifest.hot_packs).sort();
  }
  const hotDir = getBrainHotDir(brainDir);
  try {
    return fs
      .readdirSync(hotDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => sanitizeBrainSlug(f.slice(0, -3)))
      .filter((s): s is string => Boolean(s))
      .sort();
  } catch {
    return [];
  }
}

function wordsOf(raw: string): Set<string> {
  return new Set(
    raw
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2),
  );
}

/**
 * Resolve a safe hot-pack slug from (1) explicit `hotContextFile`, (2) explicit `projectSlug`,
 * or (3) conservative word-boundary match of `projectName` against installed hot packs.
 * Never guesses across unrelated clients.
 */
export function resolveHotPackSlug(input: ResolveHotPackInput): string | undefined {
  const brainDir = getBrainDir(input.brainDir);

  const fromFile = hotContextFileToSlug(input.hotContextFile);
  if (fromFile) return fromFile;

  const explicitSlug = sanitizeBrainSlug(input.projectSlug);
  if (explicitSlug) return explicitSlug;

  if (typeof input.projectName !== 'string' || !input.projectName.trim()) return undefined;
  const direct = sanitizeBrainSlug(input.projectName);
  const installed = listInstalledHotSlugs(brainDir);
  if (direct && installed.includes(direct)) return direct;

  const nameWords = wordsOf(input.projectName);
  if (nameWords.size === 0 || installed.length === 0) return undefined;

  let best: { slug: string; score: number } | null = null;
  for (const slug of installed) {
    const slugTokens = slug.split(/[-_]+/).filter((t) => t.length >= 2);
    if (slugTokens.length === 0) continue;
    const primary = slugTokens[0]!;
    // Require the primary account identifier (e.g. "acme", "globex", "internal") to match as a whole word.
    if (!nameWords.has(primary)) continue;
    let score = 2;
    for (const tok of slugTokens.slice(1)) {
      if (nameWords.has(tok)) score += 1;
    }
    if (!best || score > best.score) best = { slug, score };
  }
  return best?.slug;
}

/** Load the matching Tier-1 hot pack from local ~/.sidekick-brain/hot/<slug>.md. */
export function loadHotPack(input: ResolveHotPackInput): LoadedHotPack | null {
  const brainDir = getBrainDir(input.brainDir);
  const slug = resolveHotPackSlug({ ...input, brainDir });
  if (!slug) return null;

  const hotDir = getBrainHotDir(brainDir);
  let filePath: string;
  try {
    filePath = safeBrainChildPath(hotDir, `${slug}.md`);
  } catch {
    return null;
  }

  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_HOT_FILE_BYTES) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const content = raw.length > HOT_PACK_MAX_CHARS ? raw.slice(0, HOT_PACK_MAX_CHARS) : raw;
    const status = getLocalBrainStatus(brainDir);
    return {
      slug,
      content,
      chars: content.length,
      builtAt: status.builtAt,
      syncedAt: status.syncedAt,
    };
  } catch {
    return null;
  }
}
