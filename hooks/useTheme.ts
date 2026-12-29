'use client';
// Theme: follows the system unless overridden (System / Dark / Light in ⋯). The
// override lives in a cookie the root layout reads, so the first paint is right.
import { useCallback, useSyncExternalStore } from 'react';
import type { ThemePref } from '../lib/theme';
import { parseThemePref, THEME_COOKIE } from '../lib/theme';

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function readPref(): ThemePref {
  const attr = document.documentElement.dataset.theme;
  return parseThemePref(attr);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  mq.addEventListener('change', listener);
  return () => {
    listeners.delete(listener);
    mq.removeEventListener('change', listener);
  };
}

/** The theme actually showing ('dark' | 'light'), resolving "system". */
export function resolvedTheme(): 'dark' | 'light' {
  const pref = readPref();
  if (pref !== 'system') return pref;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function useTheme() {
  const pref = useSyncExternalStore(subscribe, readPref, () => 'system' as ThemePref);
  const resolved = useSyncExternalStore(subscribe, resolvedTheme, () => 'dark' as const);

  const setPref = useCallback((next: ThemePref) => {
    const root = document.documentElement;
    if (next === 'system') delete root.dataset.theme;
    else root.dataset.theme = next;
    document.cookie = `${THEME_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
    notify();
  }, []);

  return { pref, resolved, setPref };
}
