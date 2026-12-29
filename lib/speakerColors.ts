// Deterministic speaker colors adapted from FrigadeHQ/yogurt (MIT License).
// Gives each remote speaker a consistent, accessible badge palette so multi-party
// calls are effortless to scan at a glance.

export interface SpeakerBadgeStyle {
  name: string;
  className: string;
}

export const SPEAKER_PALETTE: readonly SpeakerBadgeStyle[] = [
  { name: 'sky', className: 'bg-sky-500/15 text-sky-400 border-sky-500/25 [html[data-theme=light]_&]:text-sky-700' },
  { name: 'emerald', className: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/25 [html[data-theme=light]_&]:text-emerald-700' },
  { name: 'amber', className: 'bg-amber-500/15 text-amber-300 border-amber-500/25 [html[data-theme=light]_&]:text-amber-700' },
  { name: 'rose', className: 'bg-rose-500/15 text-rose-400 border-rose-500/25 [html[data-theme=light]_&]:text-rose-700' },
  { name: 'cyan', className: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/25 [html[data-theme=light]_&]:text-cyan-700' },
  { name: 'orange', className: 'bg-orange-500/15 text-orange-300 border-orange-500/25 [html[data-theme=light]_&]:text-orange-700' },
  { name: 'pink', className: 'bg-pink-500/15 text-pink-300 border-pink-500/25 [html[data-theme=light]_&]:text-pink-700' },
];

/** Append newly seen speaker keys without renumbering already-assigned speakers. */
export function speakerOrder(previous: readonly string[], keys: readonly string[]): string[] {
  const seen = new Set(previous);
  const out = [...previous];
  for (const k of keys) {
    if (!k || k === 'you' || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

/** Deterministic palette entry for a remote speaker key, or null for "you". */
export function speakerColorFor(speakerKey: string, order: readonly string[]): SpeakerBadgeStyle | null {
  if (!speakerKey || speakerKey === 'you') return null;
  const idx = order.indexOf(speakerKey);
  if (idx >= 0) return SPEAKER_PALETTE[idx % SPEAKER_PALETTE.length]!;
  // Fallback hash if called before order is built.
  let hash = 0;
  for (let i = 0; i < speakerKey.length; i++) hash = (hash * 31 + speakerKey.charCodeAt(i)) >>> 0;
  return SPEAKER_PALETTE[hash % SPEAKER_PALETTE.length]!;
}
