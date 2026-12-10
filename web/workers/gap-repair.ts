import { MAX_PLAYERS, REDUNDANCY_K } from '../../shared/constants.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { ConfirmedTracker } from '../netcode/confirmed-tracker.ts';

export const GAP_ASK_CADENCE_MS = 50;

export interface GapAskPayload {
  readonly attemptId: number;
  readonly targetSlot: number;
  readonly fromFrame: number;
  readonly toFrame: number;
}

export interface GapAskReply {
  readonly attemptId: number;
  readonly slot: number;
  readonly startFrame: number;
  readonly ackFrame: number;
  readonly frames: readonly N64Input[];
}

/**
 * Stalled retransmit window anchored at the oldest local frame some remote has not acked (min peer ack + 1).
 * Null when that frame is already inside the newest REDUNDANCY_K window (nothing older is missing), or when
 * it has aged out of the input ring. Packets carry at most K frames, so the window slides forward as acks arrive.
 */
export function buildGapRepairWindow(
  tracker: ConfirmedTracker,
  localSlot: number,
  remoteSlots: readonly number[],
  newest: number,
): { readonly startFrame: number; readonly frames: readonly N64Input[] } | null {
  let lowestAck = Number.MAX_SAFE_INTEGER;
  for (const s of remoteSlots) {
    if (tracker.getSealFrame(s) >= 0) continue;
    lowestAck = Math.min(lowestAck, tracker.getPeerAck(s));
  }
  if (lowestAck === Number.MAX_SAFE_INTEGER) return null;
  const first = lowestAck + 1;
  if (first >= newest - (REDUNDANCY_K - 1)) return null;
  const end = first + REDUNDANCY_K - 1;
  const frames: N64Input[] = [];
  for (let f = end; f > end - REDUNDANCY_K; f -= 1) {
    const input = tracker.getInput(localSlot, f);
    if (input === null) return null;
    frames.push(input);
  }
  return { startFrame: end, frames };
}

/** Builds a bounded REDUNDANCY_K response carrying cached local inputs for an incoming `gap-ask`. */
export function buildGapAskReply(
  tracker: ConfirmedTracker,
  attemptId: number,
  localSlot: number,
  ackFrame: number,
  fromFrame: number,
  toFrame: number,
): GapAskReply | null {
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 0 || toFrame < fromFrame) {
    return null;
  }
  const end = Math.min(toFrame, fromFrame + REDUNDANCY_K - 1);
  const frames: N64Input[] = [];
  let newest = -1;
  for (let f = end; f >= fromFrame; f -= 1) {
    const inp = tracker.getInput(localSlot, f);
    if (!inp) continue;
    if (newest < 0) newest = f;
    frames.push(inp);
  }
  if (newest < 0 || frames.length === 0) return null;
  return { attemptId, slot: localSlot, startFrame: newest, ackFrame, frames };
}

/** Rate-limits outbound `gap-ask` requests per remote slot while stalled or hard-throttled. */
export class GapAskScheduler {
  private readonly lastAskMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);

  reset(): void {
    this.lastAskMs.fill(Number.NEGATIVE_INFINITY);
  }

  collectDueAsks(
    tracker: ConfirmedTracker,
    remoteSlots: readonly number[],
    attemptId: number,
    simFrame: number,
    delayFrames: number,
    nowMs: number,
  ): GapAskPayload[] {
    const asks: GapAskPayload[] = [];
    for (const slot of remoteSlots) {
      if (tracker.getSealFrame(slot) >= 0) continue;
      const fromFrame = tracker.getHighestContiguous(slot) + 1;
      if (fromFrame > simFrame) continue;
      if (nowMs - (this.lastAskMs[slot] ?? Number.NEGATIVE_INFINITY) < GAP_ASK_CADENCE_MS) continue;
      this.lastAskMs[slot] = nowMs;
      asks.push({
        attemptId,
        targetSlot: slot,
        fromFrame,
        toFrame: Math.min(fromFrame + REDUNDANCY_K - 1, simFrame + delayFrames),
      });
    }
    return asks;
  }
}
