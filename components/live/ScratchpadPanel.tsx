'use client';
// Granola/Yogurt-style live scratchpad: jot rough bullets during the call,
// and Sidekick weaves them together with the transcript into the final minutes.
import { StickyNote, Trash2 } from 'lucide-react';
import { useStore } from '../../hooks/useSilentObserver';
import type { LiveSession } from '../../lib/live/session';

export function ScratchpadPanel({ session }: { session: LiveSession }) {
  const notes = useStore(session.stores.scratchpad);
  const lineCount = notes.trim() ? notes.trim().split(/\r?\n/).filter((l) => l.trim()).length : 0;

  return (
    <div className="flex h-full min-h-0 flex-col py-3">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <StickyNote className="h-4 w-4 text-accent" aria-hidden />
          <h2 className="text-sm font-semibold text-fg">My live notes</h2>
          {lineCount > 0 && (
            <span className="chip py-0 text-[11px] tabular-nums">
              {lineCount} {lineCount === 1 ? 'note' : 'notes'}
            </span>
          )}
        </div>
        {notes.trim() && (
          <button
            type="button"
            className="btn-quiet h-7 px-2 text-xs text-muted hover:text-danger"
            onClick={() => session.setScratchpad('')}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden /> Clear
          </button>
        )}
      </div>

      <p className="mb-2.5 text-xs leading-relaxed text-muted">
        Jot quick bullets, key numbers, or follow-ups while listening — Sidekick automatically preserves and expands your notes with
        transcript evidence when writing the final minutes.
      </p>

      <textarea
        value={notes}
        onChange={(e) => session.setScratchpad(e.target.value)}
        placeholder={'- Confirmed Q4 launch deadline\n- Follow up with Priya on the security review\n- Check the renewal pricing tier…'}
        aria-label="My live meeting notes"
        className="field scroll-thin min-h-0 flex-1 resize-none font-mono text-sm leading-relaxed"
      />
    </div>
  );
}
