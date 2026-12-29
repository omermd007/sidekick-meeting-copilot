// Input validation helpers for API routes: every field from the client is
// untrusted, so coerce to the expected type and cap its size.

/** String or '' ; keeps the head when over `max` chars. */
export function str(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.length > max ? v.slice(0, max) : v;
}

/** String or '' ; keeps the TAIL when over `max` chars (transcripts: newest matters). */
export function tail(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.length > max ? `…${v.slice(v.length - max + 1)}` : v;
}

export function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Array or [] ; keeps the LAST `maxItems` items. */
export function arr(v: unknown, maxItems: number): unknown[] {
  if (!Array.isArray(v)) return [];
  return v.length > maxItems ? v.slice(v.length - maxItems) : v;
}

export function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * The user's optional name + role (`userName` / `userRole` in the request body):
 * single-line, control characters stripped, capped (see IDENTITY_CAPS).
 */
export { identityFromBody } from './identity.ts';
