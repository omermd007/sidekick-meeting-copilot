import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConsultantCard } from '../types.ts';
import { formatMetaTrailer, formatSourcesTrailer, parseCard, sanitizeSpokenText } from '../lib/cardProtocol.ts';
import {
  PROACTIVE_ADVICE_MODEL,
  PROACTIVE_SCORER_MODEL,
  resolveNativeThinkingLevel,
  resolveProactiveGeminiModel,
} from '../lib/grounding.ts';
import {
  buildCompactRecentCards,
  DEFAULT_PROACTIVE_POLICY,
  evaluateProactiveDecision,
  normalizeTopicKey,
  shouldProbeProactive,
  TOPIC_COOLDOWN_SEC,
} from '../lib/proactivePolicy.ts';
import { adviceUserPrompt, proactiveScoreSystemPrompt, proactiveScoreUserPrompt } from '../lib/prompts.ts';
import { decideOnTrigger, PRIORITY } from '../lib/triggerPolicy.ts';

describe('Two-stage proactive policy & anti-spam controls', () => {
  it('pre-filters remote turns cleanly (channel, word threshold, pacing, busy guard)', () => {
    const base = {
      channel: 'them' as const,
      micOnly: false,
      text: 'Right now every team builds its own prompt orchestration and we have no tracing.',
      wordsSinceLastProbe: 14,
      now: 100_000,
      lastProbeAt: 0,
      lastProactiveCardAt: 0,
      busy: false,
      probeInFlight: false,
    };
    assert.equal(shouldProbeProactive(base), true);
    assert.equal(shouldProbeProactive({ ...base, channel: 'you' }), false, 'ignores own mic when dual-channel');
    assert.equal(shouldProbeProactive({ ...base, channel: 'you', micOnly: true }), true, 'allows room mic in mic-only mode');
    assert.equal(shouldProbeProactive({ ...base, busy: true }), false);
    assert.equal(shouldProbeProactive({ ...base, probeInFlight: true }), false);
    assert.equal(shouldProbeProactive({ ...base, lastProbeAt: 95_000 }), false, 'respects 10 s probe spacing');
    assert.equal(shouldProbeProactive({ ...base, lastProactiveCardAt: 85_000 }), false, 'respects 20 s global proactive cooldown');
    assert.equal(
      shouldProbeProactive({ ...base, text: 'Sounds good to me.', wordsSinceLastProbe: 4 }),
      false,
      'skips short chatter',
    );
    assert.equal(
      shouldProbeProactive({ ...base, text: 'Sounds good.', wordsSinceLastProbe: 36 }),
      true,
      'fires when accumulated remote words cross 35',
    );
  });

  it('enforces strict >= 4 threshold, per-topic 60-90s cooldowns, last-10 dedupe, and Noise penalty', () => {
    const now = 200_000;
    const low = evaluateProactiveDecision({
      result: { score: 3, cardType: 'value_pitch', topicKey: 'adk-tracing', angle: 'Use ADK tracing' },
      now,
      lastProactiveCardAt: 0,
      topicCooldowns: [],
      recentCards: [],
    });
    assert.deepEqual(low, { fire: false, reason: 'below_threshold' });

    const pass = evaluateProactiveDecision({
      result: { score: 4, cardType: 'value_pitch', topicKey: 'ADK Tracing & Eval!', angle: 'Standardize on Google ADK tracing' },
      now,
      lastProactiveCardAt: 0,
      topicCooldowns: [],
      recentCards: [],
    });
    assert.equal(pass.fire, true);
    if (pass.fire) {
      assert.equal(pass.cardType, 'value_pitch');
      assert.equal(pass.score, 4);
      assert.equal(pass.topicKey, 'adk-tracing-eval');
    }

    // Per-topic cooldown blocks exact key or overlapping topic within window
    const cooled = evaluateProactiveDecision({
      result: { score: 5, cardType: 'value_pitch', topicKey: 'adk-tracing-eval', angle: 'ADK tracing' },
      now: now + 45_000,
      lastProactiveCardAt: now,
      topicCooldowns: [
        {
          topicKey: 'adk-tracing-eval',
          tokens: ['adk', 'tracing', 'eval'],
          cardType: 'value_pitch',
          at: now,
          cooldownMs: TOPIC_COOLDOWN_SEC.value_pitch * 1000,
        },
      ],
      recentCards: [],
    });
    assert.deepEqual(cooled, { fire: false, reason: 'topic_cooldown' });

    // Duplicate against last-10 recent cards (including stricter matching on Noise cards)
    const dup = evaluateProactiveDecision({
      result: { score: 4, cardType: 'architecture_risk', topicKey: 'vpc-sc-egress', angle: 'Check VPC-SC egress' },
      now: now + 120_000,
      lastProactiveCardAt: now,
      topicCooldowns: [],
      recentCards: [{ cardType: 'architecture_risk', topicKey: 'vpc-sc-egress', gist: 'Watch VPC-SC egress rules' }],
    });
    assert.deepEqual(dup, { fire: false, reason: 'duplicate_card' });

    // Global proactive pacing floor
    const paced = evaluateProactiveDecision({
      result: { score: 5, cardType: 'decision_drift', topicKey: 'q4-scope', angle: 'Anchor back to Phase 1' },
      now: now + 10_000,
      lastProactiveCardAt: now,
      topicCooldowns: [],
      recentCards: [],
    });
    assert.deepEqual(paced, { fire: false, reason: 'global_pacing' });

    assert.equal(DEFAULT_PROACTIVE_POLICY.minScore, 4);
    assert.equal(normalizeTopicKey('  PSC-I / Network Attachment  '), 'psc-i-network-attachment');
  });

  it('builds compact last-10 card history with scripts only on the last 2 and preserves feedback', () => {
    const cards: ConsultantCard[] = Array.from({ length: 12 }, (_, i) => ({
      id: `c${i}`,
      reason: 'proactive',
      cardType: 'value_pitch',
      topicKey: `topic-${i}`,
      gist: `Gist ${i}`,
      script: `Script ${i}`,
      grounding: 'memory',
      createdAt: i * 1000,
      ...(i === 5 ? { feedback: 'down' as const } : {}),
    }));
    const compact = buildCompactRecentCards(cards);
    assert.equal(compact.length, 10);
    assert.equal(compact[0]!.gist, 'Gist 2');
    assert.equal(compact[0]!.script, undefined);
    assert.equal(compact[3]!.feedback, 'down');
    assert.equal(compact[8]!.script, 'Script 10');
    assert.equal(compact[9]!.script, 'Script 11');
  });

  it('arbitration: direct questions & manual preempt proactive drafts; proactive skips while busy', () => {
    assert.ok(PRIORITY.question_detected > PRIORITY.proactive);
    assert.ok(PRIORITY.room_signal > PRIORITY.proactive);
    assert.ok(PRIORITY.proactive > PRIORITY.timer);
    assert.equal(decideOnTrigger('question_detected', 'proactive'), 'preempt');
    assert.equal(decideOnTrigger('manual', 'proactive'), 'preempt');
    assert.equal(decideOnTrigger('room_signal', 'proactive'), 'preempt');
    assert.equal(decideOnTrigger('proactive', 'question_detected'), 'skip');
    assert.equal(decideOnTrigger('proactive', 'proactive'), 'skip');
    assert.equal(decideOnTrigger('proactive', 'timer'), 'preempt');
  });
});

describe('Card protocol TYPE, zero-em-dash sanitizer, meta trailer, and model routing', () => {
  it('parses TYPE header, strips em dashes deterministically, and extracts [[SIDEKICK_META]] cleanly', () => {
    const meta = formatMetaTrailer({ ttftMs: 742, cachedTokens: 6144 });
    const src = formatSourcesTrailer(['cloud.google.com · Agent Engine']);
    const full = `TYPE: value_pitch
GIST: Standardize multi-agent tracing — with Google ADK
REPLYING_TO: Priya | "we have no way to trace tool calls"
GROUNDING: memory
MODE: verified_answer
---
That is where **Google ADK** on **Vertex AI Agent Engine** shines — it gives you built-in OpenTelemetry tracing out of the box.${src}${meta}`;

    for (let i = 1; i <= full.length; i++) {
      const partial = parseCard(full.slice(0, i));
      assert.ok(!partial.script.includes('[[SIDEKICK_META'), `meta leaked at ${i}`);
      assert.ok(!partial.script.includes('[[SIDEKICK_SOURCES'), `sources leaked at ${i}`);
      assert.ok(!partial.script.includes('—'), `em dash leaked mid-stream at ${i}`);
    }

    const parsed = parseCard(full, { final: true });
    assert.equal(parsed.cardType, 'value_pitch');
    assert.ok(!parsed.gist?.includes('—'));
    assert.ok(!parsed.script.includes('—'));
    assert.deepEqual(parsed.meta, { ttftMs: 742, cachedTokens: 6144 });
    assert.deepEqual(parsed.sources, ['cloud.google.com · Agent Engine']);
    assert.equal(sanitizeSpokenText('Fast — clean – crisp'), 'Fast, clean, crisp');
  });

  it('routes proactive Stage-2 to Gemini 4 Helium and picks safe native ThinkingLevels', () => {
    assert.equal(PROACTIVE_SCORER_MODEL, 'gemini-3.5-flash-lite');
    assert.equal(PROACTIVE_ADVICE_MODEL, 'gemini-4-helium');
    assert.equal(resolveProactiveGeminiModel('google/gemini-3.5-flash-lite'), 'gemini-4-helium');
    assert.equal(resolveProactiveGeminiModel('google/gemini-3.8-flash'), 'gemini-4-helium');
    assert.equal(resolveProactiveGeminiModel('google/gemini-4-helium'), 'gemini-4-helium');
    assert.equal(resolveProactiveGeminiModel('google/gemini-4-hydrogen'), 'gemini-4-hydrogen');
    assert.equal(resolveProactiveGeminiModel('google/gemini-4-carbon'), 'gemini-4-carbon');
    assert.equal(resolveProactiveGeminiModel('google/gemini-4-neon'), 'gemini-4-neon');
    assert.equal(resolveNativeThinkingLevel('gemini-4-helium'), 'MINIMAL');
    assert.equal(resolveNativeThinkingLevel('gemini-3.5-flash-lite'), 'MINIMAL');
    assert.equal(resolveNativeThinkingLevel('gemini-4-hydrogen'), 'LOW');
    assert.equal(resolveNativeThinkingLevel('gemini-3.8-flash'), 'LOW');
  });

  it('Stage-1 and proactive Stage-2 prompt scaffolding contain zero em dashes', () => {
    const s1Sys = proactiveScoreSystemPrompt();
    const s1Usr = proactiveScoreUserPrompt({
      projectGoal: 'Deliver Phase 1 ADK pilot',
      recentTranscript: '[10:00] Priya: Our teams cannot trace agent tool calls.',
      triggerUtterance: 'Our teams cannot trace agent tool calls.',
      speaker: 'Priya',
      ledgerSnippet: 'Current topic: Agent observability',
      recentCards: [{ cardType: 'value_pitch', topicKey: 'bq-slots', gist: 'Cap slots', feedback: 'down' }],
      elapsedMin: 12,
    });
    const s2Usr = adviceUserPrompt({
      transcript: '[10:00] Priya: Our teams cannot trace agent tool calls.',
      trigger: 'proactive',
      cardType: 'value_pitch',
      score: 4,
      triggerAngle: 'Recommend ADK tracing on Agent Engine',
      askedBy: 'Priya',
      recentCards: [{ cardType: 'value_pitch', topicKey: 'bq-slots', gist: 'Cap slots', feedback: 'down' }],
    });
    assert.ok(!s1Sys.includes('—'));
    assert.ok(!s1Usr.includes('—'));
    assert.ok(!s2Usr.includes('—'));
    assert.match(s1Usr, /NOISE/);
    assert.match(s2Usr, /USER MARKED NOISE: DO NOT REVISIT/);
    assert.match(s2Usr, /Set TYPE: value_pitch/);
  });
});
