/**
 * GQI v1 (Gameplay Quality Index) — pure-ESM, zero-DOM port for v2.
 *
 * Measures one peer's foreground Rollback window across six components:
 *   1. Forward TPS (saturates at 60)
 *   2. Application RTT (median peer ping ms, budget = 2 frames)
 *   3. Forward gap P95 (ms between normal tick completions, budget = 1.5 frames)
 *   4. Input stall share (stalled ticks / profiled ticks)
 *   5. Replay work (replay steps per normal tick)
 *   6. Emulation step cost (mean ms inside normal step, budget = 0.5 frame)
 *
 * Score = 100 * geometric mean of the six [0, 1] component scores.
 * Exact parity with docs/research/gameplay-quality.md and web/admin/index.ts.
 */

const FRAME_MS = 1000 / 60;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;
const isFiniteNonNeg = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export interface GameplayQualityTick {
  readonly path: 'normal' | 'stall' | 'replay';
  readonly stepMs?: number | undefined;
  readonly replaySteps?: number | undefined;
  readonly workerCoproc?: boolean | undefined;
}

export interface GameplayQualitySummary {
  readonly version: 1;
  readonly score: number | null;
  readonly durationMs: number;
  readonly forwardTicks: number;
  readonly profiledTicks: number;
  readonly forwardTps: number | null;
  readonly applicationRttMs: number | null;
  readonly forwardGapP95Ms: number | null;
  readonly inputStallShare: number | null;
  readonly replayStepsPerForwardTick: number | null;
  readonly meanNormalStepMs: number | null;
}

/** Exact GQI v1 summary computed from raw counters and a 257-bin gap histogram. */
export function computeGameplayQualityScore(input: {
  readonly elapsedMs: number;
  readonly forwardTicks: number;
  readonly profiledTicks: number;
  readonly stalls: number;
  readonly replaySteps: number;
  readonly totalStepMs: number;
  readonly workerReplay: boolean;
  readonly forwardGapP95Ms: number | null;
  readonly pingMs: number | null;
}): number | null {
  const { elapsedMs, forwardTicks, profiledTicks, stalls, replaySteps, totalStepMs, workerReplay, forwardGapP95Ms } =
    input;
  if (
    !isFiniteNonNeg(elapsedMs) ||
    !isFiniteNonNeg(forwardTicks) ||
    !isFiniteNonNeg(profiledTicks) ||
    !isFiniteNonNeg(stalls) ||
    !isFiniteNonNeg(replaySteps) ||
    !isFiniteNonNeg(totalStepMs) ||
    !isFiniteNonNeg(forwardGapP95Ms) ||
    !isFiniteNonNeg(input.pingMs)
  ) {
    return null;
  }
  const rtt = input.pingMs;
  const replayRate = forwardTicks > 0 && !workerReplay ? replaySteps / forwardTicks : null;
  const complete = elapsedMs >= 5000 && forwardTicks >= 120 && replayRate !== null;
  if (!complete || profiledTicks <= 0) return null;

  const tps = elapsedMs > 0 ? (forwardTicks * 1000) / elapsedMs : 0;
  const stallShare = Math.min(1, stalls / profiledTicks);
  const meanStep = totalStepMs / forwardTicks;

  const sTps = Math.min(1, tps / 60);
  const sRtt = rtt === 0 ? 1 : Math.min(1, (2 * FRAME_MS) / rtt);
  const sGap = forwardGapP95Ms === 0 ? 1 : Math.min(1, (1.5 * FRAME_MS) / forwardGapP95Ms);
  const sStall = 1 / (1 + stallShare / 0.01);
  const sReplay = 1 / (1 + replayRate);
  const sStep = meanStep === 0 ? 1 : Math.min(1, FRAME_MS / 2 / meanStep);

  return round3(100 * (sTps * sRtt * sGap * sStall * sReplay * sStep) ** (1 / 6));
}

export class GameplayQualityMeter {
  // Bins 0..255 = whole-ms upper bounds; bin 256 = overflow (uses longestGap).
  private readonly gapCounts = new Uint32Array(257);
  private windowStartMs = 0;
  private lastForwardMs = 0;
  private longestGapMs = 0;
  private forward = 0;
  private stalls = 0;
  private observed = 0;
  private replaySteps = 0;
  private totalStepMs = 0;
  private workerReplay = false;
  // Sticky capability flag: reset() starts a new measurement window without restoring a missing core export.
  private replayUnavailable = false;

  constructor(startMs: number) {
    this.reset(startMs);
  }

  reset(startMs: number): void {
    const safeStart = isFiniteNonNeg(startMs) ? startMs : 0;
    this.gapCounts.fill(0);
    this.windowStartMs = safeStart;
    this.lastForwardMs = safeStart;
    this.longestGapMs = 0;
    this.forward = 0;
    this.stalls = 0;
    this.observed = 0;
    this.replaySteps = 0;
    this.totalStepMs = 0;
    this.workerReplay = false;
  }

  /** Marks replay-step coverage unavailable (e.g. older core export or worker offload) without adding a fake tick. */
  markReplayUnavailable(): void {
    this.replayUnavailable = true;
  }

  /** Zero-allocation hot-path tick recorder. */
  record(tick: GameplayQualityTick, atMs: number): void {
    if (!isFiniteNonNeg(atMs)) return;
    if (tick.path === 'normal') {
      if (!isFiniteNonNeg(tick.stepMs)) return;
      this.observed += 1;
      const gap = atMs - this.lastForwardMs;
      this.lastForwardMs = atMs;
      if (gap > this.longestGapMs) this.longestGapMs = gap;
      const bucket = gap <= 0 ? 0 : gap >= 256 ? 256 : Math.ceil(gap);
      this.gapCounts[bucket] = (this.gapCounts[bucket] ?? 0) + 1;
      this.forward += 1;
      this.totalStepMs += tick.stepMs;
    } else if (tick.path === 'stall') {
      this.observed += 1;
      this.stalls += 1;
    } else if (tick.path === 'replay') {
      if (tick.replaySteps !== undefined && !isFiniteNonNeg(tick.replaySteps)) return;
      this.observed += 1;
      this.replaySteps += tick.replaySteps ?? 0;
      if (tick.workerCoproc) this.workerReplay = true;
    }
  }

  private p95GapMs(): number | null {
    if (this.forward === 0) return null;
    let remaining = Math.ceil(this.forward * 0.95);
    for (let i = 0; i < 257; i += 1) {
      remaining -= this.gapCounts[i] ?? 0;
      if (remaining <= 0) return i === 256 ? Math.ceil(this.longestGapMs) : i;
    }
    return Math.ceil(this.longestGapMs);
  }

  /** Produces a GQI v1 summary (`score` is `null` until completeness gates are met). */
  summary(nowMs: number, pingMs: number | null): GameplayQualitySummary {
    const elapsedMs = isFiniteNonNeg(nowMs) ? Math.max(0, nowMs - this.windowStartMs) : 0;
    const gap = this.p95GapMs();
    const tps = elapsedMs > 0 ? (this.forward * 1000) / elapsedMs : null;
    const rtt = isFiniteNonNeg(pingMs) ? pingMs : null;
    const stallShare = this.observed > 0 ? this.stalls / this.observed : null;
    const missingReplay = this.workerReplay || this.replayUnavailable;
    const replayRate = this.forward > 0 && !missingReplay ? this.replaySteps / this.forward : null;
    const meanStep = this.forward > 0 ? this.totalStepMs / this.forward : null;
    const score = computeGameplayQualityScore({
      elapsedMs,
      forwardTicks: this.forward,
      profiledTicks: this.observed,
      stalls: this.stalls,
      replaySteps: this.replaySteps,
      totalStepMs: this.totalStepMs,
      workerReplay: missingReplay,
      forwardGapP95Ms: gap,
      pingMs: rtt,
    });
    return {
      version: 1,
      score,
      durationMs: elapsedMs,
      forwardTicks: this.forward,
      profiledTicks: this.observed,
      forwardTps: tps === null ? null : round3(tps),
      applicationRttMs: rtt === null ? null : round3(rtt),
      forwardGapP95Ms: gap,
      inputStallShare: stallShare,
      replayStepsPerForwardTick: replayRate,
      meanNormalStepMs: meanStep,
    };
  }
}

/**
 * Re-computes only the `score` field on an already-sampled summary using the main thread's
 * latest measured application RTT (since the core worker does not hold peer ping state).
 */
export function finalizeGameplayQualityWithRtt(
  base: GameplayQualitySummary,
  pingMs: number | null,
): GameplayQualitySummary {
  const rtt = isFiniteNonNeg(pingMs) ? round3(pingMs) : null;
  const workerReplay = base.forwardTicks > 0 && base.replayStepsPerForwardTick === null;
  const score = computeGameplayQualityScore({
    elapsedMs: base.durationMs,
    forwardTicks: base.forwardTicks,
    profiledTicks: base.profiledTicks,
    stalls: isFiniteNonNeg(base.inputStallShare) ? base.inputStallShare * base.profiledTicks : -1,
    replaySteps:
      base.replayStepsPerForwardTick === null
        ? 0
        : isFiniteNonNeg(base.replayStepsPerForwardTick)
          ? base.replayStepsPerForwardTick * base.forwardTicks
          : -1,
    totalStepMs: isFiniteNonNeg(base.meanNormalStepMs) ? base.meanNormalStepMs * base.forwardTicks : -1,
    workerReplay,
    forwardGapP95Ms: base.forwardGapP95Ms,
    pingMs: isFiniteNonNeg(pingMs) ? pingMs : null,
  });
  return { ...base, applicationRttMs: rtt, score };
}
