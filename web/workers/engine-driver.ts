import {
  EDGE_STALL_DEPTH,
  GGPO_HARD_THROTTLE_OFFSET,
  GGPO_SOFT_THROTTLE_OFFSET,
  LOCKSTEP_ABSENT_BOUND_S,
  MAX_DELAY,
  MAX_PLAYERS,
  MIN_DELAY,
  REDUNDANCY_K,
  SEAL_REPORT_DEADLINE_S,
  SOLO_DELAY,
} from '../../shared/constants.ts';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { ConfirmedTracker } from '../netcode/confirmed-tracker.ts';
import { buildGapAskReply, buildGapRepairWindow, GapAskScheduler } from './gap-repair.ts';
import type { AttemptMode } from './worker-protocol.ts';

/** Pure step driver for the C rollback engine (no DOM, Worker, or performance globals). */

export const KN_RB_STALLED_EDGE = -5;
export const KN_RB_STALLED_TIMEOUT = -6;

const FRAME_MS = 1000 / 60;
const STALL_NOTICE_MS = 1000;
const RETRANSMIT_MS = 50;
const STATS_EVERY_FRAMES = 30;
const ALL_SLOTS_MASK = (1 << MAX_PLAYERS) - 1;

/** Thin typed view of the `kn_host_rb_*` flat-scalar exports. */
export interface CoreBridge {
  /** `>= 0` ok, `-5` STALLED_EDGE, `-6` STALLED_TIMEOUT (C tick budget, not wall-clock), other `< 0` fatal. */
  step(input: N64Input): number;
  feed(slot: number, frame: number, input: N64Input): number;
  sealSlot?(slot: number, sealFrame: number): number;
  getHighestContiguous?(slot: number): number;
  rollbacks(): number;
  sampleConfirmedHash(frame: number): number;
}

export interface DriverHost {
  nowMs(): number;
  readLocalInput(): N64Input;
  sendLocalInput(p: {
    attemptId: number;
    slot: number;
    startFrame: number;
    ackFrame: number;
    frames: readonly N64Input[];
    targetSlot?: number;
  }): void;
  /** Called after every successful step with the number of frames simulated so far (worker drains PCM here). */
  onStepped(simFrame: number): void;
  emitStats(s: { frame: number; rollbacks: number; fps: number; confirmedFrame: number; confirmedHash: number }): void;
  emitConfirmedHash?(attemptId: number, frame: number, hash: number): void;
  emitGapAsk?(p: { attemptId: number; targetSlot: number; fromFrame: number; toFrame: number }): void;
  emitStalled(waitingSlots: readonly number[], elapsedMs: number): void;
  emitStallCleared(): void;
  fail(code: 'stall-timeout' | 'classic-rollback-invariant' | 'step-failed', message: string): void;
}

export interface DriverConfig {
  attemptId: number;
  localSlot: number;
  activeSlotMask: number;
  delayFrames: number;
  mode: AttemptMode;
  streamingHost?: boolean;
  /** Wall-clock stall deadline (host.nowMs), both modes. Default `LOCKSTEP_ABSENT_BOUND_S * 1000`. */
  stallTimeoutMs?: number;
  /** Bounded post-seal tail-wait deadline from seal time when awaiting `seal-tail`. */
  tailWaitTimeoutMs?: number;
  /** K4 test-only seeded bugs (same idiom as `RollbackSession.mutantSkipTagSeed`). */
  mutantSkipLockstepGate?: boolean;
  mutantSkipVacantFeed?: boolean;
  mutantSkipBootstrapSeed?: boolean;
  mutantSkipGapResend?: boolean;
  mutantSkipGgpoThrottle?: boolean;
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
  if (!Number.isInteger(mask) || mask < 1 || mask > ALL_SLOTS_MASK)
    throw new RangeError(`activeSlotMask ${mask} outside 1..${ALL_SLOTS_MASK}`);
  if (!Number.isInteger(localSlot) || localSlot < 0 || localSlot >= MAX_PLAYERS || (mask & (1 << localSlot)) === 0)
    throw new RangeError(`local slot ${localSlot} is not in activeSlotMask ${mask}`);
  if (Number.isNaN(delayFrames)) throw new RangeError('delayFrames is NaN');
  const activeSlots = Array.from({ length: MAX_PLAYERS }, (_, s) => s).filter((s) => (mask & (1 << s)) !== 0);
  if (activeSlots.length === 1)
    return { numPlayers: 1, localSlot: 0, delayFrames: SOLO_DELAY, activeSlots: [0], vacantSlots: [] };
  const numPlayers = (activeSlots[activeSlots.length - 1] ?? 0) + 1;
  const vacantSlots = Array.from({ length: numPlayers }, (_, s) => s).filter((s) => (mask & (1 << s)) === 0);
  const raw = Math.trunc(delayFrames);
  const delay = streamingHost && raw === 0 ? 0 : Math.max(MIN_DELAY, Math.min(MAX_DELAY, raw));
  return { numPlayers, localSlot, delayFrames: delay, activeSlots, vacantSlots };
}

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
  private readonly tailWaitTimeoutMs: number;
  private readonly recent: N64Input[] = [];
  private readonly pausedSealFeeds: Array<readonly [number, number, N64Input]> = [];
  private readonly streamingLatest = new Map<number, N64Input>();
  private readonly gapScheduler = new GapAskScheduler();
  private simFrame = 0;
  private nextTickMs: number;
  private paused = false;
  private stopped = false;
  private pendingInput: N64Input | null = null;
  private lastSendMs = Number.NEGATIVE_INFINITY;
  private lastVacantFed: number;
  private stallStartMs: number | null = null;
  private stallDeadlineMs = 0;
  private stallConfirmedAtStart = -1;
  private tailWaitDeadlineMs: number | null = null;
  private softThrottledLastStep = false;
  private nextNoticeMs = STALL_NOTICE_MS;
  private noticeEmitted = false;
  private fpsWindowStartMs: number;
  private fpsWindowFrames = 0;
  private lastFps = 60;
  private nextHashCheckpointFrame = STATS_EVERY_FRAMES;

  constructor(bridge: CoreBridge, host: DriverHost, cfg: DriverConfig) {
    [this.bridge, this.host, this.cfg] = [bridge, host, cfg];
    this.attempt = normalizeAttempt(cfg.activeSlotMask, cfg.localSlot, cfg.delayFrames, cfg.streamingHost === true);
    this.stallTimeoutMs = cfg.stallTimeoutMs ?? LOCKSTEP_ABSENT_BOUND_S * 1000;
    this.tailWaitTimeoutMs = cfg.tailWaitTimeoutMs ?? Math.min(this.stallTimeoutMs, SEAL_REPORT_DEADLINE_S * 1000);
    this.remoteSlots = this.attempt.activeSlots.filter((s) => s !== this.attempt.localSlot);
    // C kn_rb_init already seeds frames [0, delay) neutral for every slot < numPlayers; mirror it.
    this.seedFrame = cfg.mutantSkipBootstrapSeed === true ? -1 : this.attempt.delayFrames - 1;
    this.lastVacantFed = this.attempt.delayFrames - 1;
    const a = this.attempt;
    this.tracker = new ConfirmedTracker(cfg.attemptId, a.localSlot, a.activeSlots, this.seedFrame);
    this.nextTickMs = this.fpsWindowStartMs = host.nowMs();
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
    this.fpsWindowStartMs = this.nextTickMs = this.host.nowMs();
    this.fpsWindowFrames = 0;
    this.nextHashCheckpointFrame = snapshotFrame + STATS_EVERY_FRAMES - (snapshotFrame % STATS_EVERY_FRAMES);
  }
  isStalled(): boolean {
    return this.stallStartMs !== null;
  }
  isStopped(): boolean {
    return this.stopped;
  }

  /** Apply RoomDO-authoritative sealFrame for a departed remote slot and export bounded pre-seal tail. */
  applySealFrame(departedSlot: number, sealFrame: number): Array<readonly [number, N64Input]> {
    if (this.stopped || !this.remoteSlots.includes(departedSlot) || !Number.isInteger(sealFrame) || sealFrame < 0)
      return [];
    if (this.tracker.getSealFrame(departedSlot) >= 0) return [];
    this.tracker.applySealFrame(departedSlot, sealFrame);
    this.bridge.sealSlot?.(departedSlot, sealFrame);
    if (this.stallStartMs !== null || this.tracker.getHighestContiguous(departedSlot) < sealFrame - 1) {
      const deadline = this.host.nowMs() + this.tailWaitTimeoutMs;
      this.tailWaitDeadlineMs = Math.max(this.tailWaitDeadlineMs ?? 0, deadline);
      if (this.stallStartMs !== null) this.stallDeadlineMs = Math.max(this.stallDeadlineMs, deadline);
    }
    return this.tracker.exportPreSealTail(departedSlot, Math.max(0, sealFrame - 512));
  }

  /** Records and feeds a remote input; buffers sealed pre-seal tail even while paused (D7/resync). */
  feedRemote(slot: number, frame: number, input: N64Input): void {
    if (this.stopped || !this.remoteSlots.includes(slot)) return;
    const seal = this.tracker.getSealFrame(slot);
    if (this.paused && (seal < 0 || frame >= seal)) return;
    if (!this.tracker.recordInput(slot, frame, input)) return;
    if (this.paused) this.pausedSealFeeds.push([slot, frame, input]);
    else this.bridge.feed(slot, frame, input);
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
  }

  /** Responds to an incoming `gap-ask` with cached local inputs over the `inputs` channel. */
  handleGapAsk(fromSlot: number, targetSlot: number, fromFrame: number, toFrame: number): void {
    if (this.stopped || targetSlot !== this.attempt.localSlot || !this.remoteSlots.includes(fromSlot)) return;
    if (this.cfg.mutantSkipGapResend === true) return;
    const reply = buildGapAskReply(
      this.tracker,
      this.cfg.attemptId,
      this.attempt.localSlot,
      this.ackFrame(),
      fromFrame,
      toFrame,
    );
    if (reply) this.host.sendLocalInput({ ...reply, targetSlot: fromSlot });
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    if (!this.paused || this.stopped) return;
    this.paused = false;
    for (const [s, f, inp] of this.pausedSealFeeds.splice(0)) this.bridge.feed(s, f, inp);
    this.nextTickMs = this.fpsWindowStartMs = this.host.nowMs();
    this.fpsWindowFrames = 0;
    [this.stallStartMs, this.stallDeadlineMs, this.tailWaitDeadlineMs] = [null, 0, null];
  }

  stop(): void {
    this.stopped = true;
  }

  /** Runs due frames; returns ms until the next wake (>= 1). */
  tick(): number {
    if (this.stopped) return 1000;
    if (this.paused) return 250;
    const now = this.host.nowMs();
    let steps = 0;
    this.softThrottledLastStep = false;
    // Bounded catch-up (max 2 frames per wake) prevents spiral-of-death after tab backgrounding.
    while (!this.stopped && !this.paused && now >= this.nextTickMs && steps < 2) {
      const outcome = this.attemptStep(now);
      if (outcome === 'failed') return 1000;
      if (outcome === 'stalled') {
        this.nextTickMs = now + 4;
        break;
      }
      steps += 1;
      this.nextTickMs += FRAME_MS + (this.softThrottledLastStep ? 1 : 0);
      if (this.softThrottledLastStep) break;
    }
    if (now - this.nextTickMs > 250) this.nextTickMs = now + FRAME_MS;
    return Math.max(1, Math.floor(this.nextTickMs - this.host.nowMs()));
  }

  private attemptStep(now: number): StepOutcome {
    const { delayFrames, localSlot } = this.attempt;
    let input = this.pendingInput;
    if (input === null) {
      // Sampled once per sim frame; cached while stalled so retries never re-consume latched presses.
      input = this.host.readLocalInput();
      this.pendingInput = input;
      this.tracker.recordInput(localSlot, this.simFrame + delayFrames, input);
      this.recent.unshift(input);
      if (this.recent.length > REDUNDANCY_K) this.recent.length = REDUNDANCY_K;
      this.sendLocal(now, false);
    } else if (now - this.lastSendMs >= RETRANSMIT_MS) {
      this.sendLocal(now, true);
    }

    this.feedVacantSlots();
    this.feedStreamingSlots();

    if (this.cfg.mode === 'lockstep' && this.cfg.mutantSkipLockstepGate !== true) {
      const missing = this.missingRemoteSlots(this.simFrame);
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
      const frameAdv = this.simFrame - this.tracker.getLocalConfirmedFrame();
      if (frameAdv <= EDGE_STALL_DEPTH && frameAdv >= delayFrames + GGPO_HARD_THROTTLE_OFFSET) {
        this.emitGapAsks(now);
        const missing = this.missingRemoteSlots(this.simFrame);
        return this.stall(now, missing.length > 0 ? missing : this.remoteSlots);
      }
      this.softThrottledLastStep = frameAdv >= delayFrames + GGPO_SOFT_THROTTLE_OFFSET;
    }

    const rc = this.bridge.step(input);
    if (rc === KN_RB_STALLED_EDGE || rc === KN_RB_STALLED_TIMEOUT) {
      // The C tick counter behind -6 is not wall-clock: both codes mean "still waiting"; the driver owns the deadline.
      this.emitGapAsks(now);
      const missing = this.missingRemoteSlots(this.simFrame - EDGE_STALL_DEPTH);
      return this.stall(now, missing.length > 0 ? missing : this.remoteSlots);
    }
    if (rc < 0) {
      this.failWith('step-failed', `Rollback step failed (code ${rc}).`);
      return 'failed';
    }
    return this.completeStep(now) ? 'ok' : 'failed';
  }

  private completeStep(now: number): boolean {
    this.pendingInput = null;
    this.simFrame += 1;
    this.fpsWindowFrames += 1;
    this.clearStall();
    if (this.cfg.mode === 'lockstep' && this.bridge.rollbacks() !== 0) {
      this.failWith('classic-rollback-invariant', 'Classic mode must never roll back, but the engine reported one.');
      return false;
    }
    this.host.onStepped(this.simFrame);
    if (this.remoteSlots.length > 0) {
      while (
        this.tracker.getLocalConfirmedFrame() >= this.nextHashCheckpointFrame &&
        this.nextHashCheckpointFrame < this.simFrame
      ) {
        const h = this.bridge.sampleConfirmedHash(this.nextHashCheckpointFrame) >>> 0;
        if (h !== 0) this.host.emitConfirmedHash?.(this.cfg.attemptId, this.nextHashCheckpointFrame, h);
        this.nextHashCheckpointFrame += STATS_EVERY_FRAMES;
      }
    }
    if (this.simFrame % STATS_EVERY_FRAMES === 0) this.emitStats(now);
    return true;
  }

  private emitStats(now: number): void {
    const elapsed = now - this.fpsWindowStartMs;
    if (elapsed >= 250) {
      this.lastFps = Math.round((this.fpsWindowFrames * 1000) / elapsed);
      this.fpsWindowStartMs = now;
      this.fpsWindowFrames = 0;
    }
    const confirmedFrame = Math.min(Math.max(this.tracker.getLocalConfirmedFrame(), 0), this.simFrame - 1);
    this.host.emitStats({
      frame: this.simFrame,
      rollbacks: this.bridge.rollbacks() >>> 0,
      fps: this.lastFps,
      confirmedFrame,
      confirmedHash: this.bridge.sampleConfirmedHash(confirmedFrame) >>> 0,
    });
  }

  /** Remote slots whose contiguous input frame is below `needed` (skipping complete sealed slots). */
  private missingRemoteSlots(needed: number): number[] {
    return this.remoteSlots.filter((s) => {
      const [seal, contig] = [this.tracker.getSealFrame(s), this.tracker.getHighestContiguous(s)];
      return (seal < 0 || contig < seal - 1) && contig < needed;
    });
  }

  /** Min over active unsealed/incomplete remotes of highest contiguous frame received (D7); simFrame when none. */
  private ackFrame(): number {
    let ack = Number.MAX_SAFE_INTEGER;
    for (const s of this.remoteSlots) {
      const seal = this.tracker.getSealFrame(s);
      if (seal >= 0 && this.tracker.getHighestContiguous(s) >= seal - 1) continue;
      ack = Math.min(ack, this.tracker.getHighestContiguous(s));
    }
    return ack === Number.MAX_SAFE_INTEGER ? this.simFrame : ack;
  }

  private emitGapAsks(now: number): void {
    const [id, d] = [this.cfg.attemptId, this.attempt.delayFrames];
    for (const a of this.gapScheduler.collectDueAsks(this.tracker, this.remoteSlots, id, this.simFrame, d, now))
      this.host.emitGapAsk?.(a);
  }

  private sendLocal(now: number, retransmit: boolean): void {
    if (this.remoteSlots.length === 0) return;
    this.lastSendMs = now;
    const newest = this.simFrame + this.attempt.delayFrames;
    const repair =
      retransmit && this.cfg.mutantSkipGapResend !== true
        ? buildGapRepairWindow(this.tracker, this.attempt.localSlot, this.remoteSlots, newest)
        : null;
    this.host.sendLocalInput({
      attemptId: this.cfg.attemptId,
      slot: this.attempt.localSlot,
      startFrame: repair?.startFrame ?? newest,
      ackFrame: this.ackFrame(),
      frames: repair?.frames ?? [...this.recent],
    });
  }

  /** Vacant slots never author input; feed neutral so C compute_confirmed_frame clears edge stalls. */
  private feedVacantSlots(): void {
    if (this.cfg.mutantSkipVacantFeed === true || this.attempt.vacantSlots.length === 0) return;
    const upTo = this.simFrame + this.attempt.delayFrames;
    for (const slot of this.attempt.vacantSlots)
      for (let f = this.lastVacantFed + 1; f <= upTo; f += 1) this.bridge.feed(slot, f, NEUTRAL_INPUT);
    this.lastVacantFed = Math.max(this.lastVacantFed, upTo);
  }

  private feedStreamingSlots(): void {
    if (this.cfg.streamingHost !== true || this.paused) return;
    for (const [slot, inp] of this.streamingLatest) {
      const seal = this.tracker.getSealFrame(slot);
      if (seal < 0 || this.simFrame < seal) this.bridge.feed(slot, this.simFrame, inp);
    }
  }

  private stall(now: number, waitingSlots: readonly number[]): StepOutcome {
    const confirmed = this.tracker.getLocalConfirmedFrame();
    if (this.stallStartMs === null) {
      this.stallStartMs = now;
      this.stallDeadlineMs = Math.max(now + this.stallTimeoutMs, this.tailWaitDeadlineMs ?? 0);
      this.nextNoticeMs = STALL_NOTICE_MS;
      this.stallConfirmedAtStart = confirmed;
    } else if (this.tailWaitDeadlineMs === null && confirmed > this.stallConfirmedAtStart) {
      // Remote is actively advancing confirmed frontier: refresh stall deadline instead of prematurely timing out.
      this.stallConfirmedAtStart = confirmed;
      this.stallStartMs = now;
      this.stallDeadlineMs = now + this.stallTimeoutMs;
      this.nextNoticeMs = STALL_NOTICE_MS;
      if (this.noticeEmitted) {
        this.noticeEmitted = false;
        this.host.emitStallCleared();
      }
    }
    const elapsed = now - this.stallStartMs;
    if (now >= this.stallDeadlineMs) {
      const secs = Math.round(elapsed / 100) / 10;
      this.failWith(
        'stall-timeout',
        `Timed out after ${secs}s waiting for input from slot(s) ${waitingSlots.join(', ')}.`,
      );
      return 'failed';
    }
    if (elapsed >= this.nextNoticeMs) {
      this.noticeEmitted = true;
      this.nextNoticeMs = (Math.floor(elapsed / STALL_NOTICE_MS) + 1) * STALL_NOTICE_MS;
      this.host.emitStalled([...waitingSlots], elapsed);
    }
    return 'stalled';
  }

  /** `stall-cleared` is only emitted when a `stalled` notice is outstanding, so micro-stalls stay silent. */
  private clearStall(): void {
    const wasNoticed = this.noticeEmitted;
    [this.stallStartMs, this.stallDeadlineMs, this.tailWaitDeadlineMs, this.stallConfirmedAtStart, this.noticeEmitted] =
      [null, 0, null, -1, false];
    this.gapScheduler.reset();
    if (wasNoticed) this.host.emitStallCleared();
  }

  private failWith(code: 'stall-timeout' | 'classic-rollback-invariant' | 'step-failed', message: string): void {
    this.stopped = true;
    this.host.fail(code, message);
  }
}
