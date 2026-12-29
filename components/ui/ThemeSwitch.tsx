'use client';
// Brand mark + System / Dark / Light switch (shared by the setup screen and the ⋯ menu).
import { Monitor, Moon, Sun } from 'lucide-react';
import { useTheme } from '../../hooks/useTheme';
import type { ThemePref } from '../../lib/theme';
import { SidekickMark } from './GoogleIcons';

export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 font-semibold tracking-tight text-fg">
      <SidekickMark className="h-7 w-7 shrink-0" />
      {!compact && <span className="text-lg">sidekick</span>}
    </span>
  );
}

const OPTIONS: { value: ThemePref; label: string; icon: typeof Sun }[] = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'light', label: 'Light', icon: Sun },
];

export function ThemeSwitch({ labels = false }: { labels?: boolean }) {
  const { pref, setPref } = useTheme();
  return (
    <div role="radiogroup" aria-label="Theme" className="inline-flex rounded-lg border border-line bg-canvas p-0.5">
      {OPTIONS.map(({ value, label, icon: Icon }) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={pref === value}
          aria-label={labels ? undefined : label}
          title={label}
          onClick={() => setPref(value)}
          className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors ${
            pref === value ? 'bg-surface-2 text-fg shadow-sm' : 'text-muted hover:text-fg'
          }`}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden />
          {labels && label}
        </button>
      ))}
    </div>
  );
}
