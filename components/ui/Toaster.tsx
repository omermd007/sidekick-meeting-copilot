'use client';
// One toast queue for the app (replaces the overlapping setTimeouts). toast() can be
// called from anywhere; <Toaster /> renders the newest three in a polite live region.
import { useSyncExternalStore } from 'react';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';

export type ToastTone = 'success' | 'info' | 'error';

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

let toasts: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const EMPTY: ToastItem[] = [];

function emit() {
  listeners.forEach((l) => l());
}

export function dismissToast(id: number) {
  const next = toasts.filter((t) => t.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

export function toast(message: string, tone: ToastTone = 'success', durationMs = tone === 'error' ? 6_000 : 3_500) {
  const id = nextId++;
  toasts = [...toasts.filter((t) => t.message !== message).slice(-2), { id, message, tone }];
  emit();
  setTimeout(() => dismissToast(id), durationMs);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const ICONS = { success: CircleCheck, info: Info, error: CircleAlert } as const;
const TONE_CLASS = { success: 'text-live', info: 'text-accent', error: 'text-danger' } as const;

export function Toaster() {
  const list = useSyncExternalStore(
    subscribe,
    () => toasts,
    () => EMPTY,
  );
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-50 flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2">
      {list.map((t) => {
        const Icon = ICONS[t.tone];
        return (
          <div key={t.id} className="fade-in pointer-events-auto flex max-w-sm items-start gap-2.5 rounded-xl border border-line bg-surface-2 py-2.5 pl-3.5 pr-2 text-sm shadow-xl">
            <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${TONE_CLASS[t.tone]}`} aria-hidden />
            <span className="flex-1">{t.message}</span>
            <button type="button" className="-my-1 rounded p-1 text-muted hover:text-fg" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
