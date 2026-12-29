import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ConsultantCard, SessionConfig, SuppressedTrigger } from '../types.ts';
import { detectCardAdoption, extractBoldAnchors } from '../lib/cardAdoption.ts';
import {
  formatEvalReportMarkdown,
  lintCardCopy,
  loadCompletedBundle,
  segmentsToUtterances,
  sweepThresholds,
} from '../lib/eval/replay.ts';
import { matchHotkey } from '../lib/hotkeys.ts';
import { createLiveSession } from '../lib/live/session.ts';
import type { TranscriptionEvents, TranscriptionSource } from '../lib/live/transcription.ts';
import { listCompletedMeetings, saveCompletedMeeting } from '../lib/meetingsStore.ts';
import {
  buildCardTelemetry,
  buildSuppressedTelemetry,
  sanitizeCardTelemetry,
  summarizeCardTelemetry,
  TELEMETRY_SCHEMA_VERSION,
} from '../lib/telemetry.ts';

// Fixture timestamps below are written for America/New_York day boundaries.
process.env.SIDEKICK_TZ = 'America/New_York';

describe('Passive used-in-speech adoption tracker', () => {
  const card: ConsultantCard = {
    id: 'card-1',
    reason: 'proactive',
    cardType: 'value_pitch',
    score: 5,
    topicKey: 'adk-tracing',
    gist: 'Standardize agent tracing with Google ADK',
    script:
      'Use **Google ADK** on **Vertex AI Agent Engine** to get built-in **OpenTelemetry tracing** and managed sessions out of the box.',
    grounding: 'memory',
    createdAt: 100_000,
  };

  it('extracts bold technical anchors and matches Omer mic speech within 120 s', () => {
    const anchors = extractBoldAnchors(card.script);
    assert.equal(anchors.length, 3);

    const hit = detectCardAdoption(
      {
        channel: 'you',
        text: 'Yeah so with Google ADK on Vertex AI Agent Engine you get built-in OpenTelemetry tracing and managed sessions out of the box.',
        startMs: 114_000,
      },
      [card],
    );
    assert.ok(hit);
    assert.equal(hit.cardId, 'card-1');
    assert.equal(hit.match.matched, true);
    assert.equal(hit.match.delaySec, 14);
    assert.ok(hit.match.overlapScore >= 0.35);
  });

  it('ignores remote speech, mic-only mode, short utterances, expired cards, and already-matched cards', () => {
    assert.equal(
      detectCardAdoption(
        { channel: 'them', text: 'Google ADK on Vertex AI Agent Engine gives built-in OpenTelemetry tracing.', startMs: 110_000 },
        [card],
      ),
      null,
    );
    assert.equal(
      detectCardAdoption(
        { channel: 'you', text: 'Google ADK on Vertex AI Agent Engine gives built-in OpenTelemetry tracing.', startMs: 110_000 },
        [card],
        { micOnly: true },
      ),
      null,
    );
    assert.equal(
      detectCardAdoption({ channel: 'you', text: 'Sounds good thanks.', startMs: 110_000 }, [card]),
      null,
    );
    assert.equal(
      detectCardAdoption(
        { channel: 'you', text: 'Google ADK on Vertex AI Agent Engine gives built-in OpenTelemetry tracing.', startMs: 250_000 },
        [card],
      ),
      null,
      'older than 120 s window',
    );
    const alreadyMatched: ConsultantCard = {
      ...card,
      usedInSpeech: { matched: true, matchedAt: 105_000, delaySec: 5, overlapScore: 0.7, matchedExcerpt: 'used' },
    };
    assert.equal(
      detectCardAdoption(
        { channel: 'you', text: 'Google ADK on Vertex AI Agent Engine gives built-in OpenTelemetry tracing.', startMs: 115_000 },
        [alreadyMatched],
      ),
      null,
    );
  });

  it('wires into LiveSession onUtterance and persists usedInSpeech on the card', async () => {
    let t = 500_000;
    let ev!: TranscriptionEvents;
    const enc = new TextEncoder();
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/advice/score') {
        return new Response(
          JSON.stringify({ score: 5, card_type: 'value_pitch', topic_key: 'adk-tracing', angle: 'Pitch ADK tracing', latency_ms: 210 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            enc.encode(
              'TYPE: value_pitch\nGIST: Standardize agent tracing with Google ADK\nGROUNDING: memory\n---\nUse **Google ADK** on **Vertex AI Agent Engine** for built-in **OpenTelemetry tracing** and managed sessions.',
            ),
          );
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'X-Sidekick-Model': 'google/gemini-4-hydrogen' } });
    }) as typeof fetch;

    const config: SessionConfig = {
      sessionId: 'sess-adopt',
      projectName: 'Contoso',
      projectGoal: 'ADK pilot',
      projectMemory: 'Agent Engine + ADK',
      keyterms: [],
      selectedModel: 'google/gemini-3.5-flash-lite',
    };
    const session = createLiveSession({
      config,
      source: 'live',
      fetch: fakeFetch,
      now: () => t,
      heartbeatMs: 0,
      createSource: (events): TranscriptionSource => {
        ev = events;
        return {
          kind: 'live',
          micOnly: false,
          levels: new Float32Array(2),
          async start() {
            events.onStatus({ phase: 'live', meetingAudio: 'active' });
          },
          attachMeeting() {},
          setPaused() {},
          retry() {},
          async stop() {},
        };
      },
    });
    await session.start();
    t += 15_000;
    ev.onUtterance({
      channel: 'them',
      speakerKey: 'them:0',
      text: 'Every team builds custom prompt orchestration from scratch and we cannot trace tool call failures.',
      startMs: t,
      endMs: t + 2_000,
      confidence: 0.96,
    });
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    assert.equal(session.stores.advice.get().cards.length, 1);

    t += 10_000;
    ev.onUtterance({
      channel: 'you',
      speakerKey: 'you',
      text: 'Yeah, Google ADK on Vertex AI Agent Engine solves that with built-in OpenTelemetry tracing and managed sessions.',
      startMs: t,
      endMs: t + 3_000,
      confidence: 0.97,
    });
    const updated = session.stores.advice.get().cards[0]!;
    assert.equal(updated.usedInSpeech?.matched, true);
    assert.equal(updated.usedInSpeech?.delaySec, 10);
    session.dispose();
  });
});

describe('Additive ledger.json telemetry backward compatibility', () => {
  it('persists cardTelemetry + suppressedTriggers additively without breaking locked 9 ledger keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-telemetry-'));
    try {
      const now = Date.parse('2026-12-11T19:00:00Z');
      const startedAt = now - 1_800_000;
      const cards: ConsultantCard[] = [
        {
          id: 'c1',
          reason: 'proactive',
          cardType: 'value_pitch',
          score: 5,
          topicKey: 'adk-tracing',
          gist: 'Use ADK tracing',
          script: 'Use **Google ADK** for built-in tracing.',
          grounding: 'memory',
          createdAt: startedAt + 600_000,
          latencyMs: 920,
          stage1LatencyMs: 260,
          stage2TtftMs: 640,
          cachedInputTokens: 5120,
          model: 'google/gemini-4-hydrogen',
          feedback: 'up',
          triggerExcerpt: 'We cannot trace tool calls across teams.',
          usedInSpeech: {
            matched: true,
            matchedAt: startedAt + 612_000,
            delaySec: 12,
            overlapScore: 0.62,
            matchedExcerpt: 'Use Google ADK for built-in tracing across teams.',
          },
        },
        {
          id: 'c2',
          reason: 'proactive',
          cardType: 'decision_drift',
          score: 4,
          topicKey: 'phase2-scope',
          gist: 'Keep active-active in Phase 2',
          script: 'Let us keep multi-region active-active in Phase 2.',
          grounding: 'memory',
          createdAt: startedAt + 900_000,
          latencyMs: 1120,
          feedback: 'down',
        },
      ];
      const suppressed: SuppressedTrigger[] = [
        {
          at: startedAt + 300_000,
          speaker: 'Priya',
          triggerExcerpt: 'Can everyone see my screen right now?',
          score: 1,
          candidateCardType: 'none',
          topicKey: 'screen-share',
          reason: 'below_threshold',
          stage1LatencyMs: 220,
        },
      ];

      const cardTelemetry = buildCardTelemetry(cards, startedAt);
      const suppressedTriggers = buildSuppressedTelemetry(suppressed, startedAt);
      const summary = summarizeCardTelemetry(cardTelemetry, suppressedTriggers);
      assert.equal(summary.totalCards, 2);
      assert.equal(summary.usefulCount, 1);
      assert.equal(summary.noiseCount, 1);
      assert.equal(summary.usedInSpeechCount, 1);
      assert.equal(summary.suppressedCount, 1);
      assert.equal(summary.medianLatencyMs, 920);
      assert.equal(summary.p95LatencyMs, 1120);

      saveCompletedMeeting(
        {
          id: 'evt-telemetry-1',
          title: 'Architecture Review',
          projectName: 'contoso-ai',
          startedAt,
          endedAt: now,
          minutes: '# Architecture Review',
          transcript: '[14:00:00] Priya: Hello',
          segments: [{ id: 's1', speaker: 'Priya', channel: 'them', text: 'Hello', startMs: startedAt, endMs: startedAt + 1000 }],
          ledger: {
            summary: 'Reviewed ADK pilot.',
            currentTopic: 'ADK',
            closedTopics: [],
            decisions: [{ text: 'Phase 1 single-region', by: 'Omer' }],
            actionItems: [{ owner: 'Omer', task: 'Send diagram' }],
            openQuestions: [],
          },
          scratchpadNotes: '- Confirm PSC-I subnet',
          cardTelemetry,
          suppressedTriggers,
        },
        dir,
        now,
      );

      // Verify raw ledger.json keeps all 9 locked keys + additive telemetry fields
      const bundleDir = path.join(dir, 'bridge', 'completed', '2026-12-11_evt-telemetry-1');
      const rawLedger = JSON.parse(fs.readFileSync(path.join(bundleDir, 'ledger.json'), 'utf8')) as Record<string, unknown>;
      for (const k of ['summary', 'currentTopic', 'closedTopics', 'decisions', 'actionItems', 'openQuestions', 'nextSteps', 'room', 'myNotes']) {
        assert.ok(k in rawLedger, `locked key missing: ${k}`);
      }
      assert.equal(rawLedger.telemetrySchemaVersion, TELEMETRY_SCHEMA_VERSION);
      assert.equal((rawLedger.cardTelemetry as unknown[]).length, 2);
      assert.equal((rawLedger.suppressedTriggers as unknown[]).length, 1);

      // Verify meetingsStore reader reads it cleanly
      const listed = listCompletedMeetings(dir, now);
      assert.equal(listed[0]!.cardTelemetry?.length, 2);
      assert.equal(listed[0]!.telemetrySummary?.usedInSpeechCount, 1);

      // Verify replay bundle loader reads it safely
      const loaded = loadCompletedBundle(bundleDir);
      assert.equal(loaded.existingCardTelemetry.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes untrusted telemetry payloads and matches ⌥U / ⌥N hotkeys', () => {
    const clean = sanitizeCardTelemetry([
      { id: 'ok', card_type: 'evil_type', trigger_reason: 'proactive', score: 99, card_gist: 'G', card_text: 'T', grounding: 'memory', user_feedback: 'useful' },
      { id: '', card_gist: 'drop me' },
    ]);
    assert.equal(clean.length, 1);
    assert.equal(clean[0]!.card_type, 'timer');
    assert.equal(clean[0]!.score, null);
    assert.equal(clean[0]!.user_feedback, 'useful');

    assert.equal(matchHotkey({ code: 'KeyU', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false }), 'markUseful');
    assert.equal(matchHotkey({ code: 'KeyN', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false }), 'markNoise');
  });
});

describe('Offline transcript replay helpers & threshold sweep', () => {
  it('merges segments into turns, sweeps 1-5 thresholds with cooldowns, lints cards, and formats Markdown', () => {
    const base = 1_000_000;
    const utterances = segmentsToUtterances(
      [
        { id: '1', speaker: 'Priya', channel: 'them', text: 'Every team builds', startMs: base, endMs: base + 1000 },
        { id: '2', speaker: 'Priya', channel: 'them', text: 'custom tracing pipelines.', startMs: base + 1500, endMs: base + 2500 },
        { id: '3', speaker: 'You', channel: 'you', text: 'Got it.', startMs: base + 4000, endMs: base + 4500 },
      ],
      base,
    );
    assert.equal(utterances.length, 2);
    assert.equal(utterances[0]!.text, 'Every team builds custom tracing pipelines.');

    const events = [
      {
        utterance: utterances[0]!,
        kind: 'stage1_probe' as const,
        result: { score: 4, cardType: 'value_pitch' as const, topicKey: 'adk-tracing', angle: 'Use ADK tracing', latencyMs: 310 },
      },
      {
        utterance: { ...utterances[0]!, startMs: base + 30_000, endMs: base + 32_000, meetingOffsetSec: 30 },
        kind: 'stage1_probe' as const,
        result: { score: 4, cardType: 'value_pitch' as const, topicKey: 'adk-tracing', angle: 'Use ADK tracing again', latencyMs: 280 },
      },
      {
        utterance: { ...utterances[0]!, startMs: base + 70_000, endMs: base + 72_000, meetingOffsetSec: 70 },
        kind: 'stage1_probe' as const,
        result: { score: 3, cardType: 'decision_drift' as const, topicKey: 'timeline-note', angle: 'Minor timeline note', latencyMs: 260 },
      },
    ];
    const { rows } = sweepThresholds(events, [3, 4, 5], 1_800_000);
    assert.equal(rows.find((r) => r.threshold === 3)?.firedCount, 2);
    assert.equal(rows.find((r) => r.threshold === 4)?.firedCount, 1);
    assert.equal(rows.find((r) => r.threshold === 4)?.suppressedByReason.topic_cooldown, 1);
    assert.equal(rows.find((r) => r.threshold === 5)?.firedCount, 0);

    assert.equal(lintCardCopy({ gist: 'Clean gist', script: 'Short crisp sentence.', cardType: 'value_pitch' }).within2SecBudget, true);
    assert.equal(lintCardCopy({ gist: 'Bad — dash', script: 'Has em dash — here.', cardType: 'value_pitch' }).hasEmDash, true);

    const md = formatEvalReportMarkdown({
      bundleId: '2026-12-11_test',
      title: 'Test Call',
      projectName: 'contoso',
      durationMin: 30,
      totalUtterances: 2,
      probesEvaluated: 3,
      stage1Model: 'gemini-3.5-flash-lite',
      stage2Model: 'gemini-4-hydrogen',
      activeThreshold: 4,
      sweep: rows,
      generatedCards: [],
      borderlineSuppressed: [],
    });
    assert.match(md, /Threshold Sweep/);
    assert.match(md, /\| >= 4 \| 1 \|/);
  });
});
