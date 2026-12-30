import {
  EDGE_STALL_DEPTH,
  GGPO_HARD_THROTTLE_OFFSET,
  GGPO_SOFT_THROTTLE_OFFSET,
  MAX_PLAYERS,
  REDUNDANCY_K,
} from '../../shared/constants.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { ConfirmedTracker } from './confirmed-tracker.ts';

type ControlGapAsk = Extract<ControlMessage, { type: 'gap-ask' }>;

// Symmetric GGPO + Sub-Frame Phase Sync + Piggybacked NACK + High-RTT K=3 beat raw frameAdv>=delay+2,
// button Edge-FEC (broke 80% BW budget & lost at 120ms), asymmetric delay (unfair), and delay=0 default:
// equal-RTT 120ms WAN stops false-stalling (<=33.3ms Delta vs Solo) while >=80% BW savings & maxRollbackDepth<=6 hold.

export const HIGH_RTT_FRAMES_THRESHOLD = 6.0; // ~100 ms RTT; clean bidirectional samples exclude 60 ms + jitter while catching >= 120 ms WAN
export const PIGGYBACK_NACK_COOLDOWN_MS = 90;
export const MAX_FUTURE_REMOTE_WINDOW = 64; // Strictly below KN_INPUT_RING_SIZE (256) - MAX_VISIBLE_RB - MAX_DELAY so future frames never alias C's ring.

export interface SymmetricGgpoDecision {
  readonly waitingSlots: number[] | null;
  readonly softThrottled: boolean;
}

const DECISION_CLEAR: SymmetricGgpoDecision = { waitingSlots: null, softThrottled: false };
const DECISION_SOFT: SymmetricGgpoDecision = { waitingSlots: null, softThrottled: true };

/** Converts `(ackFrame, 8-bit nackMask)` into the inclusive missing `[fromFrame, toFrame]` range. */
export function nackMaskToRange(
  ackFrame: number,
  nackMask: number,
): { readonly fromFrame: number; readonly toFrame: number } | null {
  const mask = nackMask & 0xff;
  if (mask === 0 || !Number.isInteger(ackFrame) || ackFrame < -1) return null;
  let [lo, hi] = [-1, -1];
  for (let bit = 0; bit < 8; bit += 1) {
    if ((mask & (1 << bit)) === 0) continue;
    if (lo < 0) lo = bit;
    hi = bit;
  }
  return lo >= 0 ? { fromFrame: ackFrame + 1 + lo, toFrame: ackFrame + 1 + hi } : null;
}

function isSlotSealedDone(tracker: ConfirmedTracker, slot: number): boolean {
  const seal = tracker.getSealFrame(slot);
  return seal >= 0 && tracker.getHighestContiguous(slot) >= seal - 1;
}

/**
 * Symmetric clock-advantage GGPO throttle + RTT estimator + 2P piggybacked unordered NACK collector.
 * Falls back cleanly to single-sided `frameAdv >= delay + offset` on cold starts before bidirectional packets flow.
 */
export class SymmetricGgpoTracker {
  private readonly lastRemoteStart = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastRemoteAck = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly hasBidirectional = new Uint8Array(MAX_PLAYERS);
  private readonly clockSkew = new Float64Array(MAX_PLAYERS);
  private readonly rttFrames = new Float64Array(MAX_PLAYERS);
  private readonly rttSeeded = new Uint8Array(MAX_PLAYERS);
  private readonly lastSampledSimFrame = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly dirty = new Uint8Array(MAX_PLAYERS);
  private readonly lastRttAck = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastNackFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastNackMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);

  reset(): void {
    this.lastRemoteStart.fill(-1);
    this.lastRemoteAck.fill(-1);
    this.hasBidirectional.fill(0);
    this.clockSkew.fill(0);
    this.rttFrames.fill(0);
    this.rttSeeded.fill(0);
    this.lastSampledSimFrame.fill(-1);
    this.dirty.fill(0);
    this.lastRttAck.fill(-1);
    this.lastNackFrom.fill(-1);
    this.lastNackMs.fill(Number.NEGATIVE_INFINITY);
  }

  noteRemotePacket(slot: number, startFrame: number, ackFrame?: number): void {
    if (
      slot < 0 ||
      slot >= MAX_PLAYERS ||
      !Number.isInteger(startFrame) ||
      startFrame < 0 ||
      startFrame >= 0x80000000
    ) {
      return;
    }
    if (startFrame > (this.lastRemoteStart[slot] ?? -1)) this.lastRemoteStart[slot] = startFrame;
    if (ackFrame !== undefined && Number.isInteger(ackFrame) && ackFrame >= 0 && ackFrame < 0x80000000) {
      if (ackFrame > (this.lastRemoteAck[slot] ?? -1)) this.lastRemoteAck[slot] = ackFrame;
    }
    if ((this.lastRemoteStart[slot] ?? -1) >= 0 && (this.lastRemoteAck[slot] ?? -1) >= 0) {
      this.hasBidirectional[slot] = 1;
    }
    this.dirty[slot] = 1;
  }

  noteRemoteAck(slot: number, ackFrame: number): void {
    if (slot < 0 || slot >= MAX_PLAYERS || !Number.isInteger(ackFrame) || ackFrame < 0 || ackFrame >= 0x80000000) {
      return;
    }
    if (ackFrame > (this.lastRemoteAck[slot] ?? -1)) {
      this.lastRemoteAck[slot] = ackFrame;
      if ((this.lastRemoteStart[slot] ?? -1) >= 0) this.hasBidirectional[slot] = 1;
      this.dirty[slot] = 1;
    }
  }

  evaluate(
    tracker: ConfirmedTracker,
    remoteSlots: readonly number[],
    simFrame: number,
    delayFrames: number,
    isPhantom?: (slot: number) => boolean,
  ): SymmetricGgpoDecision {
    let hardSlots: number[] | null = null;
    let softThrottled = false;

    for (let i = 0; i < remoteSlots.length; i += 1) {
      const s = remoteSlots[i]!;
      if (isSlotSealedDone(tracker, s)) continue;
      const frameAdv = simFrame - tracker.getHighestContiguous(s);

      if (this.hasBidirectional[s] === 0) {
        if (frameAdv <= EDGE_STALL_DEPTH && frameAdv >= delayFrames + GGPO_HARD_THROTTLE_OFFSET) {
          if (hardSlots === null) hardSlots = [s];
          else hardSlots.push(s);
        } else if (!isPhantom?.(s) && frameAdv >= delayFrames + GGPO_SOFT_THROTTLE_OFFSET) {
          softThrottled = true;
        }
        continue;
      }

      const localBehind = frameAdv;
      const latestRemote = Math.min(this.lastRemoteStart[s] ?? 0, tracker.getHighestContiguous(s) + EDGE_STALL_DEPTH);
      const effectiveAck = Math.min(this.lastRemoteAck[s] ?? 0, simFrame + delayFrames);
      const remoteBehind = Math.max(0, latestRemote - delayFrames - effectiveAck);
      const rawSkew = Math.max(-EDGE_STALL_DEPTH, Math.min(EDGE_STALL_DEPTH, (localBehind - remoteBehind) / 2));
      // Only sample RTT when both directions delivered fresh contiguous frames (ignores P0->P1 & P1->P0 packet drops).
      const cleanRttSample =
        this.dirty[s] === 1 &&
        effectiveAck > Math.max(delayFrames, this.lastRttAck[s] ?? -1) &&
        tracker.getHighestContiguous(s) >= latestRemote;
      const rawRtt = Math.max(0, localBehind + remoteBehind + 2 * delayFrames);
      if (simFrame > (this.lastSampledSimFrame[s] ?? -1) || this.dirty[s] === 1) {
        this.clockSkew[s] = 0.75 * (this.clockSkew[s] ?? 0) + 0.25 * rawSkew;
        if (cleanRttSample) {
          this.rttFrames[s] = this.rttSeeded[s] ? 0.9 * (this.rttFrames[s] ?? rawRtt) + 0.1 * rawRtt : rawRtt;
          this.rttSeeded[s] = 1;
          this.lastRttAck[s] = effectiveAck;
        }
        this.lastSampledSimFrame[s] = simFrame;
        this.dirty[s] = 0;
      }

      if (frameAdv >= EDGE_STALL_DEPTH || (this.clockSkew[s] ?? 0) >= GGPO_HARD_THROTTLE_OFFSET) {
        if (hardSlots === null) hardSlots = [s];
        else hardSlots.push(s);
      } else if (!isPhantom?.(s) && (this.clockSkew[s] ?? 0) >= GGPO_SOFT_THROTTLE_OFFSET) {
        softThrottled = true;
      }
    }

    return hardSlots !== null
      ? { waitingSlots: hardSlots, softThrottled: false }
      : softThrottled
        ? DECISION_SOFT
        : DECISION_CLEAR;
  }

  /** Side-effect-free hard-stall check for instant 0 ms wakeup when a packet/ack arrives mid-stall. */
  isHardBlocked(
    tracker: ConfirmedTracker,
    remoteSlots: readonly number[],
    simFrame: number,
    delayFrames: number,
  ): boolean {
    for (let i = 0; i < remoteSlots.length; i += 1) {
      const s = remoteSlots[i]!;
      if (isSlotSealedDone(tracker, s)) continue;
      const frameAdv = simFrame - tracker.getHighestContiguous(s);
      if (this.hasBidirectional[s] === 0) {
        if (frameAdv > EDGE_STALL_DEPTH || frameAdv >= delayFrames + GGPO_HARD_THROTTLE_OFFSET) return true;
        continue;
      }
      if (frameAdv >= EDGE_STALL_DEPTH) return true;
      const latestRemote = Math.min(this.lastRemoteStart[s] ?? 0, tracker.getHighestContiguous(s) + EDGE_STALL_DEPTH);
      const effectiveAck = Math.min(this.lastRemoteAck[s] ?? 0, simFrame + delayFrames);
      const remoteBehind = Math.max(0, latestRemote - delayFrames - effectiveAck);
      const rawSkew = Math.max(-EDGE_STALL_DEPTH, Math.min(EDGE_STALL_DEPTH, (frameAdv - remoteBehind) / 2));
      const effectiveSkew =
        this.dirty[s] === 1 ? 0.75 * (this.clockSkew[s] ?? 0) + 0.25 * rawSkew : (this.clockSkew[s] ?? 0);
      if (effectiveSkew >= GGPO_HARD_THROTTLE_OFFSET) return true;
    }
    return false;
  }

  isHighRtt(tracker: ConfirmedTracker, remoteSlots: readonly number[]): boolean {
    for (let i = 0; i < remoteSlots.length; i += 1) {
      const s = remoteSlots[i]!;
      if (isSlotSealedDone(tracker, s)) continue;
      if (
        this.hasBidirectional[s] === 1 &&
        this.rttSeeded[s] === 1 &&
        (this.rttFrames[s] ?? 0) >= HIGH_RTT_FRAMES_THRESHOLD
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * True when 2P steady-state piggybacked `nackMask` covers the hole on `inputs` without redundant `control` `gap-ask`;
   * falls back to reliable `control` `gap-ask` on cold-start, multi-player, >8f gaps, or holes surviving >= 90 ms.
   */
  canUsePiggybackNack(
    tracker: ConfirmedTracker,
    remoteSlots: readonly number[],
    slot: number,
    maxAccepted: number,
    nowMs: number,
  ): boolean {
    if (remoteSlots.length !== 1 || remoteSlots[0] !== slot || this.hasBidirectional[slot] === 0) return false;
    if (tracker.getSealFrame(slot) >= 0) return false;
    const fromFrame = tracker.getHighestContiguous(slot) + 1;
    // 1-2 frame gaps ride piggybacked unordered nackMask cleanly; >=3f burst gaps fire 0 ms control gap-ask immediately.
    if (maxAccepted <= fromFrame || maxAccepted - fromFrame > 2) return false;
    return !(
      this.lastNackFrom[slot] === fromFrame &&
      nowMs - (this.lastNackMs[slot] ?? Number.NEGATIVE_INFINITY) >= PIGGYBACK_NACK_COOLDOWN_MS
    );
  }

  /** Collects an 8-bit hole mask relative to `ackFrame + 1` in 2P when an OOO gap exists. */
  collectPiggybackNackMask(
    tracker: ConfirmedTracker,
    remoteSlots: readonly number[],
    ackFrame: number,
    nowMs: number,
  ): number {
    if (remoteSlots.length !== 1 || !Number.isInteger(ackFrame) || ackFrame < -1) return 0;
    const slot = remoteSlots[0]!;
    if (tracker.getSealFrame(slot) >= 0 || tracker.getHighestContiguous(slot) !== ackFrame) return 0;
    const maxReceived = this.lastRemoteStart[slot] ?? -1;
    const fromFrame = ackFrame + 1;
    if (maxReceived <= fromFrame) return 0;
    let mask = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      const f = fromFrame + bit;
      if (f >= maxReceived) break;
      if (tracker.getInput(slot, f) === null) mask |= 1 << bit;
    }
    if (mask === 0) return 0;
    if (
      this.lastNackFrom[slot] === fromFrame &&
      nowMs - (this.lastNackMs[slot] ?? Number.NEGATIVE_INFINITY) < PIGGYBACK_NACK_COOLDOWN_MS
    ) {
      return 0;
    }
    this.lastNackFrom[slot] = fromFrame;
    this.lastNackMs[slot] = nowMs;
    return mask;
  }
}

export const PHASE_TARGET_LEAD_MS = 2.5;
export const PHASE_KP = 0.12;
export const PHASE_KI = 0.025;
export const PHASE_INTEGRAL_MAX_MS = 0.2;
export const PHASE_NUDGE_LIMIT_MS = 0.35;

/**
 * Discrete-time Type-2 PI phase-locked loop (PI-PLL) with median-of-3 outlier filtering and
 * multi-peer critical-slot selection so guest frame boundaries align to ~2.5 ms arrival lead
 * with zero steady-state clock-drift error and anti-windup safety during stalls/throttles.
 */
export class SubFramePhaseTracker {
  private pendingNudgeMs = 0;
  private lastStepObservedMs = Number.NEGATIVE_INFINITY;
  private readonly lastIntegratedStepBySlot = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);
  private readonly integrator = new Float64Array(MAX_PLAYERS);
  private readonly errRing = new Float64Array(MAX_PLAYERS * 3);
  private readonly errCount = new Uint8Array(MAX_PLAYERS);
  private readonly errHead = new Uint8Array(MAX_PLAYERS);
  private readonly lastErrAbs = new Float64Array(MAX_PLAYERS);
  private readonly lastObserved = new Uint8Array(MAX_PLAYERS);
  private readonly lastObservedAtMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);

  reset(): void {
    this.pendingNudgeMs = 0;
    this.lastStepObservedMs = Number.NEGATIVE_INFINITY;
    this.lastIntegratedStepBySlot.fill(Number.NEGATIVE_INFINITY);
    this.integrator.fill(0);
    this.errRing.fill(0);
    this.errCount.fill(0);
    this.errHead.fill(0);
    this.lastErrAbs.fill(0);
    this.lastObserved.fill(0);
    this.lastObservedAtMs.fill(Number.NEGATIVE_INFINITY);
  }

  clearSlot(slot: number): void {
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_PLAYERS) return;
    this.integrator[slot] = 0;
    this.lastIntegratedStepBySlot[slot] = Number.NEGATIVE_INFINITY;
    this.errCount[slot] = 0;
    this.errHead[slot] = 0;
    this.lastErrAbs[slot] = 0;
    this.lastObserved[slot] = 0;
    this.lastObservedAtMs[slot] = Number.NEGATIVE_INFINITY;
  }

  getIntegratorMs(slot = 0): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_PLAYERS) return 0;
    return this.integrator[slot] ?? 0;
  }

  observeArrival(
    arriveMs: number,
    lastStepAtMs: number,
    frameCount: number,
    stalled: boolean,
    frameMs = 1000 / 60,
    slot = 0,
  ): void {
    if (stalled) {
      this.reset();
      return;
    }
    if (
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= MAX_PLAYERS ||
      frameCount > 2 ||
      !Number.isFinite(arriveMs) ||
      !Number.isFinite(lastStepAtMs) ||
      !Number.isFinite(frameMs) ||
      frameMs <= 0
    ) {
      return;
    }
    const sinceStep = arriveMs - lastStepAtMs;
    if (!Number.isFinite(sinceStep) || sinceStep < 0 || sinceStep >= frameMs * 2) return;
    if (Number.isFinite(this.lastStepObservedMs) && lastStepAtMs - this.lastStepObservedMs > frameMs * 4) {
      this.reset();
    }
    this.lastStepObservedMs = lastStepAtMs;
    const leadMs = frameMs - (sinceStep % frameMs);
    let err = PHASE_TARGET_LEAD_MS - leadMs;
    if (err > frameMs / 2) err -= frameMs;
    if (err < -frameMs / 2) err += frameMs;
    if (!Number.isFinite(err)) return;

    const base = slot * 3;
    const head = this.errHead[slot] ?? 0;
    this.errRing[base + head] = err;
    this.errHead[slot] = (head + 1) % 3;
    const count = Math.min(3, (this.errCount[slot] ?? 0) + 1);
    this.errCount[slot] = count;

    const filteredErr = this.medianForSlot(slot);
    if (!Number.isFinite(filteredErr)) return;

    this.lastErrAbs[slot] = Math.abs(filteredErr);
    this.lastObserved[slot] = 1;
    this.lastObservedAtMs[slot] = arriveMs;

    // Critical-peer selection: expire stale/departed peers and follow the largest live phase error.
    let criticalSlot = slot;
    let maxErr = this.lastErrAbs[slot] ?? 0;
    for (let s = 0; s < MAX_PLAYERS; s += 1) {
      if (this.lastObserved[s] !== 1) continue;
      if (arriveMs - (this.lastObservedAtMs[s] ?? Number.NEGATIVE_INFINITY) > frameMs * 8) {
        this.clearSlot(s);
        continue;
      }
      if ((this.lastErrAbs[s] ?? 0) > maxErr) {
        maxErr = this.lastErrAbs[s] ?? 0;
        criticalSlot = s;
      }
    }
    const criticalErr = criticalSlot === slot ? filteredErr : this.medianForSlot(criticalSlot);
    if (!Number.isFinite(criticalErr)) return;

    // Integrate only the arriving slot's own fresh filtered error once per step with pre-clamp anti-windup.
    let slotInt = this.integrator[slot] ?? 0;
    if (lastStepAtMs !== this.lastIntegratedStepBySlot[slot]) {
      const preRaw = PHASE_KP * filteredErr + slotInt;
      const unsaturated = Math.abs(preRaw) < PHASE_NUDGE_LIMIT_MS || Math.sign(filteredErr) !== Math.sign(preRaw);
      if (unsaturated) {
        slotInt = Math.max(-PHASE_INTEGRAL_MAX_MS, Math.min(PHASE_INTEGRAL_MAX_MS, slotInt + PHASE_KI * filteredErr));
        this.integrator[slot] = slotInt;
      }
      this.lastIntegratedStepBySlot[slot] = lastStepAtMs;
    }

    const critInt = criticalSlot === slot ? slotInt : (this.integrator[criticalSlot] ?? 0);
    const raw = PHASE_KP * criticalErr + critInt;
    if (!Number.isFinite(raw)) return;
    this.pendingNudgeMs = Math.max(-PHASE_NUDGE_LIMIT_MS, Math.min(PHASE_NUDGE_LIMIT_MS, raw));
  }

  private medianForSlot(slot: number): number {
    const base = slot * 3;
    const count = this.errCount[slot] ?? 0;
    if (count === 0) return 0;
    if (count === 1) return this.errRing[base] ?? 0;
    if (count === 2) return 0.5 * ((this.errRing[base] ?? 0) + (this.errRing[base + 1] ?? 0));
    const a = this.errRing[base] ?? 0;
    const b = this.errRing[base + 1] ?? 0;
    const c = this.errRing[base + 2] ?? 0;
    return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
  }

  consumeNudge(softThrottled: boolean): number {
    if (softThrottled) {
      for (let s = 0; s < MAX_PLAYERS; s += 1) this.integrator[s] = (this.integrator[s] ?? 0) * 0.5;
      this.pendingNudgeMs = 0;
      return 0;
    }
    const nudge = this.pendingNudgeMs;
    this.pendingNudgeMs = 0;
    return nudge;
  }
}

/** Deterministic per-slot out-of-order NACK tracker for `RollbackSession`. */
export class RollbackOooNackTracker {
  private readonly lastFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastStart = new Int32Array(MAX_PLAYERS).fill(-1);

  reset(): void {
    this.lastFrom.fill(-1);
    this.lastStart.fill(-1);
  }

  collect(tracker: ConfirmedTracker, attemptId: number, slot: number, maxAcceptedFrame: number): ControlGapAsk | null {
    if (maxAcceptedFrame < 0 || slot < 0 || slot >= MAX_PLAYERS || tracker.getSealFrame(slot) >= 0) return null;
    const fromFrame = tracker.getHighestContiguous(slot) + 1;
    if (maxAcceptedFrame <= fromFrame) return null;
    const toFrame = Math.min(fromFrame + REDUNDANCY_K - 1, maxAcceptedFrame - 1);
    if (toFrame < fromFrame) return null;
    if (fromFrame === this.lastFrom[slot] && maxAcceptedFrame < (this.lastStart[slot] ?? -1) + 3) {
      return null;
    }
    this.lastFrom[slot] = fromFrame;
    this.lastStart[slot] = maxAcceptedFrame;
    return { type: 'gap-ask', attemptId, targetSlot: slot, fromFrame, toFrame };
  }
}
