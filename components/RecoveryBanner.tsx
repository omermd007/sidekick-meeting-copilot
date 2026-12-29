'use client';
// "Recover meeting from 2:14 PM?" on the setup screen after a refresh or crash.
import { History, LoaderCircle } from 'lucide-react';
import type { RecoverySummary } from '../lib/sessionLog';
import { formatDate, formatDuration, formatShortTime } from '../lib/time';

interface RecoveryBannerProps {
  summary: RecoverySummary;
  nowMs: number;
  busy: boolean;
  /** Marks the longest of several recoverable meetings (usually the one you meant to restore). */
  longest?: boolean;
  onRestore: () => void;
  onDiscard: () => void;
}

export function RecoveryBanner({ summary, nowMs, busy, longest, onRestore, onDiscard }: RecoveryBannerProps) {
  const sameDay = nowMs > 0 && formatDate(summary.startedAt) === formatDate(nowMs);
  const when = sameDay ? formatShortTime(summary.startedAt) : `${formatDate(summary.startedAt)} ${formatShortTime(summary.startedAt)}`;
  const details = [
    summary.projectName,
    formatDuration(summary.durationMs),
    `${summary.segmentCount} lines`,
    `${summary.cardCount} card${summary.cardCount === 1 ? '' : 's'}`,
    summary.status === 'live' ? 'ended unexpectedly' : 'ended',
  ].filter(Boolean);

  return (
    <div role="status" className="fade-in flex flex-wrap items-center gap-3 rounded-xl border border-accent/35 bg-accent/10 px-4 py-3 text-sm">
      <History className="h-4 w-4 shrink-0 text-accent" aria-hidden />
      <div className="min-w-[12rem] flex-1">
        <p className="font-medium">
          Recover the meeting from {when}?
          {longest && <span className="ml-2 rounded-full bg-accent/20 px-2 py-0.5 text-xs font-semibold text-accent">Longest</span>}
        </p>
        <p className="text-muted">{details.join(' · ')}</p>
      </div>
      <div className="flex items-center gap-1.5">
        <button type="button" className="btn-quiet h-8" onClick={onDiscard} disabled={busy}>
          Discard
        </button>
        <button type="button" className="btn-primary h-8" onClick={onRestore} disabled={busy}>
          {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden />} Restore
        </button>
      </div>
    </div>
  );
}
