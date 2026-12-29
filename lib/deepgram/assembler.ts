// Deepgram message assembler (pure; tested against recorded Deepgram frames).
//
// - Splits finalized words into runs by `word.speaker` (v3 labelled a whole chunk
//   with words[0].speaker).
// - Emits one TranscriptSegment per run, timed from word timestamps mapped to wall
//   clock (not arrival time).
// - Joins is_final chunks until speech_final, with UtteranceEnd as a backstop, and
//   emits one Utterance per speaker run: that's what the trigger engine listens to.
// - Routes channels: stereo ch0 → "you", ch1 → "them:N"; mono (mic-only) → "room:N".
// - Drops words re-transcribed from the socket's replay buffer after a reconnect
//   (their midpoint falls inside audio this channel already committed).
import type { Channel, TranscriptSegment, Utterance } from '../../types.ts';
import { newId } from '../ids.ts';

// ─── Deepgram wire types (subset) ─────────────────────────────────────────────

export interface DgWord {
  word: string;
  punctuated_word?: string;
  start: number;
  end: number;
  confidence?: number;
  speaker?: number;
}

export interface DgResults {
  type: 'Results';
  channel_index?: number[];
  is_final?: boolean;
  speech_final?: boolean;
  from_finalize?: boolean;
  start?: number;
  duration?: number;
  channel?: { alternatives?: { transcript?: string; confidence?: number; words?: DgWord[] }[] };
}

export interface DgUtteranceEnd {
  type: 'UtteranceEnd';
  channel?: number[];
  last_word_end?: number;
}

export interface DgSpeechStarted {
  type: 'SpeechStarted';
  channel?: number[];
  timestamp?: number;
}

export type DgMessage = DgResults | DgUtteranceEnd | DgSpeechStarted | { type: string };

/** Per-connection context: channel layout + audio-time → wall-clock mapping. */
export interface ConnectionInfo {
  id: number;
  channels: 1 | 2;
  /** Seconds of audio on this connection → epoch ms. */
  toWall: (audioSec: number) => number;
}

export interface InterimLine {
  speakerKey: string;
  text: string;
}

export interface AssemblerEvents {
  onSegment: (segment: TranscriptSegment) => void;
  /** Latest in-progress text for a channel; null clears it. */
  onInterim: (channel: Channel, line: InterimLine | null) => void;
  onUtterance: (utterance: Utterance) => void;
  onSpeechStarted?: (channel: Channel) => void;
}

export interface Assembler {
  handle: (msg: DgMessage, conn: ConnectionInfo) => void;
  /** Emit pending utterances and clear interim lines (stop / pause / layout change). */
  flush: () => void;
}

// ─── Channel routing ──────────────────────────────────────────────────────────

/** Mono (mic-only) segments can't be split into you/them, so they count as the room ("them"). */
export function channelOf(index: number, channels: 1 | 2): Channel {
  return channels === 2 && index === 0 ? 'you' : 'them';
}

export function speakerKeyFor(index: number, channels: 1 | 2, speaker: number | undefined): string {
  const n = Number.isInteger(speaker) && (speaker as number) >= 0 ? (speaker as number) : 0;
  if (channels === 2) return index === 0 ? 'you' : `them:${n}`;
  return `room:${n}`;
}

// ─── Assembly ─────────────────────────────────────────────────────────────────

interface TimedWord {
  text: string;
  speakerKey: string;
  startMs: number;
  endMs: number;
  confidence: number;
}

/** Tolerance for re-transcribed words after a replay (word boundaries shift slightly). */
const REPLAY_EPS_MS = 20;

function joinWords(words: readonly TimedWord[]): string {
  return words
    .map((w) => w.text)
    .join(' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim();
}

function meanConfidence(words: readonly TimedWord[]): number {
  if (!words.length) return 0;
  return words.reduce((n, w) => n + w.confidence, 0) / words.length;
}

function speakerRuns(words: readonly TimedWord[]): TimedWord[][] {
  const runs: TimedWord[][] = [];
  for (const w of words) {
    const last = runs[runs.length - 1];
    if (last && last[0].speakerKey === w.speakerKey) last.push(w);
    else runs.push([w]);
  }
  return runs;
}

function channelIndexOf(field: number[] | undefined): number {
  const i = field?.[0];
  return typeof i === 'number' && i >= 0 ? i : 0;
}

export function createAssembler(events: AssemblerEvents): Assembler {
  const committedEnd = new Map<Channel, number>();
  const pending = new Map<Channel, TimedWord[]>();
  const interimShown = new Set<Channel>();

  function toTimed(words: readonly DgWord[], index: number, conn: ConnectionInfo): TimedWord[] {
    const out: TimedWord[] = [];
    for (const w of words) {
      const text = (w.punctuated_word ?? w.word ?? '').trim();
      if (!text || typeof w.start !== 'number' || typeof w.end !== 'number') continue;
      out.push({
        text,
        speakerKey: speakerKeyFor(index, conn.channels, w.speaker),
        startMs: conn.toWall(w.start),
        endMs: conn.toWall(w.end),
        confidence: typeof w.confidence === 'number' ? w.confidence : 1,
      });
    }
    return out;
  }

  /** Words not already committed on this channel (replay de-duplication). */
  function fresh(words: TimedWord[], channel: Channel): TimedWord[] {
    const end = committedEnd.get(channel);
    if (end === undefined) return words;
    return words.filter((w) => (w.startMs + w.endMs) / 2 > end + REPLAY_EPS_MS);
  }

  function clearInterim(channel: Channel) {
    if (interimShown.delete(channel)) events.onInterim(channel, null);
  }

  function emitUtterances(channel: Channel) {
    const words = pending.get(channel);
    if (!words?.length) return;
    pending.set(channel, []);
    for (const run of speakerRuns(words)) {
      const text = joinWords(run);
      if (!text) continue;
      events.onUtterance({
        channel,
        speakerKey: run[0].speakerKey,
        text,
        startMs: run[0].startMs,
        endMs: run[run.length - 1].endMs,
        confidence: meanConfidence(run),
      });
    }
  }

  function handleResults(msg: DgResults, conn: ConnectionInfo) {
    const index = channelIndexOf(msg.channel_index);
    const channel = channelOf(index, conn.channels);
    const alt = msg.channel?.alternatives?.[0];
    const words = fresh(toTimed(alt?.words ?? [], index, conn), channel);

    if (!msg.is_final) {
      if (!words.length) return clearInterim(channel);
      interimShown.add(channel);
      events.onInterim(channel, { speakerKey: words[0].speakerKey, text: joinWords(words) });
      return;
    }

    clearInterim(channel);
    if (words.length) {
      for (const run of speakerRuns(words)) {
        events.onSegment({
          id: newId('seg'),
          channel,
          speakerKey: run[0].speakerKey,
          text: joinWords(run),
          startMs: run[0].startMs,
          endMs: run[run.length - 1].endMs,
          confidence: meanConfidence(run),
        });
      }
      const list = pending.get(channel) ?? [];
      list.push(...words);
      pending.set(channel, list);
      committedEnd.set(channel, Math.max(committedEnd.get(channel) ?? -Infinity, words[words.length - 1].endMs));
    }
    if (msg.speech_final || msg.from_finalize) emitUtterances(channel);
  }

  return {
    handle(msg, conn) {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'Results':
          handleResults(msg as DgResults, conn);
          break;
        case 'UtteranceEnd':
          emitUtterances(channelOf(channelIndexOf((msg as DgUtteranceEnd).channel), conn.channels));
          break;
        case 'SpeechStarted':
          events.onSpeechStarted?.(channelOf(channelIndexOf((msg as DgSpeechStarted).channel), conn.channels));
          break;
        default:
          break; // Metadata etc.
      }
    },
    flush() {
      for (const channel of [...pending.keys()]) emitUtterances(channel);
      clearInterim('you');
      clearInterim('them');
    },
  };
}
