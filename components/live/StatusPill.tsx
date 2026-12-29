'use client';
// One status pill for all ambient state (review §3.5). Level meters are driven by a
// rAF loop writing a CSS variable (compositor-only transform): zero React renders.
import { memo, useEffect, useRef } from 'react';
import { useNow } from '../../hooks/useNow';
import { useStore, useStoreSelector } from '../../hooks/useSilentObserver';
import type { LiveSession } from '../../lib/live/session';
import type { PillTone } from '../../lib/statusPill';
import { parsePillDraftKey, pillDraftKey, pillView } from '../../lib/statusPill';
import { formatElapsed } from '../../lib/time';

export const TONE_DOT: Record<PillTone, string> = {
  live: 'bg-live',
  accent: 'bg-accent',
  warn: 'bg-warn',
  danger: 'bg-danger',
  muted: 'bg-muted',
};

function Elapsed({ startedAt }: { startedAt: number }) {
  const now = useNow();
  if (!now) return null;
  return <span className="tabular-nums text-muted">{formatElapsed(now - startedAt)}</span>;
}

function Meters({ levels, active, labels }: { levels: Float32Array; active: boolean; labels: boolean }) {
  const you = useRef<HTMLSpanElement>(null);
  const them = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const a = you.current;
    const b = them.current;
    if (!a || !b) return;
    if (!active) {
      a.style.setProperty('--level', '0');
      b.style.setProperty('--level', '0');
      return;
    }
    let raf = 0;
    let lastA = -1;
    let lastB = -1;
    const tick = () => {
      const va = Math.round(levels[0] * 40) / 40; // quantized: fewer style writes
      const vb = Math.round(levels[1] * 40) / 40;
      if (va !== lastA) a.style.setProperty('--level', String((lastA = va)));
      if (vb !== lastB) b.style.setProperty('--level', String((lastB = vb)));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [levels, active]);

  return (
    <span className="flex items-center gap-2.5 border-l border-line pl-2.5" aria-hidden>
      <span className="flex items-center gap-1">
        <span ref={you} className="meter" />
        {labels && <span className="text-[0.7rem] text-muted">Mic</span>}
      </span>
      <span className="flex items-center gap-1">
        <span ref={them} className="meter" />
        {labels && <span className="text-[0.7rem] text-muted">Meeting</span>}
      </span>
    </span>
  );
}

export const StatusPill = memo(function StatusPill({ session, compact = false }: { session: LiveSession; compact?: boolean }) {
  const status = useStore(session.stores.status);
  // A primitive key: the pill re-renders when the draft starts/ends, not per token.
  const draftKey = useStoreSelector(session.stores.advice, (s) => pillDraftKey(s.draft));
  const view = pillView(status, parsePillDraftKey(draftKey));

  return (
    <div
      className={`relative inline-flex h-9 max-w-full items-center gap-2 rounded-full border border-line bg-surface px-3.5 text-sm ${
        view.drafting ? 'pill-drafting' : ''
      }`}
      title={status.error ?? undefined}
    >
      {view.flashKey && <span key={view.flashKey} className="pill-flash pointer-events-none absolute inset-0 rounded-full" aria-hidden />}
      <span className={`h-2 w-2 shrink-0 rounded-full ${TONE_DOT[view.tone]}`} aria-hidden />
      <span className="truncate font-medium">{view.label}</span>
      {view.elapsed && status.startedAt && !compact && (
        <>
          <span className="text-muted" aria-hidden>
            ·
          </span>
          <Elapsed startedAt={status.startedAt} />
        </>
      )}
      <Meters levels={session.levels} active={view.meters} labels={!compact} />
    </div>
  );
});
