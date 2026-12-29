import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SocketFrame, SocketStatus, WebSocketLike } from '../lib/deepgram/resilientSocket.ts';
import { CONNECT_FAILED_MESSAGE, ResilientSocket } from '../lib/deepgram/resilientSocket.ts';
import type { ConnectionInfo } from '../lib/deepgram/assembler.ts';

// ─── Fakes: WebSocket, clock, scheduler ───────────────────────────────────────

class FakeWS implements WebSocketLike {
  readyState = 0;
  bufferedAmount = 0;
  binaryType = 'blob';
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  sent: (string | ArrayBuffer)[] = [];
  closeCalls = 0;
  url: string;
  protocols: string[];
  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
  }
  send(data: string | ArrayBuffer) {
    if (this.readyState !== 1) throw new Error('not open');
    this.sent.push(data);
  }
  close() {
    this.closeCalls++;
  }
  // test helpers
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  serverClose(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }
  message(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  audio(): ArrayBuffer[] {
    return this.sent.filter((d): d is ArrayBuffer => typeof d !== 'string');
  }
  controls(): string[] {
    return this.sent.filter((d): d is string => typeof d === 'string').map((s) => JSON.parse(s).type);
  }
}

function harness(opts: { initialChannels?: 1 | 2; random?: number } = {}) {
  let now = 1_000_000;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let timerId = 0;
  const sockets: FakeWS[] = [];
  const statuses: SocketStatus[] = [];
  const messages: { msg: unknown; conn: ConnectionInfo }[] = [];
  const socket = new ResilientSocket({
    url: (ch) => `wss://dg.test/v1/listen?channels=${ch}`,
    protocols: () => ['token', 'k'],
    initialChannels: opts.initialChannels ?? 2,
    onStatus: (s) => statuses.push(s),
    onMessage: (msg, conn) => messages.push({ msg, conn }),
    createSocket: (url, protocols) => {
      const ws = new FakeWS(url, protocols);
      sockets.push(ws);
      return ws;
    },
    now: () => now,
    random: () => opts.random ?? 0.5,
    schedule: (fn, ms) => {
      const id = ++timerId;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    cancel: (h) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  let frameIndex = 0;
  const frameStart = now;
  /** Advance the clock, firing due timers (not frames). */
  function advance(ms: number) {
    const target = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > target) break;
      timers.shift();
      now = t.at;
      t.fn();
    }
    now = target;
  }
  /** Send `n` contiguous 50 ms frames, advancing the clock 50 ms per frame. */
  function frames(n: number, channels: 1 | 2 = 2) {
    for (let i = 0; i < n; i++) {
      const f: SocketFrame = {
        pcm: new Int16Array([frameIndex]).buffer, // payload = frame number (for assertions)
        channels,
        startWall: frameStart + frameIndex * 50,
        durationMs: 50,
      };
      frameIndex++;
      advance(50);
      socket.sendAudio(f);
    }
  }
  /** Skip wall time without frames (pause gap). */
  function skipFrames(n: number) {
    frameIndex += n;
    advance(n * 50);
  }
  const ids = (bufs: ArrayBuffer[]) => bufs.map((b) => new Int16Array(b)[0]);
  return {
    socket,
    sockets,
    statuses,
    messages,
    frames,
    skipFrames,
    advance,
    ids,
    get now() {
      return now;
    },
    frameStart,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ResilientSocket', () => {
  it('buffers frames captured before open and flushes them in order', () => {
    const h = harness();
    h.frames(3); // before connect
    h.socket.connect();
    h.frames(2); // while connecting
    assert.equal(h.sockets.length, 1);
    assert.deepEqual(h.sockets[0].protocols, ['token', 'k']);
    assert.equal(h.sockets[0].binaryType, 'arraybuffer');
    h.sockets[0].open();
    assert.deepEqual(h.ids(h.sockets[0].audio()), [0, 1, 2, 3, 4]);
    h.frames(1);
    assert.deepEqual(h.ids(h.sockets[0].audio()), [0, 1, 2, 3, 4, 5]);
    assert.equal(h.statuses.at(-1)?.state, 'open');
  });

  it('reconnects with backoff after a mid-meeting drop and replays ≤ 5 s', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(200); // 10 s live
    h.sockets[0].serverClose(1006);
    assert.deepEqual(h.statuses.at(-1), { state: 'reconnecting', attempt: 1 });
    h.frames(9); // 450 ms < 500 ms backoff (random 0.5 → ×1.0)
    assert.equal(h.sockets.length, 1);
    h.frames(2); // crosses 500 ms → frame-driven tick opens the next socket
    assert.equal(h.sockets.length, 2);
    h.sockets[1].open();
    const replayed = h.ids(h.sockets[1].audio());
    assert.equal(replayed.length, 100, '5 s of 50 ms frames');
    assert.equal(replayed.at(-1), 210, 'ends with the newest frame');
    assert.equal(replayed[0], 111);
    assert.deepEqual(h.statuses.at(-1), { state: 'open', attempt: 0 });
  });

  it('grows the backoff while drops continue and resets once stable', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(10);
    h.sockets[0].serverClose();
    h.advance(600); // timer fallback also opens it (no frames needed)
    assert.equal(h.sockets.length, 2);
    h.sockets[1].open();
    h.sockets[1].serverClose(); // flapping: not stable → attempt 2
    assert.deepEqual(h.statuses.at(-1), { state: 'reconnecting', attempt: 2 });
    h.advance(999);
    assert.equal(h.sockets.length, 2, '1000 ms backoff for attempt 2');
    h.advance(10);
    assert.equal(h.sockets.length, 3);
    h.sockets[2].open();
    h.frames(120); // 6 s open → stable
    h.sockets[2].serverClose();
    assert.deepEqual(h.statuses.at(-1), { state: 'reconnecting', attempt: 1 });
  });

  it('fails with a message when the first connection never opens (3 attempts)', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].serverClose();
    assert.deepEqual(h.statuses.at(-1), { state: 'connecting', attempt: 1 });
    h.advance(600);
    h.sockets[1].serverClose();
    h.advance(1100);
    h.sockets[2].serverClose();
    assert.equal(h.statuses.at(-1)?.state, 'failed');
    assert.equal(h.statuses.at(-1)?.error, CONNECT_FAILED_MESSAGE);
    h.advance(20_000);
    h.frames(5);
    assert.equal(h.sockets.length, 3, 'no more attempts after failing');
  });

  it('retry() after failing starts over; only audio captured after the retry is sent', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].serverClose();
    h.advance(600);
    h.sockets[1].serverClose();
    h.advance(1100);
    h.sockets[2].serverClose();
    assert.equal(h.statuses.at(-1)?.state, 'failed');
    h.frames(10); // frames 0–9: captured while failed → dropped (stale by the retry)
    h.socket.retry();
    assert.deepEqual(h.statuses.at(-1), { state: 'connecting', attempt: 0 });
    assert.equal(h.sockets.length, 4);
    h.frames(2); // frames 10–11: buffered until open
    h.sockets[3].open();
    assert.deepEqual(h.statuses.at(-1), { state: 'open', attempt: 0 });
    assert.deepEqual(h.ids(h.sockets[3].audio()), [10, 11]);
    h.socket.retry(); // no-op unless failed
    assert.equal(h.sockets.length, 4);
  });

  it('times out a handshake that never completes', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(10);
    h.sockets[0].serverClose();
    h.advance(600);
    assert.equal(h.sockets.length, 2);
    h.frames(200); // 10 s with no open/close event → abandoned
    assert.deepEqual(h.statuses.at(-1), { state: 'reconnecting', attempt: 2 });
    assert.ok(h.sockets[1].closeCalls > 0);
    h.frames(30); // attempt-2 backoff (1 s) elapses
    assert.equal(h.sockets.length, 3, 'hung handshake abandoned and retried');
  });

  it('pause sends Finalize, then only KeepAlive every 5 s (driven by frames)', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(4);
    h.socket.setPaused(true);
    assert.deepEqual(h.sockets[0].controls(), ['Finalize']);
    const audioBefore = h.sockets[0].audio().length;
    h.frames(240); // 12 s paused
    assert.equal(h.sockets[0].audio().length, audioBefore, 'no audio while paused');
    assert.deepEqual(h.sockets[0].controls(), ['Finalize', 'KeepAlive', 'KeepAlive']);
    h.socket.setPaused(false);
    h.frames(1);
    assert.equal(h.sockets[0].audio().length, audioBefore + 1);
  });

  it('maps Deepgram audio time to wall clock across a pause', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(20); // audio 0–1 s ↔ wall frameStart … +1 s
    h.socket.setPaused(true);
    h.skipFrames(600); // 30 s paused (Deepgram's clock doesn't move)
    h.socket.setPaused(false);
    h.frames(20); // audio 1–2 s ↔ wall +31 s … +32 s
    h.sockets[0].message({ type: 'Results' });
    const { conn } = h.messages[0];
    assert.equal(conn.toWall(0.5), h.frameStart + 500);
    assert.equal(conn.toWall(1.5), h.frameStart + 31_500);
  });

  it('close() sends CloseStream and waits for the server (≤ 1.5 s)', async () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(2);
    let resolved = false;
    const p = h.socket.close().then(() => (resolved = true));
    assert.deepEqual(h.sockets[0].controls(), ['CloseStream']);
    h.sockets[0].message({ type: 'Results', is_final: true });
    await Promise.resolve();
    assert.equal(resolved, false, 'still draining');
    h.sockets[0].serverClose(1000);
    await p;
    assert.equal(h.messages.length, 1, 'late finals delivered during the drain');
    assert.equal(h.statuses.at(-1)?.state, 'closed');
    h.frames(3);
    assert.equal(h.sockets.length, 1, 'no reconnect after close');
  });

  it('close() gives up after the drain timeout', async () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    const p = h.socket.close();
    h.advance(1500);
    await p;
    assert.equal(h.statuses.at(-1)?.state, 'closed');
    assert.ok(h.sockets[0].closeCalls > 0);
  });

  it('switches layout: clears the replay ring and reconnects with the new channel count', () => {
    const h = harness({ initialChannels: 1 });
    h.socket.connect();
    assert.match(h.sockets[0].url, /channels=1/);
    h.sockets[0].open();
    h.frames(10, 1);
    h.frames(1, 2); // meeting tab shared → stereo frames
    assert.equal(h.sockets.length, 2);
    assert.match(h.sockets[1].url, /channels=2/);
    assert.deepEqual(h.sockets[0].controls(), ['CloseStream'], 'old connection drains its finals');
    h.sockets[1].open();
    assert.deepEqual(h.ids(h.sockets[1].audio()), [10], 'no mono frames replayed into stereo');
  });

  it('detects a dead network (unsent audio piling up, no server messages)', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(20);
    h.sockets[0].bufferedAmount = 200_000;
    h.frames(100); // 5 s: not yet (stallMs 8 s since the last message/open)
    assert.equal(h.sockets.length, 1);
    h.frames(80);
    assert.equal(h.statuses.some((s) => s.state === 'reconnecting'), true);
  });

  it('goes straight to reconnect when the browser comes back online', () => {
    const h = harness();
    h.socket.connect();
    h.sockets[0].open();
    h.frames(200);
    h.socket.networkChanged(false);
    assert.equal(h.statuses.at(-1)?.state, 'reconnecting');
    h.sockets[0].serverClose(); // late close of the abandoned socket is ignored
    assert.deepEqual(h.statuses.at(-1), { state: 'reconnecting', attempt: 1 });
    h.socket.networkChanged(true);
    assert.equal(h.sockets.length, 2);
  });
});
