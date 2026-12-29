// Rehearsal mode: replays a scripted meeting through the real assembler → trigger →
// advisor → ledger path, with no mic and no Deepgram (LLM calls are real).
// Uses: trying prompt changes without a meeting, the seed of an eval harness, and
// headless screenshot tests.
//
// scriptToMessages() is pure (unit-tested): it turns turns of text into the Deepgram
// message stream a live meeting would produce (interim results, is_final chunks,
// speech_final at the end of each turn, ch0 = you / ch1 = them with speaker ids).
import type { ConnectionInfo, DgMessage, DgResults, DgWord } from '../deepgram/assembler.ts';
import { createAssembler } from '../deepgram/assembler.ts';
import type { TranscriptionEvents, TranscriptionSource } from './transcription.ts';

export interface RehearsalTurn {
  /** 'you' | 'them:N' */
  speaker: string;
  text: string;
  /** Silence after this turn (ms of meeting time). */
  gapMs?: number;
}

export interface RehearsalScript {
  title: string;
  config: { projectName: string; projectGoal: string; projectMemory: string; keyterms?: string[] };
  turns: RehearsalTurn[];
}

export interface TimedMessage {
  /** Meeting time (ms from the start) when Deepgram would deliver this message. */
  atMs: number;
  msg: DgMessage;
}

export interface SpeakingSpan {
  channel: 0 | 1;
  startMs: number;
  endMs: number;
}

export interface ScriptTimeline {
  messages: TimedMessage[];
  speaking: SpeakingSpan[];
  durationMs: number;
}

const DEFAULTS = { gapMs: 700, chunkWords: 12, interimEvery: 3, finalDelayMs: 250, endpointMs: 300 };

function wordDurationSec(word: string): number {
  return Math.min(0.75, 0.12 + 0.05 * word.length); // ≈ 160 wpm for average English words
}

export function scriptToMessages(script: RehearsalScript, opts: Partial<typeof DEFAULTS> = {}): ScriptTimeline {
  const o = { ...DEFAULTS, ...opts };
  const messages: TimedMessage[] = [];
  const speaking: SpeakingSpan[] = [];
  let t = 1.0; // seconds of meeting audio

  for (const turn of script.turns) {
    const tokens = turn.text.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const index: 0 | 1 = turn.speaker === 'you' ? 0 : 1;
    const speaker = /^them:\d+$/.test(turn.speaker) ? Number(turn.speaker.slice(5)) : 0;
    const channel_index = [index, 2];

    const words: DgWord[] = tokens.map((token) => {
      const bare = token.toLowerCase().replace(/[^\p{L}\p{N}'-]/gu, '') || token.toLowerCase();
      const start = t;
      const end = start + wordDurationSec(bare);
      t = end + (/[.,?!;:]$/.test(token) ? 0.25 : 0.04);
      return { word: bare, punctuated_word: token, start, end, confidence: 0.97, speaker };
    });
    speaking.push({ channel: index, startMs: words[0].start * 1000, endMs: words[words.length - 1].end * 1000 });
    messages.push({
      atMs: words[0].start * 1000 + 100,
      msg: { type: 'SpeechStarted', channel: channel_index, timestamp: words[0].start },
    });

    // Chunks end at sentence boundaries or every `chunkWords` words (like Deepgram's finals).
    const chunks: DgWord[][] = [];
    let current: DgWord[] = [];
    for (const w of words) {
      current.push(w);
      if (current.length >= o.chunkWords || /[.?!]$/.test(w.punctuated_word ?? '')) {
        chunks.push(current);
        current = [];
      }
    }
    if (current.length) chunks.push(current);

    chunks.forEach((chunk, ci) => {
      const last = ci === chunks.length - 1;
      const results = (ws: DgWord[], isFinal: boolean, speechFinal: boolean): DgResults => ({
        type: 'Results',
        channel_index,
        is_final: isFinal,
        speech_final: speechFinal,
        start: ws[0].start,
        duration: ws[ws.length - 1].end - ws[0].start,
        channel: {
          alternatives: [
            {
              transcript: ws.map((w) => w.punctuated_word).join(' '),
              confidence: 0.97,
              words: ws.map((w) => ({ ...w })),
            },
          ],
        },
      });
      for (let n = o.interimEvery; n < chunk.length; n += o.interimEvery) {
        messages.push({ atMs: chunk[n - 1].end * 1000 + 150, msg: results(chunk.slice(0, n), false, false) });
      }
      const endMs = chunk[chunk.length - 1].end * 1000;
      messages.push({
        atMs: endMs + (last ? o.endpointMs : o.finalDelayMs),
        msg: results(chunk, true, last),
      });
    });
    t += (turn.gapMs ?? o.gapMs) / 1000;
  }

  messages.sort((a, b) => a.atMs - b.atMs);
  return { messages, speaking, durationMs: t * 1000 };
}

export interface RehearsalOptions {
  /** Playback speed (`?rehearsalSpeed=` URL param); 1 = real time. */
  speed?: number;
  onFinished?: () => void;
  /** Caller-owned [you, them] meter array (stable across restarts). */
  levels?: Float32Array;
}

/** A TranscriptionSource that plays the script in (scaled) real time. */
export function createRehearsalTranscription(
  script: RehearsalScript,
  ev: TranscriptionEvents,
  opts: RehearsalOptions = {},
): TranscriptionSource {
  const speed = Math.min(20, Math.max(0.25, opts.speed ?? 1));
  const { messages, speaking } = scriptToMessages(script);
  const levels = opts.levels ?? new Float32Array(2);
  const assembler = createAssembler(ev);
  let epoch = 0;
  let pausedTotal = 0;
  let pausedAt: number | null = null;
  let next = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let finished = false;

  const conn: ConnectionInfo = {
    id: 1,
    channels: 2,
    toWall: (sec) => epoch + pausedTotal + (sec * 1000) / speed,
  };

  function meetingTime(now: number): number {
    return (now - epoch - pausedTotal) * speed;
  }

  function pump() {
    if (pausedAt !== null) return;
    const mt = meetingTime(Date.now());
    while (next < messages.length && messages[next].atMs <= mt) assembler.handle(messages[next++].msg, conn);
    // Fake meters: the active speaker's channel flutters; the other decays.
    for (const ch of [0, 1] as const) {
      const active = speaking.some((s) => s.channel === ch && mt >= s.startMs && mt <= s.endMs);
      const target = active ? 0.45 + 0.35 * Math.abs(Math.sin(mt / 90 + ch)) : 0;
      levels[ch] = target > levels[ch] ? target : levels[ch] * 0.8;
    }
    ev.onHeartbeat?.();
    if (!finished && next >= messages.length) {
      finished = true;
      opts.onFinished?.();
    }
  }

  return {
    kind: 'rehearsal',
    levels,
    micOnly: false,
    async start() {
      epoch = Date.now();
      ev.onStatus({ phase: 'live', meetingAudio: 'active', reconnectAttempt: 0, error: null });
      timer = setInterval(pump, 50);
    },
    attachMeeting(stream) {
      stream.getTracks().forEach((t) => t.stop()); // rehearsal has no real meeting audio
    },
    setPaused(paused) {
      if (paused && pausedAt === null) {
        pausedAt = Date.now();
        assembler.flush();
        levels.fill(0);
        ev.onStatus({ phase: 'paused' });
      } else if (!paused && pausedAt !== null) {
        pausedTotal += Date.now() - pausedAt;
        pausedAt = null;
        ev.onStatus({ phase: 'live' });
      }
    },
    retry() {
      /* no connection to retry */
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      assembler.flush();
      levels.fill(0);
    },
  };
}
