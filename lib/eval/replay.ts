// Offline transcript replay & threshold-tuning eval engine (pure helpers + safe bundle loader).
// Replays saved completed/YYYY-MM-DD_<eventId>/ bundles through the exact production
// trigger/anti-spam rules so you can tune the 1-5 bar offline.
import fs from 'node:fs';
import path from 'node:path';
import type {
  CardTelemetryRecord,
  CardType,
  CompletedTranscriptSegment,
  SuppressionReason,
} from '../../types.ts';
import { safeChildPath } from '../meetingsStore.ts';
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
  normalizeTopicKey,
  RECENT_CARDS_LIMIT,
} from '../proactivePolicy.ts';
import { wordCount } from '../text.ts';

export interface LoadedBundle {
  bundleDir: string;
  id: string;
  title: string;
  projectName: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  meetingFocus: string;
  segments: CompletedTranscriptSegment[];
  existingLedger: Record<string, unknown> | null;
  existingCardTelemetry: CardTelemetryRecord[];
}

export interface ReplayUtterance {
  index: number;
  channel: 'you' | 'them';
  speaker: string;
  speakerKey: string;
  text: string;
  startMs: number;
  endMs: number;
  meetingOffsetSec: number;
}

export interface ScoredProbeEvent {
  utterance: ReplayUtterance;
  kind: 'question_bypass' | 'stage1_probe';
  result: Stage1ScoreResult;
}

export interface ThresholdSweepRow {
  threshold: number;
  firedCount: number;
  cardsPerHour: number;
  byType: Record<string, number>;
  suppressedByReason: Record<string, number>;
  p50Stage1Ms: number | null;
  p95Stage1Ms: number | null;
}

export interface ReplayGeneratedCard {
  offsetSec: number;
  speaker: string;
  triggerExcerpt: string;
  cardType: CardType;
  score: number;
  topicKey: string;
  angle: string;
  stage1Ms: number;
  stage2TtftMs: number | null;
  e2eFirstTokenMs: number | null;
  cachedTokens: number | null;
  gist: string;
  script: string;
  suppressedByStage2: boolean;
  lint: CardLintResult;
}

export interface CardLintResult {
  hasEmDash: boolean;
  gistWords: number;
  scriptWords: number;
  within2SecBudget: boolean;
}

export interface OfflineJudgeReport {
  missedOpportunities: Array<{ offset_sec: number; type: string; quote: string; why: string }>;
  falsePositives: Array<{ offset_sec: number; gist: string; why: string }>;
  suggestedImprovements: string[];
}

export interface ReplayEvalReport {
  bundleId: string;
  title: string;
  projectName: string;
  durationMin: number;
  totalUtterances: number;
  probesEvaluated: number;
  stage1Model: string;
  stage2Model: string;
  activeThreshold: number;
  sweep: ThresholdSweepRow[];
  generatedCards: ReplayGeneratedCard[];
  borderlineSuppressed: Array<{
    offsetSec: number;
    speaker: string;
    score: number;
    candidateType: string;
    topicKey: string;
    reason: SuppressionReason;
    excerpt: string;
  }>;
  judge?: OfflineJudgeReport | null;
}

const MAX_BUNDLE_FILE_BYTES = 8_000_000;

/** Safely load a completed meeting bundle (transcript.json + ledger.json). */
export function loadCompletedBundle(rawBundleDir: string): LoadedBundle {
  const bundleDir = path.resolve(rawBundleDir);
  if (!fs.existsSync(bundleDir) || !fs.statSync(bundleDir).isDirectory()) {
    throw new Error(`Bundle directory not found: ${bundleDir}`);
  }
  const txPath = safeChildPath(bundleDir, 'transcript.json');
  const ledgerPath = safeChildPath(bundleDir, 'ledger.json');
  if (!fs.existsSync(txPath)) {
    throw new Error(`transcript.json missing in bundle: ${bundleDir}`);
  }
  const st = fs.statSync(txPath);
  if (!st.isFile() || st.size > MAX_BUNDLE_FILE_BYTES) {
    throw new Error('transcript.json exceeds safety size limit.');
  }
  const tx = JSON.parse(fs.readFileSync(txPath, 'utf8')) as Record<string, unknown>;
  let existingLedger: Record<string, unknown> | null = null;
  let existingCardTelemetry: CardTelemetryRecord[] = [];
  if (fs.existsSync(ledgerPath)) {
    const lst = fs.statSync(ledgerPath);
    if (lst.isFile() && lst.size <= MAX_BUNDLE_FILE_BYTES) {
      existingLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
      if (Array.isArray(existingLedger.cardTelemetry)) {
        existingCardTelemetry = existingLedger.cardTelemetry as CardTelemetryRecord[];
      }
    }
  }
  const rawSegs = Array.isArray(tx.segments) ? (tx.segments as CompletedTranscriptSegment[]) : [];
  const startedAt = typeof tx.startedAt === 'number' && Number.isFinite(tx.startedAt)
    ? tx.startedAt
    : (rawSegs[0]?.startMs ?? 0);
  const endedAt = typeof tx.endedAt === 'number' && Number.isFinite(tx.endedAt)
    ? tx.endedAt
    : (rawSegs.at(-1)?.endMs ?? startedAt);
  const durationMs = typeof tx.durationMs === 'number' && tx.durationMs > 0
    ? tx.durationMs
    : Math.max(0, endedAt - startedAt);

  return {
    bundleDir,
    id: typeof tx.id === 'string' && tx.id ? tx.id : path.basename(bundleDir),
    title: typeof tx.title === 'string' && tx.title ? tx.title : path.basename(bundleDir),
    projectName: typeof tx.projectName === 'string' ? tx.projectName : '',
    startedAt,
    endedAt,
    durationMs,
    meetingFocus: typeof tx.meetingFocus === 'string' ? tx.meetingFocus : '',
    segments: rawSegs,
    existingLedger,
    existingCardTelemetry,
  };
}

/** Merge consecutive same-speaker segments within `gapMs` into realistic Utterance turns. */
export function segmentsToUtterances(
  segments: readonly CompletedTranscriptSegment[],
  startedAt: number,
  gapMs = 2_500,
): ReplayUtterance[] {
  const speakerKeys = new Map<string, string>();
  let nextThem = 0;
  const keyFor = (seg: CompletedTranscriptSegment): string => {
    if (seg.channel === 'you') return 'you';
    const existing = speakerKeys.get(seg.speaker);
    if (existing) return existing;
    const assigned = `them:${nextThem++}`;
    speakerKeys.set(seg.speaker, assigned);
    return assigned;
  };

  const out: ReplayUtterance[] = [];
  for (const seg of segments) {
    const text = (seg.text ?? '').trim();
    if (!text) continue;
    const last = out[out.length - 1];
    if (
      last &&
      last.channel === seg.channel &&
      last.speaker === seg.speaker &&
      seg.startMs - last.endMs <= gapMs
    ) {
      last.text = `${last.text} ${text}`;
      last.endMs = Math.max(last.endMs, seg.endMs);
      continue;
    }
    const baseStart = startedAt > 0 ? startedAt : seg.startMs;
    out.push({
      index: out.length,
      channel: seg.channel === 'you' ? 'you' : 'them',
      speaker: seg.speaker || (seg.channel === 'you' ? 'You' : 'Speaker'),
      speakerKey: keyFor(seg),
      text,
      startMs: seg.startMs,
      endMs: seg.endMs,
      meetingOffsetSec: Math.max(0, Math.round((seg.startMs - baseStart) / 1000)),
    });
  }
  return out;
}

export function lintCardCopy(card: { gist?: string; script: string; cardType?: CardType }): CardLintResult {
  const gist = card.gist ?? '';
  const hasEmDash = gist.includes('—') || card.script.includes('—');
  const gistWords = wordCount(gist);
  const scriptWords = wordCount(card.script);
  const isProactive = card.cardType !== undefined && card.cardType !== 'direct_question';
  const within2SecBudget = !hasEmDash && gistWords <= 14 && scriptWords <= (isProactive ? 55 : 95);
  return { hasEmDash, gistWords, scriptWords, within2SecBudget };
}

function pct(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? null;
}

/**
 * Simulates the exact production anti-spam gate across multiple 1-5 thresholds
 * using a single pass of Stage-1 score events (zero redundant API calls).
 */
export function sweepThresholds(
  events: readonly ScoredProbeEvent[],
  thresholds: readonly number[],
  durationMs: number,
  basePolicy: ProactivePolicy = DEFAULT_PROACTIVE_POLICY,
): { rows: ThresholdSweepRow[]; decisionsByThreshold: Map<number, Array<{ event: ScoredProbeEvent; fired: boolean; reason?: SuppressionReason }>> } {
  const hours = Math.max(durationMs / 3_600_000, 1 / 60);
  const stage1Latencies = events
    .filter((e) => e.kind === 'stage1_probe')
    .map((e) => e.result.latencyMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  const rows: ThresholdSweepRow[] = [];
  const decisionsByThreshold = new Map<
    number,
    Array<{ event: ScoredProbeEvent; fired: boolean; reason?: SuppressionReason }>
  >();

  for (const threshold of thresholds) {
    const policy: ProactivePolicy = { ...basePolicy, minScore: threshold };
    let lastProactiveCardAt = 0;
    let topicCooldowns: TopicCooldownEntry[] = [];
    const recentCards: CompactRecentCard[] = [];
    const byType: Record<string, number> = {};
    const suppressedByReason: Record<string, number> = {};
    const decisions: Array<{ event: ScoredProbeEvent; fired: boolean; reason?: SuppressionReason }> = [];
    let firedCount = 0;

    for (const event of events) {
      const now = event.utterance.endMs || event.utterance.startMs;
      topicCooldowns = topicCooldowns.filter((c) => now - c.at <= c.cooldownMs);

      const res = evaluateProactiveDecision({
        result: event.result,
        now,
        lastProactiveCardAt,
        topicCooldowns,
        recentCards,
        policy,
      });

      if (res.fire === false) {
        suppressedByReason[res.reason] = (suppressedByReason[res.reason] ?? 0) + 1;
        decisions.push({ event, fired: false, reason: res.reason });
        continue;
      }

      firedCount++;
      byType[res.cardType] = (byType[res.cardType] ?? 0) + 1;
      lastProactiveCardAt = now;
      const key = normalizeTopicKey(res.topicKey) || res.cardType;
      topicCooldowns.push({
        topicKey: key,
        tokens: contentTokens(`${key.replace(/-/g, ' ')} ${res.angle}`),
        cardType: res.cardType,
        at: now,
        cooldownMs: policy.topicCooldownSec[res.cardType] * 1000,
      });
      recentCards.push({
        cardType: res.cardType,
        topicKey: key,
        gist: res.angle || event.utterance.text.slice(0, 100),
      });
      if (recentCards.length > RECENT_CARDS_LIMIT) recentCards.shift();
      decisions.push({ event, fired: true });
    }

    rows.push({
      threshold,
      firedCount,
      cardsPerHour: Math.round((firedCount / hours) * 10) / 10,
      byType,
      suppressedByReason,
      p50Stage1Ms: pct(stage1Latencies, 0.5),
      p95Stage1Ms: pct(stage1Latencies, 0.95),
    });
    decisionsByThreshold.set(threshold, decisions);
  }

  return { rows, decisionsByThreshold };
}

function fmtOffset(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatEvalReportMarkdown(report: ReplayEvalReport): string {
  const lines: string[] = [
    `# Sidekick Offline Replay Eval: ${report.title}`,
    '',
    `- **Bundle:** \`${report.bundleId}\` (${report.projectName || 'untagged'})`,
    `- **Duration:** ${report.durationMin} min | **Utterances:** ${report.totalUtterances} | **Stage-1 Probes:** ${report.probesEvaluated}`,
    `- **Models:** Stage-1 \`${report.stage1Model}\` -> Stage-2 \`${report.stage2Model}\` | **Active Threshold:** \`>= ${report.activeThreshold}\``,
    '',
    '## Threshold Sweep (1-5 Signal Bar)',
    '',
    '| Threshold | Cards Fired | Cards/hr | Value Pitch | Goal Drift | Arch Risk | Direct Q | Suppressed (Score / Cooldown / Dup) | Stage-1 p50 / p95 |',
    '|---:|---:|---:|---:|---:|---:|---:|---|---|',
  ];

  for (const r of report.sweep) {
    const sup = `${r.suppressedByReason.below_threshold ?? 0} / ${r.suppressedByReason.topic_cooldown ?? 0} / ${r.suppressedByReason.duplicate_card ?? 0}`;
    const lat = r.p50Stage1Ms !== null ? `${r.p50Stage1Ms} ms / ${r.p95Stage1Ms ?? '-'} ms` : 'n/a';
    lines.push(
      `| >= ${r.threshold} | ${r.firedCount} | ${r.cardsPerHour} | ${r.byType.value_pitch ?? 0} | ${r.byType.decision_drift ?? 0} | ${r.byType.architecture_risk ?? 0} | ${r.byType.direct_question ?? 0} | ${sup} | ${lat} |`,
    );
  }

  if (report.generatedCards.length > 0) {
    const shown = report.generatedCards.filter((c) => !c.suppressedByStage2);
    const e2e = shown.map((c) => c.e2eFirstTokenMs).filter((v): v is number => typeof v === 'number');
    const emDashes = shown.filter((c) => c.lint.hasEmDash).length;
    const withinBudget = shown.filter((c) => c.lint.within2SecBudget).length;
    lines.push(
      '',
      `## Stage-2 Generated Cards (threshold >= ${report.activeThreshold})`,
      '',
      `- **Shown:** ${shown.length} | **Stage-2 NO_ACTION_NEEDED:** ${report.generatedCards.length - shown.length}`,
      `- **E2E First-Token Latency:** p50 \`${pct(e2e, 0.5) ?? 'n/a'} ms\` | p95 \`${pct(e2e, 0.95) ?? 'n/a'} ms\``,
      `- **Spoken Readiness Lint:** ${withinBudget}/${shown.length} within 2s budget | **Em dashes:** ${emDashes}`,
      '',
    );
    for (const c of report.generatedCards) {
      const status = c.suppressedByStage2 ? 'SUPPRESSED (NO_ACTION_NEEDED)' : `${c.cardType} (score ${c.score}/5)`;
      lines.push(`### [${fmtOffset(c.offsetSec)}] ${status} · \`${c.topicKey}\``);
      lines.push(`- **Trigger (${c.speaker}):** "${c.triggerExcerpt}"`);
      if (!c.suppressedByStage2) {
        lines.push(`- **GIST:** ${c.gist}`);
        lines.push(`- **Script (${c.lint.scriptWords}w, emDash=${c.lint.hasEmDash}):** ${c.script}`);
        lines.push(`- **Latency:** Stage-1 ${c.stage1Ms} ms + Stage-2 TTFT ${c.stage2TtftMs ?? 'n/a'} ms = **${c.e2eFirstTokenMs ?? 'n/a'} ms** (cached tokens: ${c.cachedTokens ?? 0})`);
      }
      lines.push('');
    }
  }

  if (report.borderlineSuppressed.length > 0) {
    lines.push('## Borderline Suppressed Moments (Score 3 or Cooldown/Duplicate)', '');
    for (const s of report.borderlineSuppressed.slice(0, 20)) {
      lines.push(
        `- **[${fmtOffset(s.offsetSec)}] (${s.reason}, score=${s.score}, ${s.candidateType}, \`${s.topicKey || 'none'}\`) ${s.speaker}:** "${s.excerpt}"`,
      );
    }
    lines.push('');
  }

  if (report.judge) {
    lines.push('## Offline Judge Audit (Human Review Only - Never Auto-Applied)', '');
    lines.push('### Missed High-Value Moments');
    if (report.judge.missedOpportunities.length === 0) {
      lines.push('- None flagged.');
    } else {
      for (const m of report.judge.missedOpportunities) {
        lines.push(`- **[${fmtOffset(m.offset_sec)}] ${m.type}:** "${m.quote}" -> ${m.why}`);
      }
    }
    lines.push('', '### Potential False Positives / Noise');
    if (report.judge.falsePositives.length === 0) {
      lines.push('- None flagged.');
    } else {
      for (const f of report.judge.falsePositives) {
        lines.push(`- **[${fmtOffset(f.offset_sec)}] ${f.gist}:** ${f.why}`);
      }
    }
    lines.push('', '### Proposed Prompt / Threshold Adjustments (Requires Human Review)');
    for (const s of report.judge.suggestedImprovements) {
      lines.push(`- ${s}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
