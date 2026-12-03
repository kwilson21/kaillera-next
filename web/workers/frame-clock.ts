/**
 * D12 Worker-Owned Monotonic 60 Hz Frame Clock.
 * Runs inside `core-worker.ts` completely independent of display refresh rate (60/120/144/240 Hz).
 * Preserves short-hiccup clock debt to drain at `MAX_STEPS_PER_WAKE = 4` per wake, and flags
 * `needsFreezeRecovery` whenever a long suspension (`>= FREEZE_RECOVERY_MS`) exceeds safe catch-up.
 */
export const TARGET_FRAME_MS = 1000 / 60;
const MAX_STEPS_PER_WAKE = 4;
export const FREEZE_RECOVERY_MS = 1000;

export interface FrameClockSnapshot {
  readonly accumulatorMs: number;
  readonly totalTicksEmitted: number;
  readonly lastWakeMs: number;
  readonly maxWakeGapMs: number;
  readonly needsFreezeRecovery: boolean;
}

export class MonotonicFrameClock {
  private accumulatorMs = 0;
  private lastWakeMs: number | null = null;
  private totalTicksEmitted = 0;
  private maxWakeGapMs = 0;
  private needsFreezeRecovery = false;

  /**
   * Advance clock to `nowMs` and return the number of 60 Hz steps due (`0..MAX_STEPS_PER_WAKE`).
   * Short hiccups retain their remaining debt across subsequent wakes; freezes >= FREEZE_RECOVERY_MS
   * cap catch-up and set `needsFreezeRecovery = true` so the session triggers admission recovery.
   */
  advance(nowMs: number): number {
    if (this.lastWakeMs === null) {
      this.lastWakeMs = nowMs;
      return 0;
    }
    const deltaMs = Math.max(0, nowMs - this.lastWakeMs);
    this.lastWakeMs = nowMs;
    if (deltaMs > this.maxWakeGapMs) this.maxWakeGapMs = deltaMs;

    if (deltaMs >= FREEZE_RECOVERY_MS) {
      this.needsFreezeRecovery = true;
      this.accumulatorMs = TARGET_FRAME_MS * MAX_STEPS_PER_WAKE;
    } else {
      // Preserve short-hiccup debt up to FREEZE_RECOVERY_MS so elapsed frames drain smoothly.
      this.accumulatorMs = Math.min(FREEZE_RECOVERY_MS, this.accumulatorMs + deltaMs);
    }

    let steps = 0;
    const epsilon = 1e-9;
    while (this.accumulatorMs + epsilon >= TARGET_FRAME_MS && steps < MAX_STEPS_PER_WAKE) {
      this.accumulatorMs = Math.max(0, this.accumulatorMs - TARGET_FRAME_MS);
      steps += 1;
      this.totalTicksEmitted += 1;
    }
    return steps;
  }

  consumeFreezeRecovery(): boolean {
    const flagged = this.needsFreezeRecovery;
    this.needsFreezeRecovery = false;
    return flagged;
  }

  reset(nowMs: number): void {
    this.accumulatorMs = 0;
    this.lastWakeMs = nowMs;
    this.needsFreezeRecovery = false;
  }

  getSnapshot(): FrameClockSnapshot {
    return {
      accumulatorMs: this.accumulatorMs,
      totalTicksEmitted: this.totalTicksEmitted,
      lastWakeMs: this.lastWakeMs ?? 0,
      maxWakeGapMs: this.maxWakeGapMs,
      needsFreezeRecovery: this.needsFreezeRecovery,
    };
  }
}
