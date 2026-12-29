// Keyboard shortcuts (review §3.9). Matched on `e.code`, so ⌥C works even though
// macOS types "ç", and the combos avoid Chrome defaults (⌘⇧H, ⌘⇧C, ⌘± zoom).
// Pure, so matching is unit-tested with plain objects.

export type HotkeyAction =
  | 'answerNow'
  | 'runCoach'
  | 'focusWhisper'
  | 'findTranscript'
  | 'dismiss'
  | 'prevCard'
  | 'nextCard'
  | 'copyCard'
  | 'markUseful'
  | 'markNoise'
  | 'togglePause'
  | 'toggleHud'
  | 'scriptBigger'
  | 'scriptSmaller';

export interface KeyLike {
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export const SHORTCUTS: { keys: string; label: string }[] = [
  { keys: '⌘ ↵', label: 'Answer now' },
  { keys: '⌥ K', label: 'Coach & claim fact-check (Gemini 4 Neon)' },
  { keys: '⌘ K', label: 'Ask Sidekick (whisper box)' },
  { keys: '⌘ F', label: 'Find in transcript' },
  { keys: 'Esc', label: 'Dismiss the card to Earlier' },
  { keys: '⌥ ← / ⌥ →', label: 'Previous / next card' },
  { keys: '⌥ C', label: 'Copy the card' },
  { keys: '⌥ U / ⌥ N', label: 'Rate card Useful / Noise' },
  { keys: '⌥ P', label: 'Pause / resume listening' },
  { keys: '⌥ H', label: 'Heads-up display (always on top)' },
  { keys: '⌥ ↑ / ⌥ ↓', label: 'Script text size' },
];

const ALT_CODES: Record<string, HotkeyAction> = {
  ArrowLeft: 'prevCard',
  ArrowRight: 'nextCard',
  KeyC: 'copyCard',
  KeyU: 'markUseful',
  KeyN: 'markNoise',
  KeyK: 'runCoach',
  KeyP: 'togglePause',
  KeyH: 'toggleHud',
  ArrowUp: 'scriptBigger',
  ArrowDown: 'scriptSmaller',
};

export function matchHotkey(e: KeyLike): HotkeyAction | null {
  const mod = e.metaKey || e.ctrlKey;
  if (e.shiftKey) return null;
  if (mod && !e.altKey) {
    if (e.code === 'Enter' || e.code === 'NumpadEnter') return 'answerNow';
    if (e.code === 'KeyK') return 'focusWhisper';
    if (e.code === 'KeyF') return 'findTranscript';
    return null;
  }
  if (e.altKey && !mod) return ALT_CODES[e.code] ?? null;
  if (!mod && !e.altKey && e.code === 'Escape') return 'dismiss';
  return null;
}

/** ⌘ shortcuts work everywhere; ⌥ and Esc are left to the field while typing. */
export function allowedWhileTyping(action: HotkeyAction): boolean {
  return action === 'answerNow' || action === 'focusWhisper' || action === 'findTranscript';
}

/** Duck-typed (works across the main window and the PiP window, where instanceof fails). */
export function isTypingTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean; type?: string };
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName !== 'INPUT') return false;
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color'].includes(String(el.type ?? 'text'));
}
