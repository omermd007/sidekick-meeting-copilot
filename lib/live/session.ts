// Live session: the composition root (plain TS, no React).
//
//   const session = createLiveSession({ config, source: 'live' | 'rehearsal' });
//   await session.start(meetingStream);   // capture → socket → assembler → stores
//   session.pause(); session.resume();    // ⌥P
//   session.attachMeeting(stream);        // hot-swap the tab source
//   session.answerNow();                  // ⌘↵
//   await session.stop();                 // CloseStream drain + final ledger pass
//   session.stores;  // status, transcript, interim, names, advice, ledger, chat, config
//   session.levels;  // Float32Array(2) written by the audio path, read in rAF loops
//
// React only subscribes (useSyncExternalStore). Nothing on the hot path closes over
// render state, and the whole engine runs in Node tests with a fake source + fetch.
import type {
  CardType,
  ConsultantCard,
  LiveStatus,
  MeetingLedger,
  SessionConfig,
  SpeakerNames,
  TranscriptSegment,
} from '../../types.ts';
import type { InterimLine } from '../deepgram/assembler.ts';
import type { CallSample } from '../callNames/attribute.ts';
import { nameFor } from '../callNames/attribute.ts';
import { echoChanges } from '../echoDedupe.ts';
import { detectCardAdoption } from '../cardAdoption.ts';
import { firstNameOf, identityFields, selfNames } from '../identity.ts';
import { EMPTY_LEDGER, renderLedger, renderRoom } from '../ledger.ts';
import {
  buildCompactRecentCards,
  CARD_TYPES,
  normalizeTopicKey,
  RECENT_CARDS_LIMIT,
  type Stage1ScoreResult,
} from '../proactivePolicy.ts';
import type { SessionLogWriter } from '../sessionLog.ts';
import type { Store } from '../store.ts';
import { createStore } from '../store.ts';
import { buildTranscriptWindow, displayName, formatTranscript } from '../transcriptWindow.ts';
import { spellingHint } from '../vocab.ts';
import type { AdviceState } from './advisor.ts';
import { createAdvisor, EMPTY_ADVICE } from './advisor.ts';
import type { ChatState } from './chat.ts';
import { createChatEngine, EMPTY_CHAT } from './chat.ts';
import type { CoachState } from './coach.ts';
import { createCoachEngine, EMPTY_COACH } from './coach.ts';
import type { FactCheckState } from './factCheck.ts';
import { createFactCheckEngine, EMPTY_FACTCHECK } from './factCheck.ts';
import type { LedgerState } from './ledgerEngine.ts';
import { createLedgerEngine, EMPTY_LEDGER_STATE } from './ledgerEngine.ts';
import type { RehearsalScript } from './rehearsal.ts';
import { createRehearsalTranscription } from './rehearsal.ts';
import type { TranscriptionEvents, TranscriptionSource } from './transcription.ts';
import { createLiveTranscription } from './transcription.ts';
import { createTriggerEngine } from './triggerEngine.ts';

export interface TranscriptState {
  segments: TranscriptSegment[];
}

export interface InterimState {
  you: InterimLine | null;
  them: InterimLine | null;
}

export interface RestoredSession {
  startedAt: number;
  segments: TranscriptSegment[];
  cards: ConsultantCard[];
  ledger: MeetingLedger | null;
  names: SpeakerNames;
  scratchpadNotes?: string;
}

export interface LiveSessionOptions {
  config: SessionConfig;
  source: 'live' | 'rehearsal';
  deepgramKey?: string;
  mipOptOut?: boolean;
  rehearsal?: { script: RehearsalScript; speed?: number };
  restored?: RestoredSession;
  /** IndexedDB writer (null: don't persist, e.g. rehearsal). */
  log?: SessionLogWriter | null;
  fetch?: typeof fetch;
  now?: () => number;
  scheduleRender?: (fn: () => void) => void;
  /** Fallback heartbeat when no frames flow (ms; 0 disables). Default 1000. */
  heartbeatMs?: number;
  /** Enable Two-Stage Proactive Trigger Engine (Stage-1 scorer). Default true. */
  proactive?: boolean;
  /** Tests: replace the transcription source. */
  createSource?: (events: TranscriptionEvents, meeting: MediaStream | null, levels: Float32Array) => TranscriptionSource;
}

export interface SessionStores {
  status: Store<LiveStatus>;
  transcript: Store<TranscriptState>;
  interim: Store<InterimState>;
  names: Store<SpeakerNames>;
  advice: Store<AdviceState>;
  ledger: Store<LedgerState>;
  chat: Store<ChatState>;
  coach: Store<CoachState>;
  factCheck: Store<FactCheckState>;
  scratchpad: Store<string>;
  config: Store<SessionConfig>;
}

export interface NotesPayload {
  transcript: string;
  projectGoal: string;
  projectMemory: string;
  briefing: string;
  ledger: string;
  scratchpadNotes: string;
  spelling: string;
  userName?: string;
  userRole?: string;
}

export interface LiveSession {
  readonly id: string;
  readonly source: 'live' | 'rehearsal';
  readonly stores: SessionStores;
  readonly levels: Float32Array;
  readonly micOnly: boolean;
  /** Start (or resume) listening. Pass the meeting tab from the Start click. */
  start: (meeting?: MediaStream | null) => Promise<void>;
  pause: () => void;
  resume: () => void;
  togglePause: () => void;
  attachMeeting: (stream: MediaStream) => void;
  /** Deepgram never connected at Start (phase 'error'): try again; capture keeps running. */
  retryConnection: () => void;
  /** True when retryConnection() applies; false when Start itself failed (call start() again). */
  canRetryConnection: () => boolean;
  answerNow: () => void;
  /** Cancel a stuck/slow draft and draft a fresh card. */
  redraftAdvice: () => void;
  retryAdvice: () => void;
  dismissAdviceError: () => void;
  setFeedback: (cardId: string, feedback: 'up' | 'down' | undefined) => void;
  renameSpeaker: (key: string, name: string) => void;
  /** Auto-name a speaker from macOS Accessibility call-watch (never overrides a manual rename). */
  autoNameSpeaker: (key: string, name: string) => void;
  /** Update the Granola-style live scratchpad notes (merged into final minutes). */
  setScratchpad: (notes: string) => void;
  sendChat: (text: string) => Promise<void>;
  stopChat: () => void;
  clearChat: () => void;
  goDeeper: (cardId: string) => Promise<void>;
  /** Deliberate Coach: analyze transcript & re-verify claims on Gemini 4 Neon. */
  runCoach: (focus?: string) => Promise<void>;
  stopCoach: () => void;
  clearCoach: () => void;
  setModel: (modelId: string) => void;
  setVerifiedMode: (enabled: boolean) => void;
  setSafetyNet: (enabled: boolean) => void;
  dismissFactCheck: (id: string) => void;
  updateContext: (patch: Partial<Pick<SessionConfig, 'projectGoal' | 'projectMemory'>>) => void;
  /** "Everyone's up to speed": the room pass over-inferred newcomers; clamp now and for the rest of the meeting. */
  confirmRoomFramed: () => void;
  /** Mute flag kept for session state compatibility. */
  setCoachMuted: (muted: boolean) => void;
  /** Turn a Coach readout (or custom note) into a 90-word teleprompter Hero Card right now. */
  draftFromCoach: (text?: string) => void;
  /** Stop capture, drain Deepgram, final ledger pass. The session stays readable. */
  stop: () => Promise<void>;
  dispose: () => void;
  exportTranscript: () => string;
  notesPayload: () => NotesPayload;
  isRunning: () => boolean;
}

const RUNNING: ReadonlySet<LiveStatus['phase']> = new Set(['starting', 'live', 'reconnecting', 'paused']);
const ECHO_WINDOW = 20;
/** Typical delay between the user finishing a line and the final transcript arriving. */
const OWN_SPEECH_FINALIZE_MS = 300;

function defaultScheduleRender(fn: () => void) {
  // rAF batches draft updates while visible; hidden tabs don't run rAF, and the PiP
  // HUD must keep updating, so flush immediately there.
  if (typeof document !== 'undefined' && document.visibilityState === 'visible' && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(fn);
  } else {
    fn();
  }
}

export function createLiveSession(opts: LiveSessionOptions): LiveSession {
  const now = opts.now ?? Date.now;
  const scheduleRender = opts.scheduleRender ?? defaultScheduleRender;
  const log = opts.log ?? null;
  const restored = opts.restored;
  const levels = new Float32Array(2);

  const stores: SessionStores = {
    status: createStore<LiveStatus>({
      phase: 'idle',
      source: opts.source,
      reconnectAttempt: 0,
      meetingAudio: 'none',
      startedAt: restored?.startedAt ?? null,
      error: null,
    }),
    transcript: createStore<TranscriptState>({ segments: restored?.segments ?? [] }),
    interim: createStore<InterimState>({ you: null, them: null }),
    names: createStore<SpeakerNames>(restored?.names ?? {}),
    advice: createStore<AdviceState>({ ...EMPTY_ADVICE, cards: restored?.cards ?? [] }),
    ledger: createStore<LedgerState>(
      restored?.ledger ? { ...EMPTY_LEDGER_STATE, ledger: restored.ledger, updatedAt: now() } : EMPTY_LEDGER_STATE,
    ),
    chat: createStore<ChatState>(EMPTY_CHAT),
    coach: createStore<CoachState>(EMPTY_COACH),
    factCheck: createStore<FactCheckState>(EMPTY_FACTCHECK),
    scratchpad: createStore<string>(restored?.scratchpadNotes ?? ''),
    config: createStore<SessionConfig>(opts.config),
  };

  /** Speakers explicitly renamed by the user (auto-naming never overrides these). */
  const manualRenamed = new Set<string>(Object.keys(restored?.names ?? {}));
  /** Rolling 60 s window of macOS Accessibility speaker samples for auto-attribution. */
  const callSamples: CallSample[] = [];

  let source: TranscriptionSource | null = null;
  /** Source of truth for Pause (the pill shows it even while the socket reconnects). */
  let pausedFlag = false;
  let begun = Boolean(restored);
  let disposed = false;
  let lastBeat = 0;
  let beatTimer: ReturnType<typeof setInterval> | null = null;

  const phase = () => stores.status.get().phase;
  const paused = () => pausedFlag;
  // Automatic triggers are off while paused and outside the running phases: once End
  // begins, the Deepgram drain can still deliver a last question, and that must not
  // start a card nobody will see. (The line itself is still kept in the transcript.)
  const triggersOff = () => pausedFlag || !RUNNING.has(phase());
  const interimLines = (): InterimLine[] => {
    const i = stores.interim.get();
    return [i.them, i.you].filter((l): l is InterimLine => Boolean(l));
  };

  // ─── engines ────────────────────────────────────────────────────────────────

  const advisor = createAdvisor({
    store: stores.advice,
    fetch: opts.fetch,
    now,
    scheduleRender,
    getContext: () => ({
      config: stores.config.get(),
      segments: stores.transcript.get().segments,
      names: stores.names.get(),
      interim: interimLines(),
      ledger: stores.ledger.get().ledger,
      startedAt: stores.status.get().startedAt,
    }),
    onRequestStarted: () => triggers.requestStarted(),
    onCard: (card) => {
      triggers.recordCardShown(card);
      log?.putCard(card);
    },
  });

  const doFetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));

  function compactLedgerSnippet(l: MeetingLedger): string {
    const parts: string[] = [];
    if (l.currentTopic) parts.push(`Current topic: ${l.currentTopic}`);
    if (l.closedTopics.length) parts.push(`Closed topics: ${l.closedTopics.slice(-8).join('; ')}`);
    if (l.decisions.length) {
      parts.push(`Decisions: ${l.decisions.slice(-6).map((d) => d.text).join('; ')}`);
    }
    return parts.join('\n').slice(0, 1_200);
  }

  async function scoreProactiveUtterance(
    u: { speakerKey: string; text: string },
    signal: AbortSignal,
  ): Promise<Stage1ScoreResult | null> {
    const cfg = stores.config.get();
    const names = stores.names.get();
    const speaker = displayName(u.speakerKey, names);
    const win = buildTranscriptWindow({
      segments: stores.transcript.get().segments,
      names,
      maxWords: 280,
      focusWords: 120,
    });
    const startedAt = stores.status.get().startedAt;
    const elapsedMin = startedAt ? Math.max(0, (now() - startedAt) / 60_000) : undefined;
    const res = await doFetch('/api/advice/score', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...identityFields(cfg),
        projectGoal: cfg.projectGoal,
        recentTranscript: win.text,
        triggerUtterance: u.text,
        speaker,
        ledgerSnippet: compactLedgerSnippet(stores.ledger.get().ledger),
        recentCards: buildCompactRecentCards(stores.advice.get().cards, RECENT_CARDS_LIMIT),
        elapsedMin,
      }),
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      score?: unknown;
      card_type?: unknown;
      topic_key?: unknown;
      angle?: unknown;
      latency_ms?: unknown;
    } | null;
    if (!data || typeof data.score !== 'number') return null;
    const rawType = typeof data.card_type === 'string' ? data.card_type : 'none';
    const cardType: CardType | 'none' = (CARD_TYPES as readonly string[]).includes(rawType)
      ? (rawType as CardType)
      : 'none';
    return {
      score: data.score,
      cardType,
      topicKey: normalizeTopicKey(data.topic_key),
      angle: typeof data.angle === 'string' ? data.angle : '',
      ...(typeof data.latency_ms === 'number' && Number.isFinite(data.latency_ms)
        ? { latencyMs: Math.max(0, Math.round(data.latency_ms)) }
        : {}),
    };
  }

  const triggers = createTriggerEngine({
    now,
    micOnly: () => source?.micOnly ?? false,
    paused: triggersOff,
    busy: () => advisor.busy(),
    fire: (req) => advisor.request(req),
    userFirstName: () => firstNameOf(stores.config.get().userName),
    proactive: {
      enabled: () => opts.proactive !== false,
      score: (u, signal) => scoreProactiveUtterance(u, signal),
      recentCards: () => buildCompactRecentCards(stores.advice.get().cards, RECENT_CARDS_LIMIT),
      speakerName: (key) => displayName(key, stores.names.get()),
      onSuppressed: (item) => advisor.recordSuppressed(item),
      onProbeState: (patch) => advisor.setProactiveScan(patch),
    },
  });

  const ledgerEngine = createLedgerEngine({
    store: stores.ledger,
    fetch: opts.fetch,
    now,
    segments: () => stores.transcript.get().segments,
    names: () => stores.names.get(),
    projectGoal: () => stores.config.get().projectGoal,
    projectMemory: () => stores.config.get().projectMemory,
    identity: () => identityFields(stores.config.get()),
    onLedger: (ledger) => {
      log?.putLedger(ledger);
    },
  });
  if (restored) ledgerEngine.markAllSent();

  const liveContext = () => {
    const cfg = stores.config.get();
    const names = stores.names.get();
    const live = interimLines()
      .map((l) => `[Live, still speaking] ${names[l.speakerKey] ?? l.speakerKey}: ${l.text}`)
      .join('\n');
    return {
      model: cfg.selectedModel,
      verified: cfg.verifiedMode !== false,
      ...identityFields(cfg),
      projectName: cfg.projectName,
      projectSlug: cfg.hotPackSlug || cfg.projectSlug,
      hotContextFile: cfg.hotContextFile,
      hotContext: cfg.hotContext ?? '',
      projectGoal: cfg.projectGoal,
      projectMemory: cfg.projectMemory,
      briefing: cfg.briefing ?? '',
      ledger: renderLedger(stores.ledger.get().ledger),
      room: renderRoom(stores.ledger.get().ledger),
      transcript: [formatTranscript(stores.transcript.get().segments, names), live].filter(Boolean).join('\n\n'),
    };
  };

  const chat = createChatEngine({
    store: stores.chat,
    fetch: opts.fetch,
    now,
    scheduleRender,
    getContext: liveContext,
  });

  const coach = createCoachEngine({
    store: stores.coach,
    fetch: opts.fetch,
    now,
    scheduleRender,
    getContext: liveContext,
  });

  const factCheck = createFactCheckEngine({
    store: stores.factCheck,
    fetch: opts.fetch,
    now,
    getContext: () => {
      const cfg = stores.config.get();
      const names = stores.names.get();
      return {
        enabled: Boolean(cfg.safetyNet) && !triggersOff(),
        ...identityFields(cfg),
        projectGoal: cfg.projectGoal,
        projectMemory: cfg.projectMemory,
        briefing: cfg.briefing ?? '',
        transcript: formatTranscript(stores.transcript.get().segments, names),
        recentCards: stores.advice.get().cards.slice(-4),
      };
    },
  });

  // ─── transcription events ───────────────────────────────────────────────────

  function beat() {
    const t = now();
    if (t - lastBeat < 1000) return;
    lastBeat = t;
    triggers.tick();
    ledgerEngine.tick();
  }

  function addSegment(segment: TranscriptSegment) {
    const list = stores.transcript.get().segments;
    let i = list.length;
    while (i > 0 && list[i - 1].startMs > segment.startMs) i--; // usually an append
    let next = i === list.length ? [...list, segment] : [...list.slice(0, i), segment, ...list.slice(i)];

    // Them lines can land after the matching You line → re-check the recent window.
    const from = Math.max(0, next.length - ECHO_WINDOW);
    const changes = echoChanges(next.slice(from));
    let stored: TranscriptSegment = segment;
    if (changes.length) {
      const flip = new Map(changes.map((c) => [c.id, c.echo]));
      next = next.map((s, idx) => {
        if (idx < from || !flip.has(s.id)) return s;
        const updated = { ...s, echo: flip.get(s.id) };
        if (s.id === segment.id) stored = updated;
        else log?.putSegment(updated);
        return updated;
      });
    }
    stores.transcript.set({ segments: next });
    log?.putSegment(stored);
    // Auto-attribute real speaker names from macOS Accessibility call-watch when unambiguous.
    if (stored.channel === 'them' && !stored.echo && callSamples.length > 0 && !manualRenamed.has(stored.speakerKey)) {
      const detected = nameFor(
        { startMs: stored.startMs, endMs: stored.endMs },
        callSamples,
        { myNames: selfNames({ name: stores.config.get().userName }) },
      );
      if (detected) session.autoNameSpeaker(stored.speakerKey, detected);
    }
    triggers.onSegment(stored);
    ledgerEngine.onSegment(stored);
  }

  const events: TranscriptionEvents = {
    onSegment: addSegment,
    onInterim: (channel, line) => {
      stores.interim.set((s) => (s[channel] === line ? s : { ...s, [channel]: line }));
    },
    onUtterance: (u) => {
      // The user already answered out loud → drop an automatic card that hasn't shown yet.
      // Estimate when their line began on the wall clock from its audio duration.
      if (u.channel === 'you' && !source?.micOnly) {
        const durationMs = Math.max(0, u.endMs - u.startMs);
        advisor.dropIfAnswered({ text: u.text, startedAt: now() - durationMs - OWN_SPEECH_FINALIZE_MS });
      }
      triggers.onUtterance(u);
      factCheck.onUtterance(u);
      if (u.channel === 'you' && !source?.micOnly) {
        const hit = detectCardAdoption(u, stores.advice.get().cards, { micOnly: source?.micOnly });
        if (hit) advisor.markUsedInSpeech(hit.cardId, hit.match);
      }
    },
    onStatus: (patch) => {
      stores.status.set((s) => {
        // After stop() begins, late source events must not resurrect the session.
        if ((s.phase === 'stopping' || s.phase === 'stopped') && patch.phase) {
          const { phase: _ignored, ...rest } = patch;
          void _ignored;
          return { ...s, ...rest };
        }
        return { ...s, ...patch };
      });
    },
    onHeartbeat: beat,
    onCallSample: (sample) => {
      callSamples.push(sample);
      const cutoff = sample.ms - 60_000;
      while (callSamples.length > 120 || (callSamples.length > 0 && callSamples[0]!.ms < cutoff)) {
        callSamples.shift();
      }
    },
  };

  function makeSource(meeting: MediaStream | null): TranscriptionSource {
    if (opts.createSource) return opts.createSource(events, meeting, levels);
    if (opts.source === 'rehearsal') {
      if (!opts.rehearsal) throw new Error('Rehearsal script missing.');
      meeting?.getTracks().forEach((t) => t.stop());
      return createRehearsalTranscription(opts.rehearsal.script, events, { speed: opts.rehearsal.speed, levels });
    }
    return createLiveTranscription(
      {
        apiKey: opts.deepgramKey ?? '',
        keyterms: stores.config.get().keyterms,
        mipOptOut: opts.mipOptOut,
        meeting,
        levels,
        audioMode: stores.config.get().audioMode,
      },
      events,
    );
  }

  function stopHeartbeat() {
    if (beatTimer) clearInterval(beatTimer);
    beatTimer = null;
  }

  // ─── public API ─────────────────────────────────────────────────────────────

  const session: LiveSession = {
    id: opts.config.sessionId,
    source: opts.source,
    stores,
    levels,
    get micOnly() {
      return source?.micOnly ?? false;
    },

    async start(meeting = null) {
      if (disposed || source || RUNNING.has(phase()) || phase() === 'stopping') {
        meeting?.getTracks().forEach((t) => t.stop());
        return;
      }
      const startedAt = stores.status.get().startedAt ?? now();
      stores.status.set((s) => ({ ...s, phase: 'starting', startedAt, error: null, reconnectAttempt: 0 }));
      if (!begun) {
        begun = true;
        log?.begin({
          id: opts.config.sessionId,
          config: stores.config.get(),
          names: stores.names.get(),
          scratchpadNotes: stores.scratchpad.get(),
          startedAt,
          updatedAt: now(),
          status: 'live',
        });
      } else {
        log?.update({ status: 'live', endedAt: undefined });
      }
      triggers.reset();
      pausedFlag = false;
      let src: TranscriptionSource;
      try {
        src = makeSource(meeting);
        source = src;
        await src.start();
      } catch (err) {
        source = null;
        meeting?.getTracks().forEach((t) => t.stop());
        const message = err instanceof Error && err.message ? err.message : 'Could not start listening.';
        stores.status.set((s) => ({ ...s, phase: 'error', error: message }));
        return;
      }
      if (disposed) {
        void src.stop();
        return;
      }
      const hb = opts.heartbeatMs ?? 1000;
      if (hb > 0) beatTimer = setInterval(beat, hb);
    },

    pause() {
      if (!source || !RUNNING.has(phase()) || pausedFlag) return;
      pausedFlag = true;
      source.setPaused(true); // the source reports phase 'paused'
    },
    resume() {
      if (!source || !pausedFlag) return;
      pausedFlag = false;
      source.setPaused(false); // the source reports live / reconnecting
    },
    togglePause() {
      if (paused()) session.resume();
      else session.pause();
    },
    attachMeeting(stream) {
      if (!source) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      source.attachMeeting(stream);
    },
    retryConnection() {
      if (!source || phase() !== 'error') return;
      stores.status.set((s) => ({ ...s, error: null }));
      source.retry(); // the source reports starting → live
    },
    canRetryConnection: () => Boolean(source) && phase() === 'error',

    answerNow: () => triggers.manual(),
    redraftAdvice: () => advisor.redraft(),
    retryAdvice: () => advisor.retry(),
    dismissAdviceError: () => advisor.dismissError(),
    setFeedback: (cardId, feedback) => {
      const updated = advisor.setFeedback(cardId, feedback);
      if (updated) triggers.recordCardFeedback(updated);
    },

    renameSpeaker(key, name) {
      const trimmed = name.replace(/\s+/g, ' ').trim().slice(0, 40);
      if (trimmed) manualRenamed.add(key);
      else manualRenamed.delete(key);
      stores.names.set((prev) => {
        const next = { ...prev };
        if (trimmed) next[key] = trimmed;
        else delete next[key];
        return next;
      });
      log?.update({ names: stores.names.get() });
    },

    autoNameSpeaker(key, name) {
      if (!key || key === 'you' || manualRenamed.has(key)) return;
      const trimmed = name.replace(/\s+/g, ' ').trim().slice(0, 40);
      if (!trimmed) return;
      const prev = stores.names.get();
      if (prev[key] === trimmed) return;
      stores.names.set({ ...prev, [key]: trimmed });
      log?.update({ names: stores.names.get() });
    },

    setScratchpad(notes) {
      const capped = notes.slice(0, 40_000);
      stores.scratchpad.set(capped);
      log?.update({ scratchpadNotes: capped });
    },

    sendChat: (text) => chat.send(text),
    stopChat: () => chat.stop(),
    clearChat: () => chat.clear(),
    runCoach: (focus) => coach.analyze(focus),
    stopCoach: () => coach.stop(),
    clearCoach: () => coach.clear(),
    async goDeeper(cardId) {
      const card = stores.advice.get().cards.find((c) => c.id === cardId);
      if (!card) return;
      await chat.send(
        `Go deeper on this card: "${card.gist}"\n\n${card.script}\n\nKeep the top super brief so I can glance at it mid-call (only 2 ultra-short bullets, ~10-15 words each: **Context:** who said/asked what, and **Watch:** the catch or what to correct). Then add a \`---\` line and write a deep, natural, first-person teleprompter script (~150-250 words, 2-3 breathable paragraphs, zero em dashes, no blockquotes) that goes a layer deeper than the card with exact mechanics, benchmarks, and trade-offs, and ends by asking 2 sharp, valuable follow-up questions.`,
      );
    },

    setModel(modelId) {
      stores.config.set((c) => (c.selectedModel === modelId ? c : { ...c, selectedModel: modelId }));
      log?.update({ config: stores.config.get() });
    },
    setVerifiedMode(enabled) {
      stores.config.set((c) => (Boolean(c.verifiedMode) === enabled ? c : { ...c, verifiedMode: enabled }));
      log?.update({ config: stores.config.get() });
    },
    setSafetyNet(enabled) {
      stores.config.set((c) => (Boolean(c.safetyNet) === enabled ? c : { ...c, safetyNet: enabled }));
      log?.update({ config: stores.config.get() });
    },
    dismissFactCheck: (id) => factCheck.dismiss(id),
    updateContext(patch) {
      stores.config.set((c) => ({ ...c, ...patch }));
      log?.update({ config: stores.config.get() });
    },
    confirmRoomFramed: () => ledgerEngine.confirmRoomFramed(),
    setCoachMuted: (muted) => ledgerEngine.setCoachMuted(muted),
    draftFromCoach(text) {
      const latest =
        text?.trim() ||
        stores.coach
          .get()
          .analyses.find((a) => !a.error && a.content.trim())
          ?.content.trim() ||
        stores.ledger.get().ledger.coach?.note;
      if (latest) triggers.coachNow(latest.slice(0, 800));
    },

    async stop() {
      if (!source) {
        if (phase() !== 'idle') stores.status.set((s) => ({ ...s, phase: 'stopped', reconnectAttempt: 0 }));
        return;
      }
      const src = source;
      source = null;
      stopHeartbeat();
      stores.status.set((s) => ({ ...s, phase: 'stopping' }));
      triggers.abort();
      advisor.abort();
      factCheck.abort();
      await src.stop();
      stores.interim.set({ you: null, them: null });
      await ledgerEngine.finalPass();
      stores.status.set((s) => ({ ...s, phase: 'stopped', reconnectAttempt: 0 }));
      log?.update({ status: 'ended', endedAt: now() });
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      stopHeartbeat();
      triggers.abort();
      advisor.abort();
      chat.stop();
      coach.stop();
      factCheck.abort();
      ledgerEngine.abort();
      const src = source;
      source = null;
      if (src) void src.stop();
    },

    exportTranscript() {
      const cfg = stores.config.get();
      const body = formatTranscript(stores.transcript.get().segments, stores.names.get());
      return `# ${cfg.projectName || 'Meeting'} (transcript)\n\n${body}\n`;
    },

    notesPayload() {
      const cfg = stores.config.get();
      return {
        transcript: formatTranscript(stores.transcript.get().segments, stores.names.get()),
        projectGoal: cfg.projectGoal,
        projectMemory: cfg.projectMemory,
        briefing: cfg.briefing ?? '',
        ledger: renderLedger(stores.ledger.get().ledger ?? EMPTY_LEDGER),
        scratchpadNotes: stores.scratchpad.get(),
        spelling: spellingHint(cfg.attendees, cfg.keyterms),
        ...identityFields(cfg),
      };
    },

    isRunning: () => RUNNING.has(phase()),
  };

  return session;
}
