// Native macOS live audio + Accessibility speaker-name binary stream.
// Spawns `sidekick-audio record` (mic + Core Audio Process Tap) and `sidekick-mac call-watch`
// (Meet/Zoom/Teams active speaker detection) and streams framed packets over HTTP:
//   [1-byte type][4-byte uint32BE payloadLength][payload]
//   - type 1 (PCM): [8-byte float64BE startWallMs][4-byte float32BE levelMe][4-byte float32BE levelThem][3200 bytes interleaved stereo Int16LE PCM (50 ms @ 16 kHz)]
//   - type 2 (JSON): UTF-8 JSON event ({ t: 'ready' | 'warn' | 'speaker', ... })
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { bundleIdToCallKind, readCall, type AxWindow } from '@/lib/callNames/parse';
import { getNativePermissions, spawnCallWatch, spawnNativeAudio } from '@/lib/native/runner';

export const dynamic = 'force-dynamic';

const FRAME_SAMPLES = 800; // 50 ms @ 16 kHz
const FLOAT_BYTES = FRAME_SAMPLES * 4;

function encodeFrame(type: 1 | 2, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = type;
  const view = new DataView(out.buffer);
  view.setUint32(1, payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

function encodeJsonEvent(obj: unknown): Uint8Array {
  return encodeFrame(2, new TextEncoder().encode(JSON.stringify(obj)));
}

function floatToInt16(sample: number): number {
  const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
  return Math.round(clamped * 0x7fff);
}

export async function GET(req: NextRequest) {
  const perms = await getNativePermissions();
  if (!perms.helpersBuilt) {
    return new Response(JSON.stringify({ error: 'Native macOS helpers are not built. Run `npm run build:native`.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const audioProc = spawnNativeAudio();
  if (!audioProc) {
    return new Response(JSON.stringify({ error: 'Could not launch native macOS audio helper.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const watchProc = perms.accessibility ? spawnCallWatch(700) : null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const baseWall = Date.now();
      let levelMe = 0;
      let levelThem = 0;
      const meQueue: Float32Array[] = [];
      const themQueue: Float32Array[] = [];
      let mePending = Buffer.alloc(0);

      const enqueue = (chunk: Uint8Array) => {
        if (closed) return;
        try {
          controller.enqueue(chunk);
        } catch {
          cleanup();
        }
      };

      const flushStereo = () => {
        // Pair available me/them 50 ms chunks; if one track hasn't produced audio (e.g. silent call),
        // pair against zeros once the other track gets >2 frames ahead so Deepgram never stalls.
        while (
          (meQueue.length > 0 && themQueue.length > 0) ||
          meQueue.length > 2 ||
          themQueue.length > 2
        ) {
          const me = meQueue.shift() ?? new Float32Array(FRAME_SAMPLES);
          const them = themQueue.shift() ?? new Float32Array(FRAME_SAMPLES);
          const payload = new Uint8Array(16 + FRAME_SAMPLES * 2 * 2);
          const view = new DataView(payload.buffer);
          view.setFloat64(0, Date.now() - 50, false);
          view.setFloat32(8, levelMe, false);
          view.setFloat32(12, levelThem, false);
          let off = 16;
          for (let i = 0; i < FRAME_SAMPLES; i++) {
            view.setInt16(off, floatToInt16(me[i] ?? 0), true);
            off += 2;
            view.setInt16(off, floatToInt16(them[i] ?? 0), true);
            off += 2;
          }
          enqueue(encodeFrame(1, payload));
        }
      };

      // Parse sidekick-audio stdout: newline-delimited JSON; "pcm" lines are immediately followed by n*4 raw bytes.
      let needBinary: { track: 'me' | 'them'; bytes: number } | null = null;
      audioProc.stdout.on('data', (chunk: Buffer) => {
        mePending = mePending.length ? Buffer.concat([mePending, chunk]) : chunk;
        while (mePending.length > 0) {
          if (needBinary) {
            if (mePending.length < needBinary.bytes) break;
            const raw = mePending.subarray(0, needBinary.bytes);
            mePending = mePending.subarray(needBinary.bytes);
            const samples = new Float32Array(FRAME_SAMPLES);
            for (let i = 0; i < FRAME_SAMPLES; i++) {
              samples[i] = raw.readFloatLE(i * 4);
            }
            if (needBinary.track === 'me') meQueue.push(samples);
            else themQueue.push(samples);
            needBinary = null;
            flushStereo();
            continue;
          }
          const nl = mePending.indexOf(10);
          if (nl < 0) break;
          const line = mePending.subarray(0, nl).toString('utf8').trim();
          mePending = mePending.subarray(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { t?: string; track?: string; n?: number; me?: number; them?: number; code?: string; systemAudio?: boolean };
            if (msg.t === 'pcm' && (msg.track === 'me' || msg.track === 'them') && msg.n === FRAME_SAMPLES) {
              needBinary = { track: msg.track, bytes: FLOAT_BYTES };
            } else if (msg.t === 'level') {
              if (typeof msg.me === 'number') levelMe = msg.me;
              if (typeof msg.them === 'number') levelThem = msg.them;
            } else if (msg.t === 'ready' || msg.t === 'warn') {
              enqueue(encodeJsonEvent({ ...msg, baseWall }));
            }
          } catch {
            /* ignore malformed line */
          }
        }
      });

      audioProc.on('exit', () => {
        cleanup();
      });

      // Parse sidekick-mac call-watch JSON lines → emit lightweight CallSample speaker events.
      if (watchProc) {
        let watchBuf = '';
        watchProc.stdout.on('data', (chunk: Buffer) => {
          watchBuf += chunk.toString('utf8');
          let nl = watchBuf.indexOf('\n');
          while (nl >= 0) {
            const line = watchBuf.slice(0, nl).trim();
            watchBuf = watchBuf.slice(nl + 1);
            nl = watchBuf.indexOf('\n');
            if (!line) continue;
            try {
              const msg = JSON.parse(line) as { t?: number; app?: string; windows?: AxWindow[]; error?: string };
              if (msg.error || !msg.app || !Array.isArray(msg.windows)) {
                enqueue(
                  encodeJsonEvent({
                    t: 'speaker',
                    sample: { ms: msg.t ?? Date.now(), speaking: [], participants: [], me: null, ok: false },
                  }),
                );
                continue;
              }
              const kind = bundleIdToCallKind(msg.app);
              const reading = readCall(kind, msg.windows);
              enqueue(
                encodeJsonEvent({
                  t: 'speaker',
                  app: kind,
                  sample: {
                    ms: msg.t ?? Date.now(),
                    speaking: reading.speaking,
                    participants: reading.participants,
                    me: reading.me,
                    ok: true,
                  },
                }),
              );
            } catch {
              /* ignore */
            }
          }
        });
      }

      const cleanup = () => {
        if (closed) return;
        closed = true;
        try {
          audioProc.stdin.write('stop\n');
          audioProc.stdin.end();
        } catch {
          /* ignore */
        }
        try {
          watchProc?.stdin.end();
        } catch {
          /* ignore */
        }
        setTimeout(() => {
          try {
            if (!audioProc.killed) audioProc.kill('SIGTERM');
          } catch {
            /* ignore */
          }
          try {
            if (watchProc && !watchProc.killed) watchProc.kill('SIGTERM');
          } catch {
            /* ignore */
          }
        }, 500);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      req.signal.addEventListener('abort', cleanup, { once: true });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-cache, no-store, no-transform',
    },
  });
}
