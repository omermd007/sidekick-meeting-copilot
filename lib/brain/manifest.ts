// Reader and status helper for ~/.sidekick-brain/brain-manifest.json (server only).
// The local brain folder is optional and filled by the user; everything degrades to
// "unavailable" when it (or any file in it) is missing.
import fs from 'node:fs';
import type { BrainStatus } from '../../types.ts';
import {
  getBrainDir,
  getBrainHotDir,
  getBrainManifestPath,
  getBrainSqlitePath,
  isValidSha256,
  safeBrainChildPath,
  sanitizeBrainSlug,
} from './paths.ts';

export interface BrainManifest {
  schema_version: number;
  built_at: string;
  sqlite_sha256: string;
  sqlite_bytes: number;
  chunk_count: number;
  account_counts: Record<string, number>;
  account_query_scopes: Record<string, string[]>;
  hot_packs: Record<string, string>;
  hot_pack_bytes: Record<string, number>;
  sources_fingerprint?: string;
}

const MAX_MANIFEST_BYTES = 512 * 1024;

function cleanIso(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const d = new Date(raw.trim());
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Validate and normalize an untrusted brain-manifest.json object. */
export function parseBrainManifest(raw: unknown): BrainManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const built_at = cleanIso(r.built_at);
  const sqlite_sha256 = isValidSha256(r.sqlite_sha256) ? r.sqlite_sha256.trim().toLowerCase() : '';
  if (!built_at || !sqlite_sha256) return null;

  const schema_version =
    typeof r.schema_version === 'number' && Number.isFinite(r.schema_version) ? Math.floor(r.schema_version) : 1;
  const sqlite_bytes =
    typeof r.sqlite_bytes === 'number' && Number.isFinite(r.sqlite_bytes) && r.sqlite_bytes >= 0
      ? Math.floor(r.sqlite_bytes)
      : 0;
  const chunk_count =
    typeof r.chunk_count === 'number' && Number.isFinite(r.chunk_count) && r.chunk_count >= 0
      ? Math.floor(r.chunk_count)
      : 0;

  const account_counts: Record<string, number> = {};
  if (r.account_counts && typeof r.account_counts === 'object' && !Array.isArray(r.account_counts)) {
    for (const [k, v] of Object.entries(r.account_counts as Record<string, unknown>)) {
      const slug = sanitizeBrainSlug(k);
      if (slug && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        account_counts[slug] = Math.floor(v);
      }
    }
  }

  const account_query_scopes: Record<string, string[]> = {};
  if (r.account_query_scopes && typeof r.account_query_scopes === 'object' && !Array.isArray(r.account_query_scopes)) {
    for (const [k, v] of Object.entries(r.account_query_scopes as Record<string, unknown>)) {
      const slug = sanitizeBrainSlug(k);
      if (!slug || !Array.isArray(v)) continue;
      const scopes = Array.from(
        new Set(v.map((item) => sanitizeBrainSlug(item)).filter((item): item is string => Boolean(item))),
      );
      if (scopes.length > 0) account_query_scopes[slug] = scopes;
    }
  }

  const hot_packs: Record<string, string> = {};
  if (r.hot_packs && typeof r.hot_packs === 'object' && !Array.isArray(r.hot_packs)) {
    for (const [k, v] of Object.entries(r.hot_packs as Record<string, unknown>)) {
      const slug = sanitizeBrainSlug(k);
      if (slug && isValidSha256(v)) {
        hot_packs[slug] = v.trim().toLowerCase();
      }
    }
  }

  const hot_pack_bytes: Record<string, number> = {};
  if (r.hot_pack_bytes && typeof r.hot_pack_bytes === 'object' && !Array.isArray(r.hot_pack_bytes)) {
    for (const [k, v] of Object.entries(r.hot_pack_bytes as Record<string, unknown>)) {
      const slug = sanitizeBrainSlug(k);
      if (slug && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        hot_pack_bytes[slug] = Math.floor(v);
      }
    }
  }

  const sources_fingerprint =
    typeof r.sources_fingerprint === 'string' && r.sources_fingerprint.trim()
      ? r.sources_fingerprint.trim().slice(0, 128)
      : undefined;

  return {
    schema_version,
    built_at,
    sqlite_sha256,
    sqlite_bytes,
    chunk_count,
    account_counts,
    account_query_scopes,
    hot_packs,
    hot_pack_bytes,
    ...(sources_fingerprint ? { sources_fingerprint } : {}),
  };
}

export function readBrainManifestFile(filePath: string): BrainManifest | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return parseBrainManifest(parsed);
  } catch {
    return null;
  }
}

export function loadLocalBrainManifest(brainDir = getBrainDir()): BrainManifest | null {
  return readBrainManifestFile(getBrainManifestPath(brainDir));
}

/** Return a lightweight status summary of the local ~/.sidekick-brain/ cache for the UI. */
export function getLocalBrainStatus(brainDir = getBrainDir()): BrainStatus {
  const manifest = loadLocalBrainManifest(brainDir);
  const sqlitePath = getBrainSqlitePath(brainDir);
  const sqliteReady = (() => {
    try {
      return fs.existsSync(sqlitePath) && fs.statSync(sqlitePath).isFile() && fs.statSync(sqlitePath).size > 0;
    } catch {
      return false;
    }
  })();

  const hotDir = getBrainHotDir(brainDir);
  const availableHotPacks: string[] = [];
  if (manifest) {
    for (const slug of Object.keys(manifest.hot_packs)) {
      try {
        const p = safeBrainChildPath(hotDir, `${slug}.md`);
        if (fs.existsSync(p) && fs.statSync(p).isFile()) availableHotPacks.push(slug);
      } catch {
        /* ignore */
      }
    }
  } else {
    try {
      for (const ent of fs.readdirSync(hotDir)) {
        if (!ent.endsWith('.md')) continue;
        const slug = sanitizeBrainSlug(ent.slice(0, -3));
        if (slug) availableHotPacks.push(slug);
      }
    } catch {
      /* ignore */
    }
  }

  let manifestMtimeIso: string | undefined;
  if (manifest) {
    try {
      manifestMtimeIso = new Date(fs.statSync(getBrainManifestPath(brainDir)).mtimeMs).toISOString();
    } catch {
      /* ignore */
    }
  }

  return {
    available: Boolean(manifest && (sqliteReady || availableHotPacks.length > 0)),
    sqliteReady,
    builtAt: manifest?.built_at,
    syncedAt: manifestMtimeIso ?? manifest?.built_at,
    chunkCount: manifest?.chunk_count ?? 0,
    sqliteBytes: manifest?.sqlite_bytes ?? 0,
    hotPacks: availableHotPacks.sort(),
  };
}
