// Smart token-aware matching between a meeting brief project slug (e.g. "globex-data",
// "acme-ai") and a user's saved Sidekick Custom Profile (e.g. "Globex Cloud & AI Resident Architect").
import type { MeetingBrief, ProjectProfile } from '../types.ts';

const GENERIC_TOKENS = new Set([
  'ra', 'ai', 'gcp', 'cloud', 'project', 'client', 'team', 'sync', 'internal', 'the', 'and', 'for', 'with',
]);

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Find the best matching saved ProjectProfile for a queued MeetingBrief.
 * Handles slug-vs-title mismatches like "globex-data" <-> "Globex Cloud & AI Resident Architect"
 * and "acme-ai" <-> "Acme Agentic AI".
 */
export function matchProjectProfile(
  brief: Pick<MeetingBrief, 'projectName' | 'title'>,
  profiles: readonly ProjectProfile[],
): ProjectProfile | null {
  const rawProject = brief.projectName?.trim();
  if (!rawProject) return null;

  const needle = rawProject.toLowerCase();
  const exact = profiles.find((p) => p.name.toLowerCase() === needle || p.id.toLowerCase() === needle);
  if (exact) return exact;

  const needleNorm = tokenize(needle).join(' ');
  const normExact = profiles.find((p) => tokenize(p.name).join(' ') === needleNorm);
  if (normExact) return normExact;

  const needleTokens = tokenize(needle);
  const specificNeedle = needleTokens.filter((t) => !GENERIC_TOKENS.has(t));

  let best: { profile: ProjectProfile; score: number } | null = null;
  for (const p of profiles) {
    const pTokens = new Set(tokenize(p.name));
    let score = 0;
    let matchedSpecific = false;
    for (const t of needleTokens) {
      if (pTokens.has(t)) {
        if (GENERIC_TOKENS.has(t)) score += 1;
        else {
          score += 5;
          matchedSpecific = true;
        }
      }
    }
    // Require at least one specific (non-generic) token match so "pso-internal" never falsely matches "Cloud AI".
    if (specificNeedle.length > 0 && !matchedSpecific) continue;
    if (score > 0 && (!best || score > best.score)) {
      best = { profile: p, score };
    }
  }
  return best?.profile ?? null;
}
