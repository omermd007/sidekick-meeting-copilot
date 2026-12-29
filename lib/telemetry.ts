// Closed-loop card telemetry builders, sanitizers, and summary rollups (pure TS).
// Shared by EndMeetingDialog (client) and meetingsStore (server) to persist strictly
// additive telemetry into completed/YYYY-MM-DD_<eventId>/ledger.json.
import type {
  BrainCoachLookupRecord,
  BrainTelemetry,
  CallCoachRecord,
  CallFactCheckRecord,
  CallTelemetrySnapshot,
  CardTelemetryRecord,
  CardTelemetrySummary,
  CardType,
  CoachAnalysis,
  ConsultantCard,
  FactCheckAlert,
  Grounding,
  SessionConfig,
  SuppressedTrigger,
  SuppressedTriggerRecord,
  SuppressionReason,
  TriggerReason,
} from '../types.ts';
import { CARD_TYPES, normalizeTopicKey } from './proactivePolicy.ts';
import { clampParagraphs, clampText } from './text.ts';

export const TELEMETRY_SCHEMA_VERSION = 1;
export const MAX_TELEMETRY_CARDS = 150;
export const MAX_TELEMETRY_SUPPRESSED = 150;

const ALLOWED_REASONS: readonly TriggerReason[] = ['timer', 'question_detected', 'room_signal', 'proactive', 'manual'];
const ALLOWED_GROUNDINGS: readonly Grounding[] = ['docs', 'memory', 'general', 'unverified', 'unknown'];
const ALLOWED_CARD_TELEMETRY_TYPES = [...CARD_TYPES, 'room_signal', 'manual', 'timer'] as const;
const ALLOWED_SUPPRESSION_REASONS: readonly SuppressionReason[] = [
  'below_threshold',
  'topic_cooldown',
  'duplicate_card',
  'global_pacing',
  'stage2_no_action',
  'answered_already',
];

function numOrNull(v: unknown, min = 0, max = 600_000): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < min || v > max) return null;
  return Math.round(v);
}

function offsetSec(atMs: number, startedAt: number): number | null {
  if (!Number.isFinite(atMs) || !Number.isFinite(startedAt) || startedAt <= 0) return null;
  return Math.max(0, Math.round((atMs - startedAt) / 1000));
}

function telemetryCardType(card: ConsultantCard): CardTelemetryRecord['card_type'] {
  if (card.cardType) return card.cardType;
  if (card.reason === 'question_detected') return 'direct_question';
  if (card.reason === 'room_signal') return 'room_signal';
  if (card.reason === 'manual') return 'manual';
  return 'timer';
}

export function buildCardTelemetry(
  cards: readonly ConsultantCard[],
  startedAt: number,
): CardTelemetryRecord[] {
  return cards.slice(-MAX_TELEMETRY_CARDS).map((c) => ({
    id: clampText(c.id, 80),
    card_type: telemetryCardType(c),
    trigger_reason: c.reason,
    score: typeof c.score === 'number' && Number.isFinite(c.score) ? Math.min(5, Math.max(1, Math.round(c.score))) : null,
    topic_key: c.topicKey ? normalizeTopicKey(c.topicKey) || null : null,
    latency_ms: numOrNull(c.latencyMs),
    stage1_latency_ms: numOrNull(c.stage1LatencyMs),
    stage2_ttft_ms: numOrNull(c.stage2TtftMs),
    cached_input_tokens: numOrNull(c.cachedInputTokens, 0, 2_000_000),
    ...(c.promptInputTokens !== undefined ? { prompt_input_tokens: numOrNull(c.promptInputTokens, 0, 2_000_000) } : {}),
    ...(c.outputTokens !== undefined ? { output_tokens: numOrNull(c.outputTokens, 0, 100_000) } : {}),
    ...(c.queueWaitMs !== undefined ? { queue_wait_ms: numOrNull(c.queueWaitMs) } : {}),
    ...(c.searchAttached !== undefined ? { search_attached: Boolean(c.searchAttached) } : {}),
    ...(c.searchUsed !== undefined ? { search_used: Boolean(c.searchUsed) } : {}),
    ...(c.retrievalMs !== undefined || c.retrievedChunks?.length
      ? {
          retrieval_ms: typeof c.retrievalMs === 'number' && Number.isFinite(c.retrievalMs)
            ? Math.max(0, Math.round(c.retrievalMs * 100) / 100)
            : null,
          retrieved_chunks: (c.retrievedChunks ?? []).map((t) => clampText(t, 160)).filter(Boolean).slice(0, 8),
        }
      : {}),
    model: c.model ? clampText(c.model, 80) : null,
    verified: Boolean(c.verified),
    grounding: c.grounding,
    trigger_speaker: c.replyingTo?.speaker ? clampText(c.replyingTo.speaker, 80) : null,
    trigger_excerpt: c.triggerExcerpt
      ? clampText(c.triggerExcerpt, 280)
      : c.replyingTo?.quote
        ? clampText(c.replyingTo.quote, 280)
        : null,
    card_gist: clampText(c.gist, 200),
    card_text: clampParagraphs(c.script, 1_500),
    created_at_ms: Math.round(c.createdAt),
    meeting_offset_sec: offsetSec(c.createdAt, startedAt),
    user_feedback: c.feedback === 'up' ? 'useful' : c.feedback === 'down' ? 'noise' : null,
    used_in_speech: c.usedInSpeech?.matched
      ? {
          matched: true,
          delay_sec: Math.max(0, Math.round(c.usedInSpeech.delaySec)),
          overlap_score: Math.min(1, Math.max(0, Math.round(c.usedInSpeech.overlapScore * 100) / 100)),
          matched_excerpt: clampText(c.usedInSpeech.matchedExcerpt, 220),
        }
      : null,
  }));
}

export function buildSuppressedTelemetry(
  suppressed: readonly SuppressedTrigger[],
  startedAt: number,
): SuppressedTriggerRecord[] {
  return suppressed.slice(-MAX_TELEMETRY_SUPPRESSED).map((s) => ({
    at_ms: Math.round(s.at),
    meeting_offset_sec: offsetSec(s.at, startedAt),
    speaker: clampText(s.speaker, 80) || 'Speaker',
    trigger_excerpt: clampText(s.triggerExcerpt, 240),
    score: Math.min(5, Math.max(0, Math.round(s.score))),
    candidate_card_type: s.candidateCardType,
    topic_key: normalizeTopicKey(s.topicKey),
    suppression_reason: s.reason,
    stage1_latency_ms: numOrNull(s.stage1LatencyMs),
  }));
}

/** Validate & sanitize untrusted cardTelemetry JSON received by POST /api/meetings. */
export function sanitizeCardTelemetry(raw: unknown): CardTelemetryRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: CardTelemetryRecord[] = [];
  for (const item of raw.slice(-MAX_TELEMETRY_CARDS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const id = clampText(r.id, 80);
    const card_gist = clampText(r.card_gist, 200);
    const card_text = clampParagraphs(r.card_text, 1_500);
    if (!id || (!card_gist && !card_text)) continue;

    const card_type = (ALLOWED_CARD_TELEMETRY_TYPES as readonly string[]).includes(String(r.card_type))
      ? (r.card_type as CardTelemetryRecord['card_type'])
      : 'timer';
    const trigger_reason = (ALLOWED_REASONS as readonly string[]).includes(String(r.trigger_reason))
      ? (r.trigger_reason as TriggerReason)
      : 'timer';
    const grounding = (ALLOWED_GROUNDINGS as readonly string[]).includes(String(r.grounding))
      ? (r.grounding as Grounding)
      : 'unknown';
    const user_feedback = r.user_feedback === 'useful' ? 'useful' : r.user_feedback === 'noise' ? 'noise' : null;

    let used_in_speech: CardTelemetryRecord['used_in_speech'] = null;
    if (r.used_in_speech && typeof r.used_in_speech === 'object' && !Array.isArray(r.used_in_speech)) {
      const u = r.used_in_speech as Record<string, unknown>;
      if (u.matched === true) {
        used_in_speech = {
          matched: true,
          delay_sec: numOrNull(u.delay_sec, 0, 3_600) ?? 0,
          overlap_score:
            typeof u.overlap_score === 'number' && Number.isFinite(u.overlap_score)
              ? Math.min(1, Math.max(0, Math.round(u.overlap_score * 100) / 100))
              : 0,
          matched_excerpt: clampText(u.matched_excerpt, 220),
        };
      }
    }

    const rawChunks = Array.isArray(r.retrieved_chunks)
      ? r.retrieved_chunks
          .map((t) => clampText(t, 160))
          .filter(Boolean)
          .slice(0, 8)
      : undefined;
    const rawRetrievalMs =
      typeof r.retrieval_ms === 'number' && Number.isFinite(r.retrieval_ms) && r.retrieval_ms >= 0 && r.retrieval_ms <= 60_000
        ? Math.round(r.retrieval_ms * 100) / 100
        : undefined;

    out.push({
      id,
      card_type,
      trigger_reason,
      score: numOrNull(r.score, 1, 5),
      topic_key: typeof r.topic_key === 'string' && normalizeTopicKey(r.topic_key) ? normalizeTopicKey(r.topic_key) : null,
      latency_ms: numOrNull(r.latency_ms),
      stage1_latency_ms: numOrNull(r.stage1_latency_ms),
      stage2_ttft_ms: numOrNull(r.stage2_ttft_ms),
      cached_input_tokens: numOrNull(r.cached_input_tokens, 0, 2_000_000),
      ...(r.prompt_input_tokens !== undefined ? { prompt_input_tokens: numOrNull(r.prompt_input_tokens, 0, 2_000_000) } : {}),
      ...(r.output_tokens !== undefined ? { output_tokens: numOrNull(r.output_tokens, 0, 100_000) } : {}),
      ...(r.queue_wait_ms !== undefined ? { queue_wait_ms: numOrNull(r.queue_wait_ms) } : {}),
      ...(typeof r.search_attached === 'boolean' ? { search_attached: r.search_attached } : {}),
      ...(typeof r.search_used === 'boolean' ? { search_used: r.search_used } : {}),
      ...(rawRetrievalMs !== undefined || rawChunks !== undefined
        ? {
            retrieval_ms: rawRetrievalMs ?? null,
            retrieved_chunks: rawChunks ?? [],
          }
        : {}),
      model: typeof r.model === 'string' && clampText(r.model, 80) ? clampText(r.model, 80) : null,
      verified: Boolean(r.verified),
      grounding,
      trigger_speaker: typeof r.trigger_speaker === 'string' && clampText(r.trigger_speaker, 80) ? clampText(r.trigger_speaker, 80) : null,
      trigger_excerpt: typeof r.trigger_excerpt === 'string' && clampText(r.trigger_excerpt, 280) ? clampText(r.trigger_excerpt, 280) : null,
      card_gist,
      card_text,
      created_at_ms: typeof r.created_at_ms === 'number' && Number.isFinite(r.created_at_ms) ? Math.round(r.created_at_ms) : 0,
      meeting_offset_sec: numOrNull(r.meeting_offset_sec, 0, 86_400),
      user_feedback,
      used_in_speech,
    });
  }
  return out;
}

/** Validate & sanitize untrusted suppressedTriggers JSON received by POST /api/meetings. */
export function sanitizeSuppressedTelemetry(raw: unknown): SuppressedTriggerRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: SuppressedTriggerRecord[] = [];
  const allowedCand = ['none', ...CARD_TYPES] as const;
  for (const item of raw.slice(-MAX_TELEMETRY_SUPPRESSED)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const trigger_excerpt = clampText(r.trigger_excerpt, 240);
    if (!trigger_excerpt) continue;
    const candidate_card_type = (allowedCand as readonly string[]).includes(String(r.candidate_card_type))
      ? (r.candidate_card_type as CardType | 'none')
      : 'none';
    const suppression_reason = (ALLOWED_SUPPRESSION_REASONS as readonly string[]).includes(String(r.suppression_reason))
      ? (r.suppression_reason as SuppressionReason)
      : 'below_threshold';
    out.push({
      at_ms: typeof r.at_ms === 'number' && Number.isFinite(r.at_ms) ? Math.round(r.at_ms) : 0,
      meeting_offset_sec: numOrNull(r.meeting_offset_sec, 0, 86_400),
      speaker: clampText(r.speaker, 80) || 'Speaker',
      trigger_excerpt,
      score: numOrNull(r.score, 0, 5) ?? 0,
      candidate_card_type,
      topic_key: normalizeTopicKey(r.topic_key),
      suppression_reason,
      stage1_latency_ms: numOrNull(r.stage1_latency_ms),
    });
  }
  return out;
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? null;
}

export function summarizeCardTelemetry(
  cards: readonly CardTelemetryRecord[],
  suppressed: readonly SuppressedTriggerRecord[],
): CardTelemetrySummary {
  const byType: Record<string, number> = {};
  let usefulCount = 0;
  let noiseCount = 0;
  let unratedCount = 0;
  let usedInSpeechCount = 0;
  const latencies: number[] = [];

  for (const c of cards) {
    byType[c.card_type] = (byType[c.card_type] ?? 0) + 1;
    if (c.user_feedback === 'useful') usefulCount++;
    else if (c.user_feedback === 'noise') noiseCount++;
    else unratedCount++;
    if (c.used_in_speech?.matched) usedInSpeechCount++;
    if (typeof c.latency_ms === 'number' && Number.isFinite(c.latency_ms)) latencies.push(c.latency_ms);
  }
  latencies.sort((a, b) => a - b);

  const stage2NoActionCount = suppressed.filter((s) => s.suppression_reason === 'stage2_no_action').length;
  return {
    totalCards: cards.length,
    byType,
    usefulCount,
    noiseCount,
    unratedCount,
    usedInSpeechCount,
    medianLatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    suppressedCount: suppressed.length,
    stage2NoActionCount,
  };
}

export function buildBrainTelemetry(opts: {
  hotPackSlug?: string;
  brainBuiltAt?: string;
  brainSyncedAt?: string;
  cards: readonly ConsultantCard[];
  coachAnalyses?: readonly CoachAnalysis[];
  startedAt: number;
}): BrainTelemetry | undefined {
  const coachLookups: BrainCoachLookupRecord[] = (opts.coachAnalyses ?? [])
    .filter((a) => !a.pending && (a.retrievalMs !== undefined || (a.retrievedChunks && a.retrievedChunks.length > 0)))
    .slice(-50)
    .map((a) => ({
      at_ms: Math.round(a.createdAt),
      meeting_offset_sec: offsetSec(a.createdAt, opts.startedAt),
      focus: a.focus ? clampText(a.focus, 200) : null,
      retrieval_ms:
        typeof a.retrievalMs === 'number' && Number.isFinite(a.retrievalMs)
          ? Math.max(0, Math.round(a.retrievalMs * 100) / 100)
          : null,
      retrieved_chunks: (a.retrievedChunks ?? []).map((t) => clampText(t, 160)).filter(Boolean).slice(0, 8),
    }));

  const lookupMs: number[] = [];
  for (const c of opts.cards) {
    if (typeof c.retrievalMs === 'number' && Number.isFinite(c.retrievalMs) && c.retrievalMs >= 0) {
      lookupMs.push(Math.round(c.retrievalMs * 100) / 100);
    }
  }
  for (const l of coachLookups) {
    if (typeof l.retrieval_ms === 'number' && Number.isFinite(l.retrieval_ms) && l.retrieval_ms >= 0) {
      lookupMs.push(l.retrieval_ms);
    }
  }
  lookupMs.sort((a, b) => a - b);

  if (!opts.hotPackSlug && !opts.brainBuiltAt && lookupMs.length === 0 && coachLookups.length === 0) {
    return undefined;
  }

  return {
    hot_pack_slug: opts.hotPackSlug ? clampText(opts.hotPackSlug, 80) : null,
    brain_built_at: opts.brainBuiltAt ? clampText(opts.brainBuiltAt, 64) : null,
    brain_synced_at: opts.brainSyncedAt ? clampText(opts.brainSyncedAt, 64) : null,
    total_lookups: lookupMs.length,
    p50_retrieval_ms: percentile(lookupMs, 0.5),
    p95_retrieval_ms: percentile(lookupMs, 0.95),
    coach_lookups: coachLookups,
  };
}

/** Validate & sanitize untrusted brainTelemetry JSON received by POST /api/meetings. */
export function sanitizeBrainTelemetry(raw: unknown): BrainTelemetry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const coach_lookups: BrainCoachLookupRecord[] = [];
  if (Array.isArray(r.coach_lookups)) {
    for (const item of r.coach_lookups.slice(-50)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      const retrieval_ms =
        typeof c.retrieval_ms === 'number' && Number.isFinite(c.retrieval_ms) && c.retrieval_ms >= 0 && c.retrieval_ms <= 60_000
          ? Math.round(c.retrieval_ms * 100) / 100
          : null;
      const retrieved_chunks = Array.isArray(c.retrieved_chunks)
        ? c.retrieved_chunks.map((t) => clampText(t, 160)).filter(Boolean).slice(0, 8)
        : [];
      coach_lookups.push({
        at_ms: typeof c.at_ms === 'number' && Number.isFinite(c.at_ms) ? Math.round(c.at_ms) : 0,
        meeting_offset_sec: numOrNull(c.meeting_offset_sec, 0, 86_400),
        focus: typeof c.focus === 'string' && clampText(c.focus, 200) ? clampText(c.focus, 200) : null,
        retrieval_ms,
        retrieved_chunks,
      });
    }
  }
  const msVal = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 60_000 ? Math.round(v * 100) / 100 : null;
  return {
    hot_pack_slug: typeof r.hot_pack_slug === 'string' && clampText(r.hot_pack_slug, 80) ? clampText(r.hot_pack_slug, 80) : null,
    brain_built_at: typeof r.brain_built_at === 'string' && clampText(r.brain_built_at, 64) ? clampText(r.brain_built_at, 64) : null,
    brain_synced_at: typeof r.brain_synced_at === 'string' && clampText(r.brain_synced_at, 64) ? clampText(r.brain_synced_at, 64) : null,
    total_lookups: numOrNull(r.total_lookups, 0, 5_000) ?? 0,
    p50_retrieval_ms: msVal(r.p50_retrieval_ms),
    p95_retrieval_ms: msVal(r.p95_retrieval_ms),
    coach_lookups,
  };
}

/** Build a complete per-call telemetry snapshot for end-of-day self-evaluation loops. */
export function buildCallTelemetry(opts: {
  config: Pick<
    SessionConfig,
    'selectedModel' | 'verifiedMode' | 'safetyNet' | 'hotPackSlug' | 'projectSlug' | 'projectGoal' | 'projectMemory' | 'hotContext' | 'briefing'
  >;
  startedAt: number;
  endedAt: number;
  coachAnalyses?: readonly CoachAnalysis[];
  factCheckAlerts?: readonly FactCheckAlert[];
  chatTurnCount?: number;
}): CallTelemetrySnapshot {
  const durationMin =
    opts.startedAt > 0 && opts.endedAt >= opts.startedAt
      ? Math.round(((opts.endedAt - opts.startedAt) / 60_000) * 10) / 10
      : null;

  const coach_runs: CallCoachRecord[] = (opts.coachAnalyses ?? [])
    .filter((a) => !a.pending && a.content.trim())
    .slice(-30)
    .map((a) => ({
      at_ms: Math.round(a.createdAt),
      meeting_offset_sec: offsetSec(a.createdAt, opts.startedAt),
      focus: a.focus ? clampText(a.focus, 200) : null,
      model: a.model ? clampText(a.model, 80) : null,
      retrieval_ms:
        typeof a.retrievalMs === 'number' && Number.isFinite(a.retrievalMs)
          ? Math.max(0, Math.round(a.retrievalMs * 100) / 100)
          : null,
      retrieved_chunks: (a.retrievedChunks ?? []).map((t) => clampText(t, 160)).filter(Boolean).slice(0, 8),
      response_excerpt: clampText(a.content, 1_200),
    }));

  const fact_check_alerts: CallFactCheckRecord[] = (opts.factCheckAlerts ?? [])
    .slice(-30)
    .map((f) => ({
      at_ms: Math.round(f.createdAt),
      meeting_offset_sec: offsetSec(f.createdAt, opts.startedAt),
      claim: clampText(f.claim, 240),
      correction: clampText(f.correction, 320),
      say: clampText(f.say, 320),
    }));

  return {
    selected_model: opts.config.selectedModel ? clampText(opts.config.selectedModel, 80) : null,
    verified_mode: Boolean(opts.config.verifiedMode),
    safety_net: Boolean(opts.config.safetyNet),
    hot_pack_slug: opts.config.hotPackSlug || opts.config.projectSlug ? clampText(opts.config.hotPackSlug ?? opts.config.projectSlug, 80) : null,
    prompt_chars: {
      goal: (opts.config.projectGoal ?? '').length,
      memory: (opts.config.projectMemory ?? '').length,
      hot_context: (opts.config.hotContext ?? '').length,
      briefing: (opts.config.briefing ?? '').length,
    },
    duration_min: durationMin,
    coach_runs,
    fact_check_alerts,
    chat_turn_count: Math.max(0, Math.floor(opts.chatTurnCount ?? 0)),
  };
}

/** Validate & sanitize untrusted callTelemetry JSON received by POST /api/meetings. */
export function sanitizeCallTelemetry(raw: unknown): CallTelemetrySnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const pc = r.prompt_chars && typeof r.prompt_chars === 'object' && !Array.isArray(r.prompt_chars)
    ? (r.prompt_chars as Record<string, unknown>)
    : {};
  const coach_runs: CallCoachRecord[] = [];
  if (Array.isArray(r.coach_runs)) {
    for (const item of r.coach_runs.slice(-30)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      const response_excerpt = clampText(c.response_excerpt, 1_200);
      if (!response_excerpt) continue;
      coach_runs.push({
        at_ms: typeof c.at_ms === 'number' && Number.isFinite(c.at_ms) ? Math.round(c.at_ms) : 0,
        meeting_offset_sec: numOrNull(c.meeting_offset_sec, 0, 86_400),
        focus: typeof c.focus === 'string' && clampText(c.focus, 200) ? clampText(c.focus, 200) : null,
        model: typeof c.model === 'string' && clampText(c.model, 80) ? clampText(c.model, 80) : null,
        retrieval_ms:
          typeof c.retrieval_ms === 'number' && Number.isFinite(c.retrieval_ms) && c.retrieval_ms >= 0 && c.retrieval_ms <= 60_000
            ? Math.round(c.retrieval_ms * 100) / 100
            : null,
        retrieved_chunks: Array.isArray(c.retrieved_chunks)
          ? c.retrieved_chunks.map((t) => clampText(t, 160)).filter(Boolean).slice(0, 8)
          : [],
        response_excerpt,
      });
    }
  }
  const fact_check_alerts: CallFactCheckRecord[] = [];
  if (Array.isArray(r.fact_check_alerts)) {
    for (const item of r.fact_check_alerts.slice(-30)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const f = item as Record<string, unknown>;
      const claim = clampText(f.claim, 240);
      if (!claim) continue;
      fact_check_alerts.push({
        at_ms: typeof f.at_ms === 'number' && Number.isFinite(f.at_ms) ? Math.round(f.at_ms) : 0,
        meeting_offset_sec: numOrNull(f.meeting_offset_sec, 0, 86_400),
        claim,
        correction: clampText(f.correction, 320),
        say: clampText(f.say, 320),
      });
    }
  }
  return {
    selected_model: typeof r.selected_model === 'string' && clampText(r.selected_model, 80) ? clampText(r.selected_model, 80) : null,
    verified_mode: Boolean(r.verified_mode),
    safety_net: Boolean(r.safety_net),
    hot_pack_slug: typeof r.hot_pack_slug === 'string' && clampText(r.hot_pack_slug, 80) ? clampText(r.hot_pack_slug, 80) : null,
    prompt_chars: {
      goal: numOrNull(pc.goal, 0, 200_000) ?? 0,
      memory: numOrNull(pc.memory, 0, 200_000) ?? 0,
      hot_context: numOrNull(pc.hot_context, 0, 200_000) ?? 0,
      briefing: numOrNull(pc.briefing, 0, 200_000) ?? 0,
    },
    duration_min:
      typeof r.duration_min === 'number' && Number.isFinite(r.duration_min) && r.duration_min >= 0 && r.duration_min <= 1_440
        ? Math.round(r.duration_min * 10) / 10
        : null,
    coach_runs,
    fact_check_alerts,
    chat_turn_count: numOrNull(r.chat_turn_count, 0, 500) ?? 0,
  };
}
