#!/usr/bin/env node
/**
 * Offline Transcript Replay & Threshold-Tuning Eval Harness.
 *
 * Replays any saved completed/YYYY-MM-DD_<eventId>/ bundle through the exact
 * production Two-Stage Proactive Engine (Stage-1 Flash-Lite scorer + anti-spam
 * cooldowns + Stage-2 Gemini 4 Hydrogen cards) and optionally runs an offline
 * Gemini 4 Neon Judge pass to surface missed opportunities and false positives.
 *
 * Usage:
 *   npm run eval:replay -- --bundle ~/.sidekick/bridge/completed/<folder> --stage1-only --sweep 3,4,5
 *   npm run eval:replay -- --bundle ~/.sidekick/bridge/completed/<folder> --threshold 4 --judge --out ./eval-report.md
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { CardType } from '../types.ts';
import { parseCard } from '../lib/cardProtocol.ts';
import {
  formatEvalReportMarkdown,
  lintCardCopy,
  loadCompletedBundle,
  segmentsToUtterances,
  sweepThresholds,
  type OfflineJudgeReport,
  type ReplayEvalReport,
  type ReplayGeneratedCard,
  type ScoredProbeEvent,
} from '../lib/eval/replay.ts';
import {
  PROACTIVE_ADVICE_MODEL,
  PROACTIVE_SCORER_MODEL,
  resolveNativeThinkingLevel,
} from '../lib/grounding.ts';
import {
  CARD_TYPES,
  DEFAULT_PROACTIVE_POLICY,
  normalizeTopicKey,
  RECENT_CARDS_LIMIT,
  shouldProbeProactive,
  type CompactRecentCard,
} from '../lib/proactivePolicy.ts';
import {
  adviceSystemPrompt,
  adviceUserPrompt,
  proactiveScoreSystemPrompt,
  proactiveScoreUserPrompt,
} from '../lib/prompts.ts';
import { isSentinel } from '../lib/streamGate.ts';
import { clampText, wordCount } from '../lib/text.ts';
import { isQuestion } from '../lib/triggerPolicy.ts';

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return flags;
}

function findNewestBundle(): string {
  const candidates = [
    path.join(process.env.SIDEKICK_DATA_DIR?.trim() || path.join(os.homedir(), '.sidekick'), 'bridge', 'completed'),
  ];
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    const dirs = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, full: path.join(dir, e.name), mtime: fs.statSync(path.join(dir, e.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (dirs[0]) return dirs[0].full;
  }
  throw new Error('No completed meeting bundles found. Pass --bundle <path/to/completed/YYYY-MM-DD_eventId>.');
}

const SCORE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    score: { type: Type.INTEGER },
    card_type: { type: Type.STRING, enum: ['none', ...CARD_TYPES] },
    topic_key: { type: Type.STRING },
    angle: { type: Type.STRING },
  },
  required: ['score', 'card_type', 'topic_key', 'angle'],
};

const JUDGE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    missedOpportunities: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          offset_sec: { type: Type.INTEGER },
          type: { type: Type.STRING },
          quote: { type: Type.STRING },
          why: { type: Type.STRING },
        },
        required: ['offset_sec', 'type', 'quote', 'why'],
      },
    },
    falsePositives: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          offset_sec: { type: Type.INTEGER },
          gist: { type: Type.STRING },
          why: { type: Type.STRING },
        },
        required: ['offset_sec', 'gist', 'why'],
      },
    },
    suggestedImprovements: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: ['missedOpportunities', 'falsePositives', 'suggestedImprovements'],
};

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) {
    console.error('Missing GEMINI_API_KEY in environment or .env.local.');
    process.exit(1);
  }

  const bundlePath = typeof flags.bundle === 'string' ? expandHome(flags.bundle) : findNewestBundle();
  const threshold = Math.min(5, Math.max(1, Number(flags.threshold ?? 4) || 4));
  const sweepList = typeof flags.sweep === 'string'
    ? flags.sweep.split(',').map((n) => Number(n.trim())).filter((n) => Number.isFinite(n) && n >= 1 && n <= 5)
    : [3, 4, 5];
  if (!sweepList.includes(threshold)) sweepList.push(threshold);
  sweepList.sort((a, b) => a - b);

  const stage1Only = Boolean(flags['stage1-only']);
  const runJudge = Boolean(flags.judge);
  const maxProbes = Math.max(1, Math.min(200, Number(flags['max-probes'] ?? 60) || 60));
  const stage1Model = typeof flags['stage1-model'] === 'string' ? flags['stage1-model'] : PROACTIVE_SCORER_MODEL;
  const stage2Model = typeof flags['stage2-model'] === 'string' ? flags['stage2-model'] : PROACTIVE_ADVICE_MODEL;
  const memoryText =
    typeof flags.memory === 'string' && fs.existsSync(expandHome(flags.memory))
      ? fs.readFileSync(expandHome(flags.memory), 'utf8').slice(0, 60_000)
      : '';

  const bundle = loadCompletedBundle(bundlePath);
  const utterances = segmentsToUtterances(bundle.segments, bundle.startedAt);
  const ai = new GoogleGenAI({ apiKey });

  console.error(
    `[eval-replay] Loaded "${bundle.title}" (${Math.round(bundle.durationMs / 60_000)} min, ${utterances.length} turns). Running Stage-1 (${stage1Model})...`,
  );

  // Build candidate probe windows mirroring production triggerEngine cadence.
  const scoredEvents: ScoredProbeEvent[] = [];
  let wordsSinceProbe = 0;
  let lastProbeAt = 0;
  const runningHistory: CompactRecentCard[] = [];

  for (let i = 0; i < utterances.length && scoredEvents.length < maxProbes; i++) {
    const u = utterances[i]!;
    if (u.channel !== 'them') continue;
    wordsSinceProbe += wordCount(u.text);

    // Explicit questions bypass Stage-1 in production; note them separately or probe non-questions.
    if (isQuestion(u.text) && wordCount(u.text) >= 5) {
      scoredEvents.push({
        utterance: u,
        kind: 'question_bypass',
        result: {
          score: 5,
          cardType: 'direct_question',
          topicKey: normalizeTopicKey(u.text.split(/\s+/).slice(0, 4).join(' ')) || 'direct-question',
          angle: clampText(u.text, 120),
          latencyMs: 0,
        },
      });
      wordsSinceProbe = 0;
      continue;
    }

    if (
      !shouldProbeProactive(
        {
          channel: u.channel,
          micOnly: false,
          text: u.text,
          wordsSinceLastProbe: wordsSinceProbe,
          now: u.endMs,
          lastProbeAt,
          lastProactiveCardAt: 0, // sweep handles global cooldown per threshold
          busy: false,
          probeInFlight: false,
        },
        DEFAULT_PROACTIVE_POLICY,
      )
    ) {
      continue;
    }

    lastProbeAt = u.endMs;
    wordsSinceProbe = 0;

    const recentSlice = utterances
      .slice(Math.max(0, i - 6), i + 1)
      .map((t) => `[${Math.floor(t.meetingOffsetSec / 60)}:${String(t.meetingOffsetSec % 60).padStart(2, '0')}] ${t.speaker}: ${t.text}`)
      .join('\n');

    const t0 = Date.now();
    try {
      const resp = await ai.models.generateContent({
        model: stage1Model,
        contents: proactiveScoreUserPrompt({
          projectGoal: bundle.meetingFocus,
          recentTranscript: recentSlice.slice(-3_200),
          triggerUtterance: u.text.slice(0, 1_200),
          speaker: u.speaker,
          recentCards: runningHistory.slice(-RECENT_CARDS_LIMIT),
          elapsedMin: u.meetingOffsetSec / 60,
        }),
        config: {
          systemInstruction: proactiveScoreSystemPrompt(),
          responseMimeType: 'application/json',
          responseSchema: SCORE_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          maxOutputTokens: 256,
        },
      });
      const latencyMs = Math.max(0, Date.now() - t0);
      const parsed = JSON.parse(resp.text ?? '{}') as {
        score?: number;
        card_type?: string;
        topic_key?: string;
        angle?: string;
      };
      const score = Math.min(5, Math.max(1, Math.round(Number(parsed.score) || 1)));
      const cardType = (CARD_TYPES as readonly string[]).includes(String(parsed.card_type))
        ? (parsed.card_type as CardType)
        : 'none';
      const topicKey = normalizeTopicKey(parsed.topic_key);
      const angle = clampText(parsed.angle, 180);

      scoredEvents.push({
        utterance: u,
        kind: 'stage1_probe',
        result: { score, cardType, topicKey, angle, latencyMs },
      });
      if (score >= threshold && cardType !== 'none') {
        runningHistory.push({ cardType, topicKey, gist: angle || clampText(u.text, 100) });
      }
    } catch (err) {
      console.error(`[eval-replay] Stage-1 probe failed at ${u.meetingOffsetSec}s: ${err instanceof Error ? err.name : typeof err}`);
    }
  }

  const { rows, decisionsByThreshold } = sweepThresholds(scoredEvents, sweepList, bundle.durationMs);
  const activeDecisions = decisionsByThreshold.get(threshold) ?? [];

  const borderlineSuppressed = activeDecisions
    .filter((d) => !d.fired && (d.event.result.score >= 3 || d.reason !== 'below_threshold'))
    .map((d) => ({
      offsetSec: d.event.utterance.meetingOffsetSec,
      speaker: d.event.utterance.speaker,
      score: Math.round(d.event.result.score),
      candidateType: d.event.result.cardType,
      topicKey: d.event.result.topicKey,
      reason: d.reason ?? 'below_threshold',
      excerpt: clampText(d.event.utterance.text, 180),
    }));

  const generatedCards: ReplayGeneratedCard[] = [];
  if (!stage1Only) {
    const firedEvents = activeDecisions.filter((d) => d.fired && d.event.kind === 'stage1_probe');
    console.error(`[eval-replay] Generating ${firedEvents.length} Stage-2 proactive cards on ${stage2Model}...`);
    const s2System = adviceSystemPrompt({
      projectGoal: bundle.meetingFocus,
      projectMemory: memoryText,
      verified: false,
    });
    const level = resolveNativeThinkingLevel(stage2Model);
    const s2History: CompactRecentCard[] = [];

    for (const d of firedEvents) {
      const u = d.event.utterance;
      const cardType = d.event.result.cardType as CardType;
      const contextWindow = utterances
        .slice(Math.max(0, u.index - 12), u.index + 1)
        .map((t) => `[${Math.floor(t.meetingOffsetSec / 60)}:${String(t.meetingOffsetSec % 60).padStart(2, '0')}] ${t.speaker}: ${t.text}`)
        .join('\n\n');
      const tStart = Date.now();
      let ttftMs: number | null = null;
      let cachedTokens: number | null = null;
      let raw = '';
      try {
        const stream = await ai.models.generateContentStream({
          model: stage2Model,
          contents: adviceUserPrompt({
            transcript: contextWindow.slice(-16_000),
            trigger: 'proactive',
            cardType,
            score: d.event.result.score,
            triggerAngle: d.event.result.angle,
            askedBy: u.speaker,
            recentCards: s2History.slice(-RECENT_CARDS_LIMIT),
            elapsedMin: u.meetingOffsetSec / 60,
          }),
          config: {
            systemInstruction: s2System,
            thinkingConfig: { thinkingLevel: ThinkingLevel[level] },
            maxOutputTokens: 1200,
          },
        });
        for await (const chunk of stream) {
          if (chunk.text) {
            if (ttftMs === null) ttftMs = Math.max(0, Date.now() - tStart);
            raw += chunk.text;
          }
          const c = chunk.usageMetadata?.cachedContentTokenCount;
          if (typeof c === 'number' && c > 0) cachedTokens = c;
        }
      } catch (err) {
        console.error(`[eval-replay] Stage-2 failed at ${u.meetingOffsetSec}s: ${err instanceof Error ? err.name : typeof err}`);
        continue;
      }

      const suppressedByStage2 = !raw.trim() || isSentinel(raw);
      const parsed = suppressedByStage2 ? null : parseCard(raw, { final: true });
      const gist = parsed?.gist ?? '';
      const script = parsed?.script ?? '';
      const s1Ms = d.event.result.latencyMs ?? 0;
      const card: ReplayGeneratedCard = {
        offsetSec: u.meetingOffsetSec,
        speaker: u.speaker,
        triggerExcerpt: clampText(u.text, 220),
        cardType: parsed?.cardType ?? cardType,
        score: Math.round(d.event.result.score),
        topicKey: d.event.result.topicKey,
        angle: d.event.result.angle,
        stage1Ms: s1Ms,
        stage2TtftMs: ttftMs,
        e2eFirstTokenMs: ttftMs !== null ? s1Ms + ttftMs : null,
        cachedTokens,
        gist,
        script,
        suppressedByStage2,
        lint: lintCardCopy({ gist, script, cardType: parsed?.cardType ?? cardType }),
      };
      generatedCards.push(card);
      if (!suppressedByStage2 && gist) {
        s2History.push({ cardType: card.cardType, topicKey: card.topicKey, gist, script });
      }
    }
  }

  let judge: OfflineJudgeReport | null = null;
  if (runJudge) {
    console.error('[eval-replay] Running offline Judge audit on gemini-4-neon...');
    const compactTranscript = utterances
      .map((u) => `[${u.meetingOffsetSec}s] ${u.speaker}: ${u.text}`)
      .join('\n')
      .slice(0, 45_000);
    const firedSummary = (generatedCards.length
      ? generatedCards.map((c) => ({ offset_sec: c.offsetSec, type: c.cardType, gist: c.gist, script: c.script }))
      : activeDecisions
          .filter((d) => d.fired)
          .map((d) => ({ offset_sec: d.event.utterance.meetingOffsetSec, type: d.event.result.cardType, gist: d.event.result.angle }))
    );
    const resp = await ai.models.generateContent({
      model: 'gemini-4-neon',
      contents: `MEETING GOAL:\n${bundle.meetingFocus || 'General live meeting.'}\n\nFIRED CARDS:\n${JSON.stringify(firedSummary, null, 2)}\n\nTRANSCRIPT:\n${compactTranscript}`,
      config: {
        systemInstruction:
          'You audit an AI meeting copilot replay for a professional in a live meeting. Identify up to 5 genuinely high-value MISSED opportunities (where the user should have shared a relevant capability/idea from their context, caught goal drift, or flagged a technical/delivery risk), up to 5 FALSE POSITIVE noisy cards, and 2-4 concise prompt/threshold suggestions for human review.',
        responseMimeType: 'application/json',
        responseSchema: JUDGE_SCHEMA,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        maxOutputTokens: 2048,
      },
    });
    try {
      judge = JSON.parse(resp.text ?? 'null') as OfflineJudgeReport;
    } catch {
      judge = null;
    }
  }

  const report: ReplayEvalReport = {
    bundleId: path.basename(bundle.bundleDir),
    title: bundle.title,
    projectName: bundle.projectName,
    durationMin: Math.round(bundle.durationMs / 60_000),
    totalUtterances: utterances.length,
    probesEvaluated: scoredEvents.length,
    stage1Model,
    stage2Model,
    activeThreshold: threshold,
    sweep: rows,
    generatedCards,
    borderlineSuppressed,
    ...(judge ? { judge } : {}),
  };

  const md = formatEvalReportMarkdown(report);
  if (typeof flags.out === 'string') {
    const outPath = path.resolve(expandHome(flags.out));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, md, 'utf8');
    fs.writeFileSync(`${outPath}.json`, JSON.stringify(report, null, 2), 'utf8');
    console.error(`[eval-replay] Wrote report to ${outPath} and ${outPath}.json`);
  } else {
    process.stdout.write(`${md}\n`);
  }
}

void main().catch((err) => {
  console.error(`[eval-replay] Failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
