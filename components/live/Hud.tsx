'use client';
// Heads-up display, rendered into the always-on-top Document PiP window through a
// portal. The main tab is hidden while you're on Meet and its rAF doesn't run, so the
// HUD has no rAF meters: status is a dot + label, and the card re-renders as it streams.
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, ChevronRight, CornerDownRight, HelpCircle, ShieldAlert, ShieldCheck, ThumbsDown, ThumbsUp, X, Zap } from 'lucide-react';
import { useStore } from '../../hooks/useSilentObserver';
import type { SelectionState } from '../../lib/cardSelection';
import { heroContent, resolveHero } from '../../lib/cardSelection';
import type { LiveSession } from '../../lib/live/session';
import { pillView } from '../../lib/statusPill';
import { RichText } from '../ui/RichText';
import { CardTypeBadge } from './CardTypeBadge';
import { TONE_DOT } from './StatusPill';

interface HudProps {
  session: LiveSession;
  pipWindow: Window;
  selection: SelectionState;
  onPrev: () => void;
  onNext: () => void;
  onAnswerNow: () => void;
  onClose: () => void;
}

export function Hud({ pipWindow, ...rest }: HudProps) {
  return createPortal(<HudBody {...rest} />, pipWindow.document.body);
}

function HudBody({ session, selection, onPrev, onNext, onAnswerNow, onClose }: Omit<HudProps, 'pipWindow'>) {
  const status = useStore(session.stores.status);
  const advice = useStore(session.stores.advice);
  const factCheck = useStore(session.stores.factCheck);
  const activeAlert = factCheck.alerts.find((a) => !a.dismissed) ?? null;
  const { slot, canPrev, canNext, newer } = resolveHero(advice.cards, Boolean(advice.draft), selection);
  const content = heroContent(slot, advice.draft);
  const view = pillView(status, advice.draft);
  const held = slot.kind === 'card' && slot.pinned && newer && Boolean(selection.held);
  const isAskFirst = content?.mode === 'ask_first';
  const isDefer = content?.mode === 'defer' || content?.grounding === 'unverified';
  const isDocsVerified = content?.grounding === 'docs' || Boolean(content?.sources && content.sources.length > 0);

  return (
    <div className="flex h-screen flex-col gap-2 p-3" aria-live="polite">
      <div className="flex items-center gap-2 text-sm">
        <span className={`h-2 w-2 shrink-0 rounded-full ${TONE_DOT[view.tone]}`} aria-hidden />
        <span className="min-w-0 truncate font-medium">{view.label}</span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {held && (
            <button type="button" className="chip nudge mr-1 border-accent bg-accent/15 font-medium text-accent" onClick={onNext} title="Show the new answer (⌥→)">
              New answer <ChevronRight className="h-3 w-3" aria-hidden />
            </button>
          )}
          <button type="button" className="icon-action disabled:opacity-40" onClick={onPrev} disabled={!canPrev} aria-label="Previous card (⌥←)">
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button type="button" className="icon-action disabled:opacity-40" onClick={onNext} disabled={!canNext} aria-label="Next card (⌥→)">
            <ChevronRight className="h-4 w-4" />
          </button>
          <button type="button" className="btn-primary ml-1 h-8 px-2.5" onClick={onAnswerNow} disabled={Boolean(advice.draft)} title="Answer now (⌘↵)">
            <Zap className="h-3.5 w-3.5" aria-hidden /> {advice.draft ? (advice.draft.verified ? 'Verifying…' : 'Drafting…') : 'Answer now'}
          </button>
          <button type="button" className="icon-action" onClick={onClose} aria-label="Close heads-up display (⌥H)">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {activeAlert && (
        <div className="flex items-start gap-2 rounded-lg border border-danger/50 bg-danger/10 px-2.5 py-2 text-xs">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" aria-hidden />
          <div className="min-w-0 flex-1">
            <span className="font-semibold uppercase tracking-wider text-danger">Correction: </span>
            <span className="font-medium text-fg">{activeAlert.say}</span>
          </div>
          <button type="button" className="icon-action h-5 w-5" onClick={() => session.dismissFactCheck(activeAlert.id)} aria-label="Dismiss correction">
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {content ? (
        <div data-hero-card className="scroll-thin min-h-0 flex-1 overflow-y-auto pr-1">
          {content.replyingTo && (
            <p className="mb-1 flex items-start gap-1 text-xs text-muted">
              <CornerDownRight className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
              <span className="line-clamp-2">
                Replying to <span className="font-medium text-fg">{content.replyingTo.speaker}</span>: “{content.replyingTo.quote}”
              </span>
            </p>
          )}
          {content.streaming && content.holdPrompt && (
            <div
              className={`mb-2 rounded-lg border px-2.5 py-2 text-xs transition-opacity ${
                content.visible ? 'border-line bg-surface-2/60 opacity-75' : 'border-warn/50 bg-warn/10'
              }`}
            >
              <span className={`font-semibold uppercase tracking-wider ${content.visible ? 'text-muted' : 'text-warn'}`}>
                {content.visible ? 'Opener: ' : 'Say now (verifying): '}
              </span>
              <span className="font-medium text-fg">{content.holdPrompt}</span>
            </div>
          )}
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            {content.cardType && <CardTypeBadge type={content.cardType} compact score={content.score} />}
            {isAskFirst && (
              <span className="chip border-warn/60 bg-warn/10 px-1.5 py-0 text-[0.65rem] font-medium text-warn">
                <HelpCircle className="h-2.5 w-2.5" aria-hidden /> Ask first
              </span>
            )}
            {isDefer && (
              <span className="chip border-danger/50 bg-danger/10 px-1.5 py-0 text-[0.65rem] font-medium text-danger">
                <ShieldAlert className="h-2.5 w-2.5" aria-hidden /> Park it
              </span>
            )}
            {!isDefer && !isAskFirst && isDocsVerified && (
              <span className="chip border-live/50 bg-live/10 px-1.5 py-0 text-[0.65rem] font-medium text-live">
                <ShieldCheck className="h-2.5 w-2.5" aria-hidden /> Docs verified
              </span>
            )}
            {content.card?.usedInSpeech?.matched && (
              <span className="chip border-live/40 bg-live/10 px-1.5 py-0 text-[0.65rem] font-medium text-live">
                <Check className="h-2.5 w-2.5" aria-hidden /> Spoken
              </span>
            )}
            {content.card && (
              <span className="ml-auto flex items-center gap-0.5">
                <button
                  type="button"
                  className={`icon-action h-6 w-6 ${content.card.feedback === 'up' ? 'text-live' : ''}`}
                  aria-pressed={content.card.feedback === 'up'}
                  aria-label="Useful (⌥U)"
                  title="Useful (⌥U)"
                  onClick={() =>
                    session.setFeedback(content.card!.id, content.card!.feedback === 'up' ? undefined : 'up')
                  }
                >
                  <ThumbsUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  className={`icon-action h-6 w-6 ${content.card.feedback === 'down' ? 'text-danger' : ''}`}
                  aria-pressed={content.card.feedback === 'down'}
                  aria-label="Noise (⌥N)"
                  title="Noise · mute topic 5m (⌥N)"
                  onClick={() =>
                    session.setFeedback(content.card!.id, content.card!.feedback === 'down' ? undefined : 'down')
                  }
                >
                  <ThumbsDown className="h-3 w-3" />
                </button>
              </span>
            )}
          </div>
          {content.gist ? (
            <h2 className="gist">{content.gist}</h2>
          ) : (
            <div className="space-y-1.5">
              {content.streaming && content.verified && <p className="text-xs text-muted">Searching sources &amp; verifying…</p>}
              <div className="skeleton h-6 w-3/4" aria-hidden />
            </div>
          )}
          <div className="mt-2">
            {content.script ? (
              <RichText text={content.script} className="script" caret={content.streaming} />
            ) : (
              <div className="space-y-2" aria-hidden>
                <div className="skeleton h-4 w-full" />
                <div className="skeleton h-4 w-5/6" />
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-1.5 text-sm text-muted">
          <p>Listening for questions &amp; shine moments. Press ⌘↵ for a suggestion now.</p>
          {(advice.proactive.scanning || advice.proactive.probedCount > 0) && (
            <p className="flex items-center gap-1.5 text-xs">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${advice.proactive.scanning ? 'animate-pulse bg-accent' : 'bg-live'}`}
                aria-hidden
              />
              {advice.proactive.scanning
                ? 'Scanning latest turn…'
                : `Proactive scan active · ${advice.proactive.probedCount} checked${advice.proactive.lastScore !== null ? ` · last ${advice.proactive.lastScore}/5` : ''}`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
