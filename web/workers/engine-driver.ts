import {
  DISCONNECT_GRACE_S,
  EDGE_STALL_DEPTH,
  LOCKSTEP_ABSENT_BOUND_S,
  REDUNDANCY_K,
  SEAL_REPORT_DEADLINE_S,
} from '../../shared/constants.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { ConfirmedTracker } from '../netcode/confirmed-tracker.ts';
import {
  advanceConfirmedCheckpoints,
  ALL_SLOTS_MASK,
  canAdvanceFromStall,
  computeNextWakeMs,
  DriverFpsSampler,
  DriverPacing,
  DriverStallTracker,
  evaluateRollbackThrottle,
  feedStreamingGuestSlots,
  feedVacantNeutralSlots,
  OutOfOrderNackTracker,
  RETRANSMIT_MS,
  STATS_EVERY_FRAMES,
  type DriverConfig,
} from './driver-pacing.ts';
import {
  ActivityLossTracker,
  dispatchDriverGapAskReply,
  dispatchDriverLocalInput,
  ExtAnchorBurst,
} from './driver-send-policy.ts';
import {
  computeStallTimeoutMs,
  GapAskReplyDeduper,
  GapAskScheduler,
  missingRemoteSlots,
  normalizeAttempt,
  PhantomPeerTracker,
  type NormalizedAttempt,
} from './gap-repair.ts';
import type { CoreBridge, DriverHost } from './worker-protocol.ts';

export type { DriverConfig } from './driver-pacing.ts';
export { normalizeAttempt, type NormalizedAttempt } from './gap-repair.ts';
export type { CoreBridge, DriverHost } from './worker-protocol.ts';

/** Pure step driver for the C rollback engine (no DOM, Worker, or performance globals). */

export const KN_RB_STALLED_EDGE = -5;
export const KN_RB_STALLED_TIMEOUT = -6;
export const DISCONNECTED_SEAL_STALL_MS = (DISCONNECT_GRACE_S + SEAL_REPORT_DEADLINE_S + 2) * 1000;

type StepOutcome = 'ok' | 'stalled' | 'failed';

export class EngineDriver {
  private readonly bridge: CoreBridge;
  private readonly host: DriverHost;
  private readonly cfg: DriverConfig;
  private readonly attempt: NormalizedAttempt;
  private readonly tracker: ConfirmedTracker;
  private readonly remoteSlots: readonly number[];
  private readonly seedFrame: number;
  private readonly stallTimeoutMs: number;
  private readonly disconnectedStallTimeoutMs: number;
  private readonly tailWaitTimeoutMs: number;
  private disconnectedMask = 0;
  private readonly recent: N64Input[] = [];
  private readonly pausedSealFeeds: Array<readonly [number, number, N64Input]> = [];
  private readonly streamingLatest = new Map<number, N64Input>();
  private readonly gapScheduler = new GapAskScheduler();
  private readonly gapReplyDedup = new GapAskReplyDeduper();
  private readonly oooNack = new OutOfOrderNackTracker();
  private readonly phantoms = new PhantomPeerTracker();
  private readonly pacing = new DriverPacing();
  private readonly stalls = new DriverStallTracker();
  private readonly fps = new DriverFpsSampler();
  private readonly activityLoss = new ActivityLossTracker();
  private readonly extBurst = new ExtAnchorBurst();
  private simFrame = 0;
  private paused = false;
  private stopped = false;
  private wakeReady = false;
  private pendingInput: N64Input | null = null;
  private lastSendMs = Number.NEGATIVE_INFINITY;
  private lastVacantFed: number;
  private softThrottledLastStep = false;
  private nextHashCheckpointFrame = STATS_EVERY_FRAMES;
  private predictionsCount = 0;
  private lastRollbacks = 0;

  constructor(bridge: CoreBridge, host: DriverHost, cfg: DriverConfig) {
    [this.bridge, this.host, this.cfg] = [bridge, host, cfg];
    this.attempt = normalizeAttempt(cfg.activeSlotMask, cfg.localSlot, cfg.delayFrames, cfg.streamingHost === true);
    this.stallTimeoutMs = cfg.stallTimeoutMs ?? LOCKSTEP_ABSENT_BOUND_S * 1000;
    this.disconnectedStallTimeoutMs = cfg.disconnectedStallTimeoutMs ?? DISCONNECTED_SEAL_STALL_MS;
    this.tailWaitTimeoutMs = cfg.tailWaitTimeoutMs ?? Math.min(this.stallTimeoutMs, SEAL_REPORT_DEADLINE_S * 1000);
    this.remoteSlots = this.attempt.activeSlots.filter((s) => s !== this.attempt.localSlot);
    // C kn_rb_init already seeds frames [0, delay) neutral for every slot < numPlayers; mirror it.
    this.seedFrame = cfg.mutantSkipBootstrapSeed === true ? -1 : this.attempt.delayFrames - 1;
    this.lastVacantFed = this.attempt.delayFrames - 1;
    const a = this.attempt;
    this.tracker = new ConfirmedTracker(cfg.attemptId, a.localSlot, a.activeSlots, this.seedFrame);
    const now = host.nowMs();
    this.fps.reset(now);
    this.pacing.reset(now);
    this.phantoms.resetAll(now);
  }

  getSimFrame(): number {
    return this.simFrame;
  }
  getAttemptId(): number {
    return this.cfg.attemptId;
  }
  getBootstrapSeedFrame(): number {
    return this.seedFrame;
  }
  getHighestContiguous(slot: number): number {
    if (!this.attempt.activeSlots.includes(slot)) return -1;
    return this.bridge.getHighestContiguous
      ? this.bridge.getHighestContiguous(slot)
      : this.tracker.getHighestContiguous(slot);
  }
  getConfirmedFrame(): number {
    return this.tracker.getLocalConfirmedFrame();
  }
  getPhantomSlots(nowMs: number = this.host.nowMs()): number[] {
    return this.phantoms.collectPhantoms(this.remoteSlots, nowMs);
  }
  resetResyncBaseline(snapshotFrame: number): void {
    if (this.stopped) return;
    this.pausedSealFeeds.length = 0;
    this.simFrame = snapshotFrame;
    this.pendingInput = null;
    this.recent.length = 0;
    this.lastVacantFed = snapshotFrame + this.attempt.delayFrames - 1;
    this.tracker.resetResyncBaseline(snapshotFrame, this.attempt.delayFrames);
    for (const s of this.remoteSlots) {
      const seal = this.tracker.getSealFrame(s);
      if (seal < 0) continue;
      for (const [f, inp] of this.tracker.exportPreSealTail(s, this.lastVacantFed + 1)) this.bridge.feed(s, f, inp);
      this.bridge.sealSlot?.(s, seal);
    }
    this.clearStall();
    this.activityLoss.reset();
    this.lastRollbacks = 0;
    this.resetWindowTrackers(this.host.nowMs());
    this.nextHashCheckpointFrame = snapshotFrame + STATS_EVERY_FRAMES - (snapshotFrame % STATS_EVERY_FRAMES);
  }
  isStalled(): boolean {
    return this.stalls.isStalled();
  }
  isWakeReady(): boolean {
    return this.wakeReady;
  }
  consumeWakeReady(): boolean {
    const ready = this.wakeReady;
    this.wakeReady = false;
    return ready;
  }
  isPaused(): boolean {
    return this.paused;
  }
  isStopped(): boolean {
    return this.stopped;
  }

  /** Marks RoomDO-disconnected unsealed slots so surviving peers wait through the 30s grace + 3s seal window. */
  setDisconnectedSlots(mask: number): void {
    const next = mask & ALL_SLOTS_MASK;
    if ((this.disconnectedMask & ~next) !== 0) this.extBurst.reset();
    this.stalls.onDisconnectedMaskChanged(next, this.disconnectedMask, this.host.nowMs());
    this.disconnectedMask = next;
  }

  /** Apply RoomDO-authoritative sealFrame for a departed remote slot and export bounded pre-seal tail. */
  applySealFrame(departedSlot: number, sealFrame: number): Array<readonly [number, N64Input]> {
    if (this.stopped || !this.remoteSlots.includes(departedSlot) || !Number.isInteger(sealFrame) || sealFrame < 0)
      return [];
    if (this.tracker.getSealFrame(departedSlot) >= 0) return [];
    this.tracker.applySealFrame(departedSlot, sealFrame);
    this.bridge.sealSlot?.(departedSlot, sealFrame);
    const now = this.host.nowMs();
    this.stalls.extendForSeal(
      now,
      this.tailWaitTimeoutMs,
      this.tracker.getHighestContiguous(departedSlot) < sealFrame - 1,
    );
    this.maybeMarkWakeReady(now);
    return this.tracker.exportPreSealTail(departedSlot, Math.max(0, sealFrame - 512));
  }

  /** Records and feeds a remote input; buffers sealed pre-seal tail even while paused (D7/resync). */
  feedRemote(slot: number, frame: number, input: N64Input): void {
    this.feedRemoteBatch(slot, frame, [input]);
  }

  /** Atomically feeds a packet's frames (oldest-to-newest), applies optional ack, emits OOO NACK, and wakes if unblocked. */
  feedRemoteBatch(slot: number, startFrame: number, frames: readonly N64Input[], ackFrame?: number): void {
    if (this.stopped || !this.remoteSlots.includes(slot)) return;
    const seal = this.tracker.getSealFrame(slot);
    const prevContig = this.tracker.getHighestContiguous(slot);
    let maxAccepted = -1;
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const frame = startFrame - i;
      const input = frames[i];
      if (frame < 0 || !input) continue;
      if (this.paused && (seal < 0 || frame >= seal)) continue;
      if (!this.tracker.recordInput(slot, frame, input)) continue;
      if (frame > maxAccepted) maxAccepted = frame;
      if (this.paused) this.pausedSealFeeds.push([slot, frame, input]);
      else this.bridge.feed(slot, frame, input);
    }
    const now = this.host.nowMs();
    if (this.tracker.getHighestContiguous(slot) > prevContig) this.phantoms.noteAdvance(slot, now);
    if (ackFrame !== undefined) this.tracker.recordPeerAck(slot, ackFrame);
    if (!this.paused && maxAccepted >= 0 && !this.cfg.streamingHost && this.cfg.mutantSkipOutOfOrderNack !== true) {
      const ask = this.oooNack.collect(this.tracker, this.cfg.attemptId, slot, maxAccepted, now, this.gapScheduler);
      if (ask) {
        this.activityLoss.trigger();
        this.host.emitGapAsk?.(ask);
      }
    }
    this.maybeMarkWakeReady(now);
  }

  /** Records latest live input from a streaming guest slot (never gated on frame-0 deduplication). */
  feedStreamingInput(slot: number, input: N64Input): void {
    if (this.stopped || this.cfg.streamingHost !== true || !this.remoteSlots.includes(slot)) return;
    this.streamingLatest.set(slot, input);
  }

  /** Records the remote ack frame (D7) so stalled retransmits start from the oldest unacked frame. */
  noteRemoteAck(slot: number, ackFrame: number): void {
    if (this.stopped || !this.remoteSlots.includes(slot)) return;
    this.tracker.recordPeerAck(slot, ackFrame);
    this.maybeMarkWakeReady(this.host.nowMs());
  }

  /** Responds to an incoming `gap-ask` with cached local inputs over the `inputs` channel. */
  handleGapAsk(fromSlot: number, targetSlot: number, fromFrame: number, toFrame: number): void {
    if (this.stopped || targetSlot !== this.attempt.localSlot || !this.remoteSlots.includes(fromSlot)) return;
    if (this.cfg.mutantSkipGapResend === true) return;
    if (!this.gapReplyDedup.shouldReply(fromSlot, fromFrame, toFrame, this.host.nowMs())) return;
    const sent = dispatchDriverGapAskReply({ ...this.policyBase(), fromSlot, fromFrame, toFrame });
    if (sent) this.activityLoss.trigger();
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (!this.paused || this.stopped) return;
    this.paused = false;
    this.wakeReady = false;
    for (const [s, f, inp] of this.pausedSealFeeds.splice(0)) this.bridge.feed(s, f, inp);
    this.resetWindowTrackers(this.host.nowMs());
    this.stalls.clearWithoutNoticeReset();
  }

  stop(): void {
    this.stopped = true;
    this.wakeReady = false;
  }

  /** Runs due frames; returns ms until the next wake (>= 1). */
  tick(): number {
    if (this.stopped) return 1000;
    if (this.paused) return 250;
    this.wakeReady = false;
    const now = this.host.nowMs();
    let steps = 0;
    this.softThrottledLastStep = false;
    // Bounded catch-up (max 2 frames per wake) prevents spiral-of-death after tab backgrounding.
    while (!this.stopped && !this.paused && now >= this.pacing.nextTickMs && steps < 2) {
      const outcome = this.attemptStep(now);
      if (outcome === 'failed') return 1000;
      if (outcome === 'stalled') {
        this.pacing.onStall(now);
        break;
      }
      steps += 1;
      this.pacing.onStep(now, this.softThrottledLastStep);
      if (this.softThrottledLastStep) break;
    }
    this.pacing.resyncIfBehind(now);
    return computeNextWakeMs(this.pacing.nextTickMs, this.host.nowMs());
  }

  private attemptStep(now: number): StepOutcome {
    const { delayFrames, localSlot } = this.attempt;
    let input = this.pendingInput;
    if (input === null) {
      // Sampled once per sim frame; cached while stalled so retries never re-consume latched presses.
      input = this.host.readLocalInput();
      this.pendingInput = input;
      this.activityLoss.step(input);
      this.tracker.recordInput(localSlot, this.simFrame + delayFrames, input);
      this.recent.unshift(input);
      if (this.recent.length > REDUNDANCY_K) this.recent.length = REDUNDANCY_K;
      this.sendLocal(now, false);
    } else if (now - this.lastSendMs >= RETRANSMIT_MS) {
      this.sendLocal(now, true);
    }

    if (this.cfg.mutantSkipVacantFeed !== true) {
      this.lastVacantFed = feedVacantNeutralSlots(
        this.bridge,
        this.attempt.vacantSlots,
        this.lastVacantFed,
        this.simFrame + delayFrames,
      );
    }
    if (this.cfg.streamingHost === true && !this.paused) {
      feedStreamingGuestSlots(this.bridge, this.tracker, this.streamingLatest, this.simFrame);
    }

    if (this.cfg.mode === 'lockstep' && this.cfg.mutantSkipLockstepGate !== true) {
      const missing = missingRemoteSlots(this.tracker, this.remoteSlots, this.simFrame);
      if (missing.length > 0) {
        this.emitGapAsks(now);
        return this.stall(now, missing);
      }
    }

    if (
      this.cfg.mode === 'rollback' &&
      this.remoteSlots.length > 0 &&
      !this.cfg.streamingHost &&
      this.cfg.mutantSkipGgpoThrottle !== true
    ) {
      const throttle = evaluateRollbackThrottle(
        this.tracker,
        this.phantoms,
        this.remoteSlots,
        this.simFrame,
        delayFrames,
        now,
      );
      if (throttle.waitingSlots) {
        this.emitGapAsks(now);
        return this.stall(now, throttle.waitingSlots);
      }
      this.softThrottledLastStep = throttle.softThrottled;
    }

    const stepPredicted =
      this.cfg.mode === 'rollback' &&
      this.remoteSlots.length > 0 &&
      !this.cfg.streamingHost &&
      missingRemoteSlots(this.tracker, this.remoteSlots, this.simFrame).length > 0;
    const rc = this.bridge.step(input);
    if (rc === KN_RB_STALLED_EDGE || rc === KN_RB_STALLED_TIMEOUT) {
      // The C tick counter behind -6 is not wall-clock: both codes mean "still waiting"; the driver owns the deadline.
      this.emitGapAsks(now);
      const missing = missingRemoteSlots(this.tracker, this.remoteSlots, this.simFrame - EDGE_STALL_DEPTH);
      return this.stall(now, missing.length > 0 ? missing : this.remoteSlots);
    }
    if (rc < 0) {
      this.failWith('step-failed', `Rollback step failed (code ${rc}).`);
      return 'failed';
    }
    return this.completeStep(now, stepPredicted) ? 'ok' : 'failed';
  }

  private completeStep(now: number, stepPredicted = false): boolean {
    if (stepPredicted) this.predictionsCount += 1;
    const rb = this.bridge.rollbacks() >>> 0;
    if (rb > this.lastRollbacks) {
      this.lastRollbacks = rb;
      this.activityLoss.trigger();
    }
    this.pendingInput = null;
    this.simFrame += 1;
    this.fps.noteStep();
    this.clearStall();
    if (this.cfg.mode === 'lockstep' && rb !== 0) {
      this.failWith('classic-rollback-invariant', 'Classic mode must never roll back, but the engine reported one.');
      return false;
    }
    this.host.onStepped(this.simFrame);
    if (this.remoteSlots.length > 0) {
      this.nextHashCheckpointFrame = advanceConfirmedCheckpoints(
        this.tracker,
        this.bridge,
        this.cfg.attemptId,
        this.simFrame,
        this.nextHashCheckpointFrame,
        this.host.emitConfirmedHash,
      );
    }
    if (this.simFrame % STATS_EVERY_FRAMES === 0) this.emitStats(now);
    return true;
  }

  private emitStats(now: number): void {
    const confirmedFrame = Math.min(Math.max(this.tracker.getLocalConfirmedFrame(), 0), this.simFrame - 1);
    this.host.emitStats({
      frame: this.simFrame,
      rollbacks: this.bridge.rollbacks() >>> 0,
      fps: this.fps.sample(now),
      confirmedFrame,
      confirmedHash: this.bridge.sampleConfirmedHash(confirmedFrame) >>> 0,
      predictions: this.predictionsCount,
    });
  }

  private resetWindowTrackers(now: number): void {
    [this.fps, this.pacing].forEach((t) => t.reset(now));
    this.phantoms.resetAll(now);
    [this.oooNack, this.gapReplyDedup, this.extBurst].forEach((t) => t.reset());
  }

  private emitGapAsks(now: number): void {
    const [id, d] = [this.cfg.attemptId, this.attempt.delayFrames];
    const asks = this.gapScheduler.collectDueAsks(this.tracker, this.remoteSlots, id, this.simFrame, d, now);
    if (asks.length > 0) this.activityLoss.trigger();
    for (const a of asks) this.host.emitGapAsk?.(a);
  }

  private policyBase() {
    return {
      tracker: this.tracker,
      host: this.host,
      attemptId: this.cfg.attemptId,
      localSlot: this.attempt.localSlot,
      remoteSlots: this.remoteSlots,
      simFrame: this.simFrame,
      extBurst: this.extBurst,
    };
  }

  private sendLocal(now: number, retransmit: boolean): void {
    if (this.remoteSlots.length > 0) this.lastSendMs = now;
    dispatchDriverLocalInput({
      ...this.policyBase(),
      mode: this.cfg.mode,
      newest: this.simFrame + this.attempt.delayFrames,
      recent: this.recent,
      retransmit,
      stallElapsedMs: this.stalls.elapsedMs(now),
      recentActivityOrLoss: this.activityLoss.isActive(),
      skipGapResend: this.cfg.mutantSkipGapResend === true,
    });
  }

  private stall(now: number, waitingSlots: readonly number[]): StepOutcome {
    const timeoutMs = computeStallTimeoutMs(
      waitingSlots,
      this.disconnectedMask,
      this.stallTimeoutMs,
      this.disconnectedStallTimeoutMs,
    );
    const res = this.stalls.recordStall(now, this.tracker.getLocalConfirmedFrame(), timeoutMs, waitingSlots);
    if (res.noticeCleared) this.host.emitStallCleared();
    if (res.outcome === 'failed') {
      this.failWith('stall-timeout', res.failMessage ?? 'Timed out waiting for remote input.');
      return 'failed';
    }
    if (res.stalledElapsedMs !== undefined) this.host.emitStalled([...waitingSlots], res.stalledElapsedMs);
    return 'stalled';
  }

  private maybeMarkWakeReady(now: number): void {
    if (this.stopped || this.paused || !this.stalls.isStalled()) return;
    const unblocked = canAdvanceFromStall({
      mode: this.cfg.mode,
      streamingHost: this.cfg.streamingHost === true,
      remoteSlotsCount: this.remoteSlots.length,
      delayFrames: this.attempt.delayFrames,
      simFrame: this.simFrame,
      confirmedFrame: this.tracker.getLocalConfirmedFrame(),
      missingLockstepCount:
        this.cfg.mode === 'lockstep' ? missingRemoteSlots(this.tracker, this.remoteSlots, this.simFrame).length : 0,
      mutantSkipLockstepGate: this.cfg.mutantSkipLockstepGate === true,
      mutantSkipGgpoThrottle: this.cfg.mutantSkipGgpoThrottle === true,
      mutantSkipStallWake: this.cfg.mutantSkipStallWake === true,
    });
    if (!unblocked) return;
    this.wakeReady = true;
    this.pacing.wakeEarly(now);
  }

  /** `stall-cleared` is only emitted when a `stalled` notice is outstanding, so micro-stalls stay silent. */
  private clearStall(): void {
    const wasNoticed = this.stalls.reset();
    this.wakeReady = false;
    this.gapScheduler.reset();
    if (wasNoticed) this.host.emitStallCleared();
  }

  private failWith(code: 'stall-timeout' | 'classic-rollback-invariant' | 'step-failed', message: string): void {
    this.stopped = true;
    this.host.fail(code, message);
  }
}
