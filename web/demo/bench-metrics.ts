export const G3_FRAME_BUDGET_MS = 16.67;
export const G3_PHONE_FORWARD_P95_MAX_MS = 12.0;
export const G3_DESKTOP_FORWARD_P95_MAX_MS = 6.0;
export const G9_PHONE_HASH_MAX_MS = 1.5;
export const G9_CADENCE_CHOICES = [15, 30, 60] as const;

export type G9CadenceFrames = (typeof G9_CADENCE_CHOICES)[number];
export type G3ReplayModelChoice = 'single-tick' | 'amortized';

export interface LatencyDistribution {
  readonly samples: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface CadenceSummary extends LatencyDistribution {
  readonly cadenceFrames: G9CadenceFrames;
  readonly perSecMs: number;
  readonly budgetSharePct: number;
  readonly peakSpikeMs: number;
  readonly passesPhoneThreshold: boolean;
  readonly fitsFrameBudget: boolean;
}

export interface RawBenchSamples {
  readonly romName: string;
  readonly romBytes: number;
  readonly resFactor: number;
  readonly userAgent: string;
  readonly deviceMemoryGiB: number | null;
  readonly hardwareConcurrency: number | null;
  readonly crossOriginIsolated: boolean;
  readonly hasSharedArrayBuffer: boolean;
  readonly forwardMs: readonly number[];
  readonly headlessStepMs: readonly number[];
  readonly singleTick7fMs: readonly number[];
  readonly amortized2fMs: readonly number[];
  readonly amortized3fMs: readonly number[];
  readonly hash15Ms: readonly number[];
  readonly hash30Ms: readonly number[];
  readonly hash60Ms: readonly number[];
  readonly elapsedMs: number;
}

export interface BenchEvalOptions {
  readonly mutantAllowSlowHash?: boolean | undefined;
  readonly mutantIgnoreBudgetForSingleTick?: boolean | undefined;
}

export interface G3Summary {
  readonly forward: LatencyDistribution;
  readonly headlessStep: LatencyDistribution;
  readonly singleTick7f: LatencyDistribution;
  readonly amortized2f: LatencyDistribution;
  readonly amortized3f: LatencyDistribution;
  readonly forwardPassesPhone: boolean;
  readonly forwardPassesDesktop: boolean;
  readonly singleTickFitsBudget: boolean;
  readonly amortized2fFitsBudget: boolean;
  readonly amortized3fFitsBudget: boolean;
  readonly recommendedReplayModel: G3ReplayModelChoice;
  readonly recommendedMaxReplayPerTick: number;
}

export interface G9Summary {
  readonly cadences: {
    readonly 15: CadenceSummary;
    readonly 30: CadenceSummary;
    readonly 60: CadenceSummary;
  };
  readonly recommendedCadenceFrames: G9CadenceFrames;
}

export interface G3G9PhoneReport {
  readonly measuredAt: string;
  readonly environment: {
    readonly userAgent: string;
    readonly deviceMemoryGiB: number | null;
    readonly hardwareConcurrency: number | null;
    readonly crossOriginIsolated: boolean;
    readonly hasSharedArrayBuffer: boolean;
    readonly romName: string;
    readonly romBytes: number;
    readonly resFactor: number;
    readonly elapsedMs: number;
  };
  readonly g3: G3Summary;
  readonly g9: G9Summary;
  readonly gatesJsonSnippet: {
    readonly G3: {
      readonly chosenReplayModel: G3ReplayModelChoice;
      readonly evidence: readonly string[];
    };
    readonly G9: {
      readonly chosenCadenceFrames: G9CadenceFrames;
      readonly evidence: readonly string[];
    };
  };
}

function round3(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : 0;
}

/** Nearest-rank percentile matching `tests/browser/lib-gate-common.mjs`. */
export function computePercentile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)));
  return round3(sorted[idx] ?? 0);
}

export function summarizeDistribution(values: readonly number[]): LatencyDistribution {
  if (values.length === 0) {
    return { samples: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  let max = values[0] ?? 0;
  for (let i = 1; i < values.length; i += 1) {
    const v = values[i] ?? 0;
    if (v > max) max = v;
  }
  return {
    samples: values.length,
    p50Ms: computePercentile(values, 0.5),
    p95Ms: computePercentile(values, 0.95),
    p99Ms: computePercentile(values, 0.99),
    maxMs: round3(max),
  };
}

export function summarizeCadence(
  samplesMs: readonly number[],
  cadenceFrames: G9CadenceFrames,
  forwardP95Ms: number,
  options: BenchEvalOptions = {},
): CadenceSummary {
  const dist = summarizeDistribution(samplesMs);
  const perSecMs = round3((60 / cadenceFrames) * dist.p95Ms);
  const budgetSharePct = round3((perSecMs / 1000) * 100);
  const peakSpikeMs = round3(forwardP95Ms + dist.p95Ms);
  const passesPhoneThreshold =
    options.mutantAllowSlowHash === true ? dist.samples > 0 : dist.samples > 0 && dist.p95Ms <= G9_PHONE_HASH_MAX_MS;
  const fitsFrameBudget = peakSpikeMs <= G3_FRAME_BUDGET_MS;
  return {
    ...dist,
    cadenceFrames,
    perSecMs,
    budgetSharePct,
    peakSpikeMs,
    passesPhoneThreshold,
    fitsFrameBudget,
  };
}

function pickRecommendedCadence(c15: CadenceSummary, c30: CadenceSummary, c60: CadenceSummary): G9CadenceFrames {
  if (c30.passesPhoneThreshold && c30.fitsFrameBudget) return 30;
  if (c60.passesPhoneThreshold && c60.fitsFrameBudget) return 60;
  if (c15.passesPhoneThreshold && c15.fitsFrameBudget) return 15;
  return c60.p95Ms <= c30.p95Ms ? 60 : 30;
}

export function buildG3G9PhoneReport(
  raw: RawBenchSamples,
  measuredAt: string = new Date().toISOString(),
  options: BenchEvalOptions = {},
): G3G9PhoneReport {
  const forward = summarizeDistribution(raw.forwardMs);
  const headlessStep = summarizeDistribution(raw.headlessStepMs);
  const singleTick7f = summarizeDistribution(raw.singleTick7fMs);
  const amortized2f = summarizeDistribution(raw.amortized2fMs);
  const amortized3f = summarizeDistribution(raw.amortized3fMs);

  const forwardPassesPhone = forward.samples > 0 && forward.p95Ms <= G3_PHONE_FORWARD_P95_MAX_MS;
  const forwardPassesDesktop = forward.samples > 0 && forward.p95Ms <= G3_DESKTOP_FORWARD_P95_MAX_MS;
  const singleTickFitsBudget =
    options.mutantIgnoreBudgetForSingleTick === true
      ? singleTick7f.samples > 0
      : singleTick7f.samples > 0 && singleTick7f.p95Ms <= G3_FRAME_BUDGET_MS;
  const amortized2fFitsBudget = amortized2f.samples > 0 && amortized2f.p95Ms <= G3_FRAME_BUDGET_MS;
  const amortized3fFitsBudget = amortized3f.samples > 0 && amortized3f.p95Ms <= G3_FRAME_BUDGET_MS;

  const recommendedReplayModel: G3ReplayModelChoice = singleTickFitsBudget ? 'single-tick' : 'amortized';
  const perReplayMs = headlessStep.p95Ms > 0 ? headlessStep.p95Ms : Math.max(0.5, forward.p95Ms * 0.75);
  const headroomMs = Math.max(0, G3_FRAME_BUDGET_MS - forward.p95Ms);
  const recommendedMaxReplayPerTick = singleTickFitsBudget
    ? 7
    : Math.max(1, Math.min(7, Math.floor(headroomMs / perReplayMs)));

  const c15 = summarizeCadence(raw.hash15Ms, 15, forward.p95Ms, options);
  const c30 = summarizeCadence(raw.hash30Ms, 30, forward.p95Ms, options);
  const c60 = summarizeCadence(raw.hash60Ms, 60, forward.p95Ms, options);
  const recommendedCadenceFrames = pickRecommendedCadence(c15, c30, c60);

  const g3Line =
    `/demo.html mobile bench (${raw.romName}, ${raw.resFactor}x): ` +
    `fwd p50=${forward.p50Ms}ms p95=${forward.p95Ms}ms (max=${forward.maxMs}ms), ` +
    `7f single-tick p95=${singleTick7f.p95Ms}ms, ` +
    `amortized 2f/3f p95=${amortized2f.p95Ms}ms/${amortized3f.p95Ms}ms, ` +
    `headless p95=${headlessStep.p95Ms}ms -> ${recommendedReplayModel}`;

  const g9Line =
    `/demo.html mobile G9 (${raw.romName}): ` +
    `c15 p95=${c15.p95Ms}ms (${c15.perSecMs}ms/s), ` +
    `c30 p95=${c30.p95Ms}ms (${c30.perSecMs}ms/s), ` +
    `c60 p95=${c60.p95Ms}ms (${c60.perSecMs}ms/s) -> cadence=${recommendedCadenceFrames}f`;

  return {
    measuredAt,
    environment: {
      userAgent: raw.userAgent,
      deviceMemoryGiB: raw.deviceMemoryGiB,
      hardwareConcurrency: raw.hardwareConcurrency,
      crossOriginIsolated: raw.crossOriginIsolated,
      hasSharedArrayBuffer: raw.hasSharedArrayBuffer,
      romName: raw.romName,
      romBytes: raw.romBytes,
      resFactor: raw.resFactor,
      elapsedMs: round3(raw.elapsedMs),
    },
    g3: {
      forward,
      headlessStep,
      singleTick7f,
      amortized2f,
      amortized3f,
      forwardPassesPhone,
      forwardPassesDesktop,
      singleTickFitsBudget,
      amortized2fFitsBudget,
      amortized3fFitsBudget,
      recommendedReplayModel,
      recommendedMaxReplayPerTick,
    },
    g9: {
      cadences: { 15: c15, 30: c30, 60: c60 },
      recommendedCadenceFrames,
    },
    gatesJsonSnippet: {
      G3: {
        chosenReplayModel: recommendedReplayModel,
        evidence: [g3Line],
      },
      G9: {
        chosenCadenceFrames: recommendedCadenceFrames,
        evidence: [g9Line],
      },
    },
  };
}
