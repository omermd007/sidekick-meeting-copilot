// Live transcription: capture → resilient socket → assembler (browser only at runtime).
// The session (lib/live/session.ts) consumes this through the TranscriptionSource
// interface, which rehearsal mode implements too.
import type { AudioCaptureMode, LiveStatus } from '../../types.ts';
import type { AudioCapture } from '../audio/capture.ts';
import { startCapture } from '../audio/capture.ts';
import { startNativeCapture } from '../audio/nativeCapture.ts';
import type { CallSample } from '../callNames/attribute.ts';
import type { AssemblerEvents, DgMessage } from '../deepgram/assembler.ts';
import { createAssembler } from '../deepgram/assembler.ts';
import { buildListenUrl } from '../deepgram/params.ts';
import type { SocketStatus } from '../deepgram/resilientSocket.ts';
import { CONNECT_FAILED_MESSAGE, ResilientSocket } from '../deepgram/resilientSocket.ts';

export interface TranscriptionEvents extends AssemblerEvents {
  /** Patches for the session's LiveStatus store. */
  onStatus: (patch: Partial<LiveStatus>) => void;
  /**
   * Called on every audio frame (live) or pump step (rehearsal). The session uses it
   * as its clock for timers: unlike setTimeout it isn't throttled in background tabs.
   */
  onHeartbeat?: () => void;
  /** Live Accessibility call-watch speaker reading (native macOS capture mode). */
  onCallSample?: (sample: CallSample) => void;
}

export interface TranscriptionSource {
  readonly kind: 'live' | 'rehearsal';
  /** [you, them] meter levels 0–1 (stable reference; read in rAF loops). */
  readonly levels: Float32Array;
  /** No separate meeting channel: questions from the room mic are eligible. */
  readonly micOnly: boolean;
  start: () => Promise<void>;
  /** Share or re-share the meeting tab (hot-swapped into channel 1). */
  attachMeeting: (stream: MediaStream) => void;
  setPaused: (paused: boolean) => void;
  /** Reconnect after a startup connection failure (phase 'error'); capture keeps running. */
  retry: () => void;
  stop: () => Promise<void>;
}

export interface LiveTranscriptionOptions {
  apiKey: string;
  keyterms: readonly string[];
  mipOptOut?: boolean;
  /** Meeting tab acquired in the Start click (getDisplayMedia needs a user gesture). */
  meeting: MediaStream | null;
  /** Caller-owned [you, them] meter array (stable across restarts). */
  levels?: Float32Array;
  /** Audio source: browser tab-share (default) or macOS native Core Audio Process Tap. */
  audioMode?: AudioCaptureMode;
}

export const MISSING_KEY_MESSAGE =
  'Deepgram key missing: add NEXT_PUBLIC_DEEPGRAM_API_KEY to .env.local and restart npm run dev.';

export function createLiveTranscription(opts: LiveTranscriptionOptions, ev: TranscriptionEvents): TranscriptionSource {
  const levels = opts.levels ?? new Float32Array(2);
  const assembler = createAssembler(ev);
  let capture: AudioCapture | null = null;
  let paused = false;
  let socketState: SocketStatus['state'] = 'idle';

  const socket = new ResilientSocket({
    url: (channels) => buildListenUrl({ channels, keyterms: opts.keyterms, mipOptOut: opts.mipOptOut }),
    protocols: () => ['token', opts.apiKey], // TODO(security): short-lived grant token instead of the raw key
    initialChannels: opts.audioMode === 'native' || opts.meeting ? 2 : 1,
    onMessage: (msg, conn) => assembler.handle(msg as DgMessage, conn),
    onStatus: (s) => {
      socketState = s.state;
      switch (s.state) {
        case 'connecting':
          ev.onStatus({ phase: 'starting', reconnectAttempt: s.attempt });
          break;
        case 'open':
          ev.onStatus({ phase: paused ? 'paused' : 'live', reconnectAttempt: 0, error: null });
          break;
        case 'reconnecting':
          ev.onStatus({ phase: paused ? 'paused' : 'reconnecting', reconnectAttempt: s.attempt });
          break;
        case 'failed':
          ev.onStatus({ phase: 'error', error: s.error ?? CONNECT_FAILED_MESSAGE });
          break;
        default:
          break; // closing/closed: the session owns 'stopping'/'stopped'
      }
    },
  });

  const onOnline = () => socket.networkChanged(true);
  const onOffline = () => socket.networkChanged(false);

  return {
    kind: 'live',
    levels,
    get micOnly() {
      return (capture?.channels ?? (opts.meeting ? 2 : 1)) === 1;
    },
    async start() {
      if (!opts.apiKey) throw new Error(MISSING_KEY_MESSAGE);
      ev.onStatus({ phase: 'starting', reconnectAttempt: 0, error: null });
      // Frames buffer in the socket's replay ring until the connection opens, so
      // nothing said during the handshake is lost.
      capture =
        opts.audioMode === 'native'
          ? await startNativeCapture({
              levels,
              onFrame: (frame) => {
                socket.sendAudio(frame);
                ev.onHeartbeat?.();
              },
              onMeetingAudio: (meetingAudio) => ev.onStatus({ meetingAudio }),
              onCallSample: (sample) => ev.onCallSample?.(sample),
            })
          : await startCapture({
              meeting: opts.meeting,
              levels,
              onFrame: (frame) => {
                socket.sendAudio(frame);
                ev.onHeartbeat?.();
              },
              onMeetingAudio: (meetingAudio) => ev.onStatus({ meetingAudio }),
            });
      ev.onStatus({ meetingAudio: capture.meetingState });
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      socket.connect();
    },
    attachMeeting(stream) {
      capture?.attachMeeting(stream); // encoder switches to stereo → socket reconnects with channels=2
    },
    setPaused(next) {
      if (next === paused) return;
      paused = next;
      socket.setPaused(next);
      if (next) {
        assembler.flush();
        ev.onStatus({ phase: 'paused' });
      } else {
        ev.onStatus({ phase: socketState === 'open' ? 'live' : socketState === 'reconnecting' ? 'reconnecting' : 'starting' });
      }
    },
    retry() {
      socket.retry(); // → 'connecting' → phase 'starting'
    },
    async stop() {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      await capture?.stop(); // mic indicator off first
      await socket.close(); // CloseStream + ≤ 1.5 s drain for the last sentence
      assembler.flush();
    },
  };
}
