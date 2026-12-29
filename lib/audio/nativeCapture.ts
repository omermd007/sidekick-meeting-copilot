// Browser adapter for Sidekick's macOS native audio + Accessibility speaker stream (/api/native/stream).
// Implements the exact same AudioCapture contract as browser capture (lib/audio/capture.ts)
// so Deepgram Nova-3, echo dedupe, and level meters work identically with zero tab picker.
import type { MeetingAudioState } from '../../types.ts';
import type { CallSample } from '../callNames/attribute.ts';
import type { AudioCapture, CaptureCallbacks } from './capture.ts';

export interface NativeCaptureOptions extends CaptureCallbacks {
  levels?: Float32Array;
  onCallSample?: (sample: CallSample) => void;
}

/** Connect to /api/native/stream and decode framed PCM (type 1) + JSON (type 2) packets. */
export async function startNativeCapture(opts: NativeCaptureOptions): Promise<AudioCapture> {
  const levels = opts.levels ?? new Float32Array(2);
  const abort = new AbortController();
  let meetingState: MeetingAudioState = 'active';
  let stopped = false;

  const res = await fetch('/api/native/stream', { signal: abort.signal, cache: 'no-store' });
  if (!res.ok || !res.body) {
    let msg = 'Could not start Mac native audio capture. Switch to Chrome Tab Share.';
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  const setMeeting = (next: MeetingAudioState) => {
    if (next === meetingState) return;
    meetingState = next;
    opts.onMeetingAudio(next);
  };

  void (async () => {
    let buf = new Uint8Array(0);
    try {
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        const merged = new Uint8Array(buf.byteLength + value.byteLength);
        merged.set(buf, 0);
        merged.set(value, buf.byteLength);
        buf = merged;

        while (buf.byteLength >= 5) {
          const type = buf[0];
          const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          const len = view.getUint32(1, false);
          if (buf.byteLength < 5 + len) break;
          const payload = buf.slice(5, 5 + len);
          buf = buf.slice(5 + len);

          if (type === 1 && payload.byteLength > 16) {
            const pView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
            const startWall = pView.getFloat64(0, false);
            const lvMe = pView.getFloat32(8, false);
            const lvThem = pView.getFloat32(12, false);
            levels[0] = lvMe > levels[0]! ? lvMe : levels[0]! * 0.85 + lvMe * 0.15;
            levels[1] = lvThem > levels[1]! ? lvThem : levels[1]! * 0.85 + lvThem * 0.15;
            const pcm = payload.buffer.slice(payload.byteOffset + 16, payload.byteOffset + payload.byteLength);
            opts.onFrame({ pcm, channels: 2, startWall, durationMs: 50 });
          } else if (type === 2) {
            try {
              const ev = JSON.parse(decoder.decode(payload)) as {
                t?: string;
                code?: string;
                systemAudio?: boolean;
                sample?: CallSample;
              };
              if (ev.t === 'ready') {
                setMeeting(ev.systemAudio ? 'active' : 'none');
              } else if (ev.t === 'warn' && ev.code === 'no-system-audio') {
                setMeeting('none');
              } else if (ev.t === 'speaker' && ev.sample) {
                opts.onCallSample?.(ev.sample);
              }
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch {
      /* aborted or stream ended */
    } finally {
      if (!stopped) setMeeting('lost');
    }
  })();

  return {
    levels,
    get channels(): 1 | 2 {
      return 2;
    },
    get meetingState() {
      return meetingState;
    },
    attachMeeting(stream: MediaStream) {
      stream.getTracks().forEach((t) => t.stop());
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      abort.abort();
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      levels.fill(0);
    },
  };
}
