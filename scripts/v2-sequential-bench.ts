import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { isMainModule, takeFlagValue } from './impact-rules.ts';

export type MetricDirection = 1 | -1; // +1 = higher is worse, -1 = lower is worse

export interface MetricBoundSpec {
  readonly metric: string;
  readonly direction: MetricDirection;
  readonly absFloor: number;
  readonly relFraction: number;
}

export const V2_GQI_METRIC_SPECS: readonly MetricBoundSpec[] = [
  { metric: 'forwardTps', direction: -1, absFloor: 3, relFraction: 0.05 },
  { metric: 'applicationRttMs', direction: 1, absFloor: 1000 / 60, relFraction: 0.2 },
  { metric: 'forwardGapP95Ms', direction: 1, absFloor: 500 / 60, relFraction: 0.2 },
  { metric: 'inputStallShare', direction: 1, absFloor: 0.01, relFraction: 0.25 },
  { metric: 'replayStepsPerForwardTick', direction: 1, absFloor: 0.05, relFraction: 0.25 },
  { metric: 'meanNormalStepMs', direction: 1, absFloor: 1, relFraction: 0.2 },
];

export interface PairedSample {
  readonly seed: number;
  readonly baselineValue: number;
  readonly candidateValue: number;
  readonly baselineDelayFrames: number;
  readonly candidateDelayFrames: number;
  readonly failedRollbacks: number;
  readonly resyncs: number;
  readonly hashMismatches: number;
}

export type MsprtDecision = 'reject-regression' | 'accept-noninferior' | 'continue' | 'invalid';

export interface MsprtOptions {
  readonly alpha?: number | undefined;
  readonly metricCount?: number | undefined;
  readonly minSamples?: number | undefined;
  readonly tau?: number | undefined;
  readonly isOverflowGapMetric?: boolean | undefined;
  readonly mutantSkipMultipleTestingAdjustment?: boolean | undefined;
  readonly mutantAllowDelayMismatch?: boolean | undefined;
}

export interface MsprtResult {
  readonly metric: string;
  readonly decision: MsprtDecision;
  readonly samples: number;
  readonly meanDelta: number;
  readonly margin: number;
  readonly lowerBound: number;
  readonly upperBound: number;
  readonly halfWidth: number;
  readonly adjustedAlpha: number;
  readonly reason: string | null;
}

export interface SurrogateConfigScore {
  readonly id: string;
  readonly costUnits: number;
  readonly latencyMs: number;
  readonly rollbackSteps: number;
  readonly bwSavingsPct: number;
  readonly feasible: boolean;
}

function overflowGapInterval(value: number): readonly [number, number] {
  return value > 255 ? [256, value] : [value, value];
}

function sampleVariance(xs: readonly number[], mean: number): number {
  if (xs.length < 2) return 0;
  let sum = 0;
  for (const x of xs) {
    const d = x - mean;
    sum += d * d;
  }
  return sum / (xs.length - 1);
}

/**
 * Anytime-valid normal-mixture sequential probability ratio test (mSPRT) confidence sequence
 * over paired per-seed deltas, adjusted across M metrics via Bonferroni/Holm floor.
 */
export function evaluatePairedMsprt(
  spec: MetricBoundSpec,
  pairs: readonly PairedSample[],
  options: MsprtOptions = {},
): MsprtResult {
  const alpha = options.alpha ?? 0.05;
  const metricCount = Math.max(1, Math.trunc(options.metricCount ?? 1));
  const minSamples = Math.max(2, Math.trunc(options.minSamples ?? 2));
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    return {
      metric: spec.metric,
      decision: 'invalid',
      samples: pairs.length,
      meanDelta: 0,
      margin: spec.absFloor,
      lowerBound: 0,
      upperBound: 0,
      halfWidth: 0,
      adjustedAlpha: 0,
      reason: `Invalid alpha=${alpha}; must be finite in (0, 1)`,
    };
  }
  if (options.tau !== undefined && (!Number.isFinite(options.tau) || options.tau <= 0)) {
    return {
      metric: spec.metric,
      decision: 'invalid',
      samples: pairs.length,
      meanDelta: 0,
      margin: spec.absFloor,
      lowerBound: 0,
      upperBound: 0,
      halfWidth: 0,
      adjustedAlpha: alpha / metricCount,
      reason: `Invalid tau=${options.tau}; must be positive and finite`,
    };
  }
  const adjustedAlpha = options.mutantSkipMultipleTestingAdjustment ? alpha : alpha / metricCount;

  for (const p of pairs) {
    if (!Number.isFinite(p.baselineValue) || !Number.isFinite(p.candidateValue)) {
      return {
        metric: spec.metric,
        decision: 'invalid',
        samples: pairs.length,
        meanDelta: 0,
        margin: spec.absFloor,
        lowerBound: 0,
        upperBound: 0,
        halfWidth: 0,
        adjustedAlpha,
        reason: `Non-finite metric value on seed ${p.seed}`,
      };
    }
    if (p.failedRollbacks !== 0 || p.resyncs !== 0 || p.hashMismatches !== 0) {
      return {
        metric: spec.metric,
        decision: 'reject-regression',
        samples: pairs.length,
        meanDelta: 0,
        margin: spec.absFloor,
        lowerBound: Number.POSITIVE_INFINITY,
        upperBound: Number.POSITIVE_INFINITY,
        halfWidth: 0,
        adjustedAlpha,
        reason: `Hard gate failure on seed ${p.seed} (failedRollbacks=${p.failedRollbacks}, resyncs=${p.resyncs}, hashMismatches=${p.hashMismatches})`,
      };
    }
    if (!options.mutantAllowDelayMismatch && p.baselineDelayFrames !== p.candidateDelayFrames) {
      return {
        metric: spec.metric,
        decision: 'invalid',
        samples: pairs.length,
        meanDelta: 0,
        margin: spec.absFloor,
        lowerBound: 0,
        upperBound: 0,
        halfWidth: 0,
        adjustedAlpha,
        reason: `Delay mismatch on seed ${p.seed}: baseline=${p.baselineDelayFrames} vs candidate=${p.candidateDelayFrames}`,
      };
    }
  }

  const n = pairs.length;
  if (n === 0) {
    return {
      metric: spec.metric,
      decision: 'continue',
      samples: 0,
      meanDelta: 0,
      margin: spec.absFloor,
      lowerBound: Number.NEGATIVE_INFINITY,
      upperBound: Number.POSITIVE_INFINITY,
      halfWidth: Number.POSITIVE_INFINITY,
      adjustedAlpha,
      reason: null,
    };
  }

  const lowerDeltas: number[] = [];
  const upperDeltas: number[] = [];
  const lowerSlacks: number[] = [];
  const upperSlacks: number[] = [];
  let sumMargin = 0;
  let sumIntervalVarBound = 0;
  for (const p of pairs) {
    if (options.isOverflowGapMetric && spec.direction === 1) {
      const [bMin, bMax] = overflowGapInterval(p.baselineValue);
      const [cMin, cMax] = overflowGapInterval(p.candidateValue);
      const m = Math.max(spec.absFloor, spec.relFraction * Math.abs(bMin));
      const dLo = cMin - bMax;
      const dHi = cMax - bMin;
      sumMargin += m;
      lowerDeltas.push(dLo);
      upperDeltas.push(dHi);
      lowerSlacks.push(dLo - m);
      upperSlacks.push(dHi - m);
      const width = Math.max(0, dHi - dLo);
      sumIntervalVarBound += (width * width) / 4;
    } else {
      const m = Math.max(spec.absFloor, spec.relFraction * Math.abs(p.baselineValue));
      const d = spec.direction * (p.candidateValue - p.baselineValue);
      sumMargin += m;
      lowerDeltas.push(d);
      upperDeltas.push(d);
      lowerSlacks.push(d - m);
      upperSlacks.push(d - m);
    }
  }

  const avgMargin = sumMargin / n;
  const meanLo = lowerDeltas.reduce((acc, v) => acc + v, 0) / n;
  const meanHi = upperDeltas.reduce((acc, v) => acc + v, 0) / n;
  const meanDelta = 0.5 * (meanLo + meanHi);
  const meanSlackLo = lowerSlacks.reduce((acc, v) => acc + v, 0) / n;
  const meanSlackHi = upperSlacks.reduce((acc, v) => acc + v, 0) / n;

  if (n < minSamples) {
    return {
      metric: spec.metric,
      decision: 'continue',
      samples: n,
      meanDelta,
      margin: avgMargin,
      lowerBound: Number.NEGATIVE_INFINITY,
      upperBound: Number.POSITIVE_INFINITY,
      halfWidth: Number.POSITIVE_INFINITY,
      adjustedAlpha,
      reason: `Need at least ${minSamples} paired seeds before sequential stopping`,
    };
  }

  const empVar = Math.max(sampleVariance(lowerSlacks, meanSlackLo), sampleVariance(upperSlacks, meanSlackHi));
  // Small-sample conservative inflation + Popoviciu interval variance bound for overflow-censored gaps.
  const inflatedVar = empVar * ((n + 1) / Math.max(1, n - 1)) + sumIntervalVarBound / n;
  const sigmaFloor = Math.max(avgMargin * 0.15, 1e-6);
  const sigma2 = Math.max(inflatedVar, sigmaFloor * sigmaFloor);
  const tau = options.tau ?? Math.max(avgMargin, sigmaFloor);
  const tau2 = tau * tau;

  // Anytime-valid normal-mixture CS radius (Johari et al. / Howard et al.): includes sigma2 scale factor.
  const ratio = (n * tau2 + sigma2) / sigma2;
  const logTerm = Math.max(0, 2 * Math.log((1 / adjustedAlpha) * Math.sqrt(ratio)));
  const halfWidth = Math.sqrt(((sigma2 * (n * tau2 + sigma2)) / (n * n * tau2)) * logTerm);

  const lowerBound = meanSlackLo - halfWidth + avgMargin;
  const upperBound = meanSlackHi + halfWidth + avgMargin;

  let decision: MsprtDecision = 'continue';
  let reason: string | null = null;
  if (meanSlackLo - halfWidth > 0) {
    decision = 'reject-regression';
    reason = `Lower confidence sequence (${lowerBound.toFixed(3)}) exceeds regression margin (${avgMargin.toFixed(3)})`;
  } else if (meanSlackHi + halfWidth <= 0) {
    decision = 'accept-noninferior';
    reason = `Upper confidence sequence (${upperBound.toFixed(3)}) fits inside margin (${avgMargin.toFixed(3)})`;
  }

  return {
    metric: spec.metric,
    decision,
    samples: n,
    meanDelta,
    margin: avgMargin,
    lowerBound,
    upperBound,
    halfWidth,
    adjustedAlpha,
    reason,
  };
}

function dominatesSurrogate(a: SurrogateConfigScore, b: SurrogateConfigScore): boolean {
  const allGe = a.latencyMs <= b.latencyMs && a.rollbackSteps <= b.rollbackSteps && a.bwSavingsPct >= b.bwSavingsPct;
  const anyGt = a.latencyMs < b.latencyMs || a.rollbackSteps < b.rollbackSteps || a.bwSavingsPct > b.bwSavingsPct;
  return allGe && anyGt;
}

export interface ScreenerResult {
  readonly promote: SurrogateConfigScore[];
  readonly prunedIds: string[];
}

export interface BenchComparisonReport {
  readonly status: 'pass' | 'regression' | 'inconclusive' | 'invalid';
  readonly results: MsprtResult[];
}

/** Two-stage screener pruning infeasible/dominated surrogate configs and ranking survivors by value-per-cost. */
export class MultiFidelityBenchScreener {
  screen(candidates: readonly SurrogateConfigScore[]): ScreenerResult {
    const feasible = candidates.filter((c) => c.feasible && c.costUnits > 0);
    const prunedIds: string[] = [];
    for (const c of candidates) {
      if (!c.feasible || c.costUnits <= 0) prunedIds.push(c.id);
    }
    const frontier: SurrogateConfigScore[] = [];
    for (const c of feasible) {
      const dominated = feasible.some((other) => other.id !== c.id && dominatesSurrogate(other, c));
      if (dominated) prunedIds.push(c.id);
      else frontier.push(c);
    }
    frontier.sort((a, b) => {
      const scoreA = a.bwSavingsPct / Math.max(1, a.latencyMs + a.rollbackSteps) / a.costUnits;
      const scoreB = b.bwSavingsPct / Math.max(1, b.latencyMs + b.rollbackSteps) / b.costUnits;
      if (scoreA !== scoreB) return scoreB - scoreA;
      return a.id.localeCompare(b.id);
    });
    return { promote: frontier, prunedIds: prunedIds.sort() };
  }
}

const BenchFileSchema = z.object({
  metrics: z.array(
    z.object({
      metric: z.string(),
      direction: z.union([z.literal(1), z.literal(-1)]),
      absFloor: z.number().nonnegative(),
      relFraction: z.number().nonnegative(),
      isOverflowGapMetric: z.boolean().optional(),
      samples: z.array(
        z.object({
          seed: z.number().int(),
          value: z.number().finite(),
          delayFrames: z.number().int().nonnegative(),
          failedRollbacks: z.number().int().nonnegative().default(0),
          resyncs: z.number().int().nonnegative().default(0),
          hashMismatches: z.number().int().nonnegative().default(0),
        }),
      ),
    }),
  ),
});

export function compareBenchmarkFiles(
  baselineJson: string,
  candidateJson: string,
  alpha = 0.05,
): BenchComparisonReport {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    return { status: 'invalid', results: [] };
  }
  const base = BenchFileSchema.parse(JSON.parse(baselineJson));
  const cand = BenchFileSchema.parse(JSON.parse(candidateJson));
  if (base.metrics.length === 0) {
    return { status: 'invalid', results: [] };
  }
  const candByMetric = new Map(cand.metrics.map((m) => [m.metric, m]));
  const metricCount = base.metrics.length;
  const results: MsprtResult[] = [];

  for (const bm of base.metrics) {
    const cm = candByMetric.get(bm.metric);
    if (!cm) {
      results.push({
        metric: bm.metric,
        decision: 'invalid',
        samples: 0,
        meanDelta: 0,
        margin: bm.absFloor,
        lowerBound: 0,
        upperBound: 0,
        halfWidth: 0,
        adjustedAlpha: alpha / metricCount,
        reason: `Candidate missing required metric "${bm.metric}"`,
      });
      continue;
    }
    const baseSeeds = new Set<number>();
    const cBySeed = new Map<number, (typeof cm.samples)[number]>();
    let dupSeed: number | null = null;
    for (const s of cm.samples) {
      if (cBySeed.has(s.seed)) {
        dupSeed = s.seed;
        break;
      }
      cBySeed.set(s.seed, s);
    }
    if (dupSeed === null) {
      for (const s of bm.samples) {
        if (baseSeeds.has(s.seed)) {
          dupSeed = s.seed;
          break;
        }
        baseSeeds.add(s.seed);
      }
    }
    if (dupSeed !== null) {
      results.push({
        metric: bm.metric,
        decision: 'invalid',
        samples: 0,
        meanDelta: 0,
        margin: bm.absFloor,
        lowerBound: 0,
        upperBound: 0,
        halfWidth: 0,
        adjustedAlpha: alpha / metricCount,
        reason: `Duplicate seed ${dupSeed} in metric "${bm.metric}"`,
      });
      continue;
    }
    const pairs: PairedSample[] = [];
    for (const bs of bm.samples) {
      const cs = cBySeed.get(bs.seed);
      if (!cs) continue;
      pairs.push({
        seed: bs.seed,
        baselineValue: bs.value,
        candidateValue: cs.value,
        baselineDelayFrames: bs.delayFrames,
        candidateDelayFrames: cs.delayFrames,
        failedRollbacks: cs.failedRollbacks,
        resyncs: cs.resyncs,
        hashMismatches: cs.hashMismatches,
      });
    }
    results.push(
      evaluatePairedMsprt(
        { metric: bm.metric, direction: bm.direction, absFloor: bm.absFloor, relFraction: bm.relFraction },
        pairs,
        { alpha, metricCount, isOverflowGapMetric: bm.isOverflowGapMetric },
      ),
    );
  }

  let status: 'pass' | 'regression' | 'inconclusive' | 'invalid' = 'pass';
  if (results.some((r) => r.decision === 'invalid')) status = 'invalid';
  else if (results.some((r) => r.decision === 'reject-regression')) status = 'regression';
  else if (results.some((r) => r.decision === 'continue')) status = 'inconclusive';
  return { status, results };
}

function parseCli(argv: readonly string[]): void {
  let baselinePath = '';
  let candidatePath = '';
  let alpha = 0.05;
  let jsonMode = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--baseline') {
      baselinePath = takeFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--candidate') {
      candidatePath = takeFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--alpha') {
      alpha = Number(takeFlagValue(argv, i, arg));
      i += 1;
    } else if (arg === '--json') jsonMode = true;
  }
  if (!baselinePath || !candidatePath) {
    throw new Error(
      'Usage: node scripts/v2-sequential-bench.ts --baseline <a.json> --candidate <b.json> [--alpha 0.05] [--json]',
    );
  }
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error(`Invalid --alpha value: ${alpha}`);
  }
  const report = compareBenchmarkFiles(readFileSync(baselinePath, 'utf8'), readFileSync(candidatePath, 'utf8'), alpha);
  if (jsonMode) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`v2-sequential-bench: status=${report.status} metrics=${report.results.length}`);
    for (const r of report.results) {
      console.log(
        `  ${r.metric}: ${r.decision} (n=${r.samples}, mean=${r.meanDelta.toFixed(3)}, CI=[${r.lowerBound.toFixed(3)}, ${r.upperBound.toFixed(3)}], margin=${r.margin.toFixed(3)})`,
      );
    }
  }
  if (report.status === 'regression') process.exitCode = 1;
  else if (report.status === 'inconclusive' || report.status === 'invalid') process.exitCode = 2;
}

if (isMainModule(import.meta)) {
  parseCli(process.argv.slice(2));
}
