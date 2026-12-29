// ─── Shared types for Sidekick v4 ─────────────────────────────────────────────
// Pure type + constant module: imported by the browser bundle, API routes and
// `node --test` (type stripping), so keep it to erasable TypeScript only.

// ─── Chat ─────────────────────────────────────────────────────────────────────

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  /** Assistant message still streaming. */
  pending?: boolean;
  /** Assistant message failed; `content` holds a user-facing error. */
  error?: boolean;
}

/** One deliberate Coach run (transcript readout + live claim/quota fact-check on Gemini 4 Neon). */
export interface CoachAnalysis {
  id: string;
  content: string;
  createdAt: number;
  /** Optional focus prompt the user passed when invoking Coach. */
  focus?: string;
  pending?: boolean;
  error?: boolean;
  model?: string;
  /** Tier-2 local SQLite FTS5 cold retrieval latency (ms) and matched chunk titles. */
  retrievalMs?: number;
  retrievedChunks?: string[];
}

// ─── Triggers & cards ─────────────────────────────────────────────────────────

export type TriggerReason = 'timer' | 'question_detected' | 'room_signal' | 'proactive' | 'manual';

/** Semantic card category for badge styling, routing, and closed-loop telemetry. */
export type CardType = 'direct_question' | 'value_pitch' | 'decision_drift' | 'architecture_risk';

export type SuppressionReason =
  | 'below_threshold'
  | 'topic_cooldown'
  | 'duplicate_card'
  | 'global_pacing'
  | 'stage2_no_action'
  /** The user started answering on their own mic before the card's first words appeared. */
  | 'answered_already';

/** Compact record of a Stage-1 or Stage-2 suppression (kept in memory; exported in Phase 2). */
export interface SuppressedTrigger {
  at: number;
  speaker: string;
  triggerExcerpt: string;
  score: number;
  candidateCardType: CardType | 'none';
  topicKey: string;
  reason: SuppressionReason;
  stage1LatencyMs?: number;
}

/**
 * Audience cues that are not questions but still call for a line from the user:
 * someone new, someone asking for context, someone lost, someone asking who's
 * who — or the user announcing a brief. Detected in lib/audienceSignals.ts.
 */
export type RoomSignalKind = 'newcomer' | 'context_request' | 'lost' | 'roster_request' | 'self_framing' | 'coach_nudge';

export type CardMode = 'verified_answer' | 'ask_first' | 'defer' | 'answer';

export type Grounding = 'docs' | 'memory' | 'general' | 'unverified' | 'unknown';

export interface UsedInSpeechMatch {
  matched: true;
  matchedAt: number;
  delaySec: number;
  overlapScore: number;
  matchedExcerpt: string;
}

/** Structured per-card telemetry persisted additively into completed/ ledger.json. */
export interface CardTelemetryRecord {
  id: string;
  card_type: CardType | 'room_signal' | 'manual' | 'timer';
  trigger_reason: TriggerReason;
  score: number | null;
  topic_key: string | null;
  latency_ms: number | null;
  stage1_latency_ms: number | null;
  stage2_ttft_ms: number | null;
  cached_input_tokens: number | null;
  prompt_input_tokens?: number | null;
  output_tokens?: number | null;
  queue_wait_ms?: number | null;
  search_attached?: boolean;
  search_used?: boolean;
  retrieval_ms?: number | null;
  retrieved_chunks?: string[];
  model: string | null;
  verified: boolean;
  grounding: Grounding;
  trigger_speaker: string | null;
  trigger_excerpt: string | null;
  card_gist: string;
  card_text: string;
  created_at_ms: number;
  meeting_offset_sec: number | null;
  user_feedback: 'useful' | 'noise' | null;
  used_in_speech: {
    matched: true;
    delay_sec: number;
    overlap_score: number;
    matched_excerpt: string;
  } | null;
}

/** Structured suppressed trigger record persisted additively into completed/ ledger.json. */
export interface SuppressedTriggerRecord {
  at_ms: number;
  meeting_offset_sec: number | null;
  speaker: string;
  trigger_excerpt: string;
  score: number;
  candidate_card_type: CardType | 'none';
  topic_key: string;
  suppression_reason: SuppressionReason;
  stage1_latency_ms: number | null;
}

export interface BrainCoachLookupRecord {
  at_ms: number;
  meeting_offset_sec: number | null;
  focus: string | null;
  retrieval_ms: number | null;
  retrieved_chunks: string[];
}

export interface CallCoachRecord {
  at_ms: number;
  meeting_offset_sec: number | null;
  focus: string | null;
  model: string | null;
  retrieval_ms: number | null;
  retrieved_chunks: string[];
  response_excerpt: string;
}

export interface CallFactCheckRecord {
  at_ms: number;
  meeting_offset_sec: number | null;
  claim: string;
  correction: string;
  say: string;
}

export interface CallTelemetrySnapshot {
  selected_model: string | null;
  verified_mode: boolean;
  safety_net: boolean;
  hot_pack_slug: string | null;
  prompt_chars: {
    goal: number;
    memory: number;
    hot_context: number;
    briefing: number;
  };
  duration_min: number | null;
  coach_runs: CallCoachRecord[];
  fact_check_alerts: CallFactCheckRecord[];
  chat_turn_count: number;
}

export interface BrainTelemetry {
  hot_pack_slug: string | null;
  brain_built_at: string | null;
  brain_synced_at: string | null;
  total_lookups: number;
  p50_retrieval_ms: number | null;
  p95_retrieval_ms: number | null;
  coach_lookups: BrainCoachLookupRecord[];
}

export interface BrainStatus {
  available: boolean;
  sqliteReady: boolean;
  builtAt?: string;
  /** When the local ~/.sidekick-brain/ files were last updated (manifest mtime or built_at). */
  syncedAt?: string;
  chunkCount: number;
  sqliteBytes: number;
  hotPacks: string[];
}

export interface CardTelemetrySummary {
  totalCards: number;
  byType: Record<string, number>;
  usefulCount: number;
  noiseCount: number;
  unratedCount: number;
  usedInSpeechCount: number;
  medianLatencyMs: number | null;
  p95LatencyMs: number | null;
  suppressedCount: number;
  stage2NoActionCount: number;
}

/** A "Consultant Card": one AI suggestion produced from a transcript window. */
export interface ConsultantCard {
  id: string;
  reason: TriggerReason;
  /** Semantic card category (Direct Question, Value Pitch / Shine, Goal Drift, Arch Risk). */
  cardType?: CardType;
  /** Stage-1 classifier score (1–5; proactive cards require >= 4). */
  score?: number;
  /** Normalized 2–4 word topic slug for 60–90 s per-topic cooldowns. */
  topicKey?: string;
  /** room_signal cards: which cue fired. */
  signalKind?: RoomSignalKind;
  /** Verified-mode response posture: answer, ask clarifying question first, or park/defer. */
  mode?: CardMode;
  /** ≤ 12 words; renders first while the script streams. */
  gist: string;
  /** Teleprompter text; `**bold**` marks spoken anchors. */
  script: string;
  replyingTo?: { speaker: string; quote: string };
  grounding: Grounding;
  /** Human-readable grounded doc labels (https-validated server-side) when verified via Google Search. */
  sources?: string[];
  /** True when produced through Verified Mode (Google Search grounding + verification gate). */
  verified?: boolean;
  createdAt: number;
  /** Trigger → first visible token. */
  latencyMs?: number;
  /** Stage-1 scorer latency (ms) for proactive cards. */
  stage1LatencyMs?: number;
  /** Server-side Stage-2 time to first token (ms). */
  stage2TtftMs?: number;
  /** Implicitly cached input tokens reported by Gemini API. */
  cachedInputTokens?: number;
  /** Total prompt input tokens and output tokens reported by Gemini API. */
  promptInputTokens?: number;
  outputTokens?: number;
  /** Milliseconds this request waited in the advisor queue before starting. */
  queueWaitMs?: number;
  /** Whether live Google Search grounding was attached / actually used on this card. */
  searchAttached?: boolean;
  searchUsed?: boolean;
  /** Tier-2 local SQLite FTS5 cold retrieval latency (ms) and matched chunk titles. */
  retrievalMs?: number;
  retrievedChunks?: string[];
  /** Triggering utterance had low STT confidence (< 0.75). */
  heardUnclearly?: boolean;
  /** Stored locally for future evals. */
  feedback?: 'up' | 'down';
  /** Passive detection when the user adopts this card's language on the mic channel. */
  usedInSpeech?: UsedInSpeechMatch;
  /** Excerpt of the utterance that triggered this card (for telemetry/evals). */
  triggerExcerpt?: string;
  /** Last lines of the transcript window (fallback for "replying to"). */
  contextTail?: string;
  model?: string;
}

/** Background post-turn correction surfaced when the user states an inaccurate claim off-script. */
export interface FactCheckAlert {
  id: string;
  claim: string;
  correction: string;
  say: string;
  sources?: string[];
  createdAt: number;
  dismissed?: boolean;
}

// ─── Transcript ───────────────────────────────────────────────────────────────

/** ch0 = your microphone, ch1 = the shared meeting tab. */
export type Channel = 'you' | 'them';

export interface TranscriptSegment {
  id: string;
  channel: Channel;
  /** 'you' | 'them:N' | 'room:N' (mic-only fallback). Display name via the rename map. */
  speakerKey: string;
  text: string;
  /** Wall clock (epoch ms) from Deepgram word timings, not arrival time. */
  startMs: number;
  endMs: number;
  /** Mean word confidence, 0–1. */
  confidence: number;
  /** Mic re-hearing the meeting through speakers → hidden from UI and prompts. */
  echo?: boolean;
}

/** One finished turn (speech_final / UtteranceEnd) for one speaker run. */
export interface Utterance {
  channel: Channel;
  speakerKey: string;
  text: string;
  startMs: number;
  endMs: number;
  confidence: number;
}

/** speakerKey → display name. */
export type SpeakerNames = Record<string, string>;

// ─── Meeting ledger ───────────────────────────────────────────────────────────

/** One person on the call, as the ledger understands them. */
export interface RoomParticipant {
  /** Speaker label exactly as in the transcript ("Speaker 1", "You"). */
  label: string;
  /** Name if they introduced themselves or were addressed by it. */
  name?: string;
  role?: string;
  org?: string;
  /** new = joined this effort today; returning = back after time away; core = regular. */
  status: 'core' | 'returning' | 'new';
  /** What they said they need ("documentation", "who to go to"). */
  needs?: string;
}

/** Who is in the room and what they need — the audience model behind every card. */
export interface RoomState {
  participants: RoomParticipant[];
  /** Someone new is present and nobody has framed the project for them yet. */
  newcomersUnframed: boolean;
  /** Requests addressed to the user that have not been answered ("give some context"). */
  pendingAsks: { text: string; by: string }[];
  /** ≤ 25 words on how the meeting is going ("mostly new audience; You in status mode"). */
  dynamics: string;
}

/** A quiet word to the user about their own last turns, produced by the ledger pass. */
export interface CoachNote {
  note: string;
  severity: 'info' | 'nudge';
}

export interface MeetingLedger {
  /**
   * Rolling narrative of the meeting so far (reasoning, concerns, numbers),
   * rewritten each ledger pass. Carries context that has scrolled out of the
   * transcript windows. Optional so pre-summary logs still restore.
   */
  summary?: string;
  currentTopic: string;
  /** Cards must not revisit these. */
  closedTopics: string[];
  decisions: { text: string; by?: string }[];
  actionItems: { owner: string; task: string; due?: string }[];
  openQuestions: { text: string; askedBy?: string }[];
  /** Room Sense (optional: older logs lack it). */
  room?: RoomState;
  coach?: CoachNote;
}

// ─── Live status ──────────────────────────────────────────────────────────────

export type LivePhase =
  | 'idle'
  | 'starting'
  | 'live'
  | 'reconnecting'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'error';

/** State of the shared meeting-tab audio (channel 1). */
export type MeetingAudioState = 'none' | 'active' | 'lost' | 'silent';

export interface LiveStatus {
  phase: LivePhase;
  source: 'live' | 'rehearsal';
  reconnectAttempt: number;
  meetingAudio: MeetingAudioState;
  /** Epoch ms when capture started (elapsed timer), null before start. */
  startedAt: number | null;
  /** User-facing error text for phase 'error' (or a transient warning). */
  error: string | null;
}

// ─── Models ───────────────────────────────────────────────────────────────────

export interface AIModelOption {
  id: string;
  name: string;
  provider: 'Anthropic' | 'Google' | 'OpenAI' | 'DeepSeek';
  billing: 'gemini' | 'openrouter';
  description: string;
  tag?: string;
  /** OpenRouter `reasoning.effort`; omitted when undefined. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Gemini 3/4 & reasoning models: omit temperature when true. */
  omitTemperature?: boolean;
  temperature?: number;
}

export const AVAILABLE_MODELS: AIModelOption[] = [
  // ─── Google (direct via GEMINI_API_KEY) ───────────────────────────────────
  {
    id: 'google/gemini-4-helium',
    name: 'Gemini 4 Helium',
    provider: 'Google',
    billing: 'gemini',
    description: 'Fastest Gemini 4 (~0.7 s TTFT at MINIMAL thinking), natural spoken voice & Search grounding',
    tag: 'Recommended',
    reasoningEffort: 'low',
    omitTemperature: true,
  },
  {
    id: 'google/gemini-3.5-flash-lite',
    name: 'Gemini 3.5 Flash-Lite',
    provider: 'Google',
    billing: 'gemini',
    description: 'Fastest lightweight model (~0.7 s TTFT) & ledger via Gemini API',
    tag: 'Ultra-Fast',
    reasoningEffort: 'low',
    omitTemperature: true,
  },
  {
    id: 'google/gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    provider: 'Google',
    billing: 'gemini',
    description: 'Consistent live card quality & speed (~1.2 s TTFT)',
    tag: 'Balanced',
    reasoningEffort: 'low',
    omitTemperature: true,
  },
  {
    id: 'google/gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    provider: 'Google',
    billing: 'gemini',
    description: 'Fast Gemini 4 powering Proactive Shine cards & Verified Mode (5x fewer fabrications)',
    tag: 'Proactive + Verified',
    reasoningEffort: 'low',
    omitTemperature: true,
  },
  {
    id: 'google/gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    provider: 'Google',
    billing: 'gemini',
    description: 'Deepest Gemini 4 reasoning (~2.1 s TTFT)',
    tag: 'Frontier',
    reasoningEffort: 'low',
    omitTemperature: true,
  },
  {
    id: 'google/gemini-4-neon',
    name: 'Gemini 4 Neon',
    provider: 'Google',
    billing: 'gemini',
    description: 'Heavy Gemini 4 reasoning & live claim verification (powers Coach)',
    tag: 'Coach',
    reasoningEffort: 'low',
    omitTemperature: true,
  },

  // ─── Anthropic (OpenRouter) ────────────────────────────────────────────────
  {
    id: 'anthropic/claude-sonnet-5.5',
    name: 'Claude 5.5 Sonnet',
    provider: 'Anthropic',
    billing: 'openrouter',
    description: 'State-of-the-art teleprompter phrasing and executive spoken dialogue',
    tag: 'Best Spoken',
    temperature: 0.4,
  },
  {
    id: 'anthropic/claude-haiku-5.5',
    name: 'Claude 5.5 Haiku',
    provider: 'Anthropic',
    billing: 'openrouter',
    description: 'Ultra-low latency spoken responses at low cost',
    tag: 'Best Value',
    temperature: 0.4,
  },

  // ─── OpenAI (OpenRouter) ───────────────────────────────────────────────────
  {
    id: 'openai/gpt-4.1-mini',
    name: 'GPT-4.1 Mini',
    provider: 'OpenAI',
    billing: 'openrouter',
    description: 'Fastest time-to-first-token on OpenRouter with strong instruction following',
    tag: 'Fastest TTFT',
    temperature: 0.4,
  },

  // ─── DeepSeek (OpenRouter) ─────────────────────────────────────────────────
  {
    id: 'deepseek/deepseek-v3.2',
    name: 'DeepSeek V3.2',
    provider: 'DeepSeek',
    billing: 'openrouter',
    description: 'High-capability open architecture reasoning at rock-bottom cost',
    tag: 'Lowest Cost',
    temperature: 0.4,
  },
];

export const DEFAULT_MODEL_ID = 'google/gemini-4-helium';

/** Unknown ids fall back to the default (doubles as the server-side model allowlist). */
export function resolveModel(id: unknown): AIModelOption {
  return (
    AVAILABLE_MODELS.find((m) => m.id === id) ??
    (AVAILABLE_MODELS.find((m) => m.id === DEFAULT_MODEL_ID) as AIModelOption)
  );
}

// ─── Profiles, meetings hub & session ─────────────────────────────────────────

export interface MeetingAttendee {
  name: string;
  email?: string;
  role?: string;
  org?: string;
  responseStatus?: string;
  organizer?: boolean;
  isGoogle?: boolean;
}

export type MeetingSource = 'manual';
export type MeetingStatus = 'scheduled' | 'ready' | 'live' | 'completed';

/** An upcoming or active meeting brief (added manually in the Meetings Hub or dropped into inbox/). */
export interface MeetingBrief {
  schemaVersion?: number;
  id: string;
  iCalUID?: string;
  recurringEventId?: string;
  /** Calendar day YYYY-MM-DD in the local timezone (or SIDEKICK_TZ). */
  dayKey: string;
  /** Alias of dayKey written in inbox/YYYY-MM-DD/<meetingId>.json. */
  date?: string;
  title: string;
  /** ISO 8601 timestamps when scheduled. */
  startTime?: string;
  endTime?: string;
  /** Optional validated https:// call link (Google Meet / Zoom / Teams / Webex). */
  meetingUrl?: string;
  /** Matched project profile name / slug (e.g. "acme-ai", "globex-data"). */
  projectName?: string;
  /** Optional Tier-1 hot context filename in ~/.sidekick-brain/hot/ (e.g. "acme-ai.md" or "hot/acme-ai.md"). */
  hotContextFile?: string;
  /** The Meeting Focus prompt: goal / agenda for the call (<= 3,500 chars recommended). */
  meetingFocus: string;
  /** Optional meeting-specific notes/memory injected alongside the profile memory. */
  projectMemory?: string;
  /** Deepgram keyterms (names, acronyms, product jargon). */
  keyterms?: string[];
  attendees?: MeetingAttendee[];
  source: MeetingSource;
  status: MeetingStatus;
  /** ISO timestamp when the focus prompt was last generated/updated. */
  promptUpdatedAt?: string;
  updatedAt: string;
}

export interface CompletedTranscriptSegment {
  id: string;
  speaker: string;
  channel: Channel;
  text: string;
  startMs: number;
  endMs: number;
}

/** A meeting finished today (UI shows today only; archived on disk under completed/). */
export interface CompletedMeeting {
  id: string;
  dayKey: string;
  title: string;
  projectName: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  attendees?: MeetingAttendee[];
  /** Generated Markdown minutes. */
  minutes: string;
  /** Full speaker-attributed transcript text. */
  transcript: string;
  /** Optional structured speaker-labeled transcript segments (saved to transcript.json). */
  segments?: CompletedTranscriptSegment[];
  /** Structured ledger summary. */
  ledger: MeetingLedger | null;
  /** Granola-style user scratchpad bullets written during the call. */
  scratchpadNotes?: string;
  meetingFocus: string;
  segmentCount: number;
  cardCount: number;
  /** Strictly additive closed-loop telemetry persisted in ledger.json. */
  cardTelemetry?: CardTelemetryRecord[];
  suppressedTriggers?: SuppressedTriggerRecord[];
  telemetrySummary?: CardTelemetrySummary;
  brainTelemetry?: BrainTelemetry;
  callTelemetry?: CallTelemetrySnapshot;
  updatedAt: string;
}

export type AudioCaptureMode = 'native' | 'browser';

export interface NativePermissions {
  platform: string;
  helpersBuilt: boolean;
  /** True when endpoint security blocks executing local unsigned Swift helpers. */
  blockedByPolicy?: boolean;
  mic: 'authorized' | 'denied' | 'restricted' | 'notDetermined' | 'unsupported';
  /** 0 = granted, 1 = denied, 2 = not asked yet, -1 = unsupported */
  systemAudio: number;
  accessibility: boolean;
}

export interface ProjectProfile {
  id: string;
  name: string;
  projectGoal: string;
  projectMemory: string;
  updatedAt: string;
  /** Names & terms Deepgram should recognize (optional: older saved profiles lack it). */
  keyterms?: string[];
}

export interface SessionConfig {
  sessionId: string;
  /** Links back to a Meetings Hub brief when started from Today's Queue. */
  meetingId?: string;
  meetingTitle?: string;
  attendees?: MeetingAttendee[];
  /** Optional: how the copilot refers to the user in prompts ("Your name" on the setup screen). */
  userName?: string;
  /** Optional: the user's role / what they do ("Your role" on the setup screen). */
  userRole?: string;
  projectName: string;
  /** Validated project slug for strict Tier-1/Tier-2 Extended Brain isolation. */
  projectSlug?: string;
  /** Optional Tier-1 hot pack filename from inbox brief. */
  hotContextFile?: string;
  /** Auto-loaded Tier-1 hot context markdown (<= 30k chars) placed in static systemInstruction. */
  hotContext?: string;
  /** Resolved hot pack slug actually loaded for this session. */
  hotPackSlug?: string;
  brainBuiltAt?: string;
  brainSyncedAt?: string;
  projectGoal: string;
  projectMemory: string;
  /** Distilled from PDFs / long text files by /api/setup. */
  briefing?: string;
  briefingSources?: string[];
  /** Deepgram keyterm prompting. */
  keyterms: string[];
  selectedModel: string;
  /** Verify-First mode: runs live cards through Gemini 4 + Google Search grounding + Beat-1 clarifier. */
  verifiedMode?: boolean;
  /** Cost-gated background fact-check on the user's off-script factual turns. */
  safetyNet?: boolean;
  /** Audio capture mode: Mac native Core Audio process tap vs Chrome tab share. */
  audioMode?: AudioCaptureMode;
}