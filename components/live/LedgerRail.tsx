'use client';
// Meeting ledger rail: current topic, decisions, action items, open questions.
// Updated by the ledger engine about every 90 s of talk; the previous ledger stays on
// screen while an update runs or if one fails.
import type { ReactNode } from 'react';
import { memo } from 'react';
import { Circle, CircleCheck, CircleQuestionMark, Copy, LoaderCircle, MessageCircleQuestionMark, PanelRightClose, Users, UsersRound } from 'lucide-react';
import { useSlowNow } from '../../hooks/useNow';
import { useStore } from '../../hooks/useSilentObserver';
import { isLedgerEmpty, isRoomEmpty, renderLedger } from '../../lib/ledger';
import type { LiveSession } from '../../lib/live/session';
import { formatAgo } from '../../lib/time';
import { toast } from '../ui/Toaster';

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">
        {title}
        {count !== undefined && <span className="ml-1.5 font-normal tabular-nums text-muted">{count}</span>}
      </h3>
      {children}
    </section>
  );
}

export const LedgerRail = memo(function LedgerRail({ session, onCollapse }: { session: LiveSession; onCollapse?: () => void }) {
  const { ledger, updatedAt, updating, error } = useStore(session.stores.ledger);
  const now = useSlowNow();
  const empty = isLedgerEmpty(ledger);

  const copy = () => {
    navigator.clipboard.writeText(renderLedger(ledger)).then(
      () => toast('Ledger copied.'),
      () => toast('Couldn’t copy the ledger.', 'error'),
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2">
        <h2 className="rail-title">Meeting Ledger</h2>
        <span className="flex items-center gap-1 text-xs text-muted" aria-live="polite">
          {updating ? (
            <>
              <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden /> Updating
            </>
          ) : updatedAt ? (
            formatAgo(updatedAt, now || updatedAt)
          ) : null}
        </span>
        <div className="ml-auto flex items-center">
          <button type="button" className="icon-action" onClick={copy} disabled={empty} aria-label="Copy ledger" title="Copy ledger">
            <Copy className="h-4 w-4" />
          </button>
          {onCollapse && (
            <button type="button" className="icon-action" onClick={onCollapse} aria-label="Hide ledger" title="Hide ledger">
              <PanelRightClose className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      <div className="scroll-thin min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 text-sm">
        {error && <p className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs">{error}</p>}
        {empty ? (
          <p className="text-muted">
            Decisions, action items and open questions collect here as the meeting goes, about every 90 seconds of conversation.
          </p>
        ) : (
          <>
            {ledger.room && !isRoomEmpty(ledger.room) && (
              <Section title="Who's here" count={ledger.room.participants.length || undefined}>
                {ledger.room.newcomersUnframed && (
                  <div className="space-y-1.5 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs">
                    <p>Newcomers present; nobody has framed the project for them yet.</p>
                    <button type="button" className="chip hover:text-fg" onClick={() => session.confirmRoomFramed()} title="Nobody here is new; stop the newcomer nudges">
                      <UsersRound className="h-3 w-3" aria-hidden /> Everyone&rsquo;s up to speed
                    </button>
                  </div>
                )}
                {ledger.room.participants.length > 0 && (
                  <ul className="space-y-1.5">
                    {ledger.room.participants.map((p, i) => (
                      <li key={i} className="flex items-start gap-2">
                        <Users className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
                        <span className="min-w-0">
                          <span className="font-medium">{p.name ?? p.label}</span>
                          {p.name && <span className="text-muted"> · {p.label}</span>}
                          {p.status !== 'core' && (
                            <span className={`chip ml-1.5 px-1.5 py-0 text-[0.65rem] ${p.status === 'new' ? 'border-warn/50 text-warn' : ''}`}>
                              {p.status === 'new' ? 'New' : 'Returning'}
                            </span>
                          )}
                          {(p.role || p.org) && <span className="block text-xs text-muted">{[p.role, p.org].filter(Boolean).join(' · ')}</span>}
                          {p.needs && <span className="block text-xs text-muted">Needs: {p.needs}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {ledger.room.pendingAsks.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-semibold text-muted">Waiting on you</p>
                    <ul className="space-y-1">
                      {ledger.room.pendingAsks.map((a, i) => (
                        <li key={i} className="flex gap-2 text-sm">
                          <MessageCircleQuestionMark className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
                          <span>
                            “{a.text}”{a.by && <span className="text-muted"> — {a.by}</span>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {ledger.room.dynamics && <p className="text-xs italic text-muted">{ledger.room.dynamics}</p>}
              </Section>
            )}
            {ledger.currentTopic && (
              <Section title="Now discussing">
                <p className="text-fg">{ledger.currentTopic}</p>
              </Section>
            )}
            {ledger.summary && (
              <Section title="So far">
                <p className="leading-relaxed text-muted">{ledger.summary}</p>
              </Section>
            )}
            {ledger.decisions.length > 0 && (
              <Section title="Decisions" count={ledger.decisions.length}>
                <ul className="space-y-2">
                  {ledger.decisions.map((d, i) => (
                    <li key={i} className="flex gap-2">
                      <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-live" aria-hidden />
                      <span>
                        {d.text}
                        {d.by && <span className="text-muted"> — {d.by}</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
            {ledger.actionItems.length > 0 && (
              <Section title="Action items" count={ledger.actionItems.length}>
                <ul className="space-y-2">
                  {ledger.actionItems.map((a, i) => (
                    <li key={i} className="flex gap-2">
                      <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
                      <span>
                        {a.task}
                        <span className="block text-xs text-muted">
                          Owner: {a.owner}
                          {a.due ? ` · due ${a.due}` : ''}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
            {ledger.openQuestions.length > 0 && (
              <Section title="Open questions" count={ledger.openQuestions.length}>
                <ul className="space-y-2">
                  {ledger.openQuestions.map((q, i) => (
                    <li key={i} className="flex gap-2">
                      <CircleQuestionMark className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
                      <span>
                        {q.text}
                        {q.askedBy && <span className="block text-xs text-muted">Asked by {q.askedBy}</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
            {ledger.closedTopics.length > 0 && (
              <Section title="Covered">
                <div className="flex flex-wrap gap-1.5">
                  {ledger.closedTopics.map((t, i) => (
                    <span key={i} className="chip">
                      {t}
                    </span>
                  ))}
                </div>
              </Section>
            )}
          </>
        )}
      </div>
    </div>
  );
});
