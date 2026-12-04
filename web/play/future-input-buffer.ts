import type { N64Input } from '../../shared/protocol/wire-codec.ts';

export interface BufferedRemoteInput {
  readonly slot: number;
  readonly frame: number;
  readonly input: N64Input;
}

const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_MAX_PER_ATTEMPT = 4096;
const SLOT_STRIDE = 0x1_0000_0000; // frames are uint32 on the wire

/**
 * Holds remote inputs that belong to an attempt this client has not adopted yet (its RoomView or ROM lags the
 * peers'). Senders only repeat the newest REDUNDANCY_K frames, so dropping an early packet loses its frames for
 * good and the pair deadlocks; the buffer hands them to the engine of that attempt when it boots instead.
 * Bounded on every axis because attempt ids and frames come straight off the wire: at most `maxAttempts` attempts
 * (the highest ids win), `maxPerAttempt` distinct (slot, frame) pairs each, retransmitted duplicates collapse, and
 * on overflow the NEWEST input is dropped (the earliest frames are the ones contiguity needs).
 */
export class FutureInputBuffer {
  private readonly byAttempt = new Map<number, Map<number, BufferedRemoteInput>>();
  private readonly maxAttempts: number;
  private readonly maxPerAttempt: number;

  constructor(maxAttempts = DEFAULT_MAX_ATTEMPTS, maxPerAttempt = DEFAULT_MAX_PER_ATTEMPT) {
    this.maxAttempts = maxAttempts;
    this.maxPerAttempt = maxPerAttempt;
  }

  add(attemptId: number, slot: number, frame: number, input: N64Input): void {
    let entries = this.byAttempt.get(attemptId);
    if (!entries) {
      if (this.byAttempt.size >= this.maxAttempts) {
        const lowest = Math.min(...this.byAttempt.keys());
        if (attemptId < lowest) return;
        this.byAttempt.delete(lowest);
      }
      entries = new Map();
      this.byAttempt.set(attemptId, entries);
    }
    const key = slot * SLOT_STRIDE + frame;
    if (entries.has(key) || entries.size >= this.maxPerAttempt) return;
    entries.set(key, { slot, frame, input });
  }

  /** Removes and returns the buffered inputs of `attemptId` in arrival order. */
  take(attemptId: number): BufferedRemoteInput[] {
    const entries = this.byAttempt.get(attemptId);
    this.byAttempt.delete(attemptId);
    return entries ? [...entries.values()] : [];
  }

  /** Forgets every attempt up to and including `attemptId` (they can never boot again). */
  discardThrough(attemptId: number): void {
    for (const id of this.byAttempt.keys()) {
      if (id <= attemptId) this.byAttempt.delete(id);
    }
  }

  clear(): void {
    this.byAttempt.clear();
  }
}
