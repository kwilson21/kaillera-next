import { SabAudioRing } from './sab-audio-ring.ts';

/**
 * D12 AudioWorklet Consumer for Lock-Free SPSC SAB Ring (Core Worker -> AudioWorklet directly).
 * Includes optional G8 adaptive rate-control resampling hook to keep buffered fill centered
 * around target latency with 0 underruns and 0 overruns.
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
  private lastFlushEpoch = 0;

  constructor(
    sab: SharedArrayBuffer,
    opts: { readonly targetFillFrames?: number; readonly adaptiveEnabled?: boolean } = {},
  ) {
    this.ring = new SabAudioRing(sab);
    this.targetFillFrames = opts.targetFillFrames ?? 1536;
    this.adaptiveEnabled = opts.adaptiveEnabled ?? false;
    this.lastFlushEpoch = this.ring.getStats().flushEpoch;
  }

  /** Pull one 128-frame AudioWorklet quantum into planar left/right output buffers. */
  renderQuantum(left: Float32Array, right: Float32Array): AdaptiveRateState {
    const statsBefore = this.ring.getStats();
    if (statsBefore.flushEpoch !== this.lastFlushEpoch) {
      this.lastFlushEpoch = statsBefore.flushEpoch;
      left.fill(0);
      right.fill(0);
      return {
        targetFillFrames: this.targetFillFrames,
        currentFillFrames: statsBefore.bufferedFrames,
        rateRatio: 1.0,
      };
    }

    this.ring.readPlanar(left, right);
    const statsAfter = this.ring.getStats();
    const rateRatio = this.adaptiveEnabled
      ? computeAdaptiveRateRatio(statsAfter.bufferedFrames, this.targetFillFrames)
      : 1.0;

    return {
      targetFillFrames: this.targetFillFrames,
      currentFillFrames: statsAfter.bufferedFrames,
      rateRatio,
    };
  }
}
