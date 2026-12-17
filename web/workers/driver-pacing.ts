import {
  EDGE_STALL_DEPTH,
  GGPO_HARD_THROTTLE_OFFSET,
  GGPO_SOFT_THROTTLE_OFFSET,
  MAX_PLAYERS,
  REDUNDANCY_K,
} from '../../shared/constants.ts';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import type { ConfirmedTracker } from '../netcode/confirmed-tracker.ts';
import { MAX_FUTURE_REMOTE_WINDOW, type SymmetricGgpoTracker } from '../netcode/symmetric-ggpo.ts';
import {
  ackFrameForSlots,
  buildGapRepairWindow,
  type GapAskScheduler,
  missingRemoteSlots,
  PhantomPeerTracker,
  type GapAskPayload,
} from './gap-repair.ts';
import type { AttemptMode, CoreBridge } from './worker-protocol.ts';

export interface DriverConfig {
  attemptId: number;
  localSlot: number;
  activeSlotMask: number;
  delayFrames: number;
  mode: AttemptMode;
  streamingHost?: boolean;
  /** Wall-clock stall deadline (host.nowMs), both modes. Default `LOCKSTEP_ABSENT_BOUND_S * 1000`. */
  stallTimeoutMs?: number;
  /** Extended stall deadline while waiting on RoomDO-disconnected slot(s) awaiting 30s grace + 3s seal. */
  disconnectedStallTimeoutMs?: number;
  /** Bounded post-seal tail-wait deadline from seal time when awaiting `seal-tail`. */
  tailWaitTimeoutMs?: number;
  /** K4 test-only seeded bugs (same idiom as `RollbackSession.mutantSkipTagSeed`). */
  mutantSkipLockstepGate?: boolean;
  mutantSkipVacantFeed?: boolean;
  mutantSkipBootstrapSeed?: boolean;
  mutantSkipGapResend?: boolean;
  mutantSkipGgpoThrottle?: boolean;
  mutantSkipStallWake?: boolean;
  mutantSkipOutOfOrderNack?: boolean;
}

export const FRAME_MS = 1000 / 60;
export const STALL_NOTICE_MS = 1000;
export const RETRANSMIT_MS = 50;
export const STALL_RETRY_MS = 4;
export const STATS_EVERY_FRAMES = 30;
export const ALL_SLOTS_MASK = (1 << MAX_PLAYERS) - 1;

const CATCH_UP_RESYNC_MS = 250;
const PACING_EPS_MS = 1e-6;

/** Rounds fractional frame deadline upward (with FP epsilon) so 60 Hz steps never spin on 1 ms early wakes. */
export function computeNextWakeMs(nextTickMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil(nextTickMs - nowMs - PACING_EPS_MS));
}

/** Rational 60 Hz pacing state avoiding cumulative `+= 1000/60` float truncation drift. */
export class DriverPacing {
  private anchorMs = 0;
  private pacedFrames = 0;
  private softPenaltyMs = 0;
  private stalled = false;
  private lastStepAtMs = Number.NEGATIVE_INFINITY;
  nextTickMs = 0;

  getLastStepAtMs(): number {
    return this.lastStepAtMs;
  }

  reset(nowMs: number): void {
    this.anchorMs = nowMs;
    this.pacedFrames = 0;
    this.softPenaltyMs = 0;
    this.stalled = false;
    this.lastStepAtMs = Number.NEGATIVE_INFINITY;
    this.nextTickMs = nowMs;
  }

  onStep(nowMs: number, softThrottled: boolean, phaseNudgeMs = 0): void {
    const penalty = softThrottled ? 1 : 0;
    this.lastStepAtMs = nowMs;
    if (this.stalled) {
      this.stalled = false;
      this.anchorMs = nowMs;
      this.pacedFrames = 1;
      this.softPenaltyMs = penalty;
    } else {
      this.pacedFrames += 1;
      this.softPenaltyMs += penalty;
      if (!softThrottled && phaseNudgeMs !== 0) this.anchorMs += phaseNudgeMs;
    }
    this.nextTickMs = this.anchorMs + (this.pacedFrames * 1000) / 60 + this.softPenaltyMs;
  }

  onStall(nowMs: number): void {
    this.stalled = true;
    this.lastStepAtMs = Number.NEGATIVE_INFINITY;
    this.nextTickMs = nowMs + STALL_RETRY_MS;
  }

  wakeEarly(nowMs: number): void {
    this.nextTickMs = Math.min(this.nextTickMs, nowMs);
  }

  resyncIfBehind(nowMs: number): void {
    if (nowMs - this.nextTickMs > CATCH_UP_RESYNC_MS) {
      this.anchorMs = nowMs;
      this.pacedFrames = 1;
      this.softPenaltyMs = 0;
      this.stalled = false;
      this.nextTickMs = nowMs + FRAME_MS;
    }
  }
}

export const OOO_NACK_COOLDOWN_MS = 90;

/**
 * Emits an immediate event-driven `gap-ask` when an out-of-order remote input reveals a gap
 * (`maxFedFrame > highestContiguous + 1`), sharing per-slot cooldown state with `GapAskScheduler`.
 */
export class OutOfOrderNackTracker {
  private readonly lastFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastAtMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);

  reset(): void {
    this.lastFrom.fill(-1);
    this.lastAtMs.fill(Number.NEGATIVE_INFINITY);
  }

  collect(
    tracker: ConfirmedTracker,
    attemptId: number,
    slot: number,
    maxFedFrame: number,
    nowMs: number,
    scheduler?: GapAskScheduler,
  ): GapAskPayload | null {
    if (maxFedFrame < 0 || slot < 0 || slot >= MAX_PLAYERS || tracker.getSealFrame(slot) >= 0) return null;
    const fromFrame = tracker.getHighestContiguous(slot) + 1;
    if (maxFedFrame <= fromFrame) return null;
    const toFrame = Math.min(fromFrame + REDUNDANCY_K - 1, maxFedFrame - 1);
    if (toFrame < fromFrame) return null;
    const prevFrom = scheduler ? scheduler.getLastAskFrom(slot) : (this.lastFrom[slot] ?? -1);
    const prevAt = scheduler ? scheduler.getLastAskMs(slot) : (this.lastAtMs[slot] ?? Number.NEGATIVE_INFINITY);
    if (fromFrame === prevFrom && nowMs - prevAt < OOO_NACK_COOLDOWN_MS) return null;
    this.lastFrom[slot] = fromFrame;
    this.lastAtMs[slot] = nowMs;
    scheduler?.noteAsked(slot, fromFrame, nowMs);
    return { attemptId, targetSlot: slot, fromFrame, toFrame };
  }
}

export interface StallUnblockCheck {
  readonly mode: AttemptMode;
  readonly streamingHost: boolean;
  readonly remoteSlotsCount: number;
  readonly delayFrames: number;
  readonly simFrame: number;
  readonly confirmedFrame: number;
  readonly missingLockstepCount: number;
  readonly mutantSkipLockstepGate: boolean;
  readonly mutantSkipGgpoThrottle: boolean;
  readonly mutantSkipStallWake: boolean;
  readonly symmetricBlocked?: boolean | undefined;
}

export interface StallStepResult {
  readonly outcome: 'stalled' | 'failed';
  readonly noticeCleared: boolean;
  readonly stalledElapsedMs?: number;
  readonly failMessage?: string;
}

/** Tracks wall-clock stall deadlines and throttled 1 s stall notices across lockstep and rollback modes. */
export class DriverStallTracker {
  private startMs: number | null = null;
  private deadlineMs = 0;
  private confirmedAtStart = -1;
  private tailWaitDeadlineMs: number | null = null;
  private nextNoticeMs = STALL_NOTICE_MS;
  private noticeEmitted = false;

  isStalled(): boolean {
    return this.startMs !== null;
  }

  elapsedMs(nowMs: number): number {
    return this.startMs === null ? 0 : Math.max(0, nowMs - this.startMs);
  }

  onDisconnectedMaskChanged(mask: number, prevMask: number, nowMs: number): void {
    if (this.startMs !== null && (prevMask & ~mask) !== 0) this.startMs = nowMs;
  }

  extendForSeal(nowMs: number, tailWaitTimeoutMs: number, needsTail: boolean): void {
    if (this.startMs === null && !needsTail) return;
    const deadline = nowMs + tailWaitTimeoutMs;
    this.tailWaitDeadlineMs = Math.max(this.tailWaitDeadlineMs ?? 0, deadline);
    if (this.startMs !== null) this.deadlineMs = Math.max(this.deadlineMs, deadline);
  }

  reset(): boolean {
    const wasNoticed = this.noticeEmitted;
    [this.startMs, this.deadlineMs, this.tailWaitDeadlineMs, this.confirmedAtStart, this.noticeEmitted] = [
      null,
      0,
      null,
      -1,
      false,
    ];
    return wasNoticed;
  }

  clearWithoutNoticeReset(): void {
    [this.startMs, this.deadlineMs, this.tailWaitDeadlineMs] = [null, 0, null];
  }

  recordStall(nowMs: number, confirmed: number, timeoutMs: number, waitingSlots: readonly number[]): StallStepResult {
    let noticeCleared = false;
    if (this.startMs === null) {
      [this.startMs, this.nextNoticeMs, this.confirmedAtStart] = [nowMs, STALL_NOTICE_MS, confirmed];
    } else if (this.tailWaitDeadlineMs === null && confirmed > this.confirmedAtStart) {
      [this.confirmedAtStart, this.startMs, this.nextNoticeMs] = [confirmed, nowMs, STALL_NOTICE_MS];
      if (this.noticeEmitted) {
        this.noticeEmitted = false;
        noticeCleared = true;
      }
    }
    this.deadlineMs = Math.max(this.startMs + timeoutMs, this.tailWaitDeadlineMs ?? 0);
    const elapsed = nowMs - this.startMs;
    if (nowMs >= this.deadlineMs) {
      const secs = Math.round(elapsed / 100) / 10;
      return {
        outcome: 'failed',
        noticeCleared,
        failMessage: `Timed out after ${secs}s waiting for input from slot(s) ${waitingSlots.join(', ')}.`,
      };
    }
    if (elapsed >= this.nextNoticeMs) {
      this.noticeEmitted = true;
      this.nextNoticeMs = (Math.floor(elapsed / STALL_NOTICE_MS) + 1) * STALL_NOTICE_MS;
      return { outcome: 'stalled', noticeCleared, stalledElapsedMs: elapsed };
    }
    return { outcome: 'stalled', noticeCleared };
  }
}

/** Tracks 250 ms FPS sampling window and emits periodic stats every 30 frames. */
export class DriverFpsSampler {
  private windowStartMs = 0;
  private windowFrames = 0;
  private lastFps = 60;

  reset(nowMs: number): void {
    this.windowStartMs = nowMs;
    this.windowFrames = 0;
  }

  noteStep(): void {
    this.windowFrames += 1;
  }

  sample(nowMs: number): number {
    const elapsed = nowMs - this.windowStartMs;
    if (elapsed >= 250) {
      this.lastFps = Math.round((this.windowFrames * 1000) / elapsed);
      this.windowStartMs = nowMs;
      this.windowFrames = 0;
    }
    return this.lastFps;
  }
}

export interface RollbackThrottleDecision {
  readonly waitingSlots: number[] | null;
  readonly softThrottled: boolean;
}

/** Evaluates rollback hard/soft GGPO pacing throttle for one forward step attempt. */
export function evaluateRollbackThrottle(
  tracker: ConfirmedTracker,
  phantoms: PhantomPeerTracker,
  remoteSlots: readonly number[],
  simFrame: number,
  delayFrames: number,
  nowMs: number,
  ggpo?: SymmetricGgpoTracker,
): RollbackThrottleDecision {
  if (ggpo) {
    return ggpo.evaluate(tracker, remoteSlots, simFrame, delayFrames, (s) => phantoms.isPhantom(s, nowMs));
  }
  const frameAdv = simFrame - tracker.getLocalConfirmedFrame();
  if (frameAdv <= EDGE_STALL_DEPTH && frameAdv >= delayFrames + GGPO_HARD_THROTTLE_OFFSET) {
    const missing = missingRemoteSlots(tracker, remoteSlots, simFrame);
    return { waitingSlots: missing.length > 0 ? missing : [...remoteSlots], softThrottled: false };
  }
  const nonPhantom = remoteSlots.filter((s) => !phantoms.isPhantom(s, nowMs));
  const activeFrameAdv =
    nonPhantom.length === 0 ? 0 : Math.max(...nonPhantom.map((s) => simFrame - tracker.getHighestContiguous(s)));
  return { waitingSlots: null, softThrottled: activeFrameAdv >= delayFrames + GGPO_SOFT_THROTTLE_OFFSET };
}

/** Builds the outbound local input payload (either newest redundancy window or peer-ack repair window). */
export function buildOutboundInputPayload(
  tracker: ConfirmedTracker,
  attemptId: number,
  localSlot: number,
  remoteSlots: readonly number[],
  simFrame: number,
  newest: number,
  recent: readonly N64Input[],
  useRepair: boolean,
) {
  const repair = useRepair ? buildGapRepairWindow(tracker, localSlot, remoteSlots, newest) : null;
  return {
    attemptId,
    slot: localSlot,
    startFrame: repair?.startFrame ?? newest,
    ackFrame: ackFrameForSlots(tracker, remoteSlots, simFrame),
    frames: repair?.frames ?? [...recent],
  };
}

/** Feeds neutral input for all vacant slots through `upTo` so C confirmed-frame tracking never stalls. */
export function feedVacantNeutralSlots(
  bridge: CoreBridge,
  vacantSlots: readonly number[],
  lastVacantFed: number,
  upTo: number,
): number {
  if (vacantSlots.length === 0) return lastVacantFed;
  for (const slot of vacantSlots) {
    for (let f = lastVacantFed + 1; f <= upTo; f += 1) bridge.feed(slot, f, NEUTRAL_INPUT);
  }
  return Math.max(lastVacantFed, upTo);
}

/** Feeds latest streaming guest inputs for the current simulation frame while unsealed. */
export function feedStreamingGuestSlots(
  bridge: CoreBridge,
  tracker: ConfirmedTracker,
  streamingLatest: ReadonlyMap<number, N64Input>,
  simFrame: number,
): void {
  for (const [slot, inp] of streamingLatest) {
    const seal = tracker.getSealFrame(slot);
    if (seal < 0 || simFrame < seal) bridge.feed(slot, simFrame, inp);
  }
}

/** Emits confirmed-state hash checkpoints every `STATS_EVERY_FRAMES` once confirmed frontier advances past them. */
export function advanceConfirmedCheckpoints(
  tracker: ConfirmedTracker,
  bridge: CoreBridge,
  attemptId: number,
  simFrame: number,
  nextCheckpoint: number,
  emitHash?: (attemptId: number, frame: number, hash: number) => void,
): number {
  let cursor = nextCheckpoint;
  while (tracker.getLocalConfirmedFrame() >= cursor && cursor < simFrame) {
    const h = bridge.sampleConfirmedHash(cursor) >>> 0;
    if (h !== 0) emitHash?.(attemptId, cursor, h);
    cursor += STATS_EVERY_FRAMES;
  }
  return cursor;
}

/** Returns true when a stalled driver's blocking condition has cleared so the worker can wake at 0 ms. */
export function canAdvanceFromStall(s: StallUnblockCheck): boolean {
  if (s.mutantSkipStallWake) return false;
  if (s.mode === 'lockstep') {
    return s.mutantSkipLockstepGate || s.missingLockstepCount === 0;
  }
  if (s.remoteSlotsCount === 0 || s.streamingHost) return true;
  const frameAdv = s.simFrame - s.confirmedFrame;
  if (s.mutantSkipGgpoThrottle) return frameAdv <= EDGE_STALL_DEPTH;
  if (s.symmetricBlocked !== undefined) return !s.symmetricBlocked;
  return frameAdv < s.delayFrames + GGPO_HARD_THROTTLE_OFFSET && frameAdv <= EDGE_STALL_DEPTH;
}

/** Feeds a packet's frames (oldest-to-newest) into tracker + core/buffer and returns max accepted frame. */
export function ingestRemoteBatchFrames(
  tracker: ConfirmedTracker,
  bridge: CoreBridge,
  pausedFeeds: Array<readonly [number, number, N64Input]>,
  slot: number,
  startFrame: number,
  frames: readonly N64Input[],
  paused: boolean,
): number {
  const seal = tracker.getSealFrame(slot);
  const maxAllowed = tracker.getHighestContiguous(slot) + MAX_FUTURE_REMOTE_WINDOW;
  let maxAccepted = -1;
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const [frame, input] = [startFrame - i, frames[i]];
    if (frame < 0 || frame > maxAllowed || frame >= 0x80000000 || !input || (paused && (seal < 0 || frame >= seal))) {
      continue;
    }
    if (!tracker.recordInput(slot, frame, input)) continue;
    if (frame > maxAccepted) maxAccepted = frame;
    if (paused) pausedFeeds.push([slot, frame, input]);
    else bridge.feed(slot, frame, input);
  }
  return maxAccepted;
}

/** Evaluates whether a stalled driver is unblocked and ready for an immediate 0 ms wakeup. */
export function isDriverUnblocked(
  tracker: ConfirmedTracker,
  ggpo: SymmetricGgpoTracker,
  cfg: DriverConfig,
  remoteSlots: readonly number[],
  simFrame: number,
  delayFrames: number,
): boolean {
  const rb = cfg.mode === 'rollback' && remoteSlots.length > 0 && !cfg.streamingHost;
  const sym =
    rb && !cfg.mutantSkipGgpoThrottle ? ggpo.isHardBlocked(tracker, remoteSlots, simFrame, delayFrames) : undefined;
  return canAdvanceFromStall({
    mode: cfg.mode,
    streamingHost: cfg.streamingHost === true,
    remoteSlotsCount: remoteSlots.length,
    delayFrames,
    simFrame,
    confirmedFrame: tracker.getLocalConfirmedFrame(),
    missingLockstepCount: cfg.mode === 'lockstep' ? missingRemoteSlots(tracker, remoteSlots, simFrame).length : 0,
    mutantSkipLockstepGate: cfg.mutantSkipLockstepGate === true,
    mutantSkipGgpoThrottle: cfg.mutantSkipGgpoThrottle === true,
    mutantSkipStallWake: cfg.mutantSkipStallWake === true,
    symmetricBlocked: sym,
  });
}

/** Builds a periodic `stats` telemetry payload without allocating intermediate frame arrays. */
export function buildDriverStats(
  tracker: ConfirmedTracker,
  bridge: CoreBridge,
  fps: DriverFpsSampler,
  simFrame: number,
  predictions: number,
  nowMs: number,
) {
  const confirmedFrame = Math.min(Math.max(tracker.getLocalConfirmedFrame(), 0), simFrame - 1);
  return {
    frame: simFrame,
    rollbacks: bridge.rollbacks() >>> 0,
    fps: fps.sample(nowMs),
    confirmedFrame,
    confirmedHash: bridge.sampleConfirmedHash(confirmedFrame) >>> 0,
    predictions,
  };
}

/** Resets tracker baseline for a resync snapshot and replays sealed remote tails past the bootstrap window. */
export function resetTrackerResyncBaseline(
  tracker: ConfirmedTracker,
  bridge: CoreBridge,
  remoteSlots: readonly number[],
  snapshotFrame: number,
  delayFrames: number,
): number {
  const lastVacantFed = snapshotFrame + delayFrames - 1;
  tracker.resetResyncBaseline(snapshotFrame, delayFrames);
  for (const s of remoteSlots) {
    const seal = tracker.getSealFrame(s);
    if (seal < 0) continue;
    for (const [f, inp] of tracker.exportPreSealTail(s, lastVacantFed + 1)) bridge.feed(s, f, inp);
    bridge.sealSlot?.(s, seal);
  }
  return lastVacantFed;
}
