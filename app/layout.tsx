import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { parseThemePref, THEME_COOKIE } from '../lib/theme';
import './globals.css';

export const metadata: Metadata = {
  title: 'Sidekick — Real-time AI meeting copilot',
  description: 'Real-time AI meeting copilot: live transcript, gist-first suggestions, meeting ledger and minutes.',
  icons: {
    icon: '/icon.svg',
    shortcut: '/icon.svg',
  },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The ⋯ menu stores a theme override in a cookie; reading it here means the first
  // paint already has the right theme without an inline script. No cookie (or
  // "system") → no data-theme attribute → CSS follows prefers-color-scheme.
  const pref = parseThemePref((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <html lang="en" data-theme={pref === 'system' ? undefined : pref}>
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
