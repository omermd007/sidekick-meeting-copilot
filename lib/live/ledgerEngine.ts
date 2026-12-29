// Ledger engine: keeps the Meeting Ledger current. Plain TS.
// First pass early (≥ 60 new words AND ≥ 30 s) so introductions land in the room
// model before the user's first deep turn; after that, ≥ 150 words AND ≥ 90 s. One
// request in flight at a time, and a final pass on stop. On any failure the
// previous ledger is kept and the unsent transcript is retried next time.
import type { MeetingLedger, SpeakerNames, TranscriptSegment } from '../../types.ts';
import { applyRoomOverride, EMPTY_LEDGER, roomOverrideHint, validateLedger, type RoomOverride } from '../ledger.ts';
import type { IdentityFields } from '../identity.ts';
import type { Store } from '../store.ts';
import { wordCount } from '../text.ts';
import { formatTranscript } from '../transcriptWindow.ts';

export interface LedgerState {
  ledger: MeetingLedger;
  updatedAt: number | null;
  updating: boolean;
  error: string | null;
  /** The user said "everyone's up to speed": clamps newcomers for these labels on every later pass. */
  roomOverride: RoomOverride | null;
  /** Coach muted for this meeting: no strip, no coach cards (an explicit "draft it" still works). */
  coachMuted: boolean;
}

export const EMPTY_LEDGER_STATE: LedgerState = {
  ledger: EMPTY_LEDGER,
  updatedAt: null,
  updating: false,
  error: null,
  roomOverride: null,
  coachMuted: false,
};

export interface LedgerEngineDeps {
  store: Store<LedgerState>;
  segments: () => readonly TranscriptSegment[];
  names: () => SpeakerNames;
  projectGoal: () => string;
  /** Stakeholder roster for name/role matching (capped server-side). */
  projectMemory?: () => string;
  /** The user's name + role for the ledger prompt ("You" is ...). */
  identity?: () => IdentityFields;
  fetch?: typeof fetch;
  now?: () => number;
  minWords?: number;
  minIntervalMs?: number;
  firstPassMinWords?: number;
  firstPassMinIntervalMs?: number;
  onLedger?: (ledger: MeetingLedger) => void;
  endpoint?: string;
}

export interface LedgerEngine {
  onSegment: (segment: TranscriptSegment) => void;
  tick: () => void;
  /** Stop: summarize whatever is left (waits for an in-flight update first). */
  finalPass: () => Promise<void>;
  /** Restored sessions: the restored ledger already covers these segments. */
  markAllSent: () => void;
  /** "Everyone's up to speed": clamp the current ledger and every later one. */
  confirmRoomFramed: () => void;
  setCoachMuted: (muted: boolean) => void;
  abort: () => void;
}

const DELTA_CHARS = 24_000;


export function createLedgerEngine(deps: LedgerEngineDeps): LedgerEngine {
  const doFetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const minWords = deps.minWords ?? 150;
  const minIntervalMs = deps.minIntervalMs ?? 90_000;
  const firstMinWords = deps.firstPassMinWords ?? 60;
  const firstIntervalMs = deps.firstPassMinIntervalMs ?? 30_000;
  const endpoint = deps.endpoint ?? '/api/ledger';

  const sent = new Set<string>();
  let newWords = 0;
  let lastRunAt = now();
  let controller: AbortController | null = null;
  let running: Promise<void> | null = null;
  /** No pass has covered any transcript yet (fresh session, not restored). */
  let firstPass = true;

  const unsent = () => deps.segments().filter((s) => !sent.has(s.id) && !s.echo && s.text.trim());

  async function run(): Promise<void> {
    const pending = unsent();
    if (!pending.length) {
      newWords = 0;
      return;
    }
    // Oldest first; if the backlog is huge, send the newest ~24k chars (the model
    // gets the previous ledger for everything before).
    let delta = formatTranscript(pending, deps.names());
    if (delta.length > DELTA_CHARS) delta = delta.slice(delta.length - DELTA_CHARS);
    const ctrl = new AbortController();
    controller = ctrl;
    lastRunAt = now();
    deps.store.set((s) => ({ ...s, updating: true }));
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ledger: deps.store.get().ledger,
          ...(deps.identity?.() ?? {}),
          transcriptDelta: delta,
          projectGoal: deps.projectGoal(),
          projectMemory: deps.projectMemory?.() ?? '',
          roomOverride: roomOverrideHint(deps.store.get().roomOverride),
        }),
        signal: ctrl.signal,
      });
      const data = (await res.json().catch(() => ({}))) as { ledger?: unknown; error?: unknown };
      const raw = res.ok ? validateLedger(data.ledger) : null;
      if (!raw) throw new Error(typeof data.error === 'string' ? data.error : 'Ledger update failed.');
      for (const s of pending) sent.add(s.id);
      firstPass = false;
      newWords = unsent().reduce((n, s) => n + wordCount(s.text), 0);
      const ledger = applyRoomOverride(raw, deps.store.get().roomOverride);
      deps.store.set((s) => ({ ...s, ledger, updatedAt: now(), updating: false, error: null }));
      deps.onLedger?.(ledger);
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      deps.store.set((s) => ({
        ...s,
        updating: false,
        error: aborted ? s.error : 'Ledger update failed; retrying on the next update.',
      }));
    } finally {
      if (controller === ctrl) controller = null;
    }
  }

  function launch(): Promise<void> {
    const p = run().finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  }

  return {
    onSegment(segment) {
      if (!segment.echo) newWords += wordCount(segment.text);
    },
    tick() {
      if (running) return;
      const needWords = firstPass ? firstMinWords : minWords;
      const needMs = firstPass ? firstIntervalMs : minIntervalMs;
      if (newWords < needWords || now() - lastRunAt < needMs) return;
      void launch();
    },
    async finalPass() {
      if (running) await running;
      if (unsent().length) await launch();
    },
    markAllSent() {
      for (const s of deps.segments()) sent.add(s.id);
      newWords = 0;
      lastRunAt = now();
      firstPass = false;
    },
    confirmRoomFramed() {
      const current = deps.store.get();
      const labels = current.ledger.room?.participants.map((p) => p.label) ?? [];
      const override: RoomOverride = { at: now(), labels };
      const ledger = applyRoomOverride(
        current.ledger.room ? { ...current.ledger, room: { ...current.ledger.room, newcomersUnframed: false } } : current.ledger,
        override,
      );
      // A coach note about newcomers is now stale; drop it rather than keep nagging.
      const { coach: _stale, ...rest } = ledger;
      void _stale;
      deps.store.set((s) => ({ ...s, ledger: rest, roomOverride: override }));
    },
    setCoachMuted(muted) {
      deps.store.set((s) => (s.coachMuted === muted ? s : { ...s, coachMuted: muted }));
    },
    abort() {
      controller?.abort();
    },
  };
}
