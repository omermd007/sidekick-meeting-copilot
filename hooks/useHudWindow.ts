'use client';
// Heads-up display in an always-on-top Document Picture-in-Picture window (Chrome 116+).
// Place it under the webcam and reading looks like eye contact.
//
// open() needs user activation (a click or a keydown), so call it straight from the
// handler. Stylesheets are copied rule-by-rule with textContent (never innerHTML) and
// the theme attribute follows the main window.
import { useCallback, useEffect, useState } from 'react';
import { useTheme } from './useTheme';

interface DocumentPictureInPictureApi {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
  readonly window: Window | null;
}

declare global {
  interface Window {
    documentPictureInPicture?: DocumentPictureInPictureApi;
  }
}

function copyStyles(target: Document) {
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const css = Array.from(sheet.cssRules)
        .map((rule) => rule.cssText)
        .join('\n');
      const style = target.createElement('style');
      style.textContent = css;
      target.head.appendChild(style);
    } catch {
      // Cross-origin sheet (rules unreadable): link it instead.
      if (sheet.href) {
        const link = target.createElement('link');
        link.rel = 'stylesheet';
        link.href = sheet.href;
        target.head.appendChild(link);
      }
    }
  }
}

function syncThemeAttribute(target: Document) {
  const theme = document.documentElement.dataset.theme;
  if (theme) target.documentElement.dataset.theme = theme;
  else delete target.documentElement.dataset.theme;
}

export function hudSupported(): boolean {
  return typeof window !== 'undefined' && Boolean(window.documentPictureInPicture);
}

export function useHudWindow() {
  const [pipWindow, setPipWindow] = useState<Window | null>(null);
  const { pref } = useTheme();

  const open = useCallback(async (): Promise<boolean> => {
    const api = window.documentPictureInPicture;
    if (!api) return false;
    if (api.window) {
      api.window.focus();
      return true;
    }
    const pip = await api.requestWindow({ width: 440, height: 300 });
    copyStyles(pip.document);
    syncThemeAttribute(pip.document);
    pip.document.title = 'Sidekick HUD';
    pip.document.documentElement.style.setProperty('--script-size', document.documentElement.style.getPropertyValue('--script-size'));
    pip.document.body.className = 'bg-canvas text-fg font-sans antialiased';
    pip.addEventListener('pagehide', () => setPipWindow((current) => (current === pip ? null : current)), { once: true });
    setPipWindow(pip);
    return true;
  }, []);

  const close = useCallback(() => {
    window.documentPictureInPicture?.window?.close();
  }, []);

  // Theme changes in ⋯ follow into the HUD.
  useEffect(() => {
    if (pipWindow) syncThemeAttribute(pipWindow.document);
  }, [pipWindow, pref]);

  // Closing Sidekick (or a new meeting) closes the HUD with it.
  useEffect(() => () => pipWindow?.close(), [pipWindow]);

  return { pipWindow, open, close };
}
