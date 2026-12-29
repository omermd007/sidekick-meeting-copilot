// Resilient Deepgram socket: the connection lifecycle is separate from the session.
//
// - The audio graph keeps producing 50 ms frames; this class decides what to send.
// - Reconnects with jittered exponential backoff (500 ms → 10 s cap) and replays the
//   last ≤ 5 s of audio into the new connection (the assembler drops re-transcribed words).
// - While paused it sends no audio, only KeepAlive every 5 s, so Deepgram keeps the
//   connection open.
// - Timers are driven by `tick()`, which runs on every audio frame: Chrome throttles
//   setTimeout in background tabs (you're on the Meet tab), but audio frames keep flowing.
//   A setTimeout fallback covers the case where frames stop.
// - A connection that never opened fails after 3 attempts with a message; a drop
//   mid-meeting retries forever and reports `reconnecting` with the attempt number.
// - close(): CloseStream, then up to 1.5 s drain so the last sentence isn't lost.
//
// TODO(security): the browser authenticates with the long-lived Deepgram key
// (NEXT_PUBLIC_DEEPGRAM_API_KEY, WebSocket subprotocol ['token', key]). Move to
// short-lived /v1/auth/grant tokens minted by a server route before any non-localhost use.
import type { ConnectionInfo } from './assembler.ts';

export type SocketState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closing' | 'closed' | 'failed';

export interface SocketStatus {
  state: SocketState;
  /** Upcoming (re)connect attempt number; 0 when healthy. */
  attempt: number;
  error?: string;
}

export interface SocketFrame {
  pcm: ArrayBuffer;
  channels: 1 | 2;
  /** Wall-clock start of the frame (epoch ms). */
  startWall: number;
  durationMs: number;
}

/** The subset of the browser WebSocket API used here (tests pass a fake). */
export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface ResilientSocketOptions {
  /** Evaluated on every connect (channel layout can change mid-session). */
  url: (channels: 1 | 2) => string;
  /** Evaluated on every connect. */
  protocols: () => string[];
  onStatus: (status: SocketStatus) => void;
  onMessage: (msg: unknown, conn: ConnectionInfo) => void;
  initialChannels?: 1 | 2;
  createSocket?: (url: string, protocols: string[]) => WebSocketLike;
  now?: () => number;
  random?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  replayMs?: number;
  keepAliveMs?: number;
  maxInitialAttempts?: number;
  drainMs?: number;
  /** A connection open this long resets the backoff. */
  stableMs?: number;
  /** Unsent audio piling up with no server message for this long → the network is dead. */
  stallMs?: number;
  connectTimeoutMs?: number;
}

export const CONNECT_FAILED_MESSAGE =
  "Couldn't connect to Deepgram. Check NEXT_PUBLIC_DEEPGRAM_API_KEY in .env.local and your network, then try again.";

const OPEN = 1;
const KEEP_ALIVE = JSON.stringify({ type: 'KeepAlive' });
const FINALIZE = JSON.stringify({ type: 'Finalize' });
const CLOSE_STREAM = JSON.stringify({ type: 'CloseStream' });
const BYTES_PER_SEC_PER_CHANNEL = 16_000 * 2;

interface Anchor {
  audioMs: number;
  wallMs: number;
}

interface Conn {
  id: number;
  ws: WebSocketLike;
  channels: 1 | 2;
  createdAt: number;
  opened: boolean;
  openedAt: number;
  stable: boolean;
  retired: boolean;
  sentAudioMs: number;
  lastSentEnd: number | null;
  anchors: Anchor[];
  lastKeepAliveAt: number;
  lastMessageAt: number;
  onClosed?: () => void;
  info: ConnectionInfo;
}

function defaultCreateSocket(url: string, protocols: string[]): WebSocketLike {
  return new WebSocket(url, protocols) as unknown as WebSocketLike;
}

export class ResilientSocket {
  private readonly o: Required<Omit<ResilientSocketOptions, 'initialChannels'>>;
  private channels: 1 | 2;
  private ring: SocketFrame[] = [];
  private ringMs = 0;
  private conn: Conn | null = null;
  private seq = 0;
  private attempt = 0;
  private everOpened = false;
  private initialFailures = 0;
  private nextAttemptAt: number | null = null;
  private retryHandle: unknown = null;
  private pauseHandle: unknown = null;
  private paused = false;
  private stopped = false;
  private started = false;
  private status: SocketStatus = { state: 'idle', attempt: 0 };

  constructor(options: ResilientSocketOptions) {
    this.channels = options.initialChannels ?? 2;
    this.o = {
      url: options.url,
      protocols: options.protocols,
      onStatus: options.onStatus,
      onMessage: options.onMessage,
      createSocket: options.createSocket ?? defaultCreateSocket,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      schedule: options.schedule ?? ((fn, ms) => setTimeout(fn, ms)),
      cancel: options.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      replayMs: options.replayMs ?? 5_000,
      keepAliveMs: options.keepAliveMs ?? 5_000,
      maxInitialAttempts: options.maxInitialAttempts ?? 3,
      drainMs: options.drainMs ?? 1_500,
      stableMs: options.stableMs ?? 5_000,
      stallMs: options.stallMs ?? 8_000,
      connectTimeoutMs: options.connectTimeoutMs ?? 10_000,
    };
  }

  getStatus(): SocketStatus {
    return this.status;
  }

  /** Open the first connection. Frames sent before it opens are buffered (≤ replayMs). */
  connect(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.setStatus('connecting');
    this.openConnection();
  }

  /** Called for every captured frame (also the heartbeat that drives timers). */
  sendAudio(frame: SocketFrame): void {
    if (this.stopped) return;
    if (frame.channels !== this.channels) {
      // Layout change (meeting tab shared/unshared): old frames can't be replayed into
      // the new connection, and Deepgram's `channels` param must change → reconnect.
      this.channels = frame.channels;
      this.ring = [];
      this.ringMs = 0;
      if (this.started) this.restart();
    }
    if (!this.paused) {
      this.ring.push(frame);
      this.ringMs += frame.durationMs;
      while (this.ringMs > this.o.replayMs && this.ring.length > 1) {
        this.ringMs -= (this.ring.shift() as SocketFrame).durationMs;
      }
    }
    this.tick();
    if (this.paused) return;
    const c = this.conn;
    if (c && c.opened && !c.retired && c.ws.readyState === OPEN) this.sendFrame(c, frame);
  }

  /** Pause: no audio leaves the machine; KeepAlive holds the connection open. */
  setPaused(paused: boolean): void {
    if (paused === this.paused || this.stopped) return;
    this.paused = paused;
    if (paused) {
      this.ring = [];
      this.ringMs = 0;
      const c = this.conn;
      if (c && c.opened && c.ws.readyState === OPEN) {
        this.safeSend(c, FINALIZE); // flush words still pending on Deepgram's side
        c.lastKeepAliveAt = this.o.now();
      }
      this.schedulePauseHeartbeat();
    } else if (this.pauseHandle !== null) {
      this.o.cancel(this.pauseHandle);
      this.pauseHandle = null;
    }
  }

  isPaused(): boolean {
    return this.paused;
  }

  /** Browser online/offline events: fail fast when offline, retry at once when back. */
  networkChanged(online: boolean): void {
    if (this.stopped || !this.started) return;
    if (!online) {
      const c = this.conn;
      if (c && c.opened) this.connectionLost(c);
      return;
    }
    if (!this.conn && this.nextAttemptAt !== null) {
      this.nextAttemptAt = this.o.now();
      this.tick();
    }
  }

  /**
   * After 'failed' (the first connection never opened, e.g. offline or a bad key at
   * Start): start over. Capture keeps running, so the mic and tab share aren't
   * re-acquired. No-op in any other state.
   */
  retry(): void {
    if (this.status.state !== 'failed') return;
    this.stopped = false;
    this.started = true;
    this.initialFailures = 0;
    this.attempt = 0;
    this.nextAttemptAt = null;
    this.ring = []; // audio from before the failure is stale
    this.ringMs = 0;
    this.setStatus('connecting');
    this.openConnection();
  }

  /** Timer work: scheduled reconnects, KeepAlive while paused, stall/timeout detection. */
  tick(): void {
    if (this.stopped) return;
    const t = this.o.now();
    if (!this.conn && this.nextAttemptAt !== null && t >= this.nextAttemptAt) {
      this.nextAttemptAt = null;
      this.openConnection();
      return;
    }
    const c = this.conn;
    if (!c || c.retired) return;
    if (!c.opened) {
      if (t - c.createdAt >= this.o.connectTimeoutMs) this.connectionLost(c);
      return;
    }
    if (!c.stable && t - c.openedAt >= this.o.stableMs) {
      c.stable = true;
      if (this.attempt !== 0) {
        this.attempt = 0;
        this.setStatus(this.status.state);
      }
    }
    if (this.paused && t - c.lastKeepAliveAt >= this.o.keepAliveMs) {
      this.safeSend(c, KEEP_ALIVE);
      c.lastKeepAliveAt = t;
    }
    const stallBytes = BYTES_PER_SEC_PER_CHANNEL * c.channels; // 1 s of unsent audio
    if (c.ws.bufferedAmount > stallBytes && t - Math.max(c.lastMessageAt, c.openedAt) >= this.o.stallMs) {
      this.connectionLost(c); // e.g. Wi-Fi up but no route: the socket never errors on its own
    }
  }

  /** CloseStream, then wait up to drainMs for Deepgram's final results. */
  close(): Promise<void> {
    if (this.stopped && !this.conn) return Promise.resolve();
    this.stopped = true;
    this.nextAttemptAt = null;
    if (this.retryHandle !== null) this.o.cancel(this.retryHandle);
    if (this.pauseHandle !== null) this.o.cancel(this.pauseHandle);
    this.retryHandle = null;
    this.pauseHandle = null;
    const c = this.conn;
    if (!c || !c.opened || c.retired || c.ws.readyState !== OPEN) {
      if (c) this.retire(c);
      this.conn = null;
      this.setStatus('closed');
      return Promise.resolve();
    }
    this.setStatus('closing');
    this.safeSend(c, CLOSE_STREAM);
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.o.cancel(handle);
        this.retire(c);
        if (this.conn === c) this.conn = null;
        this.setStatus('closed');
        resolve();
      };
      c.onClosed = finish;
      const handle = this.o.schedule(finish, this.o.drainMs);
    });
  }

  // ─── internals ──────────────────────────────────────────────────────────────

  private setStatus(state: SocketState, error?: string) {
    const attempt = state === 'open' || state === 'closed' || state === 'closing' ? 0 : this.attempt;
    const prev = this.status;
    if (prev.state === state && prev.attempt === attempt && prev.error === error) return;
    this.status = error ? { state, attempt, error } : { state, attempt };
    this.o.onStatus(this.status);
  }

  private openConnection() {
    const id = ++this.seq;
    const channels = this.channels;
    let ws: WebSocketLike;
    const t = this.o.now();
    try {
      ws = this.o.createSocket(this.o.url(channels), this.o.protocols());
      ws.binaryType = 'arraybuffer';
    } catch {
      // Constructor failures (bad URL) won't fix themselves on retry.
      this.stopped = true;
      this.setStatus('failed', CONNECT_FAILED_MESSAGE);
      return;
    }
    const conn: Conn = {
      id,
      ws,
      channels,
      createdAt: t,
      opened: false,
      openedAt: 0,
      stable: false,
      retired: false,
      sentAudioMs: 0,
      lastSentEnd: null,
      anchors: [],
      lastKeepAliveAt: t,
      lastMessageAt: 0,
      info: { id, channels, toWall: (sec) => this.toWall(conn, sec) },
    };
    this.conn = conn;

    ws.onopen = () => {
      if (conn.retired || this.conn !== conn) return;
      const now = this.o.now();
      conn.opened = true;
      conn.openedAt = now;
      conn.lastKeepAliveAt = now;
      this.everOpened = true;
      this.setStatus('open');
      if (this.paused) {
        this.safeSend(conn, KEEP_ALIVE);
        return;
      }
      for (const f of this.ring) if (f.channels === conn.channels) this.sendFrame(conn, f); // replay the gap
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg: unknown;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      conn.lastMessageAt = this.o.now();
      this.o.onMessage(msg, conn.info); // late results from a retired connection still count
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = () => {
      if (conn.onClosed) return conn.onClosed();
      this.connectionLost(conn);
    };
  }

  private connectionLost(c: Conn) {
    if (c.retired) return;
    this.retire(c);
    if (this.conn === c) this.conn = null;
    if (this.stopped) return;
    if (c.opened && this.o.now() - c.openedAt >= this.o.stableMs) this.attempt = 0;
    if (!this.everOpened && ++this.initialFailures >= this.o.maxInitialAttempts) {
      this.stopped = true;
      this.setStatus('failed', CONNECT_FAILED_MESSAGE);
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    this.attempt += 1;
    const base = Math.min(10_000, 500 * 2 ** (this.attempt - 1));
    const delay = Math.round(base * (0.8 + this.o.random() * 0.4));
    this.nextAttemptAt = this.o.now() + delay;
    this.setStatus(this.everOpened ? 'reconnecting' : 'connecting');
    if (this.retryHandle !== null) this.o.cancel(this.retryHandle);
    this.retryHandle = this.o.schedule(() => {
      this.retryHandle = null;
      this.tick();
    }, delay + 5);
  }

  /** Layout change: retire the current connection (it may still deliver late finals) and open a new one. */
  private restart() {
    const old = this.conn;
    if (old) {
      const wasOpen = old.opened && old.ws.readyState === OPEN;
      old.retired = true;
      if (wasOpen) {
        this.safeSend(old, CLOSE_STREAM);
        this.o.schedule(() => this.closeQuietly(old.ws), this.o.drainMs);
      } else {
        this.closeQuietly(old.ws);
      }
    }
    this.conn = null;
    this.nextAttemptAt = null;
    if (this.retryHandle !== null) this.o.cancel(this.retryHandle);
    this.retryHandle = null;
    this.openConnection();
  }

  private retire(c: Conn) {
    c.retired = true;
    this.closeQuietly(c.ws);
  }

  private closeQuietly(ws: WebSocketLike) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }

  private schedulePauseHeartbeat() {
    if (this.pauseHandle !== null) this.o.cancel(this.pauseHandle);
    this.pauseHandle = this.o.schedule(() => {
      this.pauseHandle = null;
      if (!this.paused || this.stopped) return;
      this.tick();
      this.schedulePauseHeartbeat();
    }, this.o.keepAliveMs);
  }

  private sendFrame(c: Conn, f: SocketFrame) {
    // A gap in wall time (pause/resume, audio stall) starts a new anchor: Deepgram's
    // clock only counts audio it received.
    if (c.lastSentEnd === null || Math.abs(f.startWall - c.lastSentEnd) > f.durationMs / 2) {
      c.anchors.push({ audioMs: c.sentAudioMs, wallMs: f.startWall });
    }
    c.sentAudioMs += f.durationMs;
    c.lastSentEnd = f.startWall + f.durationMs;
    this.safeSend(c, f.pcm);
  }

  private safeSend(c: Conn, data: string | ArrayBuffer) {
    try {
      c.ws.send(data);
    } catch {
      /* closing; onclose handles it */
    }
  }

  private toWall(c: Conn, sec: number): number {
    const ms = sec * 1000;
    const anchors = c.anchors;
    if (!anchors.length) return this.o.now();
    let a = anchors[0];
    for (let i = anchors.length - 1; i >= 0; i--) {
      if (anchors[i].audioMs <= ms) {
        a = anchors[i];
        break;
      }
    }
    return a.wallMs + (ms - a.audioMs);
  }
}
