#!/usr/bin/env node
// End-of-day Sidekick Self-Evaluation & Staged Improvement Loop.
//
// Reads all completed meeting bundles for a day from ~/.sidekick/bridge/completed/,
// audits quantitative performance + LLM consultant-quality metrics (Accuracy, User Voice,
// False Calls/Claims, Missed Shine Moments, Latency Fit), and stages concrete prompt/config
// improvement proposals into ~/.sidekick/staged-improvements/<YYYY-MM-DD>/ for human review.
//
// Safety: NEVER auto-edits repository code or prompts. Every proposal lands with
// `status: "pending_review"`.
//
// Usage:
//   npm run eval:daily
//   npm run eval:daily -- --date 2026-12-14
//   npm run eval:daily -- --no-llm
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { localDayKey } from '../lib/dayKey.ts';
import {
  computeCallMetrics,
  computeDailyAggregate,
  renderDailyReportMarkdown,
  type CallQualityReview,
  type CallQuantMetrics,
  type LoadedCallBundle,
  type StagedProposal,
} from '../lib/eval/dailyMetrics.ts';
import { sanitizeBrainTelemetry, sanitizeCallTelemetry, sanitizeCardTelemetry, sanitizeSuppressedTelemetry } from '../lib/telemetry.ts';

interface CliArgs {
  date?: string;
  completedDir: string;
  outRootDir: string;
  model: string;
  noLlm: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const dataDir = process.env.SIDEKICK_DATA_DIR?.trim()
    ? path.resolve(process.env.SIDEKICK_DATA_DIR.trim())
    : path.resolve(os.homedir(), '.sidekick');
  const out: CliArgs = {
    completedDir: path.join(dataDir, 'bridge', 'completed'),
    outRootDir: path.join(dataDir, 'staged-improvements'),
    model: process.env.SELF_EVAL_MODEL?.trim() || 'gemini-4-neon',
    noLlm: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date' && argv[i + 1]) out.date = argv[++i];
    else if (a === '--dir' && argv[i + 1]) out.completedDir = path.resolve(argv[++i]!);
    else if (a === '--out-dir' && argv[i + 1]) out.outRootDir = path.resolve(argv[++i]!);
    else if (a === '--model' && argv[i + 1]) out.model = argv[++i]!;
    else if (a === '--no-llm') out.noLlm = true;
  }
  return out;
}

const BUNDLE_RE = /^(\d{4}-\d{2}-\d{2})_([a-zA-Z0-9_-]{1,200})$/;

function loadBundlesForDate(completedDir: string, targetDate?: string): { date: string; bundles: LoadedCallBundle[] } {
  if (!fs.existsSync(completedDir)) {
    return { date: targetDate ?? localDayKey(), bundles: [] };
  }
  const allDirs = fs
    .readdirSync(completedDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && BUNDLE_RE.test(d.name))
    .map((d) => d.name)
    .sort();

  const today = localDayKey();
  let date = targetDate;
  if (!date) {
    const todayMatches = allDirs.filter((d) => d.startsWith(`${today}_`));
    if (todayMatches.length > 0) {
      date = today;
    } else if (allDirs.length > 0) {
      // Fallback to most recent date present on disk when run after midnight.
      date = BUNDLE_RE.exec(allDirs[allDirs.length - 1]!)?.[1] ?? today;
    } else {
      date = today;
    }
  }

  const bundles: LoadedCallBundle[] = [];
  for (const name of allDirs) {
    const m = BUNDLE_RE.exec(name);
    if (!m || m[1] !== date) continue;
    const dir = path.join(completedDir, name);
    const txJsonPath = path.join(dir, 'transcript.json');
    const txTxtPath = path.join(dir, 'transcript.txt');
    const ledgerPath = path.join(dir, 'ledger.json');
    const notesPath = path.join(dir, 'notes.md');

    let txMeta: Record<string, unknown> = {};
    if (fs.existsSync(txJsonPath)) {
      try {
        txMeta = JSON.parse(fs.readFileSync(txJsonPath, 'utf8')) as Record<string, unknown>;
      } catch {
        txMeta = {};
      }
    }

    let ledgerRaw: Record<string, unknown> = {};
    if (fs.existsSync(ledgerPath)) {
      try {
        ledgerRaw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
      } catch {
        ledgerRaw = {};
      }
    }

    const transcript = fs.existsSync(txTxtPath) ? fs.readFileSync(txTxtPath, 'utf8') : '';
    const notes = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : '';
    const durationMs = typeof txMeta.durationMs === 'number' && txMeta.durationMs > 0 ? txMeta.durationMs : 0;

    bundles.push({
      bundleName: name,
      date: m[1]!,
      id: m[2]!,
      title: typeof txMeta.title === 'string' && txMeta.title.trim() ? txMeta.title.trim() : name,
      projectName: typeof txMeta.projectName === 'string' && txMeta.projectName.trim() ? txMeta.projectName.trim() : 'unknown',
      durationMin: durationMs > 0 ? durationMs / 60_000 : 0,
      transcript,
      notes,
      meetingFocus: typeof txMeta.meetingFocus === 'string' ? txMeta.meetingFocus : '',
      cards: sanitizeCardTelemetry(ledgerRaw.cardTelemetry),
      suppressed: sanitizeSuppressedTelemetry(ledgerRaw.suppressedTriggers),
      brainTelemetry: sanitizeBrainTelemetry(ledgerRaw.brainTelemetry),
      callTelemetry: sanitizeCallTelemetry(ledgerRaw.callTelemetry),
    });
  }

  return { date, bundles };
}

function compactTranscriptForJudge(transcript: string, maxChars = 36_000): string {
  const t = transcript.trim();
  if (t.length <= maxChars) return t;
  const head = t.slice(0, Math.floor(maxChars * 0.45));
  const tail = t.slice(-Math.floor(maxChars * 0.5));
  return `${head}\n\n[... middle transcript trimmed for token budget ...]\n\n${tail}`;
}

const CALL_REVIEW_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    overall_summary: { type: Type.STRING },
    scores: {
      type: Type.OBJECT,
      properties: {
        answer_quality: { type: Type.INTEGER },
        user_voice: { type: Type.INTEGER },
        precision_no_false_calls: { type: Type.INTEGER },
        recall_missed_moments: { type: Type.INTEGER },
        latency_fit: { type: Type.INTEGER },
      },
      required: ['answer_quality', 'user_voice', 'precision_no_false_calls', 'recall_missed_moments', 'latency_fit'],
    },
    best_cards: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          card_id: { type: Type.STRING },
          why_good: { type: Type.STRING },
        },
        required: ['card_id', 'why_good'],
      },
    },
    false_calls_and_claims: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          card_id: { type: Type.STRING },
          issue_type: {
            type: Type.STRING,
            enum: ['false_claim', 'false_call', 'ai_slop_voice', 'too_slow_stale', 'duplicate'],
          },
          what_went_wrong: { type: Type.STRING },
          suggested_rewrite: { type: Type.STRING },
        },
        required: ['card_id', 'issue_type', 'what_went_wrong', 'suggested_rewrite'],
      },
    },
    missed_opportunities: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          timestamp: { type: Type.STRING },
          speaker: { type: Type.STRING },
          excerpt: { type: Type.STRING },
          what_sidekick_should_have_said: { type: Type.STRING },
        },
        required: ['timestamp', 'speaker', 'excerpt', 'what_sidekick_should_have_said'],
      },
    },
    voice_antipatterns: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: [
    'overall_summary',
    'scores',
    'best_cards',
    'false_calls_and_claims',
    'missed_opportunities',
    'voice_antipatterns',
  ],
};

const PROPOSALS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    proposals: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          priority: { type: Type.STRING, enum: ['P0', 'P1', 'P2'] },
          category: {
            type: Type.STRING,
            enum: [
              'voice_humanization',
              'accuracy_grounding',
              'false_call_reduction',
              'missed_opportunity',
              'latency_optimization',
            ],
          },
          title: { type: Type.STRING },
          target_file: { type: Type.STRING },
          evidence: { type: Type.STRING },
          proposed_change: { type: Type.STRING },
          expected_impact: { type: Type.STRING },
          risk: { type: Type.STRING },
        },
        required: [
          'priority',
          'category',
          'title',
          'target_file',
          'evidence',
          'proposed_change',
          'expected_impact',
          'risk',
        ],
      },
    },
  },
  required: ['proposals'],
};

async function generateJsonWithRetry<T>(
  ai: GoogleGenAI,
  model: string,
  prompt: string,
  responseSchema: Record<string, unknown>,
  maxOutputTokens = 16_384,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema,
          thinkingConfig: { thinkingLevel: ThinkingLevel?.LOW ?? ('LOW' as ThinkingLevel) },
          maxOutputTokens,
        },
      });
      const raw = (resp.text ?? '').trim();
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      return JSON.parse(cleaned) as T;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function judgeCall(
  ai: GoogleGenAI,
  model: string,
  call: LoadedCallBundle,
  metrics: CallQuantMetrics,
): Promise<CallQualityReview> {
  const cardsForJudge = call.cards.slice(0, 60).map((c) => ({
    id: c.id,
    offset_sec: c.meeting_offset_sec,
    trigger: c.trigger_reason,
    type: c.card_type,
    model: c.model,
    latency_ms: c.latency_ms,
    grounding: c.grounding,
    feedback: c.user_feedback,
    used_in_speech: Boolean(c.used_in_speech?.matched),
    trigger_excerpt: c.trigger_excerpt,
    gist: c.card_gist,
    script: c.card_text,
  }));

  const suppressedSample = call.suppressed
    .filter((s) => s.score >= 3 || s.suppression_reason === 'stage2_no_action')
    .slice(0, 15)
    .map((s) => ({
      offset_sec: s.meeting_offset_sec,
      speaker: s.speaker,
      score: s.score,
      reason: s.suppression_reason,
      excerpt: s.trigger_excerpt,
    }));

  const prompt = `You are evaluating Sidekick, a live meeting teleprompter built for one professional (any role or industry) to read from during live meetings.
Critically audit how Sidekick performed on this real call. Be brutally honest and specific.

EVALUATION RUBRIC (1-5 integer scores):
1. answer_quality: Were the answers accurate and grounded in authoritative sources, the project memory, and account facts? Flag ANY false claim, hallucination, or wrong ownership assumption.
2. user_voice: Did the spoken scripts sound like a natural, senior human consultant talking directly to peers (the user's own voice: crisp, direct, BLUF, zero em dashes, zero corporate fluff, zero robotic AI phrasing)? Flag any "AI slop" wording.
3. precision_no_false_calls: Did Sidekick stay quiet when it should have? Flag false calls, duplicates, answered-too-late cards, or cards triggered on filler.
4. recall_missed_moments: Reading the transcript, did Sidekick catch high-leverage moments where the user could shine with a relevant insight or offering, catch an unspoken risk, or stop scope drift?
5. latency_fit: Given p50=${metrics.p50LatencyMs ?? 'n/a'}ms and p95=${metrics.p95LatencyMs ?? 'n/a'}ms, were cards fast enough to read live before the room moved on?

MEETING: ${call.title} (Project: ${call.projectName}, Duration: ${metrics.durationMin} min)
MEETING FOCUS:
${call.meetingFocus.slice(0, 2_500) || '(none)'}

MEETING SUMMARY / NOTES EXCERPT:
${call.notes.slice(0, 3_000) || '(none)'}

CARDS GENERATED (${cardsForJudge.length} of ${call.cards.length}):
${JSON.stringify(cardsForJudge, null, 2)}

BORDERLINE SUPPRESSED TRIGGERS:
${JSON.stringify(suppressedSample, null, 2)}

TRANSCRIPT:
${compactTranscriptForJudge(call.transcript)}

Return strict JSON matching the schema. Keep rewrites to 1-2 crisp, natural first-person spoken sentences with zero em dashes. Cap best_cards to 3, false_calls_and_claims to 6, missed_opportunities to 4, voice_antipatterns to 5.`;

  const parsed = await generateJsonWithRetry<Omit<CallQualityReview, 'bundle_name' | 'title'>>(
    ai,
    model,
    prompt,
    CALL_REVIEW_SCHEMA,
    16_384,
  );
  return {
    bundle_name: call.bundleName,
    title: call.title,
    overall_summary: parsed.overall_summary || 'No summary returned.',
    scores: parsed.scores ?? {
      answer_quality: 3,
      user_voice: 3,
      precision_no_false_calls: 3,
      recall_missed_moments: 3,
      latency_fit: 3,
    },
    best_cards: Array.isArray(parsed.best_cards) ? parsed.best_cards.slice(0, 3) : [],
    false_calls_and_claims: Array.isArray(parsed.false_calls_and_claims) ? parsed.false_calls_and_claims.slice(0, 6) : [],
    missed_opportunities: Array.isArray(parsed.missed_opportunities) ? parsed.missed_opportunities.slice(0, 4) : [],
    voice_antipatterns: Array.isArray(parsed.voice_antipatterns) ? parsed.voice_antipatterns.slice(0, 5) : [],
  };
}

async function synthesizeProposals(
  ai: GoogleGenAI,
  model: string,
  date: string,
  metrics: readonly CallQuantMetrics[],
  reviews: readonly CallQualityReview[],
): Promise<StagedProposal[]> {
  const prompt = `You are the Principal Engineer improving the Sidekick live meeting copilot based on today's (${date}) end-of-day call audits.
Synthesize the top 3 to 6 highest-leverage, concrete, staged improvement proposals.

ALLOWED TARGET FILES:
- lib/prompts.ts (teleprompter voice, BLUF rules, spoken-text hygiene, Stage-1 scorer rubric)
- lib/proactivePolicy.ts (1-5 threshold, per-topic cooldowns, dedupe, pacing)
- lib/triggerPolicy.ts (question detection, rhetorical filter, timer cadence)
- lib/grounding.ts (model routing, live Google Search gating)
- lib/brain/coldSearch.ts (FTS5 term extraction, chunk ranking & formatting)
- lib/coachPrompt.ts (Coach opt-K fact-checking & voice)

TODAY'S QUANTITATIVE METRICS:
${JSON.stringify(metrics, null, 2)}

TODAY'S PER-CALL QUALITY AUDITS:
${JSON.stringify(reviews, null, 2)}

Produce 3 to 6 concrete, non-overlapping proposals ranked P0 > P1 > P2. Every proposal MUST cite specific calls/cards/metrics as evidence and specify an exact rule, threshold, or code tweak ready for human review.`;

  const parsed = await generateJsonWithRetry<{ proposals?: Array<Omit<StagedProposal, 'id' | 'status'>> }>(
    ai,
    model,
    prompt,
    PROPOSALS_SCHEMA,
    16_384,
  );
  const rawList = Array.isArray(parsed.proposals) ? parsed.proposals : [];
  return rawList.slice(0, 6).map((p, idx) => ({
    id: `${date}-P${idx + 1}`,
    status: 'pending_review' as const,
    priority: p.priority,
    category: p.category,
    title: p.title,
    target_file: p.target_file,
    evidence: p.evidence,
    proposed_change: p.proposed_change,
    expected_impact: p.expected_impact,
    risk: p.risk,
  }));
}

function appendDailyHistory(historyPath: string, entry: Record<string, unknown>, date: string): void {
  let existingLines: string[] = [];
  if (fs.existsSync(historyPath)) {
    existingLines = fs
      .readFileSync(historyPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => {
        if (!line.trim()) return false;
        try {
          const parsed = JSON.parse(line) as { date?: string };
          return parsed.date !== date;
        } catch {
          return true;
        }
      });
  }
  existingLines.push(JSON.stringify(entry));
  const tmp = `${historyPath}.tmp`;
  fs.writeFileSync(tmp, `${existingLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, historyPath);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { date, bundles } = loadBundlesForDate(args.completedDir, args.date);
  if (bundles.length === 0) {
    console.log(`[daily-self-eval] No completed call bundles found for ${date} in ${args.completedDir}.`);
    process.exit(0);
  }

  console.log(`[daily-self-eval] Auditing ${bundles.length} call(s) for ${date} from ${args.completedDir}...`);
  const callMetrics = bundles.map(computeCallMetrics);
  const aggregate = computeDailyAggregate(date, bundles);

  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  const runLlm = !args.noLlm && Boolean(apiKey);
  const reviews: CallQualityReview[] = [];
  let proposals: StagedProposal[] = [];

  if (runLlm && apiKey) {
    const ai = new GoogleGenAI({ apiKey });
    // Judge calls in parallel batches of 3 for fast end-of-day completion.
    const eligible = bundles
      .map((b, i) => ({ b, m: callMetrics[i]!, idx: i }))
      .filter(({ b }) => b.cards.length > 0 || b.transcript.trim().length > 0);
    const results: Array<CallQualityReview | null> = new Array(eligible.length).fill(null);
    const CONCURRENCY = 3;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, eligible.length) }, async () => {
      while (cursor < eligible.length) {
        const myPos = cursor++;
        const { b, m } = eligible[myPos]!;
        console.log(`[daily-self-eval] Judging (${myPos + 1}/${eligible.length}): ${b.title} (${b.cards.length} cards)...`);
        try {
          results[myPos] = await judgeCall(ai, args.model, b, m);
        } catch (err) {
          console.error(`[daily-self-eval] Judge failed for ${b.bundleName}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
    await Promise.all(workers);
    for (const r of results) {
      if (r) reviews.push(r);
    }
    if (reviews.length > 0) {
      console.log(`[daily-self-eval] Synthesizing staged improvement proposals with ${args.model}...`);
      try {
        proposals = await synthesizeProposals(ai, args.model, date, callMetrics, reviews);
      } catch (err) {
        console.error(`[daily-self-eval] Proposal synthesis failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (!args.noLlm) {
    console.warn('[daily-self-eval] GEMINI_API_KEY not set — writing quantitative audit only.');
  }

  const generatedAtIso = new Date().toISOString();
  const outDir = path.join(args.outRootDir, date);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const reportMd = renderDailyReportMarkdown({
    date,
    generatedAtIso,
    judgeModel: runLlm ? args.model : null,
    aggregate,
    callMetrics,
    reviews,
    proposals,
  });

  const reportPath = path.join(outDir, 'daily-report.md');
  const proposalsPath = path.join(outDir, 'staged-proposals.json');
  const historyPath = path.join(args.outRootDir, 'history.jsonl');

  fs.writeFileSync(`${reportPath}.tmp`, reportMd, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(`${reportPath}.tmp`, reportPath);

  const stagedPayload = {
    schemaVersion: 1,
    date,
    generatedAt: generatedAtIso,
    status: 'pending_review',
    judgeModel: runLlm ? args.model : null,
    aggregate,
    callMetrics,
    reviews,
    proposals,
  };
  fs.writeFileSync(`${proposalsPath}.tmp`, JSON.stringify(stagedPayload, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(`${proposalsPath}.tmp`, proposalsPath);

  const avg = (k: keyof CallQualityReview['scores']) =>
    reviews.length ? Math.round((reviews.reduce((s, r) => s + r.scores[k], 0) / reviews.length) * 100) / 100 : null;

  appendDailyHistory(
    historyPath,
    {
      date,
      generatedAt: generatedAtIso,
      calls: aggregate.callCount,
      cards: aggregate.totalCards,
      p50LatencyMs: aggregate.p50LatencyMs,
      p95LatencyMs: aggregate.p95LatencyMs,
      p50RetrievalMs: aggregate.p50RetrievalMs,
      adoptionRatePct: aggregate.adoptionRatePct,
      cacheHitRatePct: aggregate.cacheHitRatePct,
      avgAccuracy: avg('answer_quality'),
      avgUserVoice: avg('user_voice'),
      avgPrecision: avg('precision_no_false_calls'),
      avgRecall: avg('recall_missed_moments'),
      avgLatencyFit: avg('latency_fit'),
      stagedProposalCount: proposals.length,
    },
    date,
  );

  console.log(`[daily-self-eval] Done!`);
  console.log(`  Report:    ${reportPath}`);
  console.log(`  Proposals: ${proposalsPath} (${proposals.length} pending_review)`);
  console.log(`  History:   ${historyPath}`);
}

void main();
