import { RING_SLOTS } from '../../shared/constants.ts';
import type { CoreSnapshot, RollbackSession } from '../netcode/rollback-session.ts';

export interface SeekLabEntry {
  readonly frame: number;
  readonly rdramHash: number;
  readonly cpuHash: number;
  readonly byteLength: number;
}

/**
 * Pure-ESM /demo.html Ring Seek-to-Frame Lab (ADR v3.1 D6, D19).
 * Inspects the 12-slot full-copy ring buffer and seeks to any retained frame cleanly
 * without touching window.* globals.
 */
export class RingSeekLab {
  private readonly session: RollbackSession;
  private readonly history = new Map<number, CoreSnapshot>();
  private readonly order: number[] = [];

  constructor(session: RollbackSession) {
    this.session = session;
  }

  /** Capture the latest ring slot from the active session into the local lab inspector. */
  recordFrame(frame: number): void {
    const snap = this.session.getRingSnapshot(frame);
    if (!snap) return;
    if (!this.history.has(frame)) this.order.push(frame);
    this.history.set(frame, snap);
    while (this.order.length > RING_SLOTS) {
      const evicted = this.order.shift();
      if (evicted !== undefined) this.history.delete(evicted);
    }
  }

  listAvailableFrames(): SeekLabEntry[] {
    const entries: SeekLabEntry[] = [];
    for (const frame of this.order) {
      const snap = this.history.get(frame);
      if (!snap) continue;
      entries.push({
        frame: snap.frame,
        rdramHash: snap.rdramHash,
        cpuHash: snap.cpuHash,
        byteLength: snap.bytes.byteLength,
      });
    }
    return entries;
  }

  getSnapshot(frame: number): CoreSnapshot | null {
    return this.history.get(frame) ?? null;
  }
}
