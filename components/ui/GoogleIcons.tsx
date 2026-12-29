'use client';
// Googley brand & Gemini-style SVG icons (no external assets, no duplicate gradient IDs).
import type { SVGProps } from 'react';

/** 4-color Google Gemini 4-point sparkle (matches app/icon.svg). */
export function GeminiSparkle({
  colored = false,
  className = 'h-4 w-4',
  ...props
}: SVGProps<SVGSVGElement> & { colored?: boolean }) {
  if (colored) {
    return (
      <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden {...props}>
        <path d="M12 2C12 7.523 7.523 12 2 12H12V2Z" fill="#4285F4" />
        <path d="M12 2C12 7.523 16.477 12 22 12H12V2Z" fill="#EA4335" />
        <path d="M12 22C12 16.477 7.523 12 2 12H12V22Z" fill="#FBBC05" />
        <path d="M12 22C12 16.477 16.477 12 22 12H12V22Z" fill="#34A853" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden {...props}>
      <path d="M12 2C12 7.523 16.477 12 22 12C16.477 12 12 16.477 12 22C12 16.477 7.523 12 2 12C7.523 12 12 7.523 12 2Z" />
    </svg>
  );
}

/** Googley Sidekick app badge (used in Logo and Chrome tab icon). */
export function SidekickMark({ className = 'h-7 w-7' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" className={className} aria-hidden>
      <rect x="1" y="1" width="30" height="30" rx="8" fill="#131722" stroke="#2B3345" strokeWidth="1.5" />
      <path d="M16 5C16 11.075 11.075 16 5 16H16V5Z" fill="#4285F4" />
      <path d="M16 5C16 11.075 20.925 16 27 16H16V5Z" fill="#EA4335" />
      <path d="M16 27C16 20.925 11.075 16 5 16H16V27Z" fill="#FBBC05" />
      <path d="M16 27C16 20.925 20.925 16 27 16H16V27Z" fill="#34A853" />
    </svg>
  );
}
