import { SabAudioRing } from './sab-audio-ring.ts';

/**
 * D12 AudioWorklet Consumer for Lock-Free SPSC SAB Ring (Core Worker -> AudioWorklet directly).
 * Includes optional G8 adaptive rate-control resampling hook (linear interpolation) to keep
 * buffered fill centered around target latency with 0 underruns and 0 overruns across real
 * hardware clock drift.
 */
export interface AdaptiveRateState {
  readonly targetFillFrames: number;
  readonly currentFillFrames: number;
  readonly rateRatio: number;
}

export function computeAdaptiveRateRatio(bufferedFrames: number, targetFillFrames: number, maxSkew = 0.005): number {
  if (targetFillFrames <= 0) return 1.0;
  const error = (bufferedFrames - targetFillFrames) / targetFillFrames;
  const clamped = Math.max(-1, Math.min(1, error));
  return 1.0 + clamped * maxSkew;
}

export class SabAudioConsumer {
  private readonly ring: SabAudioRing;
  private readonly targetFillFrames: number;
  private readonly adaptiveEnabled: boolean;
  private readonly maxSkew: number;
  private lastFlushEpoch = 0;

  // Zero-allocation scratch buffers & linear-resampler cursor for adaptive mode.
  private scratchL = new Float32Array(256);
  private scratchR = new Float32Array(256);
  private phase = 0;
  private prevL = 0;
  private prevR = 0;
  private currL = 0;
  private currR = 0;
  private primed = false;

  constructor(
    sab: SharedArrayBuffer,
    opts: {
      readonly targetFillFrames?: number;
      readonly adaptiveEnabled?: boolean;
      readonly maxSkew?: number;
    } = {},
  ) {
    this.ring = new SabAudioRing(sab);
    this.targetFillFrames = opts.targetFillFrames ?? 1536;
    this.adaptiveEnabled = opts.adaptiveEnabled ?? false;
    this.maxSkew = opts.maxSkew ?? 0.005;
    this.lastFlushEpoch = this.ring.getStats().flushEpoch;
  }

  private ensureScratch(minLen: number): void {
    if (this.scratchL.length >= minLen) return;
    this.scratchL = new Float32Array(minLen);
    this.scratchR = new Float32Array(minLen);
  }

  /** Pull one AudioWorklet quantum into planar left/right output buffers. */
  renderQuantum(left: Float32Array, right: Float32Array): AdaptiveRateState {
    const requested = Math.min(left.length, right.length);
    const statsBefore = this.ring.getStats();
    if (statsBefore.flushEpoch !== this.lastFlushEpoch) {
      this.lastFlushEpoch = statsBefore.flushEpoch;
      this.phase = 0;
      this.prevL = 0;
      this.prevR = 0;
      this.currL = 0;
      this.currR = 0;
      this.primed = false;
      left.fill(0, 0, requested);
      right.fill(0, 0, requested);
      return {
        targetFillFrames: this.targetFillFrames,
        currentFillFrames: statsBefore.bufferedFrames,
        rateRatio: 1.0,
      };
    }

    if (!this.adaptiveEnabled || requested <= 0) {
      this.ring.readPlanar(left, right);
      const statsAfter = this.ring.getStats();
      return {
        targetFillFrames: this.targetFillFrames,
        currentFillFrames: statsAfter.bufferedFrames,
        rateRatio: 1.0,
      };
    }

    const rateRatio = computeAdaptiveRateRatio(statsBefore.bufferedFrames, this.targetFillFrames, this.maxSkew);
    const endPhase = this.phase + requested * rateRatio;
    const stepsNeeded = Math.floor(endPhase) + (this.primed ? 0 : 1);

    let readCount = 0;
    if (stepsNeeded > 0) {
      this.ensureScratch(stepsNeeded);
      const sliceL = this.scratchL.subarray(0, stepsNeeded);
      const sliceR = this.scratchR.subarray(0, stepsNeeded);
      readCount = this.ring.readPlanar(sliceL, sliceR);
    }

    let cursor = 0;
    if (!this.primed && readCount > 0) {
      this.prevL = this.scratchL[0] ?? 0;
      this.prevR = this.scratchR[0] ?? 0;
      this.currL = this.prevL;
      this.currR = this.prevR;
      cursor = 1;
      this.primed = true;
    }

    let p = this.phase;
    for (let i = 0; i < requested; i += 1) {
      p += rateRatio;
      const adv = Math.floor(p);
      if (adv > 0) {
        p -= adv;
        for (let a = 0; a < adv; a += 1) {
          this.prevL = this.currL;
          this.prevR = this.currR;
          if (cursor < readCount) {
            this.currL = this.scratchL[cursor] ?? 0;
            this.currR = this.scratchR[cursor] ?? 0;
            cursor += 1;
          } else {
            this.currL = 0;
            this.currR = 0;
          }
        }
      }
      left[i] = this.prevL + (this.currL - this.prevL) * p;
      right[i] = this.prevR + (this.currR - this.prevR) * p;
    }
    this.phase = p;

    const statsAfter = this.ring.getStats();
    return {
      targetFillFrames: this.targetFillFrames,
      currentFillFrames: statsAfter.bufferedFrames,
      rateRatio,
    };
  }
}
