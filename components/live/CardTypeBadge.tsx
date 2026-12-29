'use client';
// Distinct visual badge per proactive / reactive CardType for 2-second glanceability.
import { GitCompareArrows, HelpCircle, Lightbulb, ShieldAlert } from 'lucide-react';
import type { CardType } from '../../types';

export const CARD_TYPE_META: Record<
  CardType,
  {
    label: string;
    shortLabel: string;
    chipClass: string;
    borderClass: string;
  }
> = {
  direct_question: {
    label: 'Direct Question',
    shortLabel: 'Question',
    chipClass: 'border-accent/50 bg-accent/10 text-accent',
    borderClass: 'border-accent/45',
  },
  value_pitch: {
    label: 'Shine · Value Pitch',
    shortLabel: 'Shine',
    chipClass: 'border-shine/60 bg-shine/15 text-shine',
    borderClass: 'border-shine/60',
  },
  decision_drift: {
    label: 'Goal Drift',
    shortLabel: 'Drift',
    chipClass: 'border-warn/60 bg-warn/10 text-warn',
    borderClass: 'border-warn/60',
  },
  architecture_risk: {
    label: 'Hidden Risk',
    shortLabel: 'Risk',
    chipClass: 'border-danger/60 bg-danger/10 text-danger',
    borderClass: 'border-danger/60',
  },
};

function CardTypeIcon({ type, className }: { type: CardType; className: string }) {
  switch (type) {
    case 'value_pitch':
      return <Lightbulb className={className} aria-hidden />;
    case 'decision_drift':
      return <GitCompareArrows className={className} aria-hidden />;
    case 'architecture_risk':
      return <ShieldAlert className={className} aria-hidden />;
    case 'direct_question':
    default:
      return <HelpCircle className={className} aria-hidden />;
  }
}

export function CardTypeBadge({
  type,
  compact = false,
  score,
}: {
  type: CardType;
  compact?: boolean;
  score?: number;
}) {
  const meta = CARD_TYPE_META[type];
  return (
    <span
      data-card-type={type}
      className={`chip font-medium ${meta.chipClass} ${compact ? 'px-1.5 py-0 text-[0.65rem]' : 'px-2 py-0 text-[0.7rem]'}`}
      title={score ? `${meta.label} (signal ${score}/5)` : meta.label}
    >
      <CardTypeIcon type={type} className={compact ? 'h-2.5 w-2.5' : 'h-3 w-3'} />
      {compact ? meta.shortLabel : meta.label}
    </span>
  );
}
