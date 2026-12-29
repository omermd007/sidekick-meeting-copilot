'use client';
// Deliberate Coach panel: powered by Gemini 4 Neon + Google Search grounding.
// Runs ONLY when the user clicks Coach (⌥K) or submits a specific claim/focus to verify.
// Renders exclusively via React + RichText (never innerHTML).
import { memo, useState } from 'react';
import { Check, Compass, Copy, ShieldCheck, Square, Trash2 } from 'lucide-react';
import { useStore } from '../../hooks/useSilentObserver';
import { useSmoothText } from '../../hooks/useSmoothText';
import type { LiveSession } from '../../lib/live/session';
import { toPlainText } from '../../lib/richText';
import { formatShortTime } from '../../lib/time';
import type { CoachAnalysis } from '../../types';
import { GeminiSparkle } from '../ui/GoogleIcons';
import { RichText } from '../ui/RichText';

const COACH_CHIPS: { label: string; focus: string }[] = [
  {
    label: 'Verify my claims & quotas',
    focus: 'Re-verify every factual claim, number, limit, price, date, and product or policy distinction I stated on the call against authoritative sources and the project memory.',
  },
  {
    label: 'What did we miss?',
    focus: 'Compare the conversation so far against today’s Meeting Focus agenda and highlight any unresolved items or unanswered stakeholder asks.',
  },
  {
    label: 'Next talking points',
    focus: 'Give me the 3 highest-impact talking points or discovery questions I should bring up next.',
  },
];

interface AnalysisCardProps {
  analysis: CoachAnalysis;
  draftingCard: boolean;
  onDraftCard: (text: string) => void;
}

const AnalysisCard = memo(function AnalysisCard({ analysis, draftingCard, onDraftCard }: AnalysisCardProps) {
  const [copied, setCopied] = useState(false);
  const smoothContent = useSmoothText(analysis.content, Boolean(analysis.pending));

  const copy = (button: HTMLElement) => {
    const win = button.ownerDocument.defaultView ?? window;
    void win.navigator.clipboard.writeText(toPlainText(analysis.content)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_200);
    });
  };

  return (
    <article
      data-coach-analysis
      aria-busy={Boolean(analysis.pending)}
      className={`panel p-4 sm:p-5 ${analysis.error ? 'border-danger/40 bg-danger/10' : 'border-line bg-surface'}`}
    >
      <header className="mb-3 flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-semibold uppercase tracking-wider text-accent">
          <Compass className="h-3.5 w-3.5" aria-hidden /> Coach Readout
        </span>
        <span className="chip px-2 py-0 text-[0.7rem]">Gemini 4 Neon · Search</span>
        <span className="tabular-nums text-muted">{formatShortTime(analysis.createdAt)}</span>
        {!analysis.pending && !analysis.error && analysis.content && (
          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              className="chip border-accent/60 bg-accent/10 font-medium text-accent hover:bg-accent/20 disabled:opacity-50"
              disabled={draftingCard}
              onClick={() => onDraftCard(analysis.content)}
              title="Turn this Coach readout into a 90-word teleprompter card on Now"
            >
              <GeminiSparkle className="h-3 w-3" /> Draft card
            </button>
            <button
              type="button"
              className="btn-quiet h-7 px-2 text-xs"
              onClick={(e) => copy(e.currentTarget)}
              title="Copy Coach readout"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-live" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        )}
      </header>

      {analysis.focus && (
        <p className="mb-2.5 rounded-lg border border-line bg-surface-2/60 px-2.5 py-1.5 text-xs text-muted">
          <span className="font-medium text-fg">Focus:</span> {analysis.focus}
        </p>
      )}

      {analysis.pending && !analysis.content ? (
        <p className="flex items-center gap-2 py-2 text-sm text-muted" aria-live="polite">
          <span className="caret" /> Gemini 4 Neon is analyzing the transcript and verifying claims against authoritative sources…
        </p>
      ) : (
        <div className="text-sm leading-relaxed">
          <RichText text={smoothContent} caret={Boolean(analysis.pending)} />
        </div>
      )}
    </article>
  );
});

export function CoachPanel({
  session,
  draftingCard,
  onDraftCard,
}: {
  session: LiveSession;
  draftingCard: boolean;
  onDraftCard: (text: string) => void;
}) {
  const { analyses, streaming } = useStore(session.stores.coach);
  const [focus, setFocus] = useState('');

  const run = (customFocus?: string) => {
    if (streaming) return;
    const trimmed = customFocus?.trim();
    void session.runCoach(trimmed || undefined);
    if (customFocus !== undefined) setFocus('');
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b border-line py-3">
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run(focus);
          }}
        >
          <input
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
            placeholder="Optional: specific claim or topic to verify (e.g. 50 data stores per GE app)…"
            aria-label="Coach focus or claim to verify"
            className="field h-9 min-w-0 flex-1 text-sm"
          />
          {streaming ? (
            <button type="button" className="btn-ghost h-9 shrink-0" onClick={() => session.stopCoach()}>
              <Square className="h-3.5 w-3.5" aria-hidden /> Stop
            </button>
          ) : (
            <button type="submit" className="btn-primary h-9 shrink-0" title="Analyze transcript & verify claims (⌥K)">
              <Compass className="h-4 w-4" aria-hidden />
              {focus.trim() ? 'Verify & Coach' : 'Analyze now'}
              <kbd className="kbd ml-0.5 hidden sm:inline">⌥K</kbd>
            </button>
          )}
        </form>

        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
          {COACH_CHIPS.map((c) => (
            <button
              key={c.label}
              type="button"
              disabled={streaming}
              onClick={() => run(c.focus)}
              className="chip shrink-0 whitespace-nowrap py-1 transition-colors hover:border-accent/50 hover:text-fg disabled:opacity-50"
            >
              {c.label}
            </button>
          ))}
          {analyses.length > 0 && (
            <button
              type="button"
              disabled={streaming}
              onClick={() => session.clearCoach()}
              className="btn-quiet ml-auto h-7 shrink-0 px-2 text-xs"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden /> Clear
            </button>
          )}
        </div>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto py-4">
        {analyses.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-accent/10 text-accent">
              <ShieldCheck className="h-5 w-5" aria-hidden />
            </div>
            <h2 className="text-lg font-semibold">On-Demand Coach &amp; Fact-Checker</h2>
            <p className="max-w-md text-sm text-muted">
              Powered by <strong>Gemini 4 Neon</strong> with live Google Search grounding. Coach never interrupts on its own — click{' '}
              <strong>Analyze now</strong> (or press <kbd className="kbd">⌥K</kbd>) whenever you want a structured readout of the
              transcript, claim &amp; quota verification, and talking points to mention next.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {analyses.map((a) => (
              <AnalysisCard key={a.id} analysis={a} draftingCard={draftingCard} onDraftCard={onDraftCard} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
