import { RING_SLOTS } from '../../shared/constants.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { CoreSnapshot } from './rollback-types.ts';

/**
 * Fixed-capacity 12-slot full-copy snapshot ring paired with bounded `appliedTagFrame`
 * and 32-slot applied-input history. Prunes alongside ring evictions for O(1) memory.
 */
export class SnapshotRing {
  private readonly ring = new Map<number, CoreSnapshot>();
  private readonly order: number[] = [];
  private readonly appliedTagFrame = new Map<number, number>();
  private readonly appliedFrameTags = new Int32Array(32).fill(-1);
  private readonly appliedInputsRing: Array<Array<N64Input | undefined>> = Array.from({ length: 32 }, () =>
    Array.from({ length: 4 }),
  );

  clear(): void {
    this.ring.clear();
    this.order.length = 0;
    this.appliedTagFrame.clear();
    this.appliedFrameTags.fill(-1);
  }

  recordApplied(frame: number, activeSlots: readonly number[], inputs: ReadonlyMap<number, N64Input>): void {
    const idx = frame & 31;
    this.appliedFrameTags[idx] = frame;
    const row = this.appliedInputsRing[idx]!;
    for (let i = 0; i < activeSlots.length; i += 1) {
      const slot = activeSlots[i]!;
      row[slot] = inputs.get(slot);
    }
  }

  getApplied(frame: number, slot: number): N64Input | undefined {
    const idx = frame & 31;
    if (this.appliedFrameTags[idx] !== frame) return undefined;
    return this.appliedInputsRing[idx]?.[slot];
  }

  save(frame: number, snap: CoreSnapshot, delay: number): void {
    if (!this.ring.has(frame)) {
      this.order.push(frame);
    }
    this.ring.set(frame, snap);
    while (this.order.length > RING_SLOTS) {
      const evicted = this.order.shift();
      if (evicted !== undefined) {
        this.ring.delete(evicted);
        this.appliedTagFrame.delete(evicted - delay - 1);
      }
    }
    const oldest = this.order[0];
    if (oldest !== undefined && this.appliedTagFrame.size > RING_SLOTS * 2) {
      const minKeep = oldest - delay;
      for (const f of this.appliedTagFrame.keys()) {
        if (f < minKeep) this.appliedTagFrame.delete(f);
      }
    }
  }

  get(frame: number): CoreSnapshot | undefined {
    return this.ring.get(frame);
  }

  findLatestAtOrBefore(targetFrame: number): CoreSnapshot | null {
    let best: CoreSnapshot | null = null;
    for (const [frame, snap] of this.ring.entries()) {
      if (frame <= targetFrame && (!best || frame > best.frame)) {
        best = snap;
      }
    }
    return best;
  }

  setAppliedTag(frame: number, tagFrame: number): void {
    this.appliedTagFrame.set(frame, tagFrame);
  }

  getAppliedTag(frame: number): number | undefined {
    return this.appliedTagFrame.get(frame);
  }
}
