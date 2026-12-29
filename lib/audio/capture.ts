// Session-scoped audio capture (browser only).
//
//   mic ─────────────► merger input 0 (ch0 = You)  ┐
//   meeting tab ─────► merger input 1 (ch1 = Them) ┴─► AudioWorklet encoder ─► 50 ms frames
//
// The graph outlives socket reconnects. The meeting tab can be (re)shared into input 1
// without touching the socket. Mic-only mode encodes one channel so Deepgram doesn't
// bill a silent one; sharing a tab later switches the encoder to stereo.
//
// Nothing here runs at import time, so Node tests can import modules that depend on it.
import type { MeetingAudioState } from '../../types.ts';
import type { SocketFrame } from '../deepgram/resilientSocket.ts';

export const SAMPLE_RATE = 16_000;
export const FRAME_MS = 50;

export const NO_TAB_AUDIO_HINT =
  'That share has no audio. Share the meeting tab again and keep "Also share tab audio" switched on.';

export interface CaptureCallbacks {
  onFrame: (frame: SocketFrame) => void;
  onMeetingAudio: (state: MeetingAudioState) => void;
}

export interface AudioCapture {
  /** [you, them] display levels 0–1, smoothed. Read inside rAF loops, never React state. */
  readonly levels: Float32Array;
  readonly channels: 1 | 2;
  readonly meetingState: MeetingAudioState;
  /** Hot-swap the meeting tab into channel 1 (first share or re-share). */
  attachMeeting: (stream: MediaStream) => void;
  stop: () => Promise<void>;
}

export interface MeetingTabResult {
  stream: MediaStream | null;
  /** User-facing reason when a share was attempted but unusable (null: cancelled). */
  error: string | null;
}

/**
 * Ask Chrome for the meeting tab. Must run inside a user gesture (click), because
 * getDisplayMedia requires transient activation.
 */
export async function requestMeetingTab(): Promise<MeetingTabResult> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
    return { stream: null, error: 'This browser cannot capture tab audio. Use Chrome.' };
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      // Chrome requires a video track; make it nearly free.
      video: { displaySurface: 'browser', frameRate: 1, width: 320, height: 180 },
      // Meeting audio is already clean; browser DSP would only damage it.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      selfBrowserSurface: 'exclude', // the Sidekick tab can't be picked by mistake
      surfaceSwitching: 'include', // "Share this tab instead" keeps the capture alive
      monitorTypeSurfaces: 'exclude',
      // suppressLocalAudioPlayback stays unset: Meet must remain audible to you.
    } as DisplayMediaStreamOptions);
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((t) => t.stop());
      return { stream: null, error: NO_TAB_AUDIO_HINT };
    }
    return { stream, error: null };
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') return { stream: null, error: null }; // cancelled
    return { stream: null, error: 'Could not capture the meeting tab. Try sharing it again.' };
  }
}

function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone access is blocked. Allow it from the address bar, then start again.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone found.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return 'Could not start the microphone.';
}

/** dBFS → 0–1 meter value (−60 dB → 0, −10 dB → 1). */
function meterValue(rms: number): number {
  const db = 20 * Math.log10(rms + 1e-8);
  return Math.min(1, Math.max(0, (db + 60) / 50));
}

// "Wrong tab?" heuristic: meeting channel silent for 2 min while you've been talking.
const SILENT_RMS = 0.002;
const SPEECH_RMS = 0.02;
const SILENT_AFTER_MS = 120_000;
const MIN_YOU_SPEECH_MS = 10_000;

export interface StartCaptureOptions extends CaptureCallbacks {
  /** Meeting tab from requestMeetingTab() (null → mic-only). */
  meeting: MediaStream | null;
  /** Caller-owned [you, them] meter array to write into (stable across restarts). */
  levels?: Float32Array;
}

export async function startCapture(opts: StartCaptureOptions): Promise<AudioCapture> {
  const { meeting, ...cb } = opts;
  let mic: MediaStream;
  try {
    mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (err) {
    meeting?.getTracks().forEach((t) => t.stop());
    throw new Error(micErrorMessage(err));
  }

  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
  try {
    await ctx.audioWorklet.addModule('/worklets/pcm-encoder.js');
    if (ctx.state === 'suspended') await ctx.resume();
  } catch {
    mic.getTracks().forEach((t) => t.stop());
    meeting?.getTracks().forEach((t) => t.stop());
    void ctx.close();
    throw new Error('Could not start the audio engine. Reload the page and try again.');
  }

  let channels: 1 | 2 = meeting ? 2 : 1;
  let meetingState: MeetingAudioState = 'none';
  const levels = opts.levels ?? new Float32Array(2);

  const merger = ctx.createChannelMerger(2);
  const micSource = ctx.createMediaStreamSource(mic);
  micSource.connect(merger, 0, 0);
  const encoder = new AudioWorkletNode(ctx, 'pcm-encoder', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'discrete',
    processorOptions: { channels },
  });
  const sink = ctx.createGain();
  sink.gain.value = 0; // silent output keeps the encoder pulled by the graph
  merger.connect(encoder);
  encoder.connect(sink);
  sink.connect(ctx.destination);

  let tabStream: MediaStream | null = null;
  let tabSource: MediaStreamAudioSourceNode | null = null;
  let detachEnded: (() => void) | null = null;

  function setMeetingState(next: MeetingAudioState) {
    if (next === meetingState) return;
    meetingState = next;
    cb.onMeetingAudio(next);
  }

  function attachMeeting(stream: MediaStream) {
    const track = stream.getAudioTracks()[0];
    if (!track) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    detachEnded?.();
    tabSource?.disconnect();
    tabStream?.getTracks().forEach((t) => t.stop());
    tabStream = stream;
    tabSource = ctx.createMediaStreamSource(stream);
    tabSource.connect(merger, 0, 1);
    const onEnded = () => setMeetingState('lost');
    track.addEventListener('ended', onEnded);
    detachEnded = () => track.removeEventListener('ended', onEnded);
    silentMs = 0;
    youSpeechMs = 0;
    if (channels !== 2) {
      channels = 2;
      encoder.port.postMessage({ channels: 2 });
    }
    setMeetingState(track.readyState === 'ended' ? 'lost' : 'active');
  }

  // Frame timing: the worklet numbers frames; wall time = t0 + index × 50 ms, re-based
  // if audio stalled (system sleep) so timestamps never lag real time by > 1 s.
  let t0: number | null = null;
  let silentMs = 0;
  let youSpeechMs = 0;

  encoder.port.onmessage = (event: MessageEvent) => {
    const d = event.data as { pcm: ArrayBuffer; channels: 1 | 2; index: number; rms0: number; rms1: number };
    const observed = Date.now() - FRAME_MS;
    let startWall = t0 === null ? observed : t0 + d.index * FRAME_MS;
    if (t0 === null || observed - startWall > 1000) {
      t0 = observed - d.index * FRAME_MS;
      startWall = observed;
    }

    const v0 = meterValue(d.rms0);
    const v1 = d.channels === 2 ? meterValue(d.rms1) : 0;
    levels[0] = v0 > levels[0] ? v0 : levels[0] * 0.85 + v0 * 0.15; // fast attack, slow release
    levels[1] = v1 > levels[1] ? v1 : levels[1] * 0.85 + v1 * 0.15;

    if (meetingState === 'active' || meetingState === 'silent') {
      if (d.rms1 >= SILENT_RMS) {
        silentMs = 0;
        youSpeechMs = 0;
        setMeetingState('active');
      } else {
        silentMs += FRAME_MS;
        if (d.rms0 >= SPEECH_RMS) youSpeechMs += FRAME_MS;
        if (silentMs >= SILENT_AFTER_MS && youSpeechMs >= MIN_YOU_SPEECH_MS) setMeetingState('silent');
      }
    }

    cb.onFrame({ pcm: d.pcm, channels: d.channels, startWall, durationMs: FRAME_MS });
  };

  if (meeting) attachMeeting(meeting);

  let stopped = false;
  return {
    levels,
    get channels() {
      return channels;
    },
    get meetingState() {
      return meetingState;
    },
    attachMeeting,
    async stop() {
      if (stopped) return;
      stopped = true;
      encoder.port.onmessage = null;
      detachEnded?.();
      mic.getTracks().forEach((t) => t.stop());
      tabStream?.getTracks().forEach((t) => t.stop());
      try {
        micSource.disconnect();
        tabSource?.disconnect();
        merger.disconnect();
        encoder.disconnect();
        sink.disconnect();
      } catch {
        /* already disconnected */
      }
      levels.fill(0);
      await ctx.close().catch(() => undefined);
    },
  };
}
