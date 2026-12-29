'use client';
// matchMedia + client detection through useSyncExternalStore (no setState in effects).
import { useCallback, useSyncExternalStore } from 'react';

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mq = window.matchMedia(query);
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    },
    [query],
  );
  const get = useCallback(() => window.matchMedia(query).matches, [query]);
  return useSyncExternalStore(subscribe, get, () => false);
}

/**
 * wide   ≥ 1280 px: transcript | Now/Chat | ledger rail
 * medium ≥  900 px: transcript | Now/Chat/Ledger
 * narrow  < 900 px (half-screen next to Meet): one column, tabs
 */
export type LayoutMode = 'narrow' | 'medium' | 'wide';

export function useLayoutMode(): LayoutMode {
  const wide = useMediaQuery('(min-width: 1280px)');
  const medium = useMediaQuery('(min-width: 900px)');
  return wide ? 'wide' : medium ? 'medium' : 'narrow';
}

const noopSubscribe = () => () => {};

/** false during SSR and hydration, true afterwards (client-only UI without effects). */
export function useIsClient(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
}
