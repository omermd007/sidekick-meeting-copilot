import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { dedupeProjectMemoryAgainstHotContext } from '../lib/brain/dedupeMemory.ts';
import { formatMetaTrailer, parseCard } from '../lib/cardProtocol.ts';
import {
  computeCallMetrics,
  computeDailyAggregate,
  renderDailyReportMarkdown,
  type LoadedCallBundle,
} from '../lib/eval/dailyMetrics.ts';
import { needsLiveDocsSearch, resolveReactiveGeminiModel } from '../lib/grounding.ts';
import { listCompletedMeetings, saveCompletedMeeting } from '../lib/meetingsStore.ts';
import { matchesTopicCooldown, TOPIC_COOLDOWN_SEC } from '../lib/proactivePolicy.ts';
import { adviceSystemPrompt, PROACTIVE_SCRIPT_MAX_WORDS, proactiveScoreSystemPrompt, SCRIPT_MAX_WORDS } from '../lib/prompts.ts';
import { buildCallTelemetry, buildCardTelemetry } from '../lib/telemetry.ts';
import { isAddressedToOther, isFillerQuestion, isIncompleteFragment, isQuestion } from '../lib/triggerPolicy.ts';

describe('Fix #1: dedupeProjectMemoryAgainstHotContext', () => {
  it('strips overlapping meeting brief memory while keeping unique custom profile notes and uploaded files', () => {
    const hotPack = [
      '# Tier 1 Hot Account Pack: Acme Northstar (acme-ai)',
      '## Pinned Sync Board',
      '- 2026-12-11 · Vertex AI Agent Engine connects to Cloud Run via PSC-I and Network Attachment.',
      '- 2026-12-10 · 27 non-prod services unblocked and verified in shared VPC.',
      '- 2026-12-09 · Stay advisory on Catalog spec; Spark owns final catalog schema.',
    ].join('\n');

    const customUniqueBlock = [
      '# Personal Custom Notes for This Workshop',
      '- Remember to highlight Omer architecture walkthrough for VP Engineering next Tuesday.',
      '- Keep Q&A crisp on BigQuery data mesh governance.',
    ].join('\n');

    const duplicateBriefBlock = [
      '# Acme Sync Board',
      '- 2026-12-11 · Vertex AI Agent Engine connects to Cloud Run via PSC-I and Network Attachment.',
      '- 2026-12-10 · 27 non-prod services unblocked and verified in shared VPC.',
      '- 2026-12-09 · Stay advisory on Catalog spec; Spark owns final catalog schema.',
    ].join('\n');

    const uploadedFilesBlock = [
      '### Uploaded Project Files:',
      '--- File: diagram.md ---',
      '- 2026-12-11 · Vertex AI Agent Engine connects to Cloud Run via PSC-I and Network Attachment.',
    ].join('\n');

    const combined = `${customUniqueBlock}\n\n---\n\n${duplicateBriefBlock}\n\n---\n\n${uploadedFilesBlock}`;
    const res = dedupeProjectMemoryAgainstHotContext(combined, hotPack);

    assert.equal(res.deduped, true);
    assert.ok(res.removedChars > 150);
    assert.ok(res.memory.includes('Personal Custom Notes for This Workshop'));
    assert.ok(res.memory.includes('### Uploaded Project Files:'));
    assert.ok(!res.memory.includes('# Acme Sync Board'));
  });
});

describe('Fix #2 & #3: smart Search gating and fast reactive model routing', () => {
  it('gates live Google Search to real GCP technical/spec/quota questions and skips routine project questions', () => {
    // Should NOT trigger slow 14s Google Search:
    assert.equal(needsLiveDocsSearch('Speaker 1: Who owns the agency-ai-automation project appeal due Dec 16?'), false);
    assert.equal(needsLiveDocsSearch('Speaker 2: Did Alex finish moving the sentinel database yet?'), false);
    assert.equal(needsLiveDocsSearch('Speaker 1: Can you share the updated diagram and walk through the timeline tomorrow?'), false);
    assert.equal(needsLiveDocsSearch('Speaker 2: Should we loop in Morgan for Project Owner sign-off on Friday?'), false);

    // SHOULD trigger live Google Search:
    assert.equal(needsLiveDocsSearch('Speaker 2: Does Cloud Storage SDK support resumable uploads with automatic retries?'), true);
    assert.equal(needsLiveDocsSearch('Speaker 2: What is the rate limit and quota for Vertex AI Agent Engine sessions per region?'), true);
    assert.equal(needsLiveDocsSearch('Speaker 1: Can Cloud Run Direct VPC Egress handle inbound traffic from PSC-I?'), true);
    assert.equal(needsLiveDocsSearch('Speaker 2: Should we use pre-signed URLs or IAM resumable uploads for GCS?'), true);
  });

  it('keeps fast reactive Gemini models including Helium without forcing Hydrogen', () => {
    assert.equal(resolveReactiveGeminiModel('google/gemini-4-helium'), 'gemini-4-helium');
    assert.equal(resolveReactiveGeminiModel('google/gemini-3.8-flash'), 'gemini-3.8-flash');
    assert.equal(resolveReactiveGeminiModel('google/gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite');
    assert.equal(resolveReactiveGeminiModel('google/gemini-4-hydrogen'), 'gemini-4-hydrogen');
  });
});

describe('Expanded per-call telemetry & daily self-eval metrics', () => {
  it('round-trips extended CardStreamMeta and CallTelemetrySnapshot into ledger.json', () => {
    const trailer = formatMetaTrailer({
      ttftMs: 1240,
      cachedTokens: 8400,
      inputTokens: 9200,
      outputTokens: 110,
      retrievalMs: 3.7,
      searchAttached: false,
      searchUsed: false,
    });
    const parsed = parseCard(`GIST: Fast answer\nGROUNDING: memory\n---\nYes, keep one Cloud NAT.${trailer}`, { final: true });
    assert.equal(parsed.meta?.ttftMs, 1240);
    assert.equal(parsed.meta?.cachedTokens, 8400);
    assert.equal(parsed.meta?.inputTokens, 9200);
    assert.equal(parsed.meta?.outputTokens, 110);
    assert.equal(parsed.meta?.retrievalMs, 3.7);
    assert.equal(parsed.meta?.searchAttached, false);
    assert.equal(parsed.meta?.searchUsed, false);

    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-call-telemetry-'));
    try {
      const startedAt = Date.now() - 120_000;
      const endedAt = Date.now();
      const cardTelemetry = buildCardTelemetry(
        [
          {
            id: 'card-fast-1',
            reason: 'question_detected',
            cardType: 'direct_question',
            gist: 'Use IAM resumable uploads',
            script: 'Skip pre-signed URLs and use IAM-authenticated GCS resumable uploads.',
            grounding: 'memory',
            createdAt: startedAt + 30_000,
            latencyMs: 1420,
            stage2TtftMs: 1380,
            promptInputTokens: 9200,
            cachedInputTokens: 8400,
            outputTokens: 95,
            queueWaitMs: 15,
            searchAttached: false,
            searchUsed: false,
            retrievalMs: 3.4,
            retrievedChunks: ['Acme Catalog Spec'],
            model: 'google/gemini-3.8-flash',
          },
        ],
        startedAt,
      );
      const callTelemetry = buildCallTelemetry({
        config: {
          selectedModel: 'google/gemini-3.8-flash',
          verifiedMode: true,
          safetyNet: false,
          hotPackSlug: 'acme-ai',
          projectGoal: 'Align on Catalog',
          projectMemory: 'Custom note',
          hotContext: 'Hot pack text',
          briefing: '',
        },
        startedAt,
        endedAt,
        coachAnalyses: [
          {
            id: 'coach-1',
            content: '### Claim & Quota Check\n- Verified.',
            createdAt: startedAt + 60_000,
            focus: 'Check GCS limits',
            model: 'google/gemini-4-neon',
            retrievalMs: 4.1,
            retrievedChunks: ['Acme Catalog Spec'],
          },
        ],
        factCheckAlerts: [
          {
            id: 'fc-1',
            claim: 'Direct VPC Egress handles inbound.',
            correction: 'Direct VPC Egress is outbound-only.',
            say: 'Quick clarification, Direct VPC Egress is outbound-only.',
            createdAt: startedAt + 90_000,
          },
        ],
        chatTurnCount: 2,
      });

      saveCompletedMeeting(
        {
          id: 'evt-telemetry-1',
          title: 'Catalog Review',
          projectName: 'acme-ai',
          startedAt,
          endedAt,
          minutes: '# Notes',
          transcript: '[00:00:30] Speaker 1: Should we use pre-signed URLs?',
          cardTelemetry,
          suppressedTriggers: [],
          callTelemetry,
        },
        tmpData,
      );

      const listed = listCompletedMeetings(tmpData);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.cardTelemetry?.[0]?.prompt_input_tokens, 9200);
      assert.equal(listed[0]?.cardTelemetry?.[0]?.search_attached, false);
      assert.equal(listed[0]?.callTelemetry?.hot_pack_slug, 'acme-ai');
      assert.equal(listed[0]?.callTelemetry?.coach_runs.length, 1);
      assert.equal(listed[0]?.callTelemetry?.fact_check_alerts.length, 1);
      assert.equal(listed[0]?.callTelemetry?.chat_turn_count, 2);
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });

  it('aggregates daily call metrics and renders markdown report cleanly', () => {
    const bundle: LoadedCallBundle = {
      bundleName: '2026-12-14_evt1',
      date: '2026-12-14',
      id: 'evt1',
      title: 'Acme Sync',
      projectName: 'acme-ai',
      durationMin: 30,
      transcript: '[00:01:00] Speaker 1: How do we connect Agent Engine?',
      notes: '# Notes',
      meetingFocus: 'Align on PSC-I',
      cards: [
        {
          id: 'c1',
          card_type: 'direct_question',
          trigger_reason: 'question_detected',
          score: null,
          topic_key: null,
          latency_ms: 1500,
          stage1_latency_ms: null,
          stage2_ttft_ms: 1450,
          cached_input_tokens: 9000,
          retrieval_ms: 3.5,
          search_attached: false,
          search_used: false,
          model: 'google/gemini-3.8-flash',
          verified: false,
          grounding: 'memory',
          trigger_speaker: 'Speaker 1',
          trigger_excerpt: 'How do we connect Agent Engine?',
          card_gist: 'Use PSC-I with Network Attachment',
          card_text: 'Use PSC-I backed by a Network Attachment in your VPC.',
          created_at_ms: 1000,
          meeting_offset_sec: 60,
          user_feedback: 'useful',
          used_in_speech: { matched: true, delay_sec: 8, overlap_score: 0.72, matched_excerpt: 'use PSC-I' },
        },
      ],
      suppressed: [],
    };
    const cm = computeCallMetrics(bundle);
    assert.equal(cm.p50LatencyMs, 1500);
    assert.equal(cm.adoptionRatePct, 100);
    const agg = computeDailyAggregate('2026-12-14', [bundle]);
    assert.equal(agg.totalCards, 1);
    const md = renderDailyReportMarkdown({
      date: '2026-12-14',
      generatedAtIso: '2026-12-14T23:00:00.000Z',
      judgeModel: 'gemini-4-neon',
      aggregate: agg,
      callMetrics: [cm],
      reviews: [],
      proposals: [],
    });
    assert.ok(md.includes('# Sidekick Daily Self-Evaluation Report — 2026-12-14'));
    assert.ok(md.includes('Acme Sync'));
  });
});

describe('2026-12-14 Staged Proposals P1, P3, P4, P5', () => {
  it('P1: 180s topic cooldowns and cross-trigger semantic dedupe catch repeat Cloud NAT / Gemini Agent storms', () => {
    assert.equal(TOPIC_COOLDOWN_SEC.value_pitch, 180);
    assert.equal(TOPIC_COOLDOWN_SEC.decision_drift, 180);
    assert.equal(TOPIC_COOLDOWN_SEC.architecture_risk, 180);

    const now = 500_000;
    const cooldowns = [
      {
        topicKey: 'cloud-nat-shared-vpc',
        tokens: ['cloud', 'nat', 'shared', 'vpc', 'egress', 'private'],
        cardType: 'architecture_risk' as const,
        at: now - 90_000, // 90 s ago — inside 180 s window
        cooldownMs: 180_000,
      },
    ];
    assert.equal(matchesTopicCooldown('Should we keep one Cloud NAT per Shared VPC?', cooldowns, now), true);
    assert.equal(matchesTopicCooldown('What is our BigQuery slot reservation cap?', cooldowns, now), false);
  });

  it('P3: suppresses fillers, mid-sentence fragments, and peer-addressed questions while keeping direct user handoffs', () => {
    // False calls from Dec 14 audit -> all suppressed:
    assert.equal(isFillerQuestion('Sorry?'), true);
    assert.equal(isFillerQuestion('Remember that?'), true);
    assert.equal(isFillerQuestion('Do you wanna take a look at what it looks like right now?'), true);
    assert.equal(isFillerQuestion('Who do we ask?'), true);
    assert.equal(isQuestion('Sorry?'), false);
    assert.equal(isQuestion('Remember that?'), false);
    assert.equal(isQuestion('Do you wanna take a look at what it looks like right now?'), false);
    assert.equal(isQuestion('Can you see my screen?'), false);
    assert.equal(isQuestion('Oh, the new way?'), false);

    assert.equal(isIncompleteFragment('Will you talk to a'), true);
    assert.equal(isIncompleteFragment('is that still'), true);
    assert.equal(isQuestion('Will you talk to a'), false);
    assert.equal(isQuestion('is that still'), false);

    assert.equal(isAddressedToOther('Raj, did you verify the nonprod build?'), true);
    assert.equal(isAddressedToOther('What do you think about the schema, Sam?'), true);
    assert.equal(isQuestion('Raj, did you verify the nonprod build?'), false);
    assert.equal(isQuestion('What do you think about the schema, Sam?'), false);

    // Direct handoffs to the configured user name -> ALWAYS preserved!
    assert.equal(isQuestion('So Alex?', 'Alex'), true);
    assert.equal(isQuestion('Alex, how should we handle the rollout?', 'Alex'), true);
    assert.equal(isQuestion('Alex, how should we handle the rollout?', 'Jordan'), false);
  });

  it('P4 & P5: enforces natural spoken voice, 2 short paragraphs, contractions, bans AI-slop/memo phrasing, forbids hallucinated actions, and boosts SOW/Prod-date guardrails', () => {
    assert.equal(SCRIPT_MAX_WORDS, 120);
    assert.equal(PROACTIVE_SCRIPT_MAX_WORDS, 85);
    const sys = adviceSystemPrompt({ projectGoal: 'Stay advisory', projectMemory: '' });
    assert.match(sys, /2 short spoken paragraphs separated by a blank line/i);
    assert.match(sys, /USE CONTRACTIONS NATURALLY/);
    assert.match(sys, /VOICE CALIBRATION/);
    assert.match(sys, /Spot on/);
    assert.match(sys, /LIVE TRANSCRIPT WINS OVER STALE MEMORY/);
    assert.match(sys, /NEVER claim the user has a file, diagram, slide, or screen ready to share/i);

    const s1 = proactiveScoreSystemPrompt();
    assert.match(s1, /SOW \/ OWNERSHIP DRIFT/);
    assert.match(s1, /UNCOMMITTED PROD \/ LAUNCH DATES/);
  });
});
