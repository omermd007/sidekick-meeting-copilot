// Pure quantitative telemetry aggregator & report renderer for the Daily Self-Eval loop.
// Zero side effects / zero network calls — unit-testable directly in Node.
import type {
  BrainTelemetry,
  CallTelemetrySnapshot,
  CardTelemetryRecord,
  SuppressedTriggerRecord,
} from '../../types.ts';

export interface LoadedCallBundle {
  bundleName: string;
  date: string;
  id: string;
  title: string;
  projectName: string;
  durationMin: number;
  transcript: string;
  notes: string;
  meetingFocus: string;
  cards: CardTelemetryRecord[];
  suppressed: SuppressedTriggerRecord[];
  brainTelemetry?: BrainTelemetry;
  callTelemetry?: CallTelemetrySnapshot;
}

export interface CallQuantMetrics {
  bundleName: string;
  title: string;
  projectName: string;
  durationMin: number;
  totalCards: number;
  cardsPerHour: number;
  byTrigger: Record<string, number>;
  byModel: Record<string, number>;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p50Stage1Ms: number | null;
  p50Stage2TtftMs: number | null;
  p50RetrievalMs: number | null;
  cacheHitRatePct: number | null;
  medianCachedTokens: number | null;
  usefulCount: number;
  noiseCount: number;
  usedInSpeechCount: number;
  adoptionRatePct: number | null;
  suppressedCount: number;
  searchAttachedCount: number;
  searchUsedCount: number;
}

export interface CallQualityReview {
  bundle_name: string;
  title: string;
  overall_summary: string;
  scores: {
    answer_quality: number;
    user_voice: number;
    precision_no_false_calls: number;
    recall_missed_moments: number;
    latency_fit: number;
  };
  best_cards: Array<{ card_id: string; why_good: string }>;
  false_calls_and_claims: Array<{
    card_id: string;
    issue_type: 'false_claim' | 'false_call' | 'ai_slop_voice' | 'too_slow_stale' | 'duplicate';
    what_went_wrong: string;
    suggested_rewrite: string;
  }>;
  missed_opportunities: Array<{
    timestamp: string;
    speaker: string;
    excerpt: string;
    what_sidekick_should_have_said: string;
  }>;
  voice_antipatterns: string[];
}

export interface StagedProposal {
  id: string;
  status: 'pending_review';
  priority: 'P0' | 'P1' | 'P2';
  category:
    | 'voice_humanization'
    | 'accuracy_grounding'
    | 'false_call_reduction'
    | 'missed_opportunity'
    | 'latency_optimization';
  title: string;
  target_file: string;
  evidence: string;
  proposed_change: string;
  expected_impact: string;
  risk: string;
}

export interface DailyAggregateMetrics {
  date: string;
  callCount: number;
  totalDurationMin: number;
  totalCards: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p50Stage2TtftMs: number | null;
  p50RetrievalMs: number | null;
  cacheHitRatePct: number | null;
  usedInSpeechCount: number;
  adoptionRatePct: number | null;
  usefulCount: number;
  noiseCount: number;
  suppressedCount: number;
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

export function computeCallMetrics(call: LoadedCallBundle): CallQuantMetrics {
  const byTrigger: Record<string, number> = {};
  const byModel: Record<string, number> = {};
  const latencies: number[] = [];
  const s1: number[] = [];
  const s2: number[] = [];
  const retrievals: number[] = [];
  const cachedTokens: number[] = [];
  let usefulCount = 0;
  let noiseCount = 0;
  let usedInSpeechCount = 0;
  let searchAttachedCount = 0;
  let searchUsedCount = 0;

  for (const c of call.cards) {
    byTrigger[c.trigger_reason] = (byTrigger[c.trigger_reason] ?? 0) + 1;
    const m = c.model || 'unknown';
    byModel[m] = (byModel[m] ?? 0) + 1;
    if (typeof c.latency_ms === 'number' && Number.isFinite(c.latency_ms)) latencies.push(c.latency_ms);
    if (typeof c.stage1_latency_ms === 'number' && Number.isFinite(c.stage1_latency_ms)) s1.push(c.stage1_latency_ms);
    if (typeof c.stage2_ttft_ms === 'number' && Number.isFinite(c.stage2_ttft_ms)) s2.push(c.stage2_ttft_ms);
    if (typeof c.retrieval_ms === 'number' && Number.isFinite(c.retrieval_ms)) retrievals.push(c.retrieval_ms);
    if (typeof c.cached_input_tokens === 'number' && c.cached_input_tokens > 0) cachedTokens.push(c.cached_input_tokens);
    if (c.user_feedback === 'useful') usefulCount++;
    if (c.user_feedback === 'noise') noiseCount++;
    if (c.used_in_speech?.matched) usedInSpeechCount++;
    if (c.search_attached === true || (c.search_attached === undefined && c.verified)) searchAttachedCount++;
    if (c.search_used === true || (c.search_used === undefined && c.grounding === 'docs')) searchUsedCount++;
  }

  const totalCards = call.cards.length;
  const durationHr = call.durationMin > 0 ? call.durationMin / 60 : 0;

  return {
    bundleName: call.bundleName,
    title: call.title,
    projectName: call.projectName,
    durationMin: Math.round(call.durationMin * 10) / 10,
    totalCards,
    cardsPerHour: durationHr > 0 ? Math.round((totalCards / durationHr) * 10) / 10 : 0,
    byTrigger,
    byModel,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    p50Stage1Ms: percentile(s1, 0.5),
    p50Stage2TtftMs: percentile(s2, 0.5),
    p50RetrievalMs: percentile(retrievals, 0.5),
    cacheHitRatePct: totalCards > 0 ? Math.round((cachedTokens.length / totalCards) * 100) : null,
    medianCachedTokens: percentile(cachedTokens, 0.5),
    usefulCount,
    noiseCount,
    usedInSpeechCount,
    adoptionRatePct: totalCards > 0 ? Math.round((usedInSpeechCount / totalCards) * 100) : null,
    suppressedCount: call.suppressed.length,
    searchAttachedCount,
    searchUsedCount,
  };
}

export function computeDailyAggregate(date: string, calls: readonly LoadedCallBundle[]): DailyAggregateMetrics {
  const allCards = calls.flatMap((c) => c.cards);
  const latencies = allCards.map((c) => c.latency_ms).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const s2 = allCards.map((c) => c.stage2_ttft_ms).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const retrievals = allCards.map((c) => c.retrieval_ms).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const cachedCount = allCards.filter((c) => typeof c.cached_input_tokens === 'number' && c.cached_input_tokens > 0).length;
  const usedInSpeechCount = allCards.filter((c) => c.used_in_speech?.matched).length;
  const usefulCount = allCards.filter((c) => c.user_feedback === 'useful').length;
  const noiseCount = allCards.filter((c) => c.user_feedback === 'noise').length;
  const suppressedCount = calls.reduce((sum, c) => sum + c.suppressed.length, 0);
  const totalDurationMin = Math.round(calls.reduce((sum, c) => sum + c.durationMin, 0) * 10) / 10;

  return {
    date,
    callCount: calls.length,
    totalDurationMin,
    totalCards: allCards.length,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    p50Stage2TtftMs: percentile(s2, 0.5),
    p50RetrievalMs: percentile(retrievals, 0.5),
    cacheHitRatePct: allCards.length > 0 ? Math.round((cachedCount / allCards.length) * 100) : null,
    usedInSpeechCount,
    adoptionRatePct: allCards.length > 0 ? Math.round((usedInSpeechCount / allCards.length) * 100) : null,
    usefulCount,
    noiseCount,
    suppressedCount,
  };
}

function fmtMs(v: number | null): string {
  return v === null ? '—' : `${Math.round(v)} ms`;
}

export function renderDailyReportMarkdown(opts: {
  date: string;
  generatedAtIso: string;
  judgeModel: string | null;
  aggregate: DailyAggregateMetrics;
  callMetrics: readonly CallQuantMetrics[];
  reviews: readonly CallQualityReview[];
  proposals: readonly StagedProposal[];
}): string {
  const { date, generatedAtIso, judgeModel, aggregate, callMetrics, reviews, proposals } = opts;
  const reviewByBundle = new Map(reviews.map((r) => [r.bundle_name, r]));

  const avgScore = (key: keyof CallQualityReview['scores']): string => {
    if (reviews.length === 0) return '—';
    const sum = reviews.reduce((acc, r) => acc + r.scores[key], 0);
    return `${(sum / reviews.length).toFixed(1)}/5`;
  };

  const lines: string[] = [
    `# Sidekick Daily Self-Evaluation Report — ${date}`,
    '',
    `- **Generated:** ${generatedAtIso}`,
    `- **Judge Model:** ${judgeModel ?? 'Quantitative only (--no-llm)'}`,
    `- **Calls Evaluated:** ${aggregate.callCount} (${aggregate.totalDurationMin} min total) · **Cards Fired:** ${aggregate.totalCards} · **Suppressed:** ${aggregate.suppressedCount}`,
    `- **Latency:** p50 **${fmtMs(aggregate.p50LatencyMs)}** · p95 **${fmtMs(aggregate.p95LatencyMs)}** · Stage-2 TTFT p50 **${fmtMs(aggregate.p50Stage2TtftMs)}** · FTS5 Retrieval p50 **${fmtMs(aggregate.p50RetrievalMs)}**`,
    `- **Adoption & Cache:** Used in speech **${aggregate.usedInSpeechCount}/${aggregate.totalCards}** (${aggregate.adoptionRatePct ?? 0}%) · Feedback **${aggregate.usefulCount} useful / ${aggregate.noiseCount} noise** · Implicit Cache Hit **${aggregate.cacheHitRatePct ?? 0}%**`,
  ];

  if (reviews.length > 0) {
    lines.push(
      `- **Daily Quality Averages:** Accuracy **${avgScore('answer_quality')}** · User Voice **${avgScore('user_voice')}** · Precision **${avgScore('precision_no_false_calls')}** · Recall **${avgScore('recall_missed_moments')}** · Latency Fit **${avgScore('latency_fit')}**`,
    );
  }

  lines.push(
    '',
    '## Per-Call Scorecard',
    '',
    '| Meeting | Project | Min | Cards | p50 / p95 | Used | Accuracy | User Voice | Precision | Recall |',
    '|---|---|---:|---:|---|---:|---:|---:|---:|---:|',
  );

  for (const m of callMetrics) {
    const r = reviewByBundle.get(m.bundleName);
    lines.push(
      `| ${m.title.replace(/\|/g, '/')} | ${m.projectName} | ${m.durationMin} | ${m.totalCards} | ${fmtMs(m.p50LatencyMs)} / ${fmtMs(m.p95LatencyMs)} | ${m.usedInSpeechCount} | ${r ? `${r.scores.answer_quality}/5` : '—'} | ${r ? `${r.scores.user_voice}/5` : '—'} | ${r ? `${r.scores.precision_no_false_calls}/5` : '—'} | ${r ? `${r.scores.recall_missed_moments}/5` : '—'} |`,
    );
  }

  if (proposals.length > 0) {
    lines.push(
      '',
      '## Staged Improvement Proposals (Pending Your Approval)',
      '',
      '> [!NOTE]',
      '> Nothing has been modified automatically. Reply with the proposal IDs you want applied (for example: *"apply P1 and P2"*).',
      '',
    );
    for (const p of proposals) {
      lines.push(
        `### ${p.id} [${p.priority} · ${p.category}] — ${p.title}`,
        `- **Target File:** \`${p.target_file}\``,
        `- **Evidence:** ${p.evidence}`,
        `- **Proposed Change:** ${p.proposed_change}`,
        `- **Expected Impact:** ${p.expected_impact}`,
        `- **Risk:** ${p.risk}`,
        '',
      );
    }
  }

  if (reviews.length > 0) {
    lines.push('## Per-Call Deep Audits', '');
    for (const r of reviews) {
      const m = callMetrics.find((x) => x.bundleName === r.bundle_name);
      lines.push(
        `### ${r.title}`,
        r.overall_summary,
        '',
      );
      if (m) {
        lines.push(
          `- **Metrics:** ${m.totalCards} cards (${m.cardsPerHour}/hr), p50 ${fmtMs(m.p50LatencyMs)}, p95 ${fmtMs(m.p95LatencyMs)}, FTS5 ${fmtMs(m.p50RetrievalMs)}, cache ${m.cacheHitRatePct ?? 0}%, Search attached ${m.searchAttachedCount} / used ${m.searchUsedCount}.`,
          '',
        );
      }
      if (r.false_calls_and_claims.length > 0) {
        lines.push('**False Calls, False Claims & AI-Sounding Lines:**');
        for (const f of r.false_calls_and_claims) {
          lines.push(
            `- \`[${f.issue_type}]\` (${f.card_id}): ${f.what_went_wrong}`,
            `  - *Suggested rewrite:* "${f.suggested_rewrite}"`,
          );
        }
        lines.push('');
      }
      if (r.missed_opportunities.length > 0) {
        lines.push('**Missed High-Value Moments:**');
        for (const mo of r.missed_opportunities) {
          lines.push(
            `- **[${mo.timestamp}] ${mo.speaker}:** "${mo.excerpt}"`,
            `  - *Should have surfaced:* "${mo.what_sidekick_should_have_said}"`,
          );
        }
        lines.push('');
      }
      if (r.voice_antipatterns.length > 0) {
        lines.push(`**AI Voice Anti-Patterns Spotted:** ${r.voice_antipatterns.join('; ')}`, '');
      }
      if (r.best_cards.length > 0) {
        lines.push('**What Worked Best:**');
        for (const b of r.best_cards) {
          lines.push(`- (${b.card_id}): ${b.why_good}`);
        }
        lines.push('');
      }
    }
  }

  return `${lines.join('\n').trim()}\n`;
}
