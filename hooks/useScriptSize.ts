'use client';
// Script size (⌥↑ / ⌥↓): one shared value for the main window and the PiP HUD,
// persisted in localStorage, applied as the --script-size CSS variable.
import { useSyncExternalStore } from 'react';
import { loadScriptSize, saveScriptSize } from '../lib/profiles';

const MIN_PX = 14;
const MAX_PX = 30;
const STEP_PX = 2;

let size: number | null = null;
const listeners = new Set<() => void>();

function get(): number {
  if (size === null) size = loadScriptSize();
  return size;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setScriptSize(px: number) {
  const next = Math.min(MAX_PX, Math.max(MIN_PX, Math.round(px)));
  if (next === get()) return;
  size = next;
  saveScriptSize(next);
  listeners.forEach((l) => l());
}

export function bumpScriptSize(direction: 1 | -1) {
  setScriptSize(get() + direction * STEP_PX);
}

export function useScriptSize(): number {
  return useSyncExternalStore(subscribe, get, () => 18);
}

export function scriptSizeCss(px: number): string {
  return `${px / 16}rem`;
}
