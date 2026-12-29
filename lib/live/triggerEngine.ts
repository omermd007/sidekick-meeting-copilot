// Trigger engine: decides WHEN to draft a card. Plain TS (no React), driven by
// STT events plus a coarse heartbeat (audio frames / rehearsal pump), so it keeps
// working while Chrome throttles timers in the background Sidekick tab.
//
// - Room cues (someone new, asking for context, lost, asking who's who; the user
//   announcing a brief) fire immediately on the utterance, from either channel,
//   de-duplicated per kind (newcomer: per person) for 1.5–5 min.
// - Explicit questions fire immediately on the utterance (speech_final), only from
//   the meeting channel (or the room mic in mic-only mode), de-duplicated for 8 s.
// - Two-Stage Proactive Engine: substantive non-question remote turns (>= 12 words
//   or >= 35 accumulated words) run through Stage-1 scorer (1–5 rubric, strict >= 4),
//   per-topic 60–90 s cooldowns, and last-10 card dedupe before firing Stage-2.
// - The timer remains a quiet 120 s fallback if nothing fired and >= 40 words arrived.
// - Arbitration with an in-flight draft (preempt / queue / skip) is the advisor's job.
import type {
  CardType,
  ConsultantCard,
  RoomSignalKind,
  SuppressedTrigger,
  TranscriptSegment,
  TriggerReason,
  Utterance,
} from '../../types.ts';
import { detectAudienceSignal, SIGNAL_DEDUPE_SEC, signalDedupeKey } from '../audienceSignals.ts';
import { isDirectlyAddressed } from '../identity.ts';
import type {
  CompactRecentCard,
  ProactivePolicy,
  Stage1ScoreResult,
  TopicCooldownEntry,
} from '../proactivePolicy.ts';
import {
  contentTokens,
  DEFAULT_PROACTIVE_POLICY,
  evaluateProactiveDecision,
  matchesTopicCooldown,
  normalizeTopicKey,
  POST_CARD_AUTO_COOLDOWN_SEC,
  shouldProbeProactive,
} from '../proactivePolicy.ts';
import type { RecentQuestion, TriggerPolicy } from '../triggerPolicy.ts';
import {
  canTriggerQuestion,
  DEFAULT_POLICY,
  extractQuestion,
  isDuplicateQuestion,
  isQuestion,
  shouldFireTimer,
} from '../triggerPolicy.ts';
import { clampText, tokens, wordCount } from '../text.ts';

export interface ProactiveTriggerPayload {
  cardType: CardType;
  score: number;
  topicKey: string;
  angle: string;
  speakerKey: string;
  text: string;
  confidence: number;
  stage1LatencyMs?: number;
}

export interface TriggerRequest {
  reason: TriggerReason;
  /** When the trigger fired (epoch ms): the latency clock starts here. */
  at: number;
  /** Question triggers: the question sentence and who asked it. */
  question?: { speakerKey: string; text: string; confidence: number };
  /** Room-signal triggers: the cue, who gave it and the sentence that matched. */
  signal?: { kind: RoomSignalKind; speakerKey: string; text: string; confidence: number };
  /** Proactive Stage-1 triggers: the scored moment, type, and topic key. */
  proactive?: ProactiveTriggerPayload;
}

export interface ProactiveEngineHooks {
  enabled: () => boolean;
  score: (utterance: Utterance, signal: AbortSignal) => Promise<Stage1ScoreResult | null>;
  recentCards: () => readonly CompactRecentCard[];
  speakerName: (speakerKey: string) => string;
  onSuppressed?: (item: SuppressedTrigger) => void;
  onProbeState?: (state: {
    scanning: boolean;
    incrementProbed?: boolean;
    lastScore?: number | null;
    lastCardType?: CardType | 'none' | null;
    lastReason?: SuppressedTrigger['reason'] | 'fired' | null;
    lastCheckedAt?: number | null;
  }) => void;
  policy?: ProactivePolicy;
}

export interface TriggerEngineDeps {
  now: () => number;
  micOnly: () => boolean;
  paused: () => boolean;
  /** A draft is in flight (timer and proactive triggers are skipped, not queued). */
  busy: () => boolean;
  fire: (req: TriggerRequest) => void;
  policy?: TriggerPolicy;
  proactive?: ProactiveEngineHooks;
  /** The user's configured first name: a question naming them always fires. Omit or return '' to skip that shortcut. */
  userFirstName?: () => string | undefined;
}

export interface TriggerEngine {
  onSegment: (segment: TranscriptSegment) => void;
  onUtterance: (utterance: Utterance) => void;
  /** Coarse heartbeat (≈ 1 Hz): timer cadence. */
  tick: () => void;
  /** "Answer now" (⌘↵). */
  manual: () => void;
  /** The ledger's coach flagged a nudge while newcomers are unframed → a level-set card (deduped). */
  coach: (note: string) => void;
  /** The user clicked "Draft it" on a coach note → a card now, regardless of dedupe or severity. */
  coachNow: (note: string) => void;
  /** Called by the advisor whenever a request starts (resets the timer cadence). */
  requestStarted: () => void;
  /** Called when ANY card finishes (including manual) so automated triggers never echo it (P1). */
  recordCardShown: (card: Pick<ConsultantCard, 'reason' | 'cardType' | 'topicKey' | 'gist' | 'replyingTo'>) => void;
  /** Live feedback loop: Noise clicks extend that card's topic cooldown to 5 minutes. */
  recordCardFeedback: (card: Pick<ConsultantCard, 'topicKey' | 'gist' | 'cardType' | 'feedback'>) => void;
  /** Cancel any in-flight Stage-1 proactive scorer request (stop / dispose). */
  abort: () => void;
  /** Restored sessions: start the cadence from now. */
  reset: (at?: number) => void;
  /** For the status pill / tests. */
  snapshot: () => { lastRequestAt: number; wordsSinceLastRequest: number };
}

export function createTriggerEngine(deps: TriggerEngineDeps): TriggerEngine {
  const policy = deps.policy ?? DEFAULT_POLICY;
  const proactivePolicy = deps.proactive?.policy ?? DEFAULT_PROACTIVE_POLICY;
  let lastRequestAt = deps.now();
  let wordsSince = 0;
  let wordsSinceProbe = 0;
  let lastProbeAt = 0;
  let lastProactiveCardAt = 0;
  let lastAnyCardAt = 0;
  let recent: RecentQuestion[] = [];
  /** dedupe key → last fire time for room cues. */
  const recentSignals = new Map<string, number>();
  /** Per-topic cooldown entries for proactive anti-spam. */
  let topicCooldowns: TopicCooldownEntry[] = [];
  let probeController: AbortController | null = null;

  function abortProbe() {
    if (probeController) {
      probeController.abort();
      probeController = null;
    }
  }

  function pruneCooldowns(now: number) {
    topicCooldowns = topicCooldowns.filter((e) => now - e.at <= e.cooldownMs);
  }

  function addTopicCooldown(topicKey: string, textForTokens: string, cardType: CardType, now: number, cooldownSec: number) {
    const key = normalizeTopicKey(topicKey) || cardType;
    pruneCooldowns(now);
    topicCooldowns = topicCooldowns.filter((e) => e.topicKey !== key);
    topicCooldowns.push({
      topicKey: key,
      tokens: contentTokens(`${key.replace(/-/g, ' ')} ${textForTokens}`),
      cardType,
      at: now,
      cooldownMs: cooldownSec * 1000,
    });
  }

  function roomSignal(u: Utterance, now: number): boolean {
    const signal = detectAudienceSignal(u.text, u.channel, deps.micOnly());
    if (!signal) return false;
    const key = signalDedupeKey(signal.kind, u.speakerKey);
    const last = recentSignals.get(key);
    if (last !== undefined && now - last <= SIGNAL_DEDUPE_SEC[signal.kind] * 1000) return true; // heard, but already handled
    recentSignals.set(key, now);
    abortProbe();
    deps.fire({
      reason: 'room_signal',
      at: now,
      signal: { kind: signal.kind, speakerKey: u.speakerKey, text: signal.quote, confidence: u.confidence },
    });
    return true;
  }

  function launchProactiveProbe(u: Utterance, utteranceAt: number) {
    const hooks = deps.proactive;
    if (!hooks || !hooks.enabled()) return;
    if (
      !shouldProbeProactive(
        {
          channel: u.channel,
          micOnly: deps.micOnly(),
          text: u.text,
          wordsSinceLastProbe: wordsSinceProbe,
          now: utteranceAt,
          lastProbeAt,
          lastProactiveCardAt,
          busy: deps.busy(),
          probeInFlight: probeController !== null,
        },
        proactivePolicy,
      )
    ) {
      return;
    }

    lastProbeAt = utteranceAt;
    wordsSinceProbe = 0;
    const ctrl = new AbortController();
    probeController = ctrl;
    hooks.onProbeState?.({ scanning: true });

    void (async () => {
      try {
        const result = await hooks.score(u, ctrl.signal);
        if (!result || ctrl.signal.aborted || deps.paused() || deps.busy()) {
          hooks.onProbeState?.({ scanning: false });
          return;
        }

        const evalNow = deps.now();
        pruneCooldowns(evalNow);
        const decision = evaluateProactiveDecision({
          result,
          now: evalNow,
          lastProactiveCardAt,
          topicCooldowns,
          recentCards: hooks.recentCards(),
          policy: proactivePolicy,
        });

        if (decision.fire === false) {
          hooks.onProbeState?.({
            scanning: false,
            incrementProbed: true,
            lastScore: Math.round(result.score),
            lastCardType: result.cardType,
            lastReason: decision.reason,
            lastCheckedAt: evalNow,
          });
          hooks.onSuppressed?.({
            at: evalNow,
            speaker: hooks.speakerName(u.speakerKey),
            triggerExcerpt: clampText(u.text, 240),
            score: Math.round(result.score),
            candidateCardType: result.cardType,
            topicKey: normalizeTopicKey(result.topicKey),
            reason: decision.reason,
            ...(result.latencyMs !== undefined ? { stage1LatencyMs: result.latencyMs } : {}),
          });
          return;
        }

        hooks.onProbeState?.({
          scanning: false,
          incrementProbed: true,
          lastScore: decision.score,
          lastCardType: decision.cardType,
          lastReason: 'fired',
          lastCheckedAt: evalNow,
        });
        lastProactiveCardAt = evalNow;
        addTopicCooldown(
          decision.topicKey,
          decision.angle,
          decision.cardType,
          evalNow,
          proactivePolicy.topicCooldownSec[decision.cardType],
        );
        deps.fire({
          reason: 'proactive',
          // Anchor latency clock at utterance arrival so card latencyMs reflects full E2E (Stage-1 + Stage-2 TTFT).
          at: utteranceAt,
          proactive: {
            cardType: decision.cardType,
            score: decision.score,
            topicKey: decision.topicKey,
            angle: decision.angle,
            speakerKey: u.speakerKey,
            text: clampText(u.text, 280),
            confidence: u.confidence,
            ...(result.latencyMs !== undefined ? { stage1LatencyMs: result.latencyMs } : {}),
          },
        });
      } catch {
        hooks.onProbeState?.({ scanning: false });
        // Stage-1 is opportunistic and fail-silent: never surface banners on transient scorer errors.
      } finally {
        if (probeController === ctrl) probeController = null;
      }
    })();
  }

  return {
    onSegment(segment) {
      if (segment.echo) return;
      const wc = wordCount(segment.text);
      wordsSince += wc;
      if (deps.micOnly() || segment.channel === 'them') {
        wordsSinceProbe += wc;
      }
    },

    onUtterance(u) {
      if (deps.paused()) return;
      const now = deps.now();
      // A room cue wins over a question in the same breath ("…who do we go to for that?"):
      // the card has to be the roster, not an answer.
      if (roomSignal(u, now)) return;
      if (canTriggerQuestion(u, deps.micOnly()) && isQuestion(u.text, deps.userFirstName?.())) {
        const question = extractQuestion(u.text, deps.userFirstName?.());
        recent = recent.filter((q) => now - q.at <= policy.questionDedupeSec * 1000);
        if (isDuplicateQuestion(question, recent, now, policy)) return;
        pruneCooldowns(now);
        // P1: Prevent automated question_detected storms echoing a recent manual or automatic card.
        const directToUser = isDirectlyAddressed(question, deps.userFirstName?.());
        if (!directToUser && matchesTopicCooldown(question, topicCooldowns, now, 0.55)) return;
        if (
          !directToUser &&
          lastAnyCardAt > 0 &&
          now - lastAnyCardAt < POST_CARD_AUTO_COOLDOWN_SEC * 1000 &&
          matchesTopicCooldown(question, topicCooldowns, now, 0.35)
        ) {
          return;
        }
        recent.push({ tokens: tokens(question), at: now });
        abortProbe();
        deps.fire({
          reason: 'question_detected',
          at: now,
          question: { speakerKey: u.speakerKey, text: question, confidence: u.confidence },
        });
        return;
      }
      // Non-question utterance: evaluate via Two-Stage Proactive Scorer.
      launchProactiveProbe(u, now);
    },

    tick() {
      if (deps.paused()) return;
      const now = deps.now();
      if (shouldFireTimer({ now, lastCardAt: lastRequestAt, wordsSinceLastCard: wordsSince, busy: deps.busy() }, policy)) {
        deps.fire({ reason: 'timer', at: now });
      }
    },

    manual() {
      abortProbe();
      deps.fire({ reason: 'manual', at: deps.now() });
    },

    coach(note) {
      if (deps.paused()) return;
      const now = deps.now();
      const key = signalDedupeKey('coach_nudge', 'you');
      const last = recentSignals.get(key);
      if (last !== undefined && now - last <= SIGNAL_DEDUPE_SEC.coach_nudge * 1000) return;
      recentSignals.set(key, now);
      abortProbe();
      deps.fire({ reason: 'room_signal', at: now, signal: { kind: 'coach_nudge', speakerKey: 'you', text: note, confidence: 1 } });
    },

    coachNow(note) {
      // Explicit click: no dedupe, no pause gate (the user asked for it).
      const now = deps.now();
      recentSignals.set(signalDedupeKey('coach_nudge', 'you'), now);
      abortProbe();
      deps.fire({ reason: 'room_signal', at: now, signal: { kind: 'coach_nudge', speakerKey: 'you', text: note, confidence: 1 } });
    },

    requestStarted() {
      lastRequestAt = deps.now();
      wordsSince = 0;
    },

    recordCardShown(card) {
      const now = deps.now();
      lastAnyCardAt = now;
      // Enforce post-fire pacing across ALL card types (manual/question/proactive) so proactive cards never echo back-to-back.
      if (now - lastProactiveCardAt > POST_CARD_AUTO_COOLDOWN_SEC * 1000) {
        lastProactiveCardAt = Math.max(
          lastProactiveCardAt,
          now - Math.max(0, proactivePolicy.globalProactiveCooldownSec - POST_CARD_AUTO_COOLDOWN_SEC) * 1000,
        );
      }
      const combinedText = `${card.gist} ${card.replyingTo?.quote ?? ''}`.trim();
      const key = normalizeTopicKey(card.topicKey) || normalizeTopicKey(card.gist) || card.cardType || 'recent-card';
      const cooldownSec =
        card.cardType ? proactivePolicy.topicCooldownSec[card.cardType] : 180;
      addTopicCooldown(key, combinedText, card.cardType ?? 'value_pitch', now, Math.max(180, cooldownSec));
    },

    recordCardFeedback(card) {
      if (card.feedback !== 'down') return;
      const now = deps.now();
      const key = normalizeTopicKey(card.topicKey) || normalizeTopicKey(card.gist) || 'noise-topic';
      addTopicCooldown(key, card.gist, card.cardType ?? 'value_pitch', now, proactivePolicy.noiseCooldownSec);
    },

    abort() {
      abortProbe();
    },

    reset(at) {
      abortProbe();
      lastRequestAt = at ?? deps.now();
      wordsSince = 0;
      wordsSinceProbe = 0;
      lastProbeAt = 0;
      lastProactiveCardAt = 0;
      lastAnyCardAt = 0;
      recent = [];
      recentSignals.clear();
      topicCooldowns = [];
    },

    snapshot: () => ({ lastRequestAt, wordsSinceLastRequest: wordsSince }),
  };
}
