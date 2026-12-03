/**
 * D12 Worker-Owned Monotonic 60 Hz Frame Clock.
 * Runs inside `core-worker.ts` completely independent of display refresh rate (60/120/144/240 Hz).
 * Bounds catch-up burst per wake to avoid spiral-of-death while preserving exact 60.0 Hz cadence.
 */
export const TARGET_FRAME_MS = 1000 / 60;
const MAX_STEPS_PER_WAKE = 4;

export interface FrameClockSnapshot {
  readonly accumulatorMs: number;
  readonly totalTicksEmitted: number;
  readonly lastWakeMs: number;
  readonly maxWakeGapMs: number;
}

export class MonotonicFrameClock {
  private accumulatorMs = 0;
  private lastWakeMs: number | null = null;
  private totalTicksEmitted = 0;
  private maxWakeGapMs = 0;

  /**
   * Advance clock to `nowMs` and return the number of 60 Hz steps due (`0..MAX_STEPS_PER_WAKE`).
   */
  advance(nowMs: number): number {
    if (this.lastWakeMs === null) {
      this.lastWakeMs = nowMs;
      return 0;
    }
    const deltaMs = Math.max(0, nowMs - this.lastWakeMs);
    this.lastWakeMs = nowMs;
    if (deltaMs > this.maxWakeGapMs) this.maxWakeGapMs = deltaMs;

    // Cap accumulator so a long tab freeze never triggers an unbounded burst.
    const maxAccum = TARGET_FRAME_MS * MAX_STEPS_PER_WAKE;
    this.accumulatorMs = Math.min(maxAccum, this.accumulatorMs + deltaMs);

    let steps = 0;
    const epsilon = 1e-9;
    while (this.accumulatorMs + epsilon >= TARGET_FRAME_MS && steps < MAX_STEPS_PER_WAKE) {
      this.accumulatorMs = Math.max(0, this.accumulatorMs - TARGET_FRAME_MS);
      steps += 1;
      this.totalTicksEmitted += 1;
    }
    return steps;
  }

  reset(nowMs: number): void {
    this.accumulatorMs = 0;
    this.lastWakeMs = nowMs;
  }

  getSnapshot(): FrameClockSnapshot {
    return {
      accumulatorMs: this.accumulatorMs,
      totalTicksEmitted: this.totalTicksEmitted,
      lastWakeMs: this.lastWakeMs ?? 0,
      maxWakeGapMs: this.maxWakeGapMs,
    };
  }
}
