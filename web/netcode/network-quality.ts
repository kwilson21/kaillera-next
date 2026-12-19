/**
 * Pacing-aware connection quality classifier & 2-window hysteresis tracker (pure ESM, zero DOM).
 *
 * Distinguishes network issues (Excellent / Good / Fair / Poor / Unstable) from local device
 * CPU throttling ('cpu-limited' whenever normalStepP95Ms >= 16.67 ms — never misblaming a slow
 * device on the network). Ported and tightened from ANI adaptive-network-intelligence studies.
 */

export type NetworkQualityGrade = 'Excellent' | 'Good' | 'Fair' | 'Poor' | 'Unstable';
export type NetworkQualityStatus = NetworkQualityGrade | 'cpu-limited' | 'unknown';

export interface ArrivalGapWindow {
  readonly samples: number;
  readonly p95Ms: number;
}

export interface FastFrameWindowSummary {
  readonly observedFrames: number;
  readonly missingFrames: number;
  readonly longestGapFrames: number;
  readonly maxAdvanceGapMs?: number | null | undefined;
}

export interface NetworkQualityObservation {
  readonly timingCoverage: boolean;
  readonly normalStepP95Ms?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly forwardFps?: number | null | undefined;
  readonly rtt?: { readonly samples: number; readonly p50Ms: number; readonly p95Ms: number } | null | undefined;
  readonly arrivalGaps: {
    readonly lockstep?: (ArrivalGapWindow & { readonly maxMs: number }) | null | undefined;
    readonly 'rollback-input'?: ArrivalGapWindow | null | undefined;
  };
  readonly fastFrameGaps?: FastFrameWindowSummary | null | undefined;
}

const FRAME_BUDGET_MS = 1000 / 60;
const INPUT_STALL_TIMEOUT_SECONDS = 5;
const VISIBLE_REPLAY_LIMIT = 7;
const clampNorm = (value: number): number => Math.max(-1, Math.min(8, value));
const isFiniteNonNeg = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * Classifies one observation window under the pacing-aware rule.
 * Returns `'cpu-limited'` (never a bad network grade) when local emulation step P95 exceeds 16.67 ms.
 */
export function classifyNetworkQualityStatus(
  observation: NetworkQualityObservation | null,
  minCompleteCadence = 45,
): NetworkQualityStatus {
  if (!observation?.timingCoverage) return 'unknown';
  const { rtt, arrivalGaps, normalStepP95Ms: step, fastFrameGaps, durationMs, forwardFps } = observation;
  if (isFiniteNonNeg(step) && step >= FRAME_BUDGET_MS) {
    return 'cpu-limited';
  }
  const ordered = arrivalGaps.lockstep;
  const fast = arrivalGaps['rollback-input'];
  if (
    !rtt ||
    !isFiniteNonNeg(rtt.samples) ||
    rtt.samples < 8 ||
    !isFiniteNonNeg(rtt.p50Ms) ||
    !isFiniteNonNeg(rtt.p95Ms) ||
    !ordered ||
    !isFiniteNonNeg(ordered.samples) ||
    ordered.samples < 12 ||
    !isFiniteNonNeg(ordered.p95Ms) ||
    !isFiniteNonNeg(ordered.maxMs) ||
    !isFiniteNonNeg(step)
  ) {
    return 'unknown';
  }
  if (fast && (!isFiniteNonNeg(fast.samples) || !isFiniteNonNeg(fast.p95Ms))) return 'unknown';

  const medianRtt = rtt.p50Ms / 200;
  const rttTail = (rtt.p95Ms - rtt.p50Ms) / 100;
  const orderedGap = ordered.p95Ms / 100;
  const orderedLongest = ordered.maxMs / 1000;
  const fastGap = fast && fast.samples >= 12 ? fast.p95Ms / 100 : -1;
  if (![medianRtt, rttTail, orderedGap, orderedLongest, fastGap, step].every(Number.isFinite)) return 'unknown';

  let fastCadence: number | null = null;
  if (fastFrameGaps && isFiniteNonNeg(durationMs) && durationMs > 0) {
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
      if (missingFrames === 0 && fastCadence < minCompleteCadence) return 'unknown';
    }
  }

  const longest = clampNorm(orderedLongest);
  const fastP95 = clampNorm(fastGap);
  const fastAdvanceGapMs = fastFrameGaps?.maxAdvanceGapMs;
  const fastCoversOrderedGap =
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
      fastP95 < 0 && forwardFps != null && Number.isFinite(forwardFps) && forwardFps >= 30 && step < FRAME_BUDGET_MS;
    return eligibleFair ? 'Fair' : 'Poor';
  }

  const gap = clampNorm(orderedGap);
  const networkGap = fastCoversOrderedGap ? fastP95 : fastP95 >= 0 ? Math.min(gap, fastP95) : gap;
  const arrivalMs =
    100 * clampNorm(medianRtt) + 30 * clampNorm(rttTail) + Math.max(0, 100 * networkGap - FRAME_BUDGET_MS) / 4;
  const likelyDepth = Math.ceil((arrivalMs * 60) / 1000) - 4;
  if (likelyDepth <= 1) return 'Excellent';
  if (likelyDepth <= 4) return 'Good';
  return likelyDepth <= 7 ? 'Fair' : 'Poor';
}

/**
 * 2-window hysteresis stabilizer preventing single noisy frames/windows from flickering the
 * displayed connection grade. `'cpu-limited'` and `'Unstable'` surface immediately; ordinary
 * grade transitions require two consecutive matching windows.
 */
export class NetworkQualityHysteresis {
  private stable: NetworkQualityStatus = 'unknown';
  private pending: NetworkQualityStatus | null = null;

  reset(): void {
    this.stable = 'unknown';
    this.pending = null;
  }

  getStatus(): NetworkQualityStatus {
    return this.stable;
  }

  update(next: NetworkQualityStatus): NetworkQualityStatus {
    if (next === 'unknown') {
      this.pending = null;
      return this.stable;
    }
    if (next === 'cpu-limited' || next === 'Unstable' || this.stable === 'unknown') {
      this.stable = next;
      this.pending = null;
      return this.stable;
    }
    if (next === this.stable) {
      this.pending = null;
      return this.stable;
    }
    if (this.pending === next) {
      this.stable = next;
      this.pending = null;
    } else {
      this.pending = next;
    }
    return this.stable;
  }
}

/** Lightweight status summary derived from a GQI v1 window (used for session observability). */
export function classifyStatusFromGameplayQuality(input: {
  readonly durationMs: number;
  readonly forwardTicks: number;
  readonly forwardTps: number | null;
  readonly applicationRttMs: number | null;
  readonly forwardGapP95Ms: number | null;
  readonly inputStallShare: number | null;
  readonly meanNormalStepMs: number | null;
}): NetworkQualityStatus {
  if (!isFiniteNonNeg(input.durationMs) || !isFiniteNonNeg(input.forwardTicks)) return 'unknown';
  if (input.durationMs < 5000 || input.forwardTicks < 120) return 'unknown';
  if (input.meanNormalStepMs !== null && !isFiniteNonNeg(input.meanNormalStepMs)) return 'unknown';
  if (input.meanNormalStepMs !== null && input.meanNormalStepMs >= FRAME_BUDGET_MS) return 'cpu-limited';
  const rtt = input.applicationRttMs;
  const gap = input.forwardGapP95Ms;
  const tps = input.forwardTps;
  if (!isFiniteNonNeg(rtt)) return 'unknown';
  if (gap !== null && !isFiniteNonNeg(gap)) return 'unknown';
  if (input.inputStallShare !== null && !isFiniteNonNeg(input.inputStallShare)) return 'unknown';
  if (tps !== null && !isFiniteNonNeg(tps)) return 'unknown';
  const stalls = input.inputStallShare ?? 0;
  if (stalls >= 0.25 || (gap !== null && gap >= 5000)) return 'Unstable';
  if (stalls >= 0.08 || (gap !== null && gap >= 230) || (tps !== null && tps < 30)) return 'Poor';
  const likelyDepth = Math.ceil(((rtt / 2 + Math.max(0, (gap ?? 0) - FRAME_BUDGET_MS) / 4) * 60) / 1000) - 4;
  if (tps !== null && tps < 45) return likelyDepth <= 7 ? 'Fair' : 'Poor';
  if (likelyDepth <= 1 && stalls < 0.01 && (tps === null || tps >= 55)) return 'Excellent';
  if (likelyDepth <= 4 && stalls < 0.03) return 'Good';
  return likelyDepth <= 7 ? 'Fair' : 'Poor';
}
