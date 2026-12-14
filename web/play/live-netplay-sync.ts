import { MAX_PLAYERS } from '../../shared/constants.ts';
import { ControlConfirmedHashSchema, ControlGapAskSchema } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import { SealTailReceiver, sendSealTailMessages } from './seal-sync.ts';

const HASH_RING_CAP = 64;
const HASH_RING_MASK = HASH_RING_CAP - 1;
const GAP_ASK_INBOUND_COOLDOWN_MS = 40;
/** Consecutive confirmed checkpoint mismatches per remote slot before surfacing a DesyncNotice. */
export const DEFAULT_DESYNC_CONFIRM_STREAK = 3;
/** Minimum frames between repeat DesyncNotice emissions for the same slot during one continuous episode. */
export const DESYNC_HYSTERESIS_FRAMES = 600;

export interface ConfirmedHashComparatorOptions {
  readonly confirmStreak?: number | undefined;
  readonly hysteresisFrames?: number | undefined;
}

/** 64-frame circular comparator for confirmed RDRAM hashes within one attempt (zero auto-resync). */
export class ConfirmedHashComparator {
  private activeAttemptId: number;
  private readonly confirmStreak: number;
  private readonly hysteresisFrames: number;
  private readonly localFrames = new Int32Array(HASH_RING_CAP).fill(-1);
  private readonly localHashes = new Uint32Array(HASH_RING_CAP);
  private readonly remoteFrames = new Int32Array(HASH_RING_CAP).fill(-1);
  private readonly remoteHashes = new Uint32Array(HASH_RING_CAP * MAX_PLAYERS);
  private readonly remotePresentMask = new Uint8Array(HASH_RING_CAP);
  private readonly reportedFrames = new Int32Array(HASH_RING_CAP).fill(-1);
  private readonly reportedMask = new Uint8Array(HASH_RING_CAP);
  private readonly mismatchStreak = new Uint8Array(MAX_PLAYERS);
  private readonly lastEvaluatedFrame = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastNotifiedFrame = new Int32Array(MAX_PLAYERS).fill(-1);

  constructor(attemptId = -1, opts?: ConfirmedHashComparatorOptions) {
    this.activeAttemptId = attemptId;
    const rawK = opts?.confirmStreak;
    this.confirmStreak =
      typeof rawK === 'number' && Number.isInteger(rawK) && rawK >= 1 ? rawK : DEFAULT_DESYNC_CONFIRM_STREAK;
    const rawHyst = opts?.hysteresisFrames;
    this.hysteresisFrames =
      typeof rawHyst === 'number' && Number.isInteger(rawHyst) && rawHyst >= 0 ? rawHyst : DESYNC_HYSTERESIS_FRAMES;
  }

  reset(attemptId: number): void {
    this.activeAttemptId = attemptId;
    this.localFrames.fill(-1);
    this.remoteFrames.fill(-1);
    this.remotePresentMask.fill(0);
    this.reportedFrames.fill(-1);
    this.reportedMask.fill(0);
    this.resetConfirmationState();
  }

  clearFromFrame(fromFrame: number): void {
    for (let i = 0; i < HASH_RING_CAP; i += 1) {
      if ((this.localFrames[i] ?? -1) >= fromFrame) this.localFrames[i] = -1;
      if ((this.remoteFrames[i] ?? -1) >= fromFrame) this.remoteFrames[i] = -1;
      if ((this.reportedFrames[i] ?? -1) >= fromFrame) this.reportedFrames[i] = -1;
    }
    this.mismatchStreak.fill(0);
    this.lastEvaluatedFrame.fill(Math.max(-1, fromFrame - 1));
    this.lastNotifiedFrame.fill(-1);
  }

  private resetConfirmationState(): void {
    this.mismatchStreak.fill(0);
    this.lastEvaluatedFrame.fill(-1);
    this.lastNotifiedFrame.fill(-1);
  }

  recordLocal(attemptId: number, frame: number, hash: number): DesyncNotice | null {
    const h = hash >>> 0;
    if (!this.acceptSample(attemptId, frame, h)) return null;
    const idx = frame & HASH_RING_MASK;
    this.localFrames[idx] = frame;
    this.localHashes[idx] = h;
    if (this.remoteFrames[idx] !== frame) return null;
    const mask = this.remotePresentMask[idx] ?? 0;
    let firstNotice: DesyncNotice | null = null;
    for (let slot = 0; slot < MAX_PLAYERS; slot += 1) {
      if ((mask & (1 << slot)) === 0) continue;
      const notice = this.evaluateComparison(
        idx,
        attemptId,
        frame,
        h,
        this.remoteHashes[idx * MAX_PLAYERS + slot] ?? 0,
        slot,
      );
      if (notice && firstNotice === null) firstNotice = notice;
    }
    return firstNotice;
  }

  recordRemote(attemptId: number, remoteSlot: number, frame: number, hash: number): DesyncNotice | null {
    const h = hash >>> 0;
    if (
      !Number.isInteger(remoteSlot) ||
      remoteSlot < 0 ||
      remoteSlot >= MAX_PLAYERS ||
      !this.acceptSample(attemptId, frame, h)
    ) {
      return null;
    }
    const idx = frame & HASH_RING_MASK;
    if (this.localFrames[idx] === frame) {
      return this.evaluateComparison(idx, attemptId, frame, this.localHashes[idx] ?? 0, h, remoteSlot);
    }
    const prevRemoteFrame = this.remoteFrames[idx] ?? -1;
    if (prevRemoteFrame > frame) return null;
    if (prevRemoteFrame !== frame) {
      this.remoteFrames[idx] = frame;
      this.remotePresentMask[idx] = 0;
    }
    const bit = 1 << remoteSlot;
    if (((this.remotePresentMask[idx] ?? 0) & bit) === 0) {
      this.remotePresentMask[idx] = (this.remotePresentMask[idx] ?? 0) | bit;
      this.remoteHashes[idx * MAX_PLAYERS + remoteSlot] = h;
    }
    return null;
  }

  private evaluateComparison(
    idx: number,
    attemptId: number,
    frame: number,
    localRdramHash: number,
    remoteRdramHash: number,
    remoteSlot: number,
  ): DesyncNotice | null {
    if (remoteSlot < 0 || remoteSlot >= MAX_PLAYERS) return null;
    if (frame <= (this.lastEvaluatedFrame[remoteSlot] ?? -1)) return null;
    this.lastEvaluatedFrame[remoteSlot] = frame;
    if (localRdramHash === remoteRdramHash) {
      this.mismatchStreak[remoteSlot] = 0;
      this.lastNotifiedFrame[remoteSlot] = -1;
      return null;
    }
    const nextStreak = Math.min(255, (this.mismatchStreak[remoteSlot] ?? 0) + 1);
    this.mismatchStreak[remoteSlot] = nextStreak;
    if (nextStreak < this.confirmStreak) return null;
    const prevNotified = this.lastNotifiedFrame[remoteSlot] ?? -1;
    if (prevNotified >= 0 && frame - prevNotified < this.hysteresisFrames) return null;
    if (this.reportedFrames[idx] !== frame) {
      this.reportedFrames[idx] = frame;
      this.reportedMask[idx] = 0;
    }
    const bit = 1 << remoteSlot;
    if (((this.reportedMask[idx] ?? 0) & bit) !== 0) return null;
    this.reportedMask[idx] = (this.reportedMask[idx] ?? 0) | bit;
    this.lastNotifiedFrame[remoteSlot] = frame;
    return { attemptId, frame, localRdramHash, remoteRdramHash, remoteSlot };
  }

  private acceptSample(attemptId: number, frame: number, hash: number): boolean {
    if (!Number.isInteger(attemptId) || attemptId <= 0 || !Number.isInteger(frame) || frame < 0 || hash === 0) {
      return false;
    }
    if (attemptId < this.activeAttemptId) return false;
    if (attemptId > this.activeAttemptId) this.reset(attemptId);
    return true;
  }
}

export interface LiveNetplaySyncOptions {
  readonly transport: TransportAdapter;
  readonly getLocalSlot?: () => number | null;
  readonly nowMs?: () => number;
  readonly confirmStreak?: number | undefined;
  readonly hysteresisFrames?: number | undefined;
  readonly onDesyncNotice: (notice: DesyncNotice) => void;
  readonly onSealTailInput?: (attemptId: number, slot: number, frame: number, input: N64Input) => void;
  readonly onGapAsk?: (
    attemptId: number,
    fromSlot: number,
    targetSlot: number,
    fromFrame: number,
    toFrame: number,
  ) => void;
}

/** Coordinates live confirmed-hash exchange, seal-tail relays, and non-blocking desync detection. */
export class LiveNetplaySync {
  private readonly opts: LiveNetplaySyncOptions;
  private readonly comparator: ConfirmedHashComparator;
  private readonly sealReceiver = new SealTailReceiver();
  private readonly lastGapAskMsBySlot = new Float64Array(MAX_PLAYERS).fill(-1e9);
  private readonly unsubControl: () => void;
  private latestView: RoomView | null = null;
  private activeAttemptId = -1;
  private sentAttemptId = -1;
  private sentFrame = -1;
  private disposed = false;

  constructor(opts: LiveNetplaySyncOptions) {
    this.opts = opts;
    this.comparator = new ConfirmedHashComparator(-1, {
      confirmStreak: opts.confirmStreak,
      hysteresisFrames: opts.hysteresisFrames,
    });
    this.unsubControl = opts.transport.onControl((fromSlot, msg) => {
      if (this.disposed) return;
      const localSlot = this.opts.getLocalSlot?.() ?? this.opts.transport.localSlot;
      if (msg.type === 'seal-tail') {
        const accepted = this.sealReceiver.handleSealTail(fromSlot, msg, localSlot);
        for (const entry of accepted) {
          this.opts.onSealTailInput?.(entry.attemptId, entry.slot, entry.frame, entry.input);
        }
        return;
      }
      if (msg.type === 'gap-ask') {
        if (msg.attemptId !== this.activeAttemptId || localSlot === null) return;
        if (msg.targetSlot !== localSlot || fromSlot === localSlot) return;
        if (fromSlot < 0 || fromSlot >= MAX_PLAYERS || msg.fromFrame > msg.toFrame) return;
        if (this.latestView) {
          const sender = this.latestView.seats.find((s) => s.slot === fromSlot);
          if (!sender || !sender.connected || sender.pid === null || sender.sealedAtFrame !== null) return;
        }
        const now = (this.opts.nowMs ?? (() => performance.now()))();
        const prevMs = this.lastGapAskMsBySlot[fromSlot] ?? -1e9;
        if (now - prevMs < GAP_ASK_INBOUND_COOLDOWN_MS) return;
        this.lastGapAskMsBySlot[fromSlot] = now;
        this.opts.onGapAsk?.(msg.attemptId, fromSlot, msg.targetSlot, msg.fromFrame, msg.toFrame);
        return;
      }
      if (msg.type !== 'confirmed-hash') return;
      if (msg.attemptId !== this.activeAttemptId || msg.slot !== fromSlot || msg.slot === localSlot) return;
      const notice = this.comparator.recordRemote(msg.attemptId, msg.slot, msg.frame, msg.rdramHash);
      if (notice) this.opts.onDesyncNotice(notice);
    });
  }

  syncRoomView(view: RoomView): void {
    if (this.disposed) return;
    this.latestView = view;
    if (view.attemptId !== this.activeAttemptId) {
      this.activeAttemptId = view.attemptId;
      this.sentAttemptId = -1;
      this.sentFrame = -1;
      this.lastGapAskMsBySlot.fill(-1e9);
      this.comparator.reset(view.attemptId);
    }
    const localSlot = this.opts.getLocalSlot?.() ?? this.opts.transport.localSlot;
    const flushed = this.sealReceiver.syncRoomView(view, localSlot);
    for (const entry of flushed) {
      this.opts.onSealTailInput?.(entry.attemptId, entry.slot, entry.frame, entry.input);
    }
  }

  sendSealTail(
    attemptId: number,
    departedSlot: number,
    sealFrame: number,
    inputs: readonly (readonly [number, N64Input])[],
  ): void {
    if (this.disposed || attemptId <= 0 || attemptId !== this.activeAttemptId) return;
    sendSealTailMessages(this.opts.transport, attemptId, departedSlot, sealFrame, inputs);
  }

  sendGapAsk(attemptId: number, targetSlot: number, fromFrame: number, toFrame: number): void {
    if (this.disposed || attemptId <= 0 || attemptId !== this.activeAttemptId) return;
    const parsed = ControlGapAskSchema.safeParse({ type: 'gap-ask', attemptId, targetSlot, fromFrame, toFrame });
    if (parsed.success) this.opts.transport.sendControl(parsed.data, targetSlot);
  }

  handleWorkerConfirmedHash(attemptId: number, localSlot: number, frame: number, hash: number): void {
    const h = hash >>> 0;
    if (this.disposed || attemptId <= 0 || attemptId !== this.activeAttemptId || frame < 0 || h === 0) return;
    if (attemptId === this.sentAttemptId && frame <= this.sentFrame) return;
    const view = this.latestView;
    if (!view) return;
    const active = view.seats.filter((s) => s.pid !== null && s.sealedAtFrame === null);
    if (!active.some((s) => s.slot === localSlot) || !active.some((s) => s.slot !== localSlot && s.connected)) return;

    const parsed = ControlConfirmedHashSchema.safeParse({
      type: 'confirmed-hash',
      attemptId,
      slot: localSlot,
      frame,
      rdramHash: h,
      cpuHash: 0,
    });
    if (!parsed.success) return;

    this.sentAttemptId = attemptId;
    this.sentFrame = frame;
    const notice = this.comparator.recordLocal(attemptId, frame, h);
    this.opts.transport.sendControl(parsed.data);
    if (notice) this.opts.onDesyncNotice(notice);
  }

  resetResyncBaseline(snapshotFrame: number): void {
    if (this.disposed || snapshotFrame < 0) return;
    this.comparator.clearFromFrame(snapshotFrame);
    if (this.sentAttemptId === this.activeAttemptId && this.sentFrame >= snapshotFrame)
      this.sentFrame = snapshotFrame - 1;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sealReceiver.clear();
    this.unsubControl();
  }
}
