'use client';
// React hook wrapping TextSmoother for jitter-free teleprompter/chat/coach streaming.
import { useEffect, useRef, useState } from 'react';
import { TextSmoother } from '../lib/smoothText';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Smoothly reveals `text` while `live` is true; snaps to full `text` immediately
 * when streaming finishes, when reduced motion is enabled, or when tab is hidden.
 */
export function useSmoothText(text: string, live: boolean): string {
  const smootherRef = useRef<TextSmoother | null>(null);
  const [shown, setShown] = useState(() => (live ? '' : text));

  useEffect(() => {
    if (!live) {
      smootherRef.current = null;
      return;
    }
    const reduced = prefersReducedMotion() || (typeof document !== 'undefined' && document.visibilityState !== 'visible');
    let smoother = smootherRef.current;
    if (!smoother) {
      smoother = new TextSmoother(text, !reduced, performance.now());
      smootherRef.current = smoother;
    } else {
      smoother.update(text, true, performance.now(), reduced);
    }

    let rafId = 0;
    const step = (now: number) => {
      smoother.tick(now);
      setShown(smoother.shown);
      if (!smoother.settled) {
        rafId = requestAnimationFrame(step);
      }
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [text, live]);

  return live ? shown : text;
}
