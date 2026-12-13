/**
 * D12 Lock-Free SPSC SharedArrayBuffer Audio Ring (Core Worker -> AudioWorklet directly).
 * - Suppresses writes during rollback replay (`suppressDuringReplay = true`)
 * - Flushes atomically on attempt change
 * - Tracks exact underrun & overrun counters for G8 (must be 0 over 10-min rollback match)
 *
 * Control header (Int32Array, 8 words = 32 bytes):
 *   0: writeIndex (in stereo sample pairs)
 *   1: readIndex  (in stereo sample pairs)
 *   2: underruns
 *   3: overruns
 *   4: flushEpoch
 *   5: capacityFrames (power of 2)
 */
const CTRL_WORDS = 8;
const CTRL_BYTES = CTRL_WORDS * Int32Array.BYTES_PER_ELEMENT;
const W_WRITE = 0;
const W_READ = 1;
const W_UNDERRUNS = 2;
const W_OVERRUNS = 3;
const W_EPOCH = 4;
const W_CAPACITY = 5;

export interface AudioRingStats {
  readonly bufferedFrames: number;
  readonly capacityFrames: number;
  readonly underruns: number;
  readonly overruns: number;
  readonly flushEpoch: number;
}

export function createAudioRingSab(capacityFrames = 8192): SharedArrayBuffer {
  if (!Number.isInteger(capacityFrames) || capacityFrames < 256 || (capacityFrames & (capacityFrames - 1)) !== 0) {
    throw new RangeError(`capacityFrames must be a power of 2 >= 256, got ${capacityFrames}`);
  }
  const totalBytes = CTRL_BYTES + capacityFrames * 2 * Float32Array.BYTES_PER_ELEMENT;
  const sab = new SharedArrayBuffer(totalBytes);
  const ctrl = new Int32Array(sab, 0, CTRL_WORDS);
  Atomics.store(ctrl, W_CAPACITY, capacityFrames);
  return sab;
}

export class SabAudioRing {
  private readonly ctrl: Int32Array | null;
  private readonly pcm: Float32Array | null;
  private readonly capacity: number;
  private readonly mask: number;

  constructor(sab: SharedArrayBuffer | null) {
    if (sab === null) {
      this.ctrl = null;
      this.pcm = null;
      this.capacity = 0;
      this.mask = 0;
      return;
    }
    this.ctrl = new Int32Array(sab, 0, CTRL_WORDS);
    const cap = Atomics.load(this.ctrl, W_CAPACITY);
    if (cap < 256 || (cap & (cap - 1)) !== 0) {
      throw new RangeError(`Uninitialized or invalid audio ring capacity ${cap}`);
    }
    this.capacity = cap;
    this.mask = cap - 1;
    this.pcm = new Float32Array(sab, CTRL_BYTES, cap * 2);
  }

  /**
   * Producer (Core Worker): pushes interleaved stereo Float32 samples.
   * When `inReplay` is true, audio emulation still stepped in C, but SAB writes are suppressed (D12).
   */
  writeInterleaved(stereoSamples: Float32Array, inReplay: boolean): number {
    if (!this.ctrl || !this.pcm || inReplay) return 0;
    const frameCount = Math.floor(stereoSamples.length / 2);
    if (frameCount <= 0) return 0;

    const write = Atomics.load(this.ctrl, W_WRITE);
    const read = Atomics.load(this.ctrl, W_READ);
    const used = (write - read) >>> 0;
    const free = this.capacity - used;

    if (frameCount > free) {
      Atomics.add(this.ctrl, W_OVERRUNS, 1);
    }
    const toWrite = Math.min(frameCount, free);
    for (let i = 0; i < toWrite; i += 1) {
      const dst = ((write + i) & this.mask) * 2;
      const src = i * 2;
      this.pcm[dst] = stereoSamples[src] ?? 0;
      this.pcm[dst + 1] = stereoSamples[src + 1] ?? 0;
    }
    Atomics.store(this.ctrl, W_WRITE, (write + toWrite) | 0);
    return toWrite;
  }

  /**
   * Consumer (AudioWorklet): fills planar left/right output buffers; tracks underruns strictly.
   * Uses `W_EPOCH` + `Atomics.compareExchange` so a concurrent `flush()` from the worker
   * never lets a stale read overwrite `W_READ` backward or replay pre-flush samples.
   */
  readPlanar(leftOut: Float32Array, rightOut: Float32Array): number {
    const requested = Math.min(leftOut.length, rightOut.length);
    if (!this.ctrl || !this.pcm) {
      leftOut.fill(0, 0, requested);
      rightOut.fill(0, 0, requested);
      return 0;
    }
    const epochBefore = Atomics.load(this.ctrl, W_EPOCH);
    if ((epochBefore & 1) !== 0) {
      leftOut.fill(0, 0, requested);
      rightOut.fill(0, 0, requested);
      return 0;
    }
    const read = Atomics.load(this.ctrl, W_READ);
    const write = Atomics.load(this.ctrl, W_WRITE);
    const available = (write - read) >>> 0;

    const toRead = Math.min(requested, available);
    for (let i = 0; i < toRead; i += 1) {
      const src = ((read + i) & this.mask) * 2;
      leftOut[i] = this.pcm[src] ?? 0;
      rightOut[i] = this.pcm[src + 1] ?? 0;
    }
    for (let i = toRead; i < requested; i += 1) {
      leftOut[i] = 0;
      rightOut[i] = 0;
    }

    const nextRead = (read + toRead) | 0;
    const epochAfter = Atomics.load(this.ctrl, W_EPOCH);
    if (epochAfter !== epochBefore || Atomics.compareExchange(this.ctrl, W_READ, read, nextRead) !== read) {
      // Concurrent attempt-change flush won: discard pre-flush audio without rewinding W_READ.
      leftOut.fill(0, 0, requested);
      rightOut.fill(0, 0, requested);
      return 0;
    }

    if (available < requested) {
      Atomics.add(this.ctrl, W_UNDERRUNS, 1);
    }
    return toRead;
  }

  /** Atomic seqlock flush on attempt change (D12): odd epoch while resetting readIndex and per-attempt counters. */
  flush(): void {
    if (!this.ctrl) return;
    Atomics.add(this.ctrl, W_EPOCH, 1);
    const write = Atomics.load(this.ctrl, W_WRITE);
    Atomics.store(this.ctrl, W_READ, write);
    Atomics.store(this.ctrl, W_UNDERRUNS, 0);
    Atomics.store(this.ctrl, W_OVERRUNS, 0);
    Atomics.add(this.ctrl, W_EPOCH, 1);
  }

  getStats(): AudioRingStats {
    if (!this.ctrl) {
      return { bufferedFrames: 0, capacityFrames: 0, underruns: 0, overruns: 0, flushEpoch: 0 };
    }
    const write = Atomics.load(this.ctrl, W_WRITE);
    const read = Atomics.load(this.ctrl, W_READ);
    return {
      bufferedFrames: (write - read) >>> 0,
      capacityFrames: this.capacity,
      underruns: Atomics.load(this.ctrl, W_UNDERRUNS),
      overruns: Atomics.load(this.ctrl, W_OVERRUNS),
      flushEpoch: Atomics.load(this.ctrl, W_EPOCH) >>> 1,
    };
  }
}
