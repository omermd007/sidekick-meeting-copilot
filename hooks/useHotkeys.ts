'use client';
// Global shortcuts, bound on the main document and (when open) the PiP HUD document.
import { useEffect, useEffectEvent } from 'react';
import type { HotkeyAction } from '../lib/hotkeys';
import { allowedWhileTyping, isTypingTarget, matchHotkey } from '../lib/hotkeys';

function overlayOpen(doc: Document): boolean {
  if (doc.querySelector('dialog[open]')) return true;
  try {
    return Boolean(doc.querySelector(':popover-open'));
  } catch {
    return false;
  }
}

export function useHotkeys(onAction: (action: HotkeyAction, event: KeyboardEvent) => void, extraDocument: Document | null) {
  const handle = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    const action = matchHotkey(event);
    if (!action) return;
    // Modal dialogs and menus own the keyboard (Esc closes them natively).
    if (overlayOpen(document)) return;
    if (isTypingTarget(event.target) && !allowedWhileTyping(action)) return;
    if (event.repeat && action !== 'scriptBigger' && action !== 'scriptSmaller' && action !== 'prevCard' && action !== 'nextCard') return;
    event.preventDefault();
    onAction(action, event);
  });

  useEffect(() => {
    const targets = extraDocument && extraDocument !== document ? [document, extraDocument] : [document];
    const listener = (event: KeyboardEvent) => handle(event);
    for (const doc of targets) doc.addEventListener('keydown', listener);
    return () => {
      for (const doc of targets) doc.removeEventListener('keydown', listener);
    };
  }, [extraDocument]);
}
