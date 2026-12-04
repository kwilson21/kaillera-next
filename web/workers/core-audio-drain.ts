import type { SabAudioRing } from '../audio/sab-audio-ring.ts';

/** Subset of the Emscripten module the audio drain reads. `HEAP16` is re-read on every drain (it is replaced when WASM memory grows). */
export interface AudioCoreView {
  readonly HEAP16: Int16Array;
  readonly _kn_host_audio_get_ptr?: () => number;
  readonly _kn_host_audio_get_frames?: () => number;
  readonly _kn_host_audio_clear?: () => void;
  readonly _kn_host_audio_get_rate?: () => number;
}

export type AudioSink = Pick<SabAudioRing, 'writeInterleaved'>;

const DEFAULT_CORE_RATE = 44100;
const INITIAL_SCRATCH_FLOATS = 4096;
const INV_INT16 = 1 / 32768;
const UNITY_RATIO_EPSILON = 0.0005;

/**
 * Builds the per-frame drain: core PCM (HEAP16 interleaved stereo int16) -> Float32 -> linear resample to
 * `targetRate` -> `ring.writeInterleaved`, then clears the core buffer. Nothing is written (and the core
 * buffer is left alone) when the core produced no frames or does not export the audio hooks.
 */
export function createAudioDrain(core: AudioCoreView, ring: AudioSink, targetRate: number): () => void {
  let scratch = new Float32Array(INITIAL_SCRATCH_FLOATS);

  return function drainCoreAudio(): void {
    if (!core._kn_host_audio_get_ptr || !core._kn_host_audio_get_frames || !core._kn_host_audio_clear) return;
    const srcFrames = core._kn_host_audio_get_frames();
    if (srcFrames <= 0) return;

    const srcRate = core._kn_host_audio_get_rate ? core._kn_host_audio_get_rate() : DEFAULT_CORE_RATE;
    const baseIdx = core._kn_host_audio_get_ptr() >>> 1;
    const heap16 = core.HEAP16;

    const ratio = srcRate > 0 && targetRate > 0 ? srcRate / targetRate : 1;
    const dstFrames = Math.max(1, Math.round(srcFrames / ratio));
    if (scratch.length < dstFrames * 2) {
      scratch = new Float32Array(dstFrames * 2);
    }
    const out = scratch.subarray(0, dstFrames * 2);
    if (Math.abs(ratio - 1) < UNITY_RATIO_EPSILON) {
      for (let i = 0; i < srcFrames; i += 1) {
        out[i * 2] = (heap16[baseIdx + i * 2] ?? 0) * INV_INT16;
        out[i * 2 + 1] = (heap16[baseIdx + i * 2 + 1] ?? 0) * INV_INT16;
      }
    } else {
      const lastSrc = srcFrames - 1;
      for (let i = 0; i < dstFrames; i += 1) {
        const pos = i * ratio;
        const idx0 = Math.min(lastSrc, Math.floor(pos));
        const idx1 = Math.min(lastSrc, idx0 + 1);
        const frac = pos - idx0;
        const l0 = (heap16[baseIdx + idx0 * 2] ?? 0) * INV_INT16;
        const r0 = (heap16[baseIdx + idx0 * 2 + 1] ?? 0) * INV_INT16;
        const l1 = (heap16[baseIdx + idx1 * 2] ?? 0) * INV_INT16;
        const r1 = (heap16[baseIdx + idx1 * 2 + 1] ?? 0) * INV_INT16;
        out[i * 2] = l0 + (l1 - l0) * frac;
        out[i * 2 + 1] = r0 + (r1 - r0) * frac;
      }
    }
    ring.writeInterleaved(out, false);
    core._kn_host_audio_clear();
  };
}
