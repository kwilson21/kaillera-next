import { RING_SLOTS } from '../../shared/constants.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { CoreSnapshot } from './rollback-types.ts';

const APPLIED_RING_CAP = 32;
const APPLIED_RING_MASK = APPLIED_RING_CAP - 1;

function allocRing<T>(size: number): Array<T | undefined> {
  const arr: Array<T | undefined> = [];
  arr.length = size;
  return arr;
}

/**
 * Fixed-capacity 12-slot full-copy snapshot ring paired with bounded `appliedTagFrame`
 * and 32-slot applied-input history. Flat ring storage for O(1) zero-GC hot paths.
 */
export class SnapshotRing {
  private readonly ringFrames = new Int32Array(RING_SLOTS).fill(-1);
  private readonly ringSnaps: Array<CoreSnapshot | undefined> = allocRing<CoreSnapshot>(RING_SLOTS);
  private readonly tagKeys = new Int32Array(APPLIED_RING_CAP).fill(-1);
  private readonly tagVals = new Int32Array(APPLIED_RING_CAP);
  private readonly appliedFrameTags = new Int32Array(APPLIED_RING_CAP).fill(-1);
  private readonly appliedInputsRing: Array<N64Input | undefined> = allocRing<N64Input>(APPLIED_RING_CAP * 4);

  clear(): void {
    this.ringFrames.fill(-1);
    this.ringSnaps.fill(undefined);
    this.tagKeys.fill(-1);
    this.appliedFrameTags.fill(-1);
  }

  recordApplied(frame: number, activeSlots: readonly number[], inputs: ReadonlyMap<number, N64Input>): void {
    const idx = frame & APPLIED_RING_MASK;
    this.appliedFrameTags[idx] = frame;
    const base = idx << 2;
    for (let i = 0; i < activeSlots.length; i += 1) {
      const slot = activeSlots[i]!;
      this.appliedInputsRing[base + slot] = inputs.get(slot);
    }
  }

  getApplied(frame: number, slot: number): N64Input | undefined {
    const idx = frame & APPLIED_RING_MASK;
    if (this.appliedFrameTags[idx] !== frame) return undefined;
    return this.appliedInputsRing[(idx << 2) + slot];
  }

  save(frame: number, snap: CoreSnapshot, _delay: number): void {
    const idx = frame % RING_SLOTS;
    this.ringFrames[idx] = frame;
    this.ringSnaps[idx] = snap;
  }

  get(frame: number): CoreSnapshot | undefined {
    if (frame < 0) return undefined;
    const idx = frame % RING_SLOTS;
    if (this.ringFrames[idx] !== frame) return undefined;
    return this.ringSnaps[idx];
  }

  findLatestAtOrBefore(targetFrame: number): CoreSnapshot | null {
    let best: CoreSnapshot | null = null;
    for (let i = 0; i < RING_SLOTS; i += 1) {
      const frame = this.ringFrames[i]!;
      if (frame >= 0 && frame <= targetFrame) {
        const snap = this.ringSnaps[i];
        if (snap && (!best || frame > best.frame)) {
          best = snap;
        }
      }
    }
    return best;
  }

  setAppliedTag(frame: number, tagFrame: number): void {
    const idx = frame & APPLIED_RING_MASK;
    this.tagKeys[idx] = frame;
    this.tagVals[idx] = tagFrame;
  }

  getAppliedTag(frame: number): number | undefined {
    if (frame < 0) return undefined;
    const idx = frame & APPLIED_RING_MASK;
    if (this.tagKeys[idx] !== frame) return undefined;
    return this.tagVals[idx];
  }
}
