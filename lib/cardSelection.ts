// Which card sits in the hero slot (review §3.1: "Newest wins", spatially stable).
//
// - Following live (no selection): the streaming draft, else the newest card.
// - Browsing (⌥← / click in Earlier): the chosen card is pinned; new drafts and
//   cards don't steal the slot, a "New ▸" chip offers the way back instead.
// - Dismiss (Esc): the live card moves to Earlier and the slot shows "listening".
// Pure, so the navigation rules are unit-tested.
import type { CardMode, CardType, ConsultantCard, Grounding, RoomSignalKind, TriggerReason } from '../types.ts';
import type { AdviceDraft } from './live/advisor.ts';

export interface SelectionState {
  /** Pinned card id (null → follow live). */
  selectedId: string | null;
  /** Newest card the user dismissed with Esc (null → none). */
  dismissedId: string | null;
  /** Pinned by the reading hold (a new answer is waiting), not by browsing. */
  held?: boolean;
}

export const FOLLOW_LIVE: SelectionState = { selectedId: null, dismissedId: null };

export type HeroSlot =
  | { kind: 'draft' }
  | { kind: 'card'; card: ConsultantCard; index: number; pinned: boolean }
  | { kind: 'empty'; dismissed: boolean };

export interface HeroResolution {
  slot: HeroSlot;
  /** Every other card, newest first. */
  earlier: ConsultantCard[];
  /** Browsing while something newer exists (show the "New ▸" chip). */
  newer: boolean;
  canPrev: boolean;
  canNext: boolean;
}

function pinnedIndex(cards: readonly ConsultantCard[], sel: SelectionState): number {
  return sel.selectedId ? cards.findIndex((c) => c.id === sel.selectedId) : -1;
}

function newestFirst(cards: readonly ConsultantCard[], skip: number): ConsultantCard[] {
  const out: ConsultantCard[] = [];
  for (let i = cards.length - 1; i >= 0; i--) if (i !== skip) out.push(cards[i]);
  return out;
}

export function resolveHero(cards: readonly ConsultantCard[], hasDraft: boolean, sel: SelectionState): HeroResolution {
  const last = cards.length - 1;
  // The card the live view would show (none while drafting or after Esc). The
  // Earlier list is "everything except that", whatever is pinned, so opening a
  // card never reshuffles the list under the user: the pinned card stays in its
  // row (highlighted) and the latest card never drops into the list.
  const liveIndex = !hasDraft && last >= 0 && cards[last].id !== sel.dismissedId ? last : -1;
  const earlier = newestFirst(cards, liveIndex);
  const pinned = pinnedIndex(cards, sel);
  // Pinning the newest card with nothing newer is just the live view.
  if (pinned >= 0 && !(pinned === last && !hasDraft)) {
    return {
      slot: { kind: 'card', card: cards[pinned], index: pinned, pinned: true },
      earlier,
      newer: pinned < last || hasDraft,
      canPrev: pinned > 0,
      canNext: true,
    };
  }
  if (hasDraft) {
    return { slot: { kind: 'draft' }, earlier, newer: false, canPrev: last >= 0, canNext: false };
  }
  if (liveIndex >= 0) {
    return {
      slot: { kind: 'card', card: cards[last], index: last, pinned: false },
      earlier,
      newer: false,
      canPrev: last > 0,
      canNext: false,
    };
  }
  return { slot: { kind: 'empty', dismissed: last >= 0 }, earlier, newer: false, canPrev: last >= 0, canNext: false };
}

export interface FlashCardsLayout {
  hero: HeroSlot;
  /** Second full flash card on screen (Card #N-1), or null when ≤ 1 total card. */
  secondCard: ConsultantCard | null;
  /** Older cards (#N-2 and older) for the collapsed Earlier list, newest first. */
  older: ConsultantCard[];
  newer: boolean;
  canPrev: boolean;
  canNext: boolean;
}

/**
 * Resolves cards to ensure at least two full flash cards are shown when available:
 * - Hero slot: live card or active draft.
 * - Second slot: previous flash card (#N-1).
 * - Older cards: #N-2 and older for the collapsed list.
 */
export function resolveFlashCards(cards: readonly ConsultantCard[], hasDraft: boolean, sel: SelectionState): FlashCardsLayout {
  const { slot, earlier, newer, canPrev, canNext } = resolveHero(cards, hasDraft, sel);
  const candidateCards = slot.kind === 'card' ? earlier.filter((c) => c.id !== slot.card.id) : earlier;
  const showSecondCard = slot.kind !== 'empty' && candidateCards.length > 0;
  const secondCard = showSecondCard ? candidateCards[0] : null;
  const older = showSecondCard ? candidateCards.slice(1) : earlier;
  return {
    hero: slot,
    secondCard,
    older,
    newer,
    canPrev,
    canNext,
  };
}

/** ⌥← (dir -1) / ⌥→ (dir +1). */
export function stepSelection(cards: readonly ConsultantCard[], hasDraft: boolean, sel: SelectionState, dir: -1 | 1): SelectionState {
  if (!cards.length) return sel;
  const { slot } = resolveHero(cards, hasDraft, sel);
  // A draft or the empty slot sits "after" the newest card.
  const base = slot.kind === 'card' ? slot.index : cards.length;
  const target = base + dir;
  if (target < 0) return sel;
  if (target >= cards.length) return FOLLOW_LIVE;
  if (target === cards.length - 1 && !hasDraft) return FOLLOW_LIVE; // the newest card is the live view
  return { selectedId: cards[target].id, dismissedId: null };
}

/** Click on a card in Earlier. */
export function selectCard(cards: readonly ConsultantCard[], hasDraft: boolean, id: string): SelectionState {
  const i = cards.findIndex((c) => c.id === id);
  if (i < 0 || (i === cards.length - 1 && !hasDraft)) return FOLLOW_LIVE;
  return { selectedId: id, dismissedId: null };
}

/** Esc: a pinned card goes back to live; the live card is dismissed to Earlier. */
export function dismissSelection(cards: readonly ConsultantCard[], hasDraft: boolean, sel: SelectionState): SelectionState {
  const { slot } = resolveHero(cards, hasDraft, sel);
  if (slot.kind !== 'card') return sel;
  if (slot.pinned) return { selectedId: null, dismissedId: sel.dismissedId };
  return { selectedId: null, dismissedId: slot.card.id };
}

// ─── Reading hold ─────────────────────────────────────────────────────────────
// A new question must not yank away the card being read. While the live card is
// within its reading time (or hovered), a new draft pins it instead and the hero
// shows "New answer ▸". Manual Answer-now always takes over (the user asked).

const READ_WPM = 180;
const READ_MIN_MS = 8_000;
const READ_MAX_MS = 45_000;

/** How long a card plausibly takes to read, measured from when it finished. */
export function readingTimeMs(card: Pick<ConsultantCard, 'gist' | 'script'>): number {
  const n = `${card.gist} ${card.script}`.split(/\s+/).filter(Boolean).length;
  return Math.min(READ_MAX_MS, Math.max(READ_MIN_MS, Math.round((n / READ_WPM) * 60_000)));
}

/**
 * Called when a new draft starts. Returns the selection that keeps the current
 * live card on screen, or null to let the draft take the slot as usual.
 */
export function holdForReading(
  cards: readonly ConsultantCard[],
  sel: SelectionState,
  draftReason: TriggerReason,
  now: number,
  hovering: boolean,
): SelectionState | null {
  if (draftReason === 'manual' || sel.selectedId) return null;
  const live = cards.at(-1);
  if (!live || live.id === sel.dismissedId) return null;
  if (!hovering && now - live.createdAt >= readingTimeMs(live)) return null;
  return { selectedId: live.id, dismissedId: null, held: true };
}

/** What the hero card and the HUD render, for a streaming draft or a finished card. */
export interface HeroContent {
  id: string;
  reason: TriggerReason;
  cardType?: CardType;
  score?: number;
  signalKind?: RoomSignalKind;
  mode?: CardMode;
  gist?: string;
  /** Empty until the header is parsed (so header lines never flash as script). */
  script: string;
  replyingTo?: { speaker: string; quote: string };
  grounding?: Grounding;
  sources?: string[];
  verified?: boolean;
  /** Beat-1 quick clarifying question shown while Verified Mode searches docs. */
  holdPrompt?: string;
  streaming: boolean;
  /** Draft: first gist/script token visible. Cards: always. */
  visible: boolean;
  card: ConsultantCard | null;
}

export function heroContent(slot: HeroSlot, draft: AdviceDraft | null): HeroContent | null {
  if (slot.kind === 'card') {
    const c = slot.card;
    return {
      id: c.id,
      reason: c.reason,
      cardType: c.cardType,
      score: c.score,
      signalKind: c.signalKind,
      mode: c.mode,
      gist: c.gist,
      script: c.script,
      replyingTo: c.replyingTo,
      grounding: c.grounding,
      sources: c.sources,
      verified: c.verified,
      streaming: false,
      visible: true,
      card: c,
    };
  }
  if (slot.kind === 'draft' && draft) {
    const p = draft.parsed;
    return {
      id: draft.id,
      reason: draft.reason,
      cardType: p?.cardType ?? draft.cardType,
      score: draft.score,
      signalKind: draft.signalKind,
      mode: p?.mode,
      gist: p?.gist,
      script: p?.headerDone ? p.script : '',
      replyingTo: p?.replyingTo ?? (draft.question && draft.askedBy ? { speaker: draft.askedBy, quote: draft.question } : undefined),
      grounding: p?.grounding,
      sources: p?.sources,
      verified: draft.verified,
      holdPrompt: draft.holdPrompt,
      streaming: true,
      visible: Boolean(draft.firstVisibleAt),
      card: null,
    };
  }
  return null;
}
