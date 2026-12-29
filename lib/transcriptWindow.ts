// Transcript formatting + the sliding context window sent with every card.
// Keeps v3's 800-word window and "FOCUS HERE" split, but stays block-aware
// (speaker lines are no longer flattened into one line), uses the rename map
// and takes the snapshot from the tail of the meeting, not the head.
import type { CardType, Channel, RoomSignalKind, SpeakerNames, TranscriptSegment } from '../types.ts';
import { formatClock } from './time.ts';
import { words } from './text.ts';

export const FOCUS_MARKER = '[>>> CURRENT ACTIVE DISCUSSION (FOCUS HERE) <<<]:';
/** A pause longer than this starts a new block even for the same speaker. */
const BLOCK_GAP_MS = 30_000;

export function defaultSpeakerName(key: string): string {
  if (key === 'you') return 'You';
  const m = key.match(/^(?:them|room):(\d+)$/);
  if (m) return `Speaker ${Number(m[1]) + 1}`;
  return key;
}

export function displayName(key: string, names: SpeakerNames): string {
  return names[key]?.trim() || defaultSpeakerName(key);
}

export interface TranscriptBlock {
  id: string;
  speakerKey: string;
  channel: Channel;
  startMs: number;
  endMs: number;
  text: string;
  segmentIds: string[];
}

/** Consecutive segments of one speaker → one block (echo segments skipped). */
export function groupBlocks(segments: readonly TranscriptSegment[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const s of segments) {
    if (s.echo || !s.text.trim()) continue;
    const last = blocks[blocks.length - 1];
    if (last && last.speakerKey === s.speakerKey && s.startMs - last.endMs <= BLOCK_GAP_MS) {
      last.text += ` ${s.text.trim()}`;
      last.endMs = Math.max(last.endMs, s.endMs);
      last.segmentIds.push(s.id);
    } else {
      blocks.push({
        id: s.id,
        speakerKey: s.speakerKey,
        channel: s.channel,
        startMs: s.startMs,
        endMs: s.endMs,
        text: s.text.trim(),
        segmentIds: [s.id],
      });
    }
  }
  return blocks;
}

function blockLine(b: { startMs: number; speakerKey: string }, names: SpeakerNames, text: string): string {
  return `[${formatClock(b.startMs)}] ${displayName(b.speakerKey, names)}: ${text}`;
}

/** Full transcript: "[14:05:09] Speaker 2: …" blocks separated by blank lines. */
export function formatTranscript(segments: readonly TranscriptSegment[], names: SpeakerNames): string {
  return groupBlocks(segments)
    .map((b) => blockLine(b, names, b.text))
    .join('\n\n');
}

export interface InterimLine {
  speakerKey: string;
  text: string;
}

export interface WindowOptions {
  segments: readonly TranscriptSegment[];
  names: SpeakerNames;
  interim?: readonly InterimLine[];
  /** For question triggers: the utterance that fired. */
  question?: { speakerKey: string; text: string } | null;
  /** For room-signal triggers: the cue that fired. */
  signal?: { kind: RoomSignalKind; speakerKey: string; text: string } | null;
  /** For proactive Stage-1 triggers: the scored moment. */
  proactive?: { cardType: CardType; speakerKey: string; text: string; angle?: string } | null;
  maxWords?: number;
  focusWords?: number;
}

const PROACTIVE_HEADLINE: Record<CardType, string> = {
  direct_question: 'PROACTIVE SIGNAL: implicit/direct question',
  value_pitch: 'PROACTIVE SIGNAL: value pitch / shine opportunity',
  decision_drift: 'PROACTIVE SIGNAL: decision drift / scope creep',
  architecture_risk: 'PROACTIVE SIGNAL: unspoken architecture risk',
};

const SIGNAL_HEADLINE: Record<RoomSignalKind, string> = {
  newcomer: 'ROOM SIGNAL: someone new just introduced themselves',
  context_request: 'ROOM SIGNAL: someone asked for context / background',
  lost: 'ROOM SIGNAL: someone is lost',
  roster_request: "ROOM SIGNAL: someone asked who's who / who to go to",
  self_framing: 'ROOM SIGNAL: the user just promised a quick brief',
  coach_nudge: 'ROOM SIGNAL: coach note the user wants to act on',
};

export interface TranscriptWindow {
  text: string;
  wordCount: number;
  /** Last lines of the meeting (≤ 280 chars) for the card's "replying to" fallback. */
  tail: string;
}

interface Piece {
  header: string;
  words: string[];
  truncatedFront: boolean;
}

export function buildTranscriptWindow({
  segments,
  names,
  interim = [],
  question = null,
  signal = null,
  proactive = null,
  maxWords = 800,
  focusWords = 250,
}: WindowOptions): TranscriptWindow {
  const blocks = groupBlocks(segments);
  const all: Piece[] = blocks.map((b) => ({
    header: `[${formatClock(b.startMs)}] ${displayName(b.speakerKey, names)}: `,
    words: words(b.text),
    truncatedFront: false,
  }));
  for (const line of interim) {
    const w = words(line.text);
    if (w.length) all.push({ header: `[Interim] ${displayName(line.speakerKey, names)}: `, words: w, truncatedFront: false });
  }

  // Take the last `maxWords` words, trimming the first block from the front.
  const pieces: Piece[] = [];
  let budget = maxWords;
  for (let i = all.length - 1; i >= 0 && budget > 0; i--) {
    const p = all[i];
    if (p.words.length <= budget) {
      pieces.unshift(p);
      budget -= p.words.length;
    } else {
      pieces.unshift({ ...p, words: p.words.slice(p.words.length - budget), truncatedFront: true });
      budget = 0;
    }
  }
  const total = pieces.reduce((n, p) => n + p.words.length, 0);

  // Insert the focus marker before the last `focusWords` words when there's real prior context.
  const out: string[] = [];
  const splitAt = total > focusWords + 100 ? total - focusWords : -1;
  let seen = 0;
  for (const p of pieces) {
    const start = seen;
    const end = seen + p.words.length;
    const prefix = p.truncatedFront ? '…' : '';
    if (splitAt > start && splitAt < end) {
      const cut = splitAt - start;
      out.push(`${p.header}${prefix}${p.words.slice(0, cut).join(' ')}`);
      out.push(`${FOCUS_MARKER}\n${p.header}…${p.words.slice(cut).join(' ')}`);
    } else if (splitAt === start && splitAt > 0) {
      out.push(`${FOCUS_MARKER}\n${p.header}${prefix}${p.words.join(' ')}`);
    } else {
      out.push(`${p.header}${prefix}${p.words.join(' ')}`);
    }
    seen = end;
  }

  let text = out.join('\n\n');
  if (question && question.text.trim()) {
    text += `\n\nQUESTION JUST ASKED (by ${displayName(question.speakerKey, names)}): "${question.text.trim()}"`;
  }
  if (signal && signal.text.trim()) {
    text += `\n\n${SIGNAL_HEADLINE[signal.kind]} (${displayName(signal.speakerKey, names)}): "${signal.text.trim()}"`;
  }
  if (proactive && proactive.text.trim()) {
    const angle = proactive.angle?.trim() ? ` | Angle: ${proactive.angle.trim()}` : '';
    text += `\n\n${PROACTIVE_HEADLINE[proactive.cardType]} (${displayName(proactive.speakerKey, names)}): "${proactive.text.trim()}"${angle}`;
  }

  const tailBlocks = blocks.slice(-2).map((b) => blockLine(b, names, b.text));
  let tail = tailBlocks.join('\n');
  if (tail.length > 280) tail = `…${tail.slice(tail.length - 279)}`;

  return { text, wordCount: total, tail };
}
