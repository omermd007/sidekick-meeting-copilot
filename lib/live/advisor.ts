// Advisor: turns trigger requests into streamed Consultant Cards. Plain TS.
//
// - Arbitration (from lib/triggerPolicy): question/manual preempt an in-flight timer
//   draft (its request is aborted); a question during a question/manual draft is
//   queued (latest only) and runs next if < 15 s old; everything else is skipped.
// - Streams /api/advice through the sentinel gate: NO_ACTION_NEEDED never flickers
//   on screen and the request is aborted as soon as it's certain.
// - Anti-repetition reads LIVE state at request time (last 6 gists + last 2 scripts);
//   there are no React closures to go stale.
// - latencyMs = trigger → first visible gist/script token.
import type {
  CardType,
  ConsultantCard,
  MeetingLedger,
  RoomSignalKind,
  SessionConfig,
  SpeakerNames,
  SuppressedTrigger,
  TranscriptSegment,
  TriggerReason,
  UsedInSpeechMatch,
} from '../../types.ts';
import type { ParsedCard } from '../cardProtocol.ts';
import { parseCard } from '../cardProtocol.ts';
import { needsLiveDocsSearch } from '../grounding.ts';
import { identityFields } from '../identity.ts';
import { newId } from '../ids.ts';
import { renderLedger, renderRoom } from '../ledger.ts';
import { buildCompactRecentCards, contentTokens, inferCardType, RECENT_CARDS_LIMIT } from '../proactivePolicy.ts';
import type { Store } from '../store.ts';
import { createSentinelGate, isSentinel } from '../streamGate.ts';
import { clampText, containment, jaccard, wordCount } from '../text.ts';
import type { InterimLine } from '../transcriptWindow.ts';
import { buildTranscriptWindow, displayName } from '../transcriptWindow.ts';
import type { TriggerPolicy } from '../triggerPolicy.ts';
import { decideOnTrigger, DEFAULT_POLICY, isPendingFresh } from '../triggerPolicy.ts';
import type { TriggerRequest } from './triggerEngine.ts';

const MAX_SUPPRESSED_LOG = 150;

export interface AdviceDraft {
  id: string;
  reason: TriggerReason;
  cardType?: CardType;
  score?: number;
  topicKey?: string;
  signalKind?: RoomSignalKind;
  /** Trigger time (epoch ms). */
  startedAt: number;
  /** Raw streamed text (only after the sentinel gate opened). */
  text: string;
  parsed: ParsedCard | null;
  /** Who asked the question / gave the room cue / triggered proactive card. */
  askedBy?: string;
  question?: string;
  /** True when this draft is running Verified Mode (Gemini 4 + Google Search). */
  verified?: boolean;
  /** Beat-1 quick clarifying question / buy-time strip shown while Beat 2 verifies docs. */
  holdPrompt?: string;
  firstVisibleAt?: number;
}

export interface QueuedRequest {
  reason: TriggerReason;
  signalKind?: RoomSignalKind;
  queuedAt: number;
  askedBy?: string;
  question?: string;
}

export type AdviceOutcome = 'card' | 'silent' | 'error' | 'aborted';

/** Live diagnostic state so the UI confirms the proactive scanner is actively running. */
export interface ProactiveScanStats {
  scanning: boolean;
  probedCount: number;
  lastScore: number | null;
  lastCardType: CardType | 'none' | null;
  lastReason: SuppressedTrigger['reason'] | 'fired' | null;
  lastCheckedAt: number | null;
}

export const EMPTY_PROACTIVE_STATS: ProactiveScanStats = {
  scanning: false,
  probedCount: 0,
  lastScore: null,
  lastCardType: null,
  lastReason: null,
  lastCheckedAt: null,
};

export interface AdviceState {
  cards: ConsultantCard[];
  draft: AdviceDraft | null;
  queued: QueuedRequest | null;
  error: string | null;
  lastOutcome: AdviceOutcome | null;
  /** Compact log of suppressed Stage-1 / Stage-2 triggers (kept in memory; exported in Phase 2). */
  suppressed: SuppressedTrigger[];
  /** Live visibility into Stage-1 proactive scans (counts, last score, scanning pulse). */
  proactive: ProactiveScanStats;
}

export const EMPTY_ADVICE: AdviceState = {
  cards: [],
  draft: null,
  queued: null,
  error: null,
  lastOutcome: null,
  suppressed: [],
  proactive: EMPTY_PROACTIVE_STATS,
};

export interface AdviceContext {
  config: Pick<SessionConfig, 'projectGoal' | 'projectMemory' | 'briefing' | 'selectedModel' | 'verifiedMode'> &
    Partial<Pick<SessionConfig, 'userName' | 'userRole' | 'projectName' | 'projectSlug' | 'hotPackSlug' | 'hotContextFile' | 'hotContext'>>;
  segments: readonly TranscriptSegment[];
  names: SpeakerNames;
  interim: readonly InterimLine[];
  ledger: MeetingLedger;
  /** Session start (epoch ms) for the "Meeting elapsed" line; null before Start. */
  startedAt: number | null;
}

export interface AdvisorDeps {
  store: Store<AdviceState>;
  /** Live state, read at request time. */
  getContext: () => AdviceContext;
  fetch?: typeof fetch;
  now?: () => number;
  policy?: TriggerPolicy;
  /** Every request start (the trigger engine resets its timer cadence). */
  onRequestStarted?: (reason: TriggerReason) => void;
  /** New or updated card (persistence). */
  onCard?: (card: ConsultantCard) => void;
  /** Batch draft renders (rAF when visible, immediate when hidden). Default: immediate. */
  scheduleRender?: (fn: () => void) => void;
  endpoint?: string;
  /** Abort a draft that streams nothing new for this long (default 12 s). */
  stallMs?: number;
  /** Hard ceiling for one draft (default 45 s). */
  maxDraftMs?: number;
}

export const DEFAULT_STALL_MS = 12_000;
export const DEFAULT_MAX_DRAFT_MS = 45_000;
/** Verified Mode uses Search + thinking before the first token, so give it more headroom. */
export const DEFAULT_VERIFIED_STALL_MS = 25_000;
export const DEFAULT_VERIFIED_MAX_DRAFT_MS = 60_000;
/** Ignore a second "Answer now" this soon after a draft started (double-press guard). */
const REDRAFT_GUARD_MS = 1_500;
/** The user's line may begin slightly before the trigger is processed (STT finalization lag). */
const OWN_SPEECH_GRACE_MS = 500;
/** "Yeah", "okay sure", "mm-hmm" are not an answer; a real reply has a few non-filler words. */
const OWN_SPEECH_MIN_WORDS = 3;
const FILLER_WORDS = new Set([
  'yeah', 'yes', 'yep', 'ok', 'okay', 'sure', 'right', 'so', 'um', 'uh', 'hmm', 'mm', 'mhm', 'hm',
  'oh', 'ah', 'well', 'like', 'and', 'the', 'a', 'i', 'got', 'it', 'cool', 'great', 'thanks', 'thank', 'you',
  'let', 'me', 'see', 'think', 'good', 'question', 'one', 'sec', 'second',
]);

export function isSubstantiveOwnSpeech(text: string): boolean {
  const meaningful = (text.toLowerCase().match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? []).filter(
    (w) => !FILLER_WORDS.has(w),
  );
  return meaningful.length >= OWN_SPEECH_MIN_WORDS;
}

export interface Advisor {
  request: (req: TriggerRequest) => void;
  busy: () => boolean;
  inFlightReason: () => TriggerReason | null;
  /** Re-run the last request after an error (timer retries become manual). */
  retry: () => void;
  dismissError: () => void;
  setFeedback: (cardId: string, feedback: 'up' | 'down' | undefined) => ConsultantCard | undefined;
  /** Record passive adoption when the user speaks a recent card's points on the mic channel. */
  markUsedInSpeech: (cardId: string, match: UsedInSpeechMatch) => ConsultantCard | undefined;
  /**
   * The user finished a substantive line on their own mic. If an automatic card has not
   * shown its first words yet and they started talking after it was triggered, they
   * has already answered: drop the draft (and a queued question) instead of
   * flashing a stale card. Returns true when something was dropped.
   */
  dropIfAnswered: (speech: { text: string; startedAt: number }) => boolean;
  /** Append a suppressed Stage-1/Stage-2 trigger record for closed-loop telemetry. */
  recordSuppressed: (item: SuppressedTrigger) => void;
  /** Update live Stage-1 proactive scan status for subtle UI visibility. */
  setProactiveScan: (patch: Partial<ProactiveScanStats> & { incrementProbed?: boolean }) => void;
  /** Cancel the in-flight draft and immediately draft a fresh card (stuck-draft escape hatch). */
  redraft: () => void;
  /** Abort the draft and drop the queue (stop / dispose). */
  abort: () => void;
  /** Resolves once nothing is in flight or queued (tests, stop). */
  idle: () => Promise<void>;
}

function parseBrainHeaders(headers: Headers): { retrievalMs?: number; retrievedChunks?: string[] } {
  const rawMs = headers.get('X-Sidekick-Brain-Ms');
  const parsedMs = rawMs !== null ? Number(rawMs) : Number.NaN;
  const retrievalMs = Number.isFinite(parsedMs) && parsedMs >= 0 ? Math.round(parsedMs * 100) / 100 : undefined;
  let retrievedChunks: string[] | undefined;
  const rawChunks = headers.get('X-Sidekick-Brain-Chunks');
  if (rawChunks) {
    try {
      const decoded = JSON.parse(decodeURIComponent(rawChunks)) as unknown;
      if (Array.isArray(decoded)) {
        const clean = decoded.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 8);
        if (clean.length > 0) retrievedChunks = clean;
      }
    } catch {
      /* ignore malformed header */
    }
  }
  return {
    ...(retrievalMs !== undefined ? { retrievalMs } : {}),
    ...(retrievedChunks ? { retrievedChunks } : {}),
  };
}

class AdviceHttpError extends Error {}

const FALLBACK_ERROR = "Sidekick couldn't draft a card. Try again.";
const STREAM_LOST_ERROR = 'Sidekick lost the connection while drafting. Try again.';
const TIMEOUT_ERROR = 'Drafting took too long and was cancelled. Press Answer now to try again.';

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && (err.name === 'AbortError' || err.name === 'ResponseAborted'))
  );
}

async function readError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
  } catch {
    /* not JSON */
  }
  return FALLBACK_ERROR;
}

interface InFlight {
  id: string;
  req: TriggerRequest;
  controller: AbortController;
  clarifyController: AbortController | null;
  verified: boolean;
  attempt: number;
  startedMs: number;
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  lastActivityMs: number;
}

export function createAdvisor(deps: AdvisorDeps): Advisor {
  const store = deps.store;
  const doFetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const policy = deps.policy ?? DEFAULT_POLICY;
  const render = deps.scheduleRender ?? ((fn: () => void) => fn());
  const endpoint = deps.endpoint ?? '/api/advice';
  const baseStallMs = deps.stallMs ?? DEFAULT_STALL_MS;
  const baseMaxDraftMs = deps.maxDraftMs ?? DEFAULT_MAX_DRAFT_MS;

  function effectiveStallMs(entry: InFlight): number {
    return entry.verified ? Math.max(baseStallMs, DEFAULT_VERIFIED_STALL_MS) : baseStallMs;
  }

  function effectiveMaxDraftMs(entry: InFlight): number {
    return entry.verified ? Math.max(baseMaxDraftMs, DEFAULT_VERIFIED_MAX_DRAFT_MS) : baseMaxDraftMs;
  }

  function clearWatchdog(entry: InFlight | null) {
    if (entry?.timer) clearTimeout(entry.timer);
    if (entry) entry.timer = null;
  }

  function abortEntry(entry: InFlight | null) {
    if (!entry) return;
    clearWatchdog(entry);
    entry.clarifyController?.abort();
    entry.clarifyController = null;
    entry.controller.abort();
  }

  /** Re-armed on every streamed chunk; aborts the request when it stalls or runs too long. */
  function armWatchdog(entry: InFlight) {
    clearWatchdog(entry);
    const elapsed = Date.now() - entry.startedMs;
    const wait = Math.max(1, Math.min(effectiveStallMs(entry), effectiveMaxDraftMs(entry) - elapsed));
    entry.timer = setTimeout(() => {
      if (inFlight?.id !== entry.id) return;
      entry.timedOut = true;
      entry.clarifyController?.abort();
      entry.controller.abort();
    }, wait);
  }

  let inFlight: InFlight | null = null;
  let queued: TriggerRequest | null = null;
  let lastRequest: TriggerRequest | null = null;
  let idleWaiters: (() => void)[] = [];

  function notifyIdle() {
    if (inFlight || queued) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  }

  function setQueued(req: TriggerRequest | null) {
    queued = req;
    const who = req?.question ?? req?.signal;
    const names = who ? deps.getContext().names : null;
    store.set((s) => ({
      ...s,
      queued: req
        ? {
            reason: req.reason,
            signalKind: req.signal?.kind,
            queuedAt: req.at,
            askedBy: who && names ? displayName(who.speakerKey, names) : undefined,
            question: who?.text,
          }
        : null,
    }));
  }

  function finish(id: string, outcome: AdviceOutcome, card?: ConsultantCard, error?: string) {
    if (inFlight?.id !== id) return;
    clearWatchdog(inFlight);
    inFlight.clarifyController?.abort();
    inFlight.clarifyController = null;
    inFlight = null;
    store.set((s) => ({
      ...s,
      draft: null,
      cards: card ? [...s.cards, card] : s.cards,
      error: outcome === 'error' ? (error ?? FALLBACK_ERROR) : outcome === 'card' ? null : s.error,
      lastOutcome: outcome,
    }));
    if (card) deps.onCard?.(card);
    const next = queued;
    if (next) {
      setQueued(null);
      // P1: If the queued question semantically duplicates the card that just finished, drop it cleanly.
      const redundantWithJustFinished = (() => {
        if (!card || next.reason !== 'question_detected' || !next.question?.text) return false;
        const qTokens = contentTokens(next.question.text);
        const cTokens = contentTokens(`${card.gist} ${card.replyingTo?.quote ?? ''}`);
        if (qTokens.length === 0 || cTokens.length === 0) return false;
        return Math.max(jaccard(qTokens, cTokens), containment(qTokens, cTokens)) >= 0.45;
      })();
      if (!redundantWithJustFinished && isPendingFresh(next.at, now(), policy, next.reason)) start(next);
    }
    notifyIdle();
  }

  function startQuickClarify(
    entry: InFlight,
    payload: { question?: string; askedBy?: string; transcript: string; projectGoal: string; projectMemory: string; userName?: string; userRole?: string },
  ) {
    const ctrl = new AbortController();
    entry.clarifyController = ctrl;
    void (async () => {
      try {
        const res = await doFetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ quickClarify: true, ...payload }),
          signal: ctrl.signal,
        });
        if (!res.ok || ctrl.signal.aborted || inFlight?.id !== entry.id) return;
        const data = (await res.json().catch(() => null)) as { prompt?: unknown } | null;
        const prompt = typeof data?.prompt === 'string' ? data.prompt.trim() : '';
        if (!prompt || ctrl.signal.aborted || inFlight?.id !== entry.id) return;
        store.set((s) => {
          if (s.draft?.id !== entry.id || s.draft.firstVisibleAt !== undefined) return s;
          return { ...s, draft: { ...s.draft, holdPrompt: prompt } };
        });
      } catch {
        // Beat-1 clarifier is purely opportunistic; never surface errors.
      }
    })();
  }

  function start(req: TriggerRequest, attempt = 0) {
    const id = newId('card');
    const ctx = deps.getContext();
    const requestStartedAt = now();
    const queueWaitMs = Math.max(0, requestStartedAt - req.at);
    const who = req.question ?? req.signal ?? req.proactive;
    const askedBy = who ? displayName(who.speakerKey, ctx.names) : undefined;
    const win = buildTranscriptWindow({
      segments: ctx.segments,
      names: ctx.names,
      interim: ctx.interim,
      question: req.question ? { speakerKey: req.question.speakerKey, text: req.question.text } : null,
      signal: req.signal ? { kind: req.signal.kind, speakerKey: req.signal.speakerKey, text: req.signal.text } : null,
      proactive: req.proactive
        ? {
            cardType: req.proactive.cardType,
            speakerKey: req.proactive.speakerKey,
            text: req.proactive.text,
            angle: req.proactive.angle,
          }
        : null,
    });
    // Scope live Google Search strictly to explicit direct questions / manual triggers
    // that actually need external specs/docs (avoiding 14 s Search drag on project memory questions).
    const verified =
      Boolean(ctx.config.verifiedMode) &&
      (req.reason === 'question_detected' || req.reason === 'manual') &&
      needsLiveDocsSearch(win.text, req.question?.text);
    const entry: InFlight = {
      id,
      req,
      controller: new AbortController(),
      clarifyController: null,
      verified,
      attempt,
      startedMs: Date.now(),
      timedOut: false,
      timer: null,
      lastActivityMs: Date.now(),
    };
    inFlight = entry;
    lastRequest = req;

    const recentCards = buildCompactRecentCards(store.get().cards, RECENT_CARDS_LIMIT);
    const body = {
      model: ctx.config.selectedModel,
      ...identityFields(ctx.config),
      verified: Boolean(ctx.config.verifiedMode),
      projectName: ctx.config.projectName,
      projectSlug: ctx.config.hotPackSlug || ctx.config.projectSlug,
      hotContextFile: ctx.config.hotContextFile,
      hotContext: ctx.config.hotContext ?? '',
      projectGoal: ctx.config.projectGoal,
      projectMemory: ctx.config.projectMemory,
      briefing: ctx.config.briefing ?? '',
      transcript: win.text,
      question: req.question?.text,
      trigger: req.reason,
      signalKind: req.signal?.kind,
      cardType: req.proactive?.cardType,
      score: req.proactive?.score,
      topicKey: req.proactive?.topicKey,
      triggerAngle: req.proactive?.angle,
      askedBy,
      recentCards,
      ledger: renderLedger(ctx.ledger),
      room: renderRoom(ctx.ledger),
      elapsedMin: ctx.startedAt ? Math.max(0, (req.at - ctx.startedAt) / 60_000) : undefined,
    };

    const initialCardType = inferCardType(req.reason, req.proactive?.cardType);
    store.set((s) => ({
      ...s,
      error: null,
      draft: {
        id,
        reason: req.reason,
        ...(initialCardType ? { cardType: initialCardType } : {}),
        ...(req.proactive?.score !== undefined ? { score: req.proactive.score } : {}),
        ...(req.proactive?.topicKey ? { topicKey: req.proactive.topicKey } : {}),
        signalKind: req.signal?.kind,
        startedAt: req.at,
        text: '',
        parsed: null,
        askedBy,
        question: who?.text,
        verified,
      },
    }));
    deps.onRequestStarted?.(req.reason);
    armWatchdog(entry);
    // Beat 1: when a question or manual "Answer now" triggers Verified Mode, run an ultra-fast safe bridge/clarifier in parallel.
    if (verified && (req.reason === 'question_detected' || req.reason === 'manual') && attempt === 0) {
      startQuickClarify(entry, {
        ...identityFields(ctx.config),
        question: req.question?.text,
        askedBy,
        transcript: win.text,
        projectGoal: ctx.config.projectGoal,
        projectMemory: ctx.config.projectMemory,
      });
    }
    void run(entry, body, win.tail, askedBy, queueWaitMs);
  }

  async function run(
    entry: InFlight,
    body: Record<string, unknown>,
    contextTail: string,
    askedBy?: string,
    queueWaitMs = 0,
  ) {
    const { id, req, controller } = entry;
    const current = () => inFlight?.id === id;
    const gate = createSentinelGate();
    let text = '';
    let firstVisibleAt: number | undefined;
    let model = String(body.model ?? '');
    let serverVerified = entry.verified;
    let headerRetrievalMs: number | undefined;
    let headerRetrievedChunks: string[] | undefined;
    let renderQueued = false;

    const flushDraft = () => {
      renderQueued = false;
      if (!current()) return;
      const parsed = parseCard(text);
      if (firstVisibleAt === undefined && (parsed.gist || (parsed.headerDone && parsed.script.trim()))) {
        firstVisibleAt = now();
        entry.clarifyController?.abort();
        entry.clarifyController = null;
      }
      store.set((s) => (s.draft?.id === id ? { ...s, draft: { ...s.draft, text, parsed, firstVisibleAt } } : s));
    };

    const buildCard = (final: boolean): ConsultantCard | null => {
      const parsed = parseCard(text, { final: true });
      if (!parsed.script.trim() && !parsed.gist) return null;
      if (firstVisibleAt === undefined) firstVisibleAt = now();
      const who = req.question ?? req.signal ?? req.proactive;
      const hasSources = Boolean(parsed.sources && parsed.sources.length > 0);
      const grounding =
        hasSources && (parsed.grounding === 'unknown' || parsed.grounding === 'general')
          ? 'docs'
          : parsed.grounding;
      const isVerified = serverVerified || hasSources || grounding === 'docs';
      const cardType = inferCardType(req.reason, parsed.cardType ?? req.proactive?.cardType);
      return {
        id,
        reason: req.reason,
        ...(cardType ? { cardType } : {}),
        ...(req.proactive?.score !== undefined ? { score: req.proactive.score } : {}),
        ...(req.proactive?.topicKey ? { topicKey: req.proactive.topicKey } : {}),
        ...(req.signal ? { signalKind: req.signal.kind } : {}),
        ...(parsed.mode ? { mode: parsed.mode } : {}),
        gist: parsed.gist ?? 'Suggestion',
        script: final ? parsed.script : `${parsed.script.trimEnd()} …`,
        replyingTo: parsed.replyingTo ?? (who && askedBy ? { speaker: askedBy, quote: who.text } : undefined),
        grounding,
        ...(hasSources ? { sources: parsed.sources } : {}),
        ...(isVerified ? { verified: true } : {}),
        createdAt: now(),
        latencyMs: Math.max(0, firstVisibleAt - req.at),
        ...(req.proactive?.stage1LatencyMs !== undefined ? { stage1LatencyMs: req.proactive.stage1LatencyMs } : {}),
        ...(parsed.meta?.ttftMs !== undefined ? { stage2TtftMs: parsed.meta.ttftMs } : {}),
        ...(parsed.meta?.cachedTokens !== undefined ? { cachedInputTokens: parsed.meta.cachedTokens } : {}),
        ...(parsed.meta?.inputTokens !== undefined ? { promptInputTokens: parsed.meta.inputTokens } : {}),
        ...(parsed.meta?.outputTokens !== undefined ? { outputTokens: parsed.meta.outputTokens } : {}),
        ...(queueWaitMs > 0 ? { queueWaitMs } : {}),
        ...(parsed.meta?.searchAttached !== undefined ? { searchAttached: parsed.meta.searchAttached } : {}),
        ...(parsed.meta?.searchUsed !== undefined ? { searchUsed: parsed.meta.searchUsed } : {}),
        ...(parsed.meta?.retrievalMs !== undefined || headerRetrievalMs !== undefined
          ? { retrievalMs: parsed.meta?.retrievalMs ?? headerRetrievalMs }
          : {}),
        ...(headerRetrievedChunks?.length ? { retrievedChunks: headerRetrievedChunks } : {}),
        ...(who?.text ? { triggerExcerpt: clampText(who.text, 280) } : {}),
        heardUnclearly: who ? who.confidence < policy.lowConfidence : undefined,
        contextTail,
        model,
      };
    };

    const noteStage2Suppression = () => {
      if (req.reason !== 'proactive' || !req.proactive) return;
      recordSuppressed({
        at: now(),
        speaker: askedBy ?? 'Speaker',
        triggerExcerpt: clampText(req.proactive.text, 240),
        score: req.proactive.score,
        candidateCardType: req.proactive.cardType,
        topicKey: req.proactive.topicKey,
        reason: 'stage2_no_action',
        ...(req.proactive.stage1LatencyMs !== undefined ? { stage1LatencyMs: req.proactive.stage1LatencyMs } : {}),
      });
    };

    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new AdviceHttpError(await readError(res));
      model = res.headers.get('X-Sidekick-Model') ?? model;
      if (res.headers.get('X-Sidekick-Verified') === '1') serverVerified = true;
      const brainMeta = parseBrainHeaders(res.headers);
      headerRetrievalMs = brainMeta.retrievalMs;
      headerRetrievedChunks = brainMeta.retrievedChunks;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!current()) return;
        entry.lastActivityMs = Date.now();
        if (Date.now() - entry.startedMs >= effectiveMaxDraftMs(entry)) {
          entry.timedOut = true;
          controller.abort();
          throw new DOMException('timeout', 'AbortError');
        }
        armWatchdog(entry);
        text += decoder.decode(value, { stream: true });
        const state = gate(text);
        if (state === 'silent') {
          controller.abort(); // stop paying for tokens we'll never show
          noteStage2Suppression();
          return finish(id, 'silent');
        }
        if (state === 'content' && !renderQueued) {
          renderQueued = true;
          render(flushDraft);
        }
      }
      text += decoder.decode();
      if (!current()) return;
      if (!text.trim() || isSentinel(text)) {
        noteStage2Suppression();
        return finish(id, 'silent');
      }
      const card = buildCard(true);
      return card ? finish(id, 'card', card) : finish(id, 'silent');
    } catch (err) {
      if (!current()) return; // preempted: the newer request owns the UI
      if (entry.timedOut) {
        // Stalled draft: keep a useful partial card, else silently retry once, else surface an error.
        if (gate(text) === 'content') {
          const partial = buildCard(false);
          if (partial && partial.gist !== 'Suggestion' && wordCount(partial.script) >= 10) return finish(id, 'card', partial);
        }
        if (entry.attempt < 1) {
          clearWatchdog(entry);
          entry.clarifyController?.abort();
          inFlight = null;
          return start(req, entry.attempt + 1);
        }
        return finish(id, 'error', undefined, TIMEOUT_ERROR);
      }
      if (isAbortError(err)) return finish(id, 'aborted');
      // Mid-stream drop: keep a useful partial card rather than an error.
      if (gate(text) === 'content') {
        const partial = buildCard(false);
        if (partial && partial.gist !== 'Suggestion' && wordCount(partial.script) >= 10) return finish(id, 'card', partial);
      }
      finish(id, 'error', undefined, err instanceof AdviceHttpError ? err.message : STREAM_LOST_ERROR);
    }
  }

  function recordSuppressed(item: SuppressedTrigger) {
    store.set((s) => ({
      ...s,
      suppressed: [...s.suppressed, item].slice(-MAX_SUPPRESSED_LOG),
    }));
  }

  /**
   * Automatic triggers only: "Answer now" is an explicit ask, and a proactive card
   * triggered by the user's own words expects them to keep talking.
   */
  function isStaleAfterOwnSpeech(req: TriggerRequest, speechStartedAt: number): boolean {
    if (req.reason === 'manual') return false;
    if (req.proactive?.speakerKey === 'you' || req.signal?.speakerKey === 'you') return false;
    return speechStartedAt >= req.at - OWN_SPEECH_GRACE_MS;
  }

  function noteAnswered(req: TriggerRequest) {
    const ctx = deps.getContext();
    const who = req.question ?? req.signal ?? req.proactive;
    recordSuppressed({
      at: now(),
      speaker: who ? displayName(who.speakerKey, ctx.names) : 'Speaker',
      triggerExcerpt: clampText(who?.text ?? '', 240),
      score: req.proactive?.score ?? 0,
      candidateCardType: inferCardType(req.reason, req.proactive?.cardType) ?? 'none',
      topicKey: req.proactive?.topicKey ?? '',
      reason: 'answered_already',
      ...(req.proactive?.stage1LatencyMs !== undefined ? { stage1LatencyMs: req.proactive.stage1LatencyMs } : {}),
    });
  }

  function setProactiveScan(patch: Partial<ProactiveScanStats> & { incrementProbed?: boolean }) {
    const { incrementProbed, ...rest } = patch;
    store.set((s) => ({
      ...s,
      proactive: {
        ...s.proactive,
        ...rest,
        probedCount: s.proactive.probedCount + (incrementProbed ? 1 : 0),
      },
    }));
  }

  return {
    request(req) {
      // "Answer now" while a draft is stuck/slow: cancel it and draft again (guard against double-press).
      if (req.reason === 'manual' && inFlight && inFlight.req.reason !== 'timer' && inFlight.req.reason !== 'proactive') {
        if (Date.now() - inFlight.startedMs < REDRAFT_GUARD_MS) return;
        abortEntry(inFlight);
        inFlight = null;
        start(req);
        return;
      }
      const decision = decideOnTrigger(req.reason, inFlight?.req.reason ?? null);
      if (decision === 'start') start(req);
      else if (decision === 'preempt') {
        abortEntry(inFlight);
        inFlight = null;
        start(req);
      } else if (decision === 'queue') setQueued(req);
      // 'skip': a timer/proactive while busy, or "Answer now" while a question drafts (UI shows Drafting…)
    },
    busy: () => inFlight !== null,
    inFlightReason: () => inFlight?.req.reason ?? null,
    retry() {
      if (inFlight || !lastRequest) return;
      const reason: TriggerReason =
        lastRequest.reason === 'timer' || lastRequest.reason === 'proactive' ? 'manual' : lastRequest.reason;
      start({ ...lastRequest, reason, at: now() });
    },
    dismissError() {
      store.set((s) => (s.error ? { ...s, error: null } : s));
    },
    setFeedback(cardId, feedback) {
      let updated: ConsultantCard | undefined;
      store.set((s) => ({
        ...s,
        cards: s.cards.map((c) => {
          if (c.id !== cardId) return c;
          updated = feedback ? { ...c, feedback } : { ...c, feedback: undefined };
          return updated;
        }),
      }));
      if (updated) deps.onCard?.(updated);
      return updated;
    },
    markUsedInSpeech(cardId, match) {
      let updated: ConsultantCard | undefined;
      store.set((s) => ({
        ...s,
        cards: s.cards.map((c) => {
          if (c.id !== cardId || c.usedInSpeech?.matched) return c;
          updated = { ...c, usedInSpeech: match };
          return updated;
        }),
      }));
      if (updated) deps.onCard?.(updated);
      return updated;
    },
    recordSuppressed,
    setProactiveScan,
    dropIfAnswered(speech) {
      if (!isSubstantiveOwnSpeech(speech.text)) return false;
      let dropped = false;
      const q = queued;
      if (q && isStaleAfterOwnSpeech(q, speech.startedAt)) {
        setQueued(null);
        noteAnswered(q);
        dropped = true;
      }
      const entry = inFlight;
      const visible = store.get().draft?.firstVisibleAt !== undefined;
      if (entry && !visible && isStaleAfterOwnSpeech(entry.req, speech.startedAt)) {
        abortEntry(entry);
        noteAnswered(entry.req);
        finish(entry.id, 'aborted');
        dropped = true;
      } else if (dropped) {
        notifyIdle();
      }
      return dropped;
    },
    redraft() {
      const base = inFlight?.req ?? lastRequest;
      if (!base) return;
      abortEntry(inFlight);
      inFlight = null;
      start({
        ...base,
        reason: base.reason === 'timer' || base.reason === 'proactive' ? 'manual' : base.reason,
        at: now(),
      });
    },
    abort() {
      abortEntry(inFlight);
      inFlight = null;
      queued = null;
      store.set((s) => ({ ...s, draft: null, queued: null }));
      notifyIdle();
    },
    idle() {
      if (!inFlight && !queued) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };
}
