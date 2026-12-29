'use client';
// The hero slot: the streaming draft or the newest card, gist first, script below.
// One <section> keyed by card id serves both the draft and the finished card, so the
// arrival glow plays once (at the first visible token) and never re-plays at the end.
import { useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  CornerDownRight,
  Ear,
  HelpCircle,
  MessageSquare,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
  X,
  Zap,
} from 'lucide-react';
import { useSlowNow } from '../../hooks/useNow';
import { useSmoothText } from '../../hooks/useSmoothText';
import { useStoreSelector } from '../../hooks/useSilentObserver';
import { SIGNAL_LABEL } from '../../lib/audienceSignals';
import type { HeroContent, SelectionState } from '../../lib/cardSelection';
import { heroContent, resolveHero } from '../../lib/cardSelection';
import type { LiveSession } from '../../lib/live/session';
import { toPlainText } from '../../lib/richText';
import { formatAgo, formatShortTime } from '../../lib/time';
import type { ConsultantCard, TriggerReason } from '../../types';
import { RichText } from '../ui/RichText';
import { CARD_TYPE_META, CardTypeBadge } from './CardTypeBadge';

const REASON_LABEL: Record<TriggerReason, string> = {
  question_detected: 'Question',
  room_signal: 'Room',
  proactive: 'Proactive',
  manual: 'You asked',
  timer: 'Check-in',
};

/** Chip text: room cards name the cue ("New in the room"), the rest the trigger. */
function reasonLabel(c: Pick<HeroContent, 'reason' | 'signalKind'>): string {
  return c.reason === 'room_signal' && c.signalKind ? SIGNAL_LABEL[c.signalKind] : REASON_LABEL[c.reason];
}

export function cardClipboardText(card: Pick<ConsultantCard, 'gist' | 'script'>): string {
  return `${card.gist}\n\n${toPlainText(card.script)}`;
}

interface HeroCardProps {
  session: LiveSession;
  selection: SelectionState;
  running: boolean;
  onBackToLatest: () => void;
  onDismiss: () => void;
  onShowLast: () => void;
  onGoDeeper: (cardId: string) => void;
  onAnswerNow: () => void;
}

export function HeroCard({ session, selection, running, onBackToLatest, onDismiss, onShowLast, onGoDeeper, onAnswerNow }: HeroCardProps) {
  const cards = useStoreSelector(session.stores.advice, (s) => s.cards);
  const draft = useStoreSelector(session.stores.advice, (s) => s.draft);
  const error = useStoreSelector(session.stores.advice, (s) => s.error);
  const queued = useStoreSelector(session.stores.advice, (s) => s.queued);
  const proactive = useStoreSelector(session.stores.advice, (s) => s.proactive);
  const phase = useStoreSelector(session.stores.status, (s) => s.phase);
  const alerts = useStoreSelector(session.stores.factCheck, (s) => s.alerts);
  const activeAlert = alerts.find((a) => !a.dismissed) ?? null;
  const { slot, newer } = resolveHero(cards, Boolean(draft), selection);
  const content = heroContent(slot, draft);

  return (
    <div className="space-y-3">
      {activeAlert && (
        <div
          role="alert"
          data-factcheck-alert
          className="rounded-xl border border-danger/50 bg-danger/10 px-4 py-3 text-sm shadow-sm"
        >
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-danger">Correction alert</span>
                <span className="text-xs text-muted line-clamp-1">You said: “{activeAlert.claim}”</span>
              </div>
              <p className="text-xs leading-relaxed text-fg">{activeAlert.correction}</p>
              <p className="rounded-lg border border-danger/30 bg-surface px-3 py-2 text-sm font-medium text-fg">
                <span className="mr-1.5 text-xs font-semibold uppercase tracking-wider text-danger">Say:</span>
                {activeAlert.say}
              </p>
              {activeAlert.sources && activeAlert.sources.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {activeAlert.sources.map((src) => (
                    <span key={src} className="chip px-2 py-0 text-[0.7rem] text-muted">
                      {src}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              className="icon-action h-7 w-7 shrink-0"
              onClick={() => session.dismissFactCheck(activeAlert.id)}
              aria-label="Dismiss correction alert"
              title="Dismiss"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-start gap-3 rounded-xl border border-danger/40 bg-danger/10 px-4 py-3 text-sm">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
          <p className="flex-1">{error}</p>
          <button type="button" className="btn-ghost h-8" onClick={() => session.retryAdvice()}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden /> Retry
          </button>
          <button type="button" className="icon-action h-8 w-8" onClick={() => session.dismissAdviceError()} aria-label="Dismiss error">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {content ? (
        <HeroPanel
          key={content.visible ? content.id : `pending-${content.id}`}
          session={session}
          content={content}
          number={slot.kind === 'card' ? slot.index + 1 : cards.length + 1}
          pinned={slot.kind === 'card' && slot.pinned}
          newer={newer}
          newAnswerWaiting={Boolean(selection.held)}
          askedBy={draft && content.streaming ? draft.askedBy : undefined}
          onBackToLatest={onBackToLatest}
          onDismiss={onDismiss}
          onGoDeeper={onGoDeeper}
        />
      ) : (
        <EmptyHero
          running={running}
          ended={phase === 'stopped'}
          dismissed={slot.kind === 'empty' && slot.dismissed}
          proactive={proactive}
          onShowLast={onShowLast}
          onAnswerNow={onAnswerNow}
        />
      )}

      {content && running && (proactive.scanning || proactive.probedCount > 0) && (
        <p data-proactive-status className="flex items-center gap-2 px-1 text-xs text-muted">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${proactive.scanning ? 'animate-pulse bg-accent' : 'bg-live/80'}`}
            aria-hidden
          />
          <span>{formatProactiveStatus(proactive)}</span>
        </p>
      )}

      {queued && (
        <p className="px-1 text-xs text-muted">
          Up next: {queued.askedBy ? `question from ${queued.askedBy}` : 'your request'}
          {queued.question ? ` — “${queued.question}”` : ''}
        </p>
      )}
    </div>
  );
}

interface HeroPanelProps {
  session: LiveSession;
  content: HeroContent;
  /** 1-based position in the meeting; matches the numbers in Earlier. */
  number: number;
  pinned: boolean;
  newer: boolean;
  newAnswerWaiting: boolean;
  askedBy?: string;
  onBackToLatest: () => void;
  onDismiss: () => void;
  onGoDeeper: (cardId: string) => void;
}

function HeroPanel({ session, content, number, pinned, newer, newAnswerWaiting, askedBy, onBackToLatest, onDismiss, onGoDeeper }: HeroPanelProps) {
  const now = useSlowNow();
  const [copied, setCopied] = useState(false);
  const smoothScript = useSmoothText(content.script, content.streaming);
  const card = content.card;
  const live = !pinned;
  const arrive = live && content.visible;

  const copy = (button: HTMLElement) => {
    if (!card) return;
    const win = button.ownerDocument.defaultView ?? window;
    void win.navigator.clipboard.writeText(cardClipboardText(card)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_200);
    });
  };

  const label = content.streaming
    ? content.visible
      ? content.verified
        ? 'Verifying'
        : 'Drafting'
      : content.verified
        ? 'Searching sources…'
        : content.reason === 'question_detected'
          ? `Question from ${askedBy || 'someone'}`
          : content.reason === 'proactive'
            ? content.cardType === 'value_pitch'
              ? 'Shine moment'
              : content.cardType === 'decision_drift'
                ? 'Goal drift'
                : content.cardType === 'architecture_risk'
                  ? 'Hidden risk'
                  : 'Proactive'
            : content.reason === 'room_signal'
              ? content.signalKind === 'self_framing'
                ? 'Your brief'
                : content.signalKind === 'coach_nudge'
                  ? 'Coach · level-set'
                  : `Reading the room · ${askedBy || 'someone'}`
              : 'Drafting'
    : pinned
      ? `Viewing · ${formatShortTime(card?.createdAt ?? 0)}`
      : 'Now';

  const isAskFirst = content.mode === 'ask_first';
  const isDefer = content.mode === 'defer' || content.grounding === 'unverified';
  const isDocsVerified = content.grounding === 'docs' || Boolean(content.sources && content.sources.length > 0);
  const panelBorder = pinned
    ? 'border-line'
    : isDefer
      ? 'border-danger/50'
      : isAskFirst
        ? 'border-warn/60'
        : content.cardType && content.cardType !== 'direct_question'
          ? CARD_TYPE_META[content.cardType].borderClass
          : isDocsVerified
            ? 'border-live/50'
            : 'border-accent/40';

  return (
    <section
      data-hero-card
      aria-busy={content.streaming}
      aria-label="Suggested reply"
      className={`panel relative ${arrive ? 'card-arrive' : 'rise-in'} ${panelBorder}`}
    >
      <header className="flex items-center gap-2 px-5 pt-4 text-xs">
        <span className="tabular-nums text-muted" title={`Card ${number} of this meeting`}>
          #{number}
        </span>
        <span className={`font-semibold uppercase tracking-wider ${pinned ? 'text-muted' : 'text-accent'}`}>{label}</span>
        {content.cardType ? (
          <CardTypeBadge type={content.cardType} score={content.score} />
        ) : (
          <span className="chip px-2 py-0 text-[0.7rem]">{reasonLabel(content)}</span>
        )}
        {isAskFirst && (
          <span className="chip border-warn/60 bg-warn/10 px-2 py-0 text-[0.7rem] font-medium text-warn">
            <HelpCircle className="h-3 w-3" aria-hidden /> Ask first
          </span>
        )}
        {isDefer && (
          <span className="chip border-danger/50 bg-danger/10 px-2 py-0 text-[0.7rem] font-medium text-danger">
            <ShieldAlert className="h-3 w-3" aria-hidden /> Unverified — park it
          </span>
        )}
        {!isDefer && !isAskFirst && isDocsVerified && (
          <span className="chip border-live/50 bg-live/10 px-2 py-0 text-[0.7rem] font-medium text-live">
            <ShieldCheck className="h-3 w-3" aria-hidden /> Docs verified
          </span>
        )}
        <span className="ml-auto flex items-center gap-2 tabular-nums text-muted">
          {pinned && newer ? (
            newAnswerWaiting ? (
              <button
                type="button"
                className="chip nudge border-accent bg-accent/15 font-medium text-accent hover:bg-accent/25"
                onClick={onBackToLatest}
                title="A new answer is ready (⌥→)"
              >
                New answer <ChevronRight className="h-3 w-3" aria-hidden />
              </button>
            ) : (
              <button type="button" className="chip border-accent/50 text-accent hover:bg-accent/10" onClick={onBackToLatest} title="Back to the latest card">
                Latest <ChevronRight className="h-3 w-3" aria-hidden />
              </button>
            )
          ) : null}
          {card && (
            <>
              <span>{formatAgo(card.createdAt, now || card.createdAt)}</span>
              {card.latencyMs !== undefined && (
                <span className="inline-flex items-center gap-0.5" title="Time from trigger to first words">
                  <Zap className="h-3 w-3" aria-hidden />
                  {(card.latencyMs / 1000).toFixed(1)}s
                </span>
              )}
            </>
          )}
        </span>
      </header>

      <div className="px-5 pb-4 pt-2">
        {content.replyingTo && (
          <p className="mb-2 flex items-start gap-1.5 text-sm text-muted">
            <CornerDownRight className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="line-clamp-2">
              Replying to <span className="font-medium text-fg">{content.replyingTo.speaker}</span>: “{content.replyingTo.quote}”
            </span>
          </p>
        )}

        {content.streaming && content.holdPrompt && (
          <div
            data-hold-prompt
            className={`mb-3 rounded-lg border px-3.5 py-2.5 text-sm transition-opacity ${
              content.visible
                ? 'border-line bg-surface-2/60 opacity-75'
                : 'border-warn/50 bg-warn/10'
            }`}
          >
            <p
              className={`mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider ${
                content.visible ? 'text-muted' : 'text-warn'
              }`}
            >
              <HelpCircle className="h-3.5 w-3.5" aria-hidden />
              {content.visible ? 'Opener · verified answer ready below' : 'Say right now while verifying (safe bridge)'}
            </p>
            <p className="font-medium text-fg">{content.holdPrompt}</p>
          </div>
        )}

        {content.gist ? (
          <h2 className="gist">{content.gist}</h2>
        ) : (
          <div className="space-y-2">
            {content.streaming && content.verified && (
              <p className="flex items-center gap-2 text-xs text-muted">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" aria-hidden />
                Verifying direction, names, and sources before answering…
              </p>
            )}
            <div className="skeleton h-6 w-3/4" aria-hidden />
          </div>
        )}

        <div className="mt-3">
          {content.script ? (
            <RichText text={smoothScript} className="script" caret={content.streaming} />
          ) : (
            <div className="space-y-2" aria-hidden>
              <div className="skeleton h-4 w-full" />
              <div className="skeleton h-4 w-11/12" />
              <div className="skeleton h-4 w-2/3" />
            </div>
          )}
        </div>
      </div>

      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
        {isDocsVerified && (
          <span className="chip border-live/40 bg-live/10 text-live">
            <ShieldCheck className="h-3 w-3" aria-hidden /> Verified via sources
          </span>
        )}
        {!isDocsVerified && content.grounding === 'memory' && (
          <span className="chip border-accent/40 text-accent">Grounded in project memory</span>
        )}
        {!isDocsVerified && content.grounding === 'general' && (
          <span className="chip border-warn/40 text-warn" title="Generated from model recall without live doc search">
            Unverified recall — double-check
          </span>
        )}
        {content.grounding === 'unverified' && (
          <span className="chip border-danger/40 text-danger">Unverified — defer &amp; confirm</span>
        )}
        {content.sources && content.sources.length > 0 && (
          <span
            className="chip max-w-xs truncate text-muted"
            title={content.sources.join('\n')}
          >
            {content.sources[0]}
            {content.sources.length > 1 ? ` +${content.sources.length - 1}` : ''}
          </span>
        )}
        {card?.heardUnclearly && (
          <span className="chip border-warn/50 text-warn" title="Low transcription confidence on the question">
            Heard unclearly — verify
          </span>
        )}
        {card?.usedInSpeech?.matched && (
          <span
            data-used-in-speech
            className="chip border-live/40 bg-live/10 text-live"
            title={`Matched in your speech ${card.usedInSpeech.delaySec}s later (${Math.round(card.usedInSpeech.overlapScore * 100)}% overlap)`}
          >
            <Check className="h-3 w-3" aria-hidden /> Spoken
          </span>
        )}
        {content.streaming && <span className="text-xs text-muted">Writing…</span>}
        <div className="ml-auto flex items-center gap-1">
          {card && (
            <>
              <button type="button" className="icon-action" onClick={(e) => copy(e.currentTarget)} aria-label="Copy card (⌥C)" title="Copy (⌥C)">
                {copied ? <Check className="h-4 w-4 text-live" /> : <Copy className="h-4 w-4" />}
              </button>
              <button type="button" className="btn-quiet h-8 px-2" onClick={() => onGoDeeper(card.id)} title="Continue in chat">
                <MessageSquare className="h-4 w-4" aria-hidden /> Go deeper
              </button>
              <button
                type="button"
                className={`btn-quiet h-8 px-2 text-xs ${card.feedback === 'up' ? 'bg-live/15 text-live hover:bg-live/20' : ''}`}
                aria-pressed={card.feedback === 'up'}
                aria-label="Mark Useful (⌥U)"
                title="Useful (⌥U)"
                onClick={() => session.setFeedback(card.id, card.feedback === 'up' ? undefined : 'up')}
              >
                <ThumbsUp className="h-3.5 w-3.5" aria-hidden /> Useful
              </button>
              <button
                type="button"
                className={`btn-quiet h-8 px-2 text-xs ${card.feedback === 'down' ? 'bg-danger/15 text-danger hover:bg-danger/20' : ''}`}
                aria-pressed={card.feedback === 'down'}
                aria-label="Mark Noise (⌥N)"
                title="Noise · mute topic 5m (⌥N)"
                onClick={() => session.setFeedback(card.id, card.feedback === 'down' ? undefined : 'down')}
              >
                <ThumbsDown className="h-3.5 w-3.5" aria-hidden /> Noise
              </button>
              <button type="button" className="icon-action" onClick={onDismiss} aria-label="Dismiss to Earlier (Esc)" title="Dismiss (Esc)">
                <X className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </footer>
    </section>
  );
}

function formatProactiveStatus(p: {
  scanning: boolean;
  probedCount: number;
  lastScore: number | null;
  lastReason: string | null;
}): string {
  if (p.scanning) {
    return p.probedCount > 0
      ? `Scanning latest turn… (${p.probedCount} checked)`
      : 'Scanning latest turn for shine moments…';
  }
  if (p.probedCount === 0) return 'Proactive scan ready · waiting for a substantive turn';
  const turns = p.probedCount === 1 ? '1 turn' : `${p.probedCount} turns`;
  const reasonLabel =
    p.lastReason === 'fired'
      ? 'card fired'
      : p.lastReason === 'topic_cooldown'
        ? 'topic cooldown'
        : p.lastReason === 'duplicate_card'
          ? 'already covered'
          : p.lastReason === 'global_pacing'
            ? 'pacing'
            : 'below bar';
  const scorePart = p.lastScore !== null ? ` · last ${p.lastScore}/5 (${reasonLabel})` : '';
  return `Proactive scan active · ${turns} checked${scorePart}`;
}

function EmptyHero({
  running,
  ended,
  dismissed,
  proactive,
  onShowLast,
  onAnswerNow,
}: {
  running: boolean;
  ended: boolean;
  dismissed: boolean;
  proactive: { scanning: boolean; probedCount: number; lastScore: number | null; lastReason: string | null };
  onShowLast: () => void;
  onAnswerNow: () => void;
}) {
  const title = running ? 'Listening for questions & shine moments' : ended ? 'Meeting ended' : 'Not listening';
  const body = running
    ? 'Direct questions and high-signal proactive moments (score >= 4/5) appear here automatically. Press ⌘↵ anytime for a suggestion now.'
    : ended
      ? 'You can still ask for a card from the transcript, chat with Sidekick, or generate the minutes with End.'
      : 'Start listening to get live suggestions. You can still ask for a card from what’s been said so far.';
  return (
    <section className="panel flex flex-col items-center gap-3 px-6 py-12 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-full bg-accent/10 text-accent">
        <Ear className="h-5 w-5" aria-hidden />
      </div>
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="max-w-md text-sm text-muted">{body}</p>
      {running && (
        <p data-proactive-status className="chip px-2.5 py-1 text-xs text-muted">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${proactive.scanning ? 'animate-pulse bg-accent' : 'bg-live'}`}
            aria-hidden
          />
          {formatProactiveStatus(proactive)}
        </p>
      )}
      <div className="flex flex-wrap justify-center gap-2">
        <button type="button" className="btn-ghost" onClick={onAnswerNow}>
          <Zap className="h-4 w-4" aria-hidden /> Answer now
        </button>
        {dismissed && (
          <button type="button" className="btn-quiet" onClick={onShowLast}>
            Show the last card
          </button>
        )}
      </div>
    </section>
  );
}
