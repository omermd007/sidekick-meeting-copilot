// Status pill: one state machine for all ambient live state (review §3.5).
// Pure, so the priority order is unit-tested: errors and degraded audio beat
// drafting, drafting beats "Listening".
import type { CardType, LiveStatus, RoomSignalKind, TriggerReason } from '../types.ts';

export type PillTone = 'live' | 'accent' | 'warn' | 'danger' | 'muted';

/** The draft fields the pill needs (a subset of AdviceDraft). */
export interface PillDraft {
  id: string;
  reason: TriggerReason;
  cardType?: CardType;
  signalKind?: RoomSignalKind;
  askedBy?: string;
  firstVisibleAt?: number;
}

export interface PillView {
  tone: PillTone;
  label: string;
  /** Show the elapsed meeting time next to the label. */
  elapsed: boolean;
  /** Border shimmer while a card is being drafted. */
  drafting: boolean;
  /** Changes once per heard question → replays the one-shot ring flash. */
  flashKey: string | null;
  /** Level meters are meaningful (capture running). */
  meters: boolean;
}

const BASE = { elapsed: false, drafting: false, flashKey: null, meters: false } as const;

export function pillView(status: Pick<LiveStatus, 'phase' | 'reconnectAttempt' | 'meetingAudio' | 'startedAt' | 'error'>, draft: PillDraft | null): PillView {
  switch (status.phase) {
    case 'error':
      return {
        ...BASE,
        tone: 'danger',
        label: /microphone/i.test(status.error ?? '') ? 'Microphone unavailable' : 'Transcription offline',
      };
    case 'stopping':
      return { ...BASE, tone: 'muted', label: 'Finishing up…' };
    case 'stopped':
      return { ...BASE, tone: 'muted', label: 'Meeting ended' };
    case 'idle':
      return { ...BASE, tone: 'muted', label: status.startedAt ? 'Not listening' : 'Ready' };
    case 'starting':
      return { ...BASE, tone: 'accent', label: 'Connecting…', meters: true };
    case 'reconnecting':
      return { ...BASE, tone: 'warn', label: `Reconnecting (${Math.max(1, status.reconnectAttempt)})`, meters: true, elapsed: true };
    case 'paused':
      return { ...BASE, tone: 'muted', label: 'Paused — ⌥P to resume', elapsed: true };
    default:
      break;
  }
  // live
  if (status.meetingAudio === 'lost') {
    return { ...BASE, tone: 'warn', label: 'Meeting audio lost', meters: true, elapsed: true };
  }
  if (draft) {
    const question = draft.reason === 'question_detected';
    const room = draft.reason === 'room_signal';
    const proactive = draft.reason === 'proactive';
    const proactiveLabel =
      draft.cardType === 'value_pitch'
        ? 'Shine moment…'
        : draft.cardType === 'decision_drift'
          ? 'Goal drift…'
          : draft.cardType === 'architecture_risk'
            ? 'Arch risk…'
            : 'Drafting…';
    const label = draft.firstVisibleAt
      ? 'Drafting…'
      : question
        ? `Question from ${draft.askedBy || 'someone'}`
        : proactive
          ? proactiveLabel
          : room
            ? draft.signalKind === 'self_framing'
              ? 'Writing your brief…'
              : draft.signalKind === 'coach_nudge'
                ? 'Coach: level-set…'
                : `Reading the room · ${draft.askedBy || 'someone'}`
            : 'Drafting…';
    return {
      ...BASE,
      tone: 'accent',
      label,
      drafting: true,
      flashKey: question || room || proactive ? draft.id : null,
      meters: true,
    };
  }
  if (status.meetingAudio === 'silent') {
    return { ...BASE, tone: 'warn', label: 'No meeting audio', meters: true, elapsed: true };
  }
  return {
    ...BASE,
    tone: 'live',
    label: status.meetingAudio === 'none' ? 'Listening · mic only' : 'Listening',
    meters: true,
    elapsed: true,
  };
}

/** Compact, stable key of the draft fields the pill shows (so it doesn't re-render per token). */
export function pillDraftKey(draft: PillDraft | null): string {
  if (!draft) return '';
  return [
    draft.id,
    draft.reason,
    draft.askedBy ?? '',
    draft.firstVisibleAt ? '1' : '0',
    draft.signalKind ?? '',
    draft.cardType ?? '',
  ].join('\u0001');
}

export function parsePillDraftKey(key: string): PillDraft | null {
  if (!key) return null;
  const [id, reason, askedBy, visible, signalKind, cardType] = key.split('\u0001');
  return {
    id,
    reason: reason as TriggerReason,
    askedBy: askedBy || undefined,
    firstVisibleAt: visible === '1' ? 1 : undefined,
    ...(signalKind ? { signalKind: signalKind as RoomSignalKind } : {}),
    ...(cardType ? { cardType: cardType as CardType } : {}),
  };
}
