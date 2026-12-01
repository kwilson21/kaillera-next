import type { FastFrameWindowSummary } from './network-arrivals.ts';

export type NetworkQualityGrade = 'Excellent' | 'Good' | 'Fair' | 'Poor' | 'Unstable';

type ArrivalGaps = {
  readonly samples: number;
  readonly p95Ms: number;
};

export type NetworkQualityObservation = {
  readonly timingCoverage: boolean;
  readonly normalStepP95Ms?: number | null;
  readonly durationMs?: number | null;
  readonly forwardFps?: number | null;
  readonly rtt?: { readonly samples: number; readonly p50Ms: number; readonly p95Ms: number } | null;
  readonly arrivalGaps: {
    readonly lockstep?: (ArrivalGaps & { readonly maxMs: number }) | null;
    readonly 'rollback-input'?: ArrivalGaps | null;
  };
  readonly fastFrameGaps?: FastFrameWindowSummary | null;
};

const FRAME_BUDGET_MS = 1000 / 60;
const INPUT_STALL_TIMEOUT_SECONDS = 5;
const VISIBLE_REPLAY_LIMIT = 7;
const normalized = (value: number): number => Math.max(-1, Math.min(8, value));

/** Browser form of the experimental deadline and pacing rules in tools/evaluate_network_quality.py. */
export function classifyNetworkQuality(
  observation: NetworkQualityObservation | null,
  policy: 'deadline' | 'pacing',
  minCompleteCadence: number,
): NetworkQualityGrade | null {
  if (!observation?.timingCoverage) return null;
  const { rtt, arrivalGaps, normalStepP95Ms: step, fastFrameGaps, durationMs, forwardFps } = observation;
  const ordered = arrivalGaps.lockstep;
  const fast = arrivalGaps['rollback-input'];
  if (!rtt || rtt.samples < 8 || !ordered || ordered.samples < 12 || step == null) return null;

  const medianRtt = rtt.p50Ms / 200;
  const rttTail = (rtt.p95Ms - rtt.p50Ms) / 100;
  const orderedGap = ordered.p95Ms / 100;
  const orderedLongest = ordered.maxMs / 1000;
  const fastGap = fast && fast.samples >= 12 ? fast.p95Ms / 100 : -1;
  if (![medianRtt, rttTail, orderedGap, orderedLongest, fastGap, step].every(Number.isFinite) || step >= 24)
    return null;

  let fastCadence = null;
  if (fastFrameGaps && durationMs != null && durationMs > 0) {
    const { observedFrames, missingFrames, longestGapFrames } = fastFrameGaps;
    if (
      Number.isInteger(observedFrames) &&
      observedFrames >= 12 &&
      Number.isInteger(missingFrames) &&
      Number.isInteger(longestGapFrames) &&
      longestGapFrames >= 0 &&
      longestGapFrames <= missingFrames &&
      observedFrames + missingFrames <= 1200
    ) {
      fastCadence = (observedFrames * 1000) / durationMs;
      if (missingFrames === 0 && fastCadence < minCompleteCadence) return null;
    }
  }

  const longest = normalized(orderedLongest);
  const fastP95 = normalized(fastGap);
  const fastAdvanceGapMs = fastFrameGaps?.maxAdvanceGapMs;
  // Ordered delivery may stall while unordered input continues to reach the emulator.
  const fastCoversOrderedGap =
    policy === 'pacing' &&
    longest >= 2 &&
    fastP95 >= 0 &&
    fastCadence != null &&
    fastCadence >= minCompleteCadence &&
    fastFrameGaps != null &&
    fastFrameGaps.longestGapFrames <= VISIBLE_REPLAY_LIMIT &&
    fastAdvanceGapMs != null &&
    fastAdvanceGapMs >= 0 &&
    fastAdvanceGapMs <= VISIBLE_REPLAY_LIMIT * FRAME_BUDGET_MS &&
    forwardFps != null &&
    Number.isFinite(forwardFps) &&
    forwardFps >= minCompleteCadence &&
    step < FRAME_BUDGET_MS;
  if (!fastCoversOrderedGap && longest >= INPUT_STALL_TIMEOUT_SECONDS) return 'Unstable';
  if (!fastCoversOrderedGap && (longest >= 2 || (longest >= 0.23 && (fastP95 < 0 || fastP95 > 0.65)))) {
    const eligibleFair =
      policy === 'pacing' &&
      fastP95 < 0 &&
      forwardFps != null &&
      Number.isFinite(forwardFps) &&
      forwardFps >= 30 &&
      step < FRAME_BUDGET_MS;
    return eligibleFair ? 'Fair' : 'Poor';
  }

  const gap = normalized(orderedGap);
  const networkGap = fastCoversOrderedGap ? fastP95 : fastP95 >= 0 ? Math.min(gap, fastP95) : gap;
  const arrivalMs =
    100 * normalized(medianRtt) + 30 * normalized(rttTail) + Math.max(0, 100 * networkGap - FRAME_BUDGET_MS) / 4;
  const likelyDepth = Math.ceil((arrivalMs * 60) / 1000) - 4;
  if (likelyDepth <= 1) return 'Excellent';
  if (likelyDepth <= 4) return 'Good';
  return likelyDepth <= 7 ? 'Fair' : 'Poor';
}
