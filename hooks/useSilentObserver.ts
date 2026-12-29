'use client';
// Thin React adapter over the plain-TS live session (lib/live/session.ts).
// - useSilentObserver(): owns the session's lifetime (dispose on replace/unmount).
// - useStore / useStoreSelector: useSyncExternalStore subscriptions, so only the
//   component that shows a slice re-renders when it changes (an interim update
//   re-renders one line, not the transcript).
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { LiveSession } from '../lib/live/session';
import type { Store } from '../lib/store';

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/**
 * Subscribe to a slice. The selector must return a primitive or a reference that is
 * stable while its input is unchanged (e.g. `s => s.cards`), or React re-renders forever.
 */
export function useStoreSelector<T, S>(store: Store<T>, selector: (state: T) => S): S {
  const get = () => selector(store.get());
  return useSyncExternalStore(store.subscribe, get, get);
}

export function useSilentObserver() {
  const [session, setSession] = useState<LiveSession | null>(null);

  // The previous session is disposed whenever it's replaced, and on unmount.
  useEffect(() => {
    if (!session) return;
    return () => session.dispose();
  }, [session]);

  const replace = useCallback((next: LiveSession | null) => setSession(next), []);
  return { session, setSession: replace };
}
