// Attendee vocabulary & spelling helpers adapted from FrigadeHQ/yogurt (MIT License).
// Extracts company names from attendee work emails and builds spelling hints for
// Deepgram keyterm prompting and post-call minutes generation.
import type { MeetingAttendee } from '../types.ts';

const MAIL_PROVIDERS = new Set([
  'gmail', 'googlemail', 'outlook', 'hotmail', 'live', 'msn', 'yahoo', 'ymail',
  'icloud', 'me', 'mac', 'aol', 'proton', 'protonmail', 'pm', 'gmx', 'yandex',
  'mail', 'fastmail', 'hey', 'zoho', 'qq', '163', '126', 'comcast', 'att', 'verizon',
]);

/** Extract a display company name from a work email ("priya@contoso.com" → "Contoso"). */
export function companyOfEmail(email: string): string | null {
  const host = email.split('@')[1]?.toLowerCase().trim();
  const labels = host?.split('.').filter(Boolean) ?? [];
  if (labels.length < 2) return null;
  const tld = labels.pop()!;
  if (tld.length === 2 && labels.length > 1 && labels[labels.length - 1]!.length <= 3) {
    labels.pop();
  }
  const name = labels[labels.length - 1]!;
  const parts = name.split('-');
  if (MAIL_PROVIDERS.has(name) || parts.some((p) => !/^[a-z][a-z0-9]+$/.test(p)) || name.length < 3) {
    return null;
  }
  return parts.map((p) => p[0]!.toUpperCase() + p.slice(1)).join('-');
}

function uniqueStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/** Extract proper-noun keyterms (names + orgs + email domains) from attendees. */
export function attendeeKeyterms(attendees?: readonly MeetingAttendee[]): string[] {
  if (!attendees?.length) return [];
  const terms: string[] = [];
  for (const a of attendees) {
    if (a.name && !a.name.includes('@')) terms.push(a.name);
    if (a.org) terms.push(a.org);
    if (a.email) {
      const co = companyOfEmail(a.email);
      if (co) terms.push(co);
    }
  }
  return uniqueStrings(terms);
}

/**
 * One-line spelling guardrail for minutes & chat prompts so STT-mangled attendee
 * names and product terms get spelled cleanly.
 */
export function spellingHint(attendees?: readonly MeetingAttendee[], keyterms?: readonly string[]): string {
  const words = uniqueStrings([...attendeeKeyterms(attendees), ...(keyterms ?? [])]).slice(0, 60);
  if (!words.length) return '';
  return `SPELLING & NAMES (speech-to-text may mishear these; always spell them exactly as written here): ${words.join(', ')}.`;
}
