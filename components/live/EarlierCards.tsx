'use client';
// Shows at least two flash cards on the screen: Card 1 is HeroCard (live / draft),
// and Card 2 is the previous flash card (Card #N-1) rendered as a full, readable flash card.
// Earlier cards (Card #N-2 and older) remain as one-line gists below (newest first).
import { memo, useId, useState } from 'react';
import {
  Check,
  ChevronRight,
  Copy,
  CornerDownRight,
  Eye,
  MessageSquare,
  ThumbsDown,
  ThumbsUp,
  Zap,
} from 'lucide-react';
import { useSlowNow } from '../../hooks/useNow';
import { useStoreSelector } from '../../hooks/useSilentObserver';
import type { SelectionState } from '../../lib/cardSelection';
import { resolveFlashCards } from '../../lib/cardSelection';
import { SIGNAL_LABEL } from '../../lib/audienceSignals';
import type { LiveSession } from '../../lib/live/session';
import { formatAgo, formatShortTime } from '../../lib/time';
import type { ConsultantCard, TriggerReason } from '../../types';
import { RichText } from '../ui/RichText';
import { CardTypeBadge } from './CardTypeBadge';
import { cardClipboardText } from './HeroCard';

const REASON_LABEL: Record<TriggerReason, string> = {
  question_detected: 'Question',
  room_signal: 'Room',
  proactive: 'Proactive',
  manual: 'You asked',
  timer: 'Check-in',
};

function reasonLabel(card: Pick<ConsultantCard, 'reason' | 'signalKind'>): string {
  return card.reason === 'room_signal' && card.signalKind ? SIGNAL_LABEL[card.signalKind] : REASON_LABEL[card.reason];
}

interface PreviousCardProps {
  card: ConsultantCard;
  number: number;
  session: LiveSession;
  onGoDeeper?: (cardId: string) => void;
}

const PreviousCard = memo(function PreviousCard({
  card,
  number,
  session,
  onGoDeeper,
}: PreviousCardProps) {
  const now = useSlowNow();
  const [copied, setCopied] = useState(false);

  const copy = (button: HTMLElement) => {
    const win = button.ownerDocument.defaultView ?? window;
    void win.navigator.clipboard.writeText(cardClipboardText(card)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_200);
    });
  };

  return (
    <section
      data-hero-card
      aria-label={`Previous suggestion: Card ${number}`}
      className="panel relative border-line bg-surface/90"
    >
      <header className="flex items-center gap-2 px-5 pt-4 text-xs">
        <span className="tabular-nums text-muted" title={`Card ${number} of this meeting`}>
          #{number}
        </span>
        <span className="font-semibold uppercase tracking-wider text-muted">Previous</span>
        {card.cardType ? (
          <CardTypeBadge type={card.cardType} score={card.score} />
        ) : (
          <span className="chip px-2 py-0 text-[0.7rem]">{reasonLabel(card)}</span>
        )}
        <span className="ml-auto flex items-center gap-2 tabular-nums text-muted">
          <span>{formatAgo(card.createdAt, now || card.createdAt)}</span>
          {card.latencyMs !== undefined && (
            <span className="inline-flex items-center gap-0.5" title="Time from trigger to first words">
              <Zap className="h-3 w-3" aria-hidden />
              {(card.latencyMs / 1000).toFixed(1)}s
            </span>
          )}
        </span>
      </header>

      <div className="px-5 pb-4 pt-2">
        {card.replyingTo && (
          <p className="mb-2 flex items-start gap-1.5 text-sm text-muted">
            <CornerDownRight className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="line-clamp-2">
              Replying to <span className="font-medium text-fg">{card.replyingTo.speaker}</span>: “{card.replyingTo.quote}”
            </span>
          </p>
        )}

        <h2 className="gist text-fg/90">{card.gist}</h2>

        <div className="mt-3">
          <RichText text={card.script} className="script" />
        </div>
      </div>

      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
        {(card.grounding === 'docs' || Boolean(card.sources?.length)) && (
          <span className="chip border-live/40 bg-live/10 text-live">Verified via sources</span>
        )}
        {card.mode === 'ask_first' && (
          <span className="chip border-warn/50 bg-warn/10 text-warn">Ask first</span>
        )}
        {(card.mode === 'defer' || card.grounding === 'unverified') && (
          <span className="chip border-danger/40 bg-danger/10 text-danger">Unverified — park it</span>
        )}
        {card.grounding === 'memory' && !card.sources?.length && <span className="chip">Grounded in project memory</span>}
        {card.grounding === 'general' && !card.sources?.length && (
          <span className="chip border-warn/40 text-warn">Unverified recall</span>
        )}
        {card.sources && card.sources.length > 0 && (
          <span className="chip max-w-xs truncate text-muted" title={card.sources.join('\n')}>
            {card.sources[0]}
            {card.sources.length > 1 ? ` +${card.sources.length - 1}` : ''}
          </span>
        )}
        {card.heardUnclearly && (
          <span className="chip border-warn/50 text-warn" title="Low transcription confidence on the question">
            Heard unclearly — verify
          </span>
        )}
        {card.usedInSpeech?.matched && (
          <span
            className="chip border-live/40 bg-live/10 text-live"
            title={`Matched in your speech ${card.usedInSpeech.delaySec}s later`}
          >
            <Check className="h-3 w-3" aria-hidden /> Spoken
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="icon-action"
            onClick={(e) => copy(e.currentTarget)}
            aria-label="Copy card"
            title="Copy card"
          >
            {copied ? <Check className="h-4 w-4 text-live" /> : <Copy className="h-4 w-4" />}
          </button>
          {onGoDeeper && (
            <button
              type="button"
              className="btn-quiet h-8 px-2"
              onClick={() => onGoDeeper(card.id)}
              title="Continue in chat"
            >
              <MessageSquare className="h-4 w-4" aria-hidden /> Go deeper
            </button>
          )}
          <button
            type="button"
            className={`btn-quiet h-8 px-2 text-xs ${card.feedback === 'up' ? 'bg-live/15 text-live hover:bg-live/20' : ''}`}
            aria-pressed={card.feedback === 'up'}
            aria-label="Mark Useful"
            title="Useful"
            onClick={() => session.setFeedback(card.id, card.feedback === 'up' ? undefined : 'up')}
          >
            <ThumbsUp className="h-3.5 w-3.5" aria-hidden /> Useful
          </button>
          <button
            type="button"
            className={`btn-quiet h-8 px-2 text-xs ${card.feedback === 'down' ? 'bg-danger/15 text-danger hover:bg-danger/20' : ''}`}
            aria-pressed={card.feedback === 'down'}
            aria-label="Mark Noise"
            title="Noise · mute topic 5m"
            onClick={() => session.setFeedback(card.id, card.feedback === 'down' ? undefined : 'down')}
          >
            <ThumbsDown className="h-3.5 w-3.5" aria-hidden /> Noise
          </button>
        </div>
      </footer>
    </section>
  );
});

const EarlierRow = memo(function EarlierRow({
  card,
  number,
  viewing,
  onSelect,
}: {
  card: ConsultantCard;
  number: number;
  viewing: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <li className="cv-row-sm">
      <button
        type="button"
        onClick={() => onSelect(card.id)}
        aria-current={viewing ? 'true' : undefined}
        className={`group flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors ${
          viewing ? 'border-accent/60 bg-accent/10 text-fg' : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-fg'
        }`}
      >
        {viewing ? (
          <Eye className="h-4 w-4 shrink-0 text-accent" aria-hidden />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0 opacity-60 group-hover:opacity-100" aria-hidden />
        )}
        <span className="w-7 shrink-0 text-xs tabular-nums text-muted">#{number}</span>
        {card.cardType && <CardTypeBadge type={card.cardType} compact />}
        <span className="min-w-0 flex-1 truncate">{card.gist}</span>
        {viewing && <span className="shrink-0 text-xs font-medium text-accent">Viewing</span>}
        {card.feedback === 'up' && <ThumbsUp className="h-3.5 w-3.5 shrink-0 text-live" aria-label="Marked helpful" />}
        {card.feedback === 'down' && <ThumbsDown className="h-3.5 w-3.5 shrink-0 text-danger" aria-label="Marked not helpful" />}
        <time className="shrink-0 text-xs tabular-nums">{formatShortTime(card.createdAt)}</time>
      </button>
    </li>
  );
});

export interface EarlierCardsProps {
  session: LiveSession;
  selection: SelectionState;
  onSelect: (id: string) => void;
  onGoDeeper?: (cardId: string) => void;
}

export const EarlierCards = memo(function EarlierCards({
  session,
  selection,
  onSelect,
  onGoDeeper,
}: EarlierCardsProps) {
  const headingId = useId();
  const cards = useStoreSelector(session.stores.advice, (s) => s.cards);
  // Only whether a draft exists matters here (not every streamed token).
  const hasDraft = useStoreSelector(session.stores.advice, (s) => s.draft !== null);
  const { hero, secondCard, older } = resolveFlashCards(cards, hasDraft, selection);

  if (!secondCard && !older.length) return null;

  const viewingId = hero.kind === 'card' && hero.pinned ? hero.card.id : null;
  const numberOf = new Map(cards.map((c, i) => [c.id, i + 1]));

  return (
    <div className="space-y-4">
      {secondCard && (
        <PreviousCard
          key={secondCard.id}
          card={secondCard}
          number={numberOf.get(secondCard.id) ?? 0}
          session={session}
          onGoDeeper={onGoDeeper}
        />
      )}
      {older.length > 0 && (
        <section aria-labelledby={headingId} className="space-y-2">
          <h3 id={headingId} className="flex items-baseline gap-2 px-1 text-xs font-semibold uppercase tracking-wider text-muted">
            Earlier <span className="font-normal normal-case tracking-normal">· newest first</span>
          </h3>
          <ul className="space-y-1.5">
            {older.map((card) => (
              <EarlierRow
                key={card.id}
                card={card}
                number={numberOf.get(card.id) ?? 0}
                viewing={card.id === viewingId}
                onSelect={onSelect}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
});
