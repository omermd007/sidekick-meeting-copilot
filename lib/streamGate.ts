// Holds back the NO_ACTION_NEEDED sentinel while a card streams: the UI never
// flickers it, and the caller aborts the request as soon as it's certain.

export type GateState = 'pending' | 'content' | 'silent';

export const NO_ACTION_SENTINEL = 'NO_ACTION_NEEDED';

function normalizeHead(text: string): string {
  return text
    .trimStart()
    .replace(/^[*_`"'“‘#>\s]+/, '')
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
}

/** True when the (complete) text is just the sentinel, however decorated. */
export function isSentinel(text: string, sentinel = NO_ACTION_SENTINEL): boolean {
  return normalizeHead(text).replace(/[^A-Z_]/g, '').startsWith(sentinel);
}

/**
 * Returns a function to call with the accumulated text after every chunk:
 * 'pending' (could still become the sentinel), 'silent' (it is the sentinel →
 * abort, no card) or 'content' (render). Once decided, the state is sticky.
 */
export function createSentinelGate(sentinel = NO_ACTION_SENTINEL): (textSoFar: string) => GateState {
  let state: GateState = 'pending';
  return (textSoFar: string) => {
    if (state !== 'pending') return state;
    const head = normalizeHead(textSoFar);
    if (!head) return 'pending';
    if (head.startsWith(sentinel)) return (state = 'silent');
    if (sentinel.startsWith(head)) return 'pending';
    return (state = 'content');
  };
}
