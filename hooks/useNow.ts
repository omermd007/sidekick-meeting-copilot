'use client';
// Shared clocks read through useSyncExternalStore (no Date.now() during render).
// One interval per clock for the whole app, only while something subscribes.
import { useSyncExternalStore } from 'react';

function createClock(periodMs: number) {
  let now = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();
  const tick = () => {
    now = Date.now();
    for (const l of [...listeners]) l();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!timer) {
        now = Date.now();
        timer = setInterval(tick, periodMs);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size && timer) {
          clearInterval(timer);
          timer = null;
        }
      };
    },
    get: () => now,
  };
}

const secondClock = createClock(1000);
const fiveSecondClock = createClock(5000);

/** Epoch ms, refreshed every second (0 on the server). */
export function useNow(): number {
  return useSyncExternalStore(secondClock.subscribe, secondClock.get, () => 0);
}

/** Epoch ms, refreshed every 5 s: enough for "12s ago" labels. */
export function useSlowNow(): number {
  return useSyncExternalStore(fiveSecondClock.subscribe, fiveSecondClock.get, () => 0);
}
