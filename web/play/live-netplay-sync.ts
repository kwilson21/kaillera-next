import { ControlConfirmedHashSchema } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';

const HASH_RING_CAP = 64;
const HASH_RING_MASK = HASH_RING_CAP - 1;

/** 64-frame circular comparator for confirmed RDRAM hashes within one attempt (zero auto-resync). */
export class ConfirmedHashComparator {
  private activeAttemptId: number;
  private readonly localFrames = new Int32Array(HASH_RING_CAP).fill(-1);
  private readonly localHashes = new Uint32Array(HASH_RING_CAP);
  private readonly remoteFrames = new Int32Array(HASH_RING_CAP).fill(-1);
  private readonly remoteHashes = new Uint32Array(HASH_RING_CAP);
  private readonly remoteSlots = new Int32Array(HASH_RING_CAP).fill(-1);
  private readonly reportedFrames = new Int32Array(HASH_RING_CAP).fill(-1);

  constructor(attemptId = -1) {
    this.activeAttemptId = attemptId;
  }

  reset(attemptId: number): void {
    this.activeAttemptId = attemptId;
    this.localFrames.fill(-1);
    this.remoteFrames.fill(-1);
    this.remoteSlots.fill(-1);
    this.reportedFrames.fill(-1);
  }

  recordLocal(attemptId: number, frame: number, hash: number): DesyncNotice | null {
    const h = hash >>> 0;
    if (!this.acceptSample(attemptId, frame, h)) return null;
    const idx = frame & HASH_RING_MASK;
    this.localFrames[idx] = frame;
    this.localHashes[idx] = h;
    if (this.remoteFrames[idx] !== frame) return null;
    return this.reportIfMismatch(idx, attemptId, frame, h, this.remoteHashes[idx] ?? 0, this.remoteSlots[idx] ?? -1);
  }

  recordRemote(attemptId: number, remoteSlot: number, frame: number, hash: number): DesyncNotice | null {
    const h = hash >>> 0;
    if (!Number.isInteger(remoteSlot) || remoteSlot < 0 || !this.acceptSample(attemptId, frame, h)) return null;
    const idx = frame & HASH_RING_MASK;
    if (this.localFrames[idx] === frame) {
      return this.reportIfMismatch(idx, attemptId, frame, this.localHashes[idx] ?? 0, h, remoteSlot);
    }
    if (this.remoteFrames[idx] !== frame) {
      this.remoteFrames[idx] = frame;
      this.remoteHashes[idx] = h;
      this.remoteSlots[idx] = remoteSlot;
    }
    return null;
  }

  private reportIfMismatch(
    idx: number,
    attemptId: number,
    frame: number,
    localRdramHash: number,
    remoteRdramHash: number,
    remoteSlot: number,
  ): DesyncNotice | null {
    if (remoteSlot < 0 || localRdramHash === remoteRdramHash || this.reportedFrames[idx] === frame) return null;
    this.reportedFrames[idx] = frame;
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
  readonly onDesyncNotice: (notice: DesyncNotice) => void;
}

/** Coordinates live confirmed-hash exchange and non-blocking desync detection for `mountLiveEmulator`. */
export class LiveNetplaySync {
  private readonly opts: LiveNetplaySyncOptions;
  private readonly comparator = new ConfirmedHashComparator();
  private readonly unsubControl: () => void;
  private latestView: RoomView | null = null;
  private activeAttemptId = -1;
  private sentAttemptId = -1;
  private sentFrame = -1;
  private disposed = false;

  constructor(opts: LiveNetplaySyncOptions) {
    this.opts = opts;
    this.unsubControl = opts.transport.onControl((fromSlot, msg) => {
      if (this.disposed || msg.type !== 'confirmed-hash') return;
      const localSlot = this.opts.getLocalSlot?.() ?? this.opts.transport.localSlot;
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
      this.comparator.reset(view.attemptId);
    }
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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubControl();
  }
}
