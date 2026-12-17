import { MAX_DELAY, MAX_PLAYERS, MIN_DELAY, REDUNDANCY_K, SOLO_DELAY } from '../../shared/constants.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { ConfirmedTracker } from '../netcode/confirmed-tracker.ts';

export const GAP_ASK_CADENCE_MS = 90;
export const GAP_REPLY_DEDUP_MS = 40;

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
export function lowestRemotePeerAck(tracker: ConfirmedTracker, remoteSlots: readonly number[]): number | null {
  let lowestAck = Number.MAX_SAFE_INTEGER;
  for (const s of remoteSlots) {
    if (tracker.getSealFrame(s) >= 0) continue;
    lowestAck = Math.min(lowestAck, tracker.getPeerAck(s));
  }
  return lowestAck === Number.MAX_SAFE_INTEGER ? null : lowestAck;
}

export function buildGapRepairWindow(
  tracker: ConfirmedTracker,
  localSlot: number,
  remoteSlots: readonly number[],
  newest: number,
): { readonly startFrame: number; readonly frames: readonly N64Input[] } | null {
  const lowestAck = lowestRemotePeerAck(tracker, remoteSlots);
  if (lowestAck === null) return null;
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
    if (!inp) {
      if (newest >= 0) break;
      continue;
    }
    if (newest < 0) newest = f;
    frames.push(inp);
  }
  if (newest < 0 || frames.length === 0) return null;
  return { attemptId, slot: localSlot, startFrame: newest, ackFrame, frames };
}

export const PEER_PHANTOM_MS = 5_000;

/** Tracks wall-clock progress per remote slot so silent peers are excluded from soft-throttle pacing after 5s. */
export class PhantomPeerTracker {
  private readonly lastAdvanceMs = new Float64Array(MAX_PLAYERS).fill(0);

  resetAll(nowMs: number): void {
    this.lastAdvanceMs.fill(nowMs);
  }

  noteAdvance(slot: number, nowMs: number): void {
    if (slot >= 0 && slot < MAX_PLAYERS) this.lastAdvanceMs[slot] = nowMs;
  }

  isPhantom(slot: number, nowMs: number): boolean {
    if (slot < 0 || slot >= MAX_PLAYERS) return false;
    return nowMs - (this.lastAdvanceMs[slot] ?? nowMs) >= PEER_PHANTOM_MS;
  }

  collectPhantoms(slots: readonly number[], nowMs: number): number[] {
    return slots.filter((s) => this.isPhantom(s, nowMs));
  }
}

/** Rate-limits outbound `gap-ask` requests per remote slot (shared with `OutOfOrderNackTracker`). */
export class GapAskScheduler {
  private readonly lastAskMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);
  private readonly lastAskFrom = new Int32Array(MAX_PLAYERS).fill(-1);

  reset(): void {
    this.lastAskMs.fill(Number.NEGATIVE_INFINITY);
    this.lastAskFrom.fill(-1);
  }

  getLastAskMs(slot: number): number {
    return this.lastAskMs[slot] ?? Number.NEGATIVE_INFINITY;
  }

  getLastAskFrom(slot: number): number {
    return this.lastAskFrom[slot] ?? -1;
  }

  noteAsked(slot: number, fromFrame: number, nowMs: number): void {
    if (slot < 0 || slot >= MAX_PLAYERS) return;
    this.lastAskFrom[slot] = fromFrame;
    this.lastAskMs[slot] = nowMs;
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
      this.lastAskFrom[slot] = fromFrame;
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

/** Deduplicates identical `(fromSlot, fromFrame, toFrame)` `gap-ask` replies within `40 ms` and cross-channel NACKs within `90 ms`. */
export class GapAskReplyDeduper {
  private readonly lastFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastTo = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastAtMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);
  private readonly lastNackFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastNackAtMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);

  reset(): void {
    this.lastFrom.fill(-1);
    this.lastTo.fill(-1);
    this.lastAtMs.fill(Number.NEGATIVE_INFINITY);
    this.lastNackFrom.fill(-1);
    this.lastNackAtMs.fill(Number.NEGATIVE_INFINITY);
  }

  shouldReply(fromSlot: number, fromFrame: number, toFrame: number, nowMs: number): boolean {
    if (fromSlot < 0 || fromSlot >= MAX_PLAYERS) return false;
    if (
      this.lastNackFrom[fromSlot] === fromFrame &&
      nowMs - (this.lastNackAtMs[fromSlot] ?? Number.NEGATIVE_INFINITY) < 90
    ) {
      return false;
    }
    if (
      this.lastFrom[fromSlot] === fromFrame &&
      this.lastTo[fromSlot] === toFrame &&
      nowMs - (this.lastAtMs[fromSlot] ?? Number.NEGATIVE_INFINITY) < GAP_REPLY_DEDUP_MS
    ) {
      return false;
    }
    this.lastFrom[fromSlot] = fromFrame;
    this.lastTo[fromSlot] = toFrame;
    this.lastAtMs[fromSlot] = nowMs;
    return true;
  }

  /** Suppresses piggyback-NACK floods per slot within `90 ms` and skips duplicates already answered by `gap-ask`. */
  shouldReplyNack(fromSlot: number, fromFrame: number, _toFrame: number, nowMs: number): boolean {
    if (fromSlot < 0 || fromSlot >= MAX_PLAYERS) return false;
    if (
      nowMs - (this.lastNackAtMs[fromSlot] ?? Number.NEGATIVE_INFINITY) < 90 ||
      (this.lastFrom[fromSlot] === fromFrame && nowMs - (this.lastAtMs[fromSlot] ?? Number.NEGATIVE_INFINITY) < 90)
    ) {
      return false;
    }
    this.lastNackFrom[fromSlot] = fromFrame;
    this.lastNackAtMs[fromSlot] = nowMs;
    return true;
  }
}

export function computeStallTimeoutMs(
  waitingSlots: readonly number[],
  disconnectedMask: number,
  connectedTimeoutMs: number,
  disconnectedTimeoutMs: number,
): number {
  return waitingSlots.length > 0 && waitingSlots.every((s) => (disconnectedMask & (1 << s)) !== 0)
    ? disconnectedTimeoutMs
    : connectedTimeoutMs;
}

export function missingRemoteSlots(
  tracker: ConfirmedTracker,
  remoteSlots: readonly number[],
  needed: number,
): number[] {
  return remoteSlots.filter((s) => {
    const [seal, contig] = [tracker.getSealFrame(s), tracker.getHighestContiguous(s)];
    return (seal < 0 || contig < seal - 1) && contig < needed;
  });
}

export function ackFrameForSlots(tracker: ConfirmedTracker, remoteSlots: readonly number[], simFrame: number): number {
  let ack = Number.MAX_SAFE_INTEGER;
  for (const s of remoteSlots) {
    const seal = tracker.getSealFrame(s);
    if (seal >= 0 && tracker.getHighestContiguous(s) >= seal - 1) continue;
    ack = Math.min(ack, tracker.getHighestContiguous(s));
  }
  return ack === Number.MAX_SAFE_INTEGER ? simFrame : ack;
}

export interface NormalizedAttempt {
  numPlayers: number;
  localSlot: number;
  delayFrames: number;
  activeSlots: readonly number[];
  vacantSlots: readonly number[];
}

/** Maps the room slot mask to C engine args (1P solo delay=0, else numPlayers=highest+1, clamped delay). */
export function normalizeAttempt(
  mask: number,
  localSlot: number,
  delayFrames: number,
  streamingHost = false,
): NormalizedAttempt {
  const allSlotsMask = (1 << MAX_PLAYERS) - 1;
  if (!Number.isInteger(mask) || mask < 1 || mask > allSlotsMask) {
    throw new RangeError(`activeSlotMask ${mask} outside 1..${allSlotsMask}`);
  }
  if (!Number.isInteger(localSlot) || localSlot < 0 || localSlot >= MAX_PLAYERS || (mask & (1 << localSlot)) === 0) {
    throw new RangeError(`local slot ${localSlot} is not in activeSlotMask ${mask}`);
  }
  if (Number.isNaN(delayFrames)) throw new RangeError('delayFrames is NaN');
  const activeSlots = Array.from({ length: MAX_PLAYERS }, (_, s) => s).filter((s) => (mask & (1 << s)) !== 0);
  if (activeSlots.length === 1) {
    return { numPlayers: 1, localSlot: 0, delayFrames: SOLO_DELAY, activeSlots: [0], vacantSlots: [] };
  }
  const numPlayers = (activeSlots[activeSlots.length - 1] ?? 0) + 1;
  const vacantSlots = Array.from({ length: numPlayers }, (_, s) => s).filter((s) => (mask & (1 << s)) === 0);
  const raw = Math.trunc(delayFrames);
  const delay = streamingHost && raw === 0 ? 0 : Math.max(MIN_DELAY, Math.min(MAX_DELAY, raw));
  return { numPlayers, localSlot, delayFrames: delay, activeSlots, vacantSlots };
}
