// Who the copilot works for. The user's name and role are optional and set on the
// setup screen (persisted in localStorage), sent with every API request, and
// validated server-side before they reach a prompt. Pure TS: safe on client,
// server, and in Node tests.

export const IDENTITY_KEY = 'sidekick_user_identity';

/** Server-side caps for the two untrusted identity fields. */
export const IDENTITY_CAPS = { name: 80, role: 240 } as const;

/** Neutral stand-ins used when the user leaves a field empty. */
export const DEFAULT_SUBJECT = 'the user';
export const DEFAULT_ROLE = 'a professional in a live meeting';

export interface UserIdentity {
  /** Full name as the user wants to be addressed ("Alex Rivera"). */
  name?: string;
  /** Free-form role / what they do ("Account executive at a SaaS company"). */
  role?: string;
}

/** Request-body shape (flat fields, so routes can read them next to projectGoal etc.). */
export interface IdentityFields {
  userName?: string;
  userRole?: string;
}

/**
 * Collapse whitespace, drop control characters, and cap. Identity is
 * interpolated into prompts, so it must stay a single short line.
 */
export function cleanIdentityField(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const flat = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max).trim() : flat;
}

export function normalizeIdentity(raw: unknown): UserIdentity {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const name = cleanIdentityField(r.name, IDENTITY_CAPS.name);
  const role = cleanIdentityField(r.role, IDENTITY_CAPS.role);
  return { ...(name ? { name } : {}), ...(role ? { role } : {}) };
}

/** Server: read + validate `userName` / `userRole` from an untrusted request body. */
export function identityFromBody(body: Record<string, unknown>): UserIdentity {
  return normalizeIdentity({ name: body.userName, role: body.userRole });
}

/** Client: the flat request-body fields for a session config (omits empty values). */
export function identityFields(cfg: IdentityFields | undefined | null): IdentityFields {
  const name = cleanIdentityField(cfg?.userName, IDENTITY_CAPS.name);
  const role = cleanIdentityField(cfg?.userRole, IDENTITY_CAPS.role);
  return { ...(name ? { userName: name } : {}), ...(role ? { userRole: role } : {}) };
}

/** First token of the name ("Alex Rivera" → "Alex"); '' when unset. */
export function firstNameOf(name?: string): string {
  const clean = cleanIdentityField(name, IDENTITY_CAPS.name);
  return clean.split(' ')[0] ?? '';
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const addressCache = new Map<string, RegExp | null>();

/**
 * Word-boundary matcher for the user's first name ("Alex, how would you…",
 * "So Alex?"). Null when no name is configured, so the shortcut is skipped.
 */
export function directAddressPattern(firstName?: string): RegExp | null {
  const first = firstNameOf(firstName);
  if (first.length < 2) return null;
  const key = first.toLowerCase();
  if (addressCache.has(key)) return addressCache.get(key) ?? null;
  // \b only works next to word characters; use Unicode-aware lookarounds instead.
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(first)}(?![\\p{L}\\p{N}_])`, 'iu');
  addressCache.set(key, re);
  return re;
}

export function isDirectlyAddressed(text: string, firstName?: string): boolean {
  const re = directAddressPattern(firstName);
  return re ? re.test(text) : false;
}

/** Names the user goes by on a call (for speaker attribution): full, first, and "You". */
export function selfNames(identity?: UserIdentity): string[] {
  const full = cleanIdentityField(identity?.name, IDENTITY_CAPS.name);
  const first = firstNameOf(full);
  return [...new Set([full, first, 'You'].filter(Boolean))];
}

/** Everything a prompt builder needs to refer to the user naturally. */
export interface Persona {
  /** Full name, or "the user". */
  name: string;
  /** First name, or "the user" (mid-sentence). */
  first: string;
  /** First name, or "The user" (sentence start). */
  First: string;
  /** "Alex's" / "the user's". */
  possessive: string;
  /** "Alex's" / "The user's" (sentence start). */
  Possessive: string;
  /** Upper-case label for prompt headings ("ALEX" / "THE USER"). */
  upper: string;
  /** The role, or the neutral default. */
  role: string;
  hasName: boolean;
  hasRole: boolean;
  /** "Alex Rivera (Account executive)" / "the user (a professional in a live meeting)". */
  label: string;
  /** One sentence describing who the user is. */
  intro: string;
}

function possessiveOf(n: string): string {
  return /s$/i.test(n) ? `${n}'` : `${n}'s`;
}

export function persona(identity?: UserIdentity): Persona {
  const id = normalizeIdentity(identity);
  const hasName = Boolean(id.name);
  const hasRole = Boolean(id.role);
  const name = id.name ?? DEFAULT_SUBJECT;
  const first = hasName ? firstNameOf(id.name) : DEFAULT_SUBJECT;
  const First = hasName ? first : 'The user';
  const role = id.role ?? DEFAULT_ROLE;
  return {
    name,
    first,
    First,
    possessive: possessiveOf(first),
    Possessive: possessiveOf(First),
    upper: first.toUpperCase(),
    role,
    hasName,
    hasRole,
    label: `${name} (${role})`,
    intro: hasRole ? `${First}'s role: ${role}.` : `${First} is ${DEFAULT_ROLE}.`,
  };
}

// ─── Browser persistence (same pattern as lib/profiles.ts) ────────────────────

export function loadIdentity(): UserIdentity {
  try {
    const raw = localStorage.getItem(IDENTITY_KEY);
    if (raw) return normalizeIdentity(JSON.parse(raw));
  } catch {
    /* corrupted or blocked storage → anonymous */
  }
  return {};
}

export function saveIdentity(identity: UserIdentity): boolean {
  try {
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(normalizeIdentity(identity)));
    return true;
  } catch {
    return false;
  }
}
