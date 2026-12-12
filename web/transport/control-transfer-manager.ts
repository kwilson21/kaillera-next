import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import {
  DEFAULT_UNMONITORED_BURST_BYTES,
  transferCancelReason,
  type ControlBufferPort,
  type PendingSend,
  type TransferEvent,
} from './control-transfer-policy.ts';
import {
  computeSha256Hex,
  DEFAULT_HIGH_WATER_BYTES,
  DEFAULT_TRANSFER_CHUNK_BYTES,
  DEFAULT_TRANSFER_STALL_DEADLINE_MS,
  ResumableTransferReceiver,
  ResumableTransferSender,
  type ReceiverResult,
  type SenderProgress,
  type TransferCancelReason,
} from './resumable-transfer.ts';

export { DEFAULT_TRANSFER_STALL_DEADLINE_MS, DEFAULT_UNMONITORED_BURST_BYTES, transferCancelReason };
export type { ControlBufferPort, TransferEvent };

export interface ControlTransferManagerOptions {
  readonly transport: TransportAdapter;
  readonly buffer: ControlBufferPort;
  readonly nowMs?: () => number;
  readonly stallDeadlineMs?: number;
  readonly highWaterBytes?: number;
  readonly onEvent?: (event: TransferEvent) => void;
}

interface SendRec {
  readonly sender: ResumableTransferSender;
  readonly romSha256: string | null;
  lastProgressAtMs: number;
  /** Bytes enqueued during the current unmonitored `pumpOne` (bounded pacing). */
  burstBytes: number;
  /** Set once local enqueue hit 100%: the sender is retained (resumable) until confirmed or expired. */
  completedAtMs: number | null;
  sentEmitted: boolean;
}

interface RecvRec {
  readonly receiver: ResumableTransferReceiver;
  readonly senderSlot: number;
  readonly attemptId: number;
  readonly romSha256: string | null;
  lastNotifiedBytes: number;
}

interface PausedRecvRec {
  readonly senderSlot: number;
  readonly attemptId: number;
  readonly romSha256: string | null;
  readonly totalBytes: number;
  readonly expectedSha256: string;
  readonly bytes: Uint8Array;
}

/**
 * Resumable ROM/snapshot transfers over the reliable SFU `control` channel (ADR D9/D18): event-driven
 * backpressure (pause at the high-water mark, resume on low-water + `tick` safety pump), a wall-clock stall
 * deadline, and automatic cancellation when the room moves on. Zero timers: `tick(nowMs)` drives deadlines.
 */
export class ControlTransferManager {
  private readonly o: ControlTransferManagerOptions;
  private readonly nowMsFn: () => number;
  private readonly stallMs: number;
  private readonly senders = new Map<string, SendRec>();
  private readonly pendingSends = new Map<string, PendingSend>();
  private readonly receivers = new Map<string, RecvRec>();
  private readonly pausedReceivers = new Map<string, PausedRecvRec>();
  private readonly eventListeners = new Set<(event: TransferEvent) => void>();
  private readonly unsubs: Array<() => void>;
  private view: RoomView | null = null;
  private disposed = false;

  constructor(opts: ControlTransferManagerOptions) {
    this.o = opts;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    this.stallMs = opts.stallDeadlineMs ?? DEFAULT_TRANSFER_STALL_DEADLINE_MS;
    this.unsubs = [
      opts.transport.onControl((from, msg) => this.handleControl(from, msg)),
      opts.buffer.onControlBufferLow(() => this.pumpAll(this.nowMsFn())),
    ];
  }

  onEvent(listener: (event: TransferEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(event: TransferEvent): void {
    this.o.onEvent?.(event);
    for (const listener of Array.from(this.eventListeners)) listener(event);
  }

  async startSend(opts: {
    readonly transferId: string;
    readonly recipientSlot: number;
    readonly payload: Uint8Array;
    readonly payloadSha256?: string;
    readonly attemptId?: number;
    readonly initialOffset?: number;
  }): Promise<SenderProgress> {
    if (this.disposed) throw new Error('ControlTransferManager disposed');
    const id = opts.transferId;
    if (this.senders.has(id) || this.pendingSends.has(id)) throw new Error(`Duplicate transfer ${id}`);
    // Snapshot the initiating room context BEFORE the async hash so a room change during it cancels the send.
    const attemptId = opts.attemptId ?? this.view?.attemptId ?? 0;
    const romSha256 = this.view?.romSha256 ?? null;
    let payloadSha256 = opts.payloadSha256;
    if (payloadSha256 === undefined) {
      const pending: PendingSend = {
        recipientSlot: opts.recipientSlot,
        attemptId,
        romSha256,
        cancelledReason: null,
        remoteCancel: false,
      };
      this.pendingSends.set(id, pending);
      try {
        payloadSha256 = await computeSha256Hex(opts.payload);
      } finally {
        this.pendingSends.delete(id);
      }
      const live = this.view ? transferCancelReason(this.view, attemptId, romSha256, opts.recipientSlot) : null;
      const reason = pending.cancelledReason ?? live ?? (this.disposed ? 'error' : null);
      if (reason) {
        this.emitEvent({ type: 'cancelled', role: 'sender', transferId: id, reason, remote: pending.remoteCancel });
        return {
          transferId: id,
          bytesSent: 0,
          totalBytes: opts.payload.byteLength,
          pausedForBackpressure: false,
          cancelled: true,
          complete: false,
        };
      }
    }
    const buffer = this.o.buffer;
    const highWater = this.o.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES;
    const sender = new ResumableTransferSender({
      transferId: id,
      attemptId,
      recipientSlot: opts.recipientSlot,
      payload: opts.payload,
      payloadSha256,
      highWaterBytes: highWater,
      sink: {
        getBufferedAmount: () => {
          if (buffer.hasControlBufferMonitor?.() ?? true) return buffer.getControlBufferedAmount();
          return rec.burstBytes >= DEFAULT_UNMONITORED_BURST_BYTES ? highWater : 0;
        },
        sendControl: (message, target) => {
          if (message.type === 'transfer-chunk') rec.burstBytes += DEFAULT_TRANSFER_CHUNK_BYTES;
          this.o.transport.sendControl(message, target);
        },
      },
    });
    const rec: SendRec = {
      sender,
      romSha256,
      lastProgressAtMs: this.nowMsFn(),
      burstBytes: 0,
      completedAtMs: null,
      sentEmitted: false,
    };
    if (opts.initialOffset !== undefined && opts.initialOffset > 0) {
      sender.rewindToOffset(opts.initialOffset);
    }
    this.senders.set(id, rec);
    return this.pumpOne(id, rec, this.nowMsFn());
  }

  expectReceive(opts: {
    readonly transferId: string;
    readonly senderSlot: number;
    readonly totalBytes: number;
    readonly expectedSha256: string;
    readonly attemptId?: number;
  }): void {
    if (this.disposed || this.receivers.has(opts.transferId)) return;
    const attemptId = opts.attemptId ?? this.view?.attemptId ?? 0;
    const romSha256 = this.view?.romSha256 ?? null;
    const paused = this.pausedReceivers.get(opts.transferId);
    this.pausedReceivers.delete(opts.transferId);
    const initialBytes =
      paused &&
      paused.senderSlot === opts.senderSlot &&
      paused.attemptId === attemptId &&
      paused.totalBytes === opts.totalBytes &&
      paused.expectedSha256 === opts.expectedSha256 &&
      (paused.romSha256 === null || romSha256 === null || paused.romSha256 === romSha256)
        ? paused.bytes
        : undefined;
    this.receivers.set(opts.transferId, {
      receiver: new ResumableTransferReceiver({
        transferId: opts.transferId,
        totalBytes: opts.totalBytes,
        expectedSha256: opts.expectedSha256,
        stallDeadlineMs: this.stallMs,
        startedAtMs: this.nowMsFn(),
        initialBytes,
      }),
      senderSlot: opts.senderSlot,
      attemptId,
      romSha256,
      lastNotifiedBytes: initialBytes?.byteLength ?? 0,
    });
  }

  /** Rewinds a sender to the receiver's last contiguous byte (disconnect resume) and pumps immediately. */
  resumeTransfer(transferId: string, offset: number): SenderProgress | null {
    const rec = this.senders.get(transferId);
    if (!rec) return null;
    rec.sender.rewindToOffset(offset);
    rec.sentEmitted = false;
    rec.completedAtMs = null;
    rec.lastProgressAtMs = this.nowMsFn();
    return this.pumpOne(transferId, rec, rec.lastProgressAtMs);
  }

  /** Drops a retained, fully-enqueued sender once the recipient confirmed delivery. */
  confirmDelivery(transferId: string): boolean {
    const rec = this.senders.get(transferId);
    return rec !== undefined && rec.completedAtMs !== null && this.senders.delete(transferId);
  }

  /** Cancels all active, pending, and retained senders (e.g., when sharing is disabled). */
  cancelAllSends(reason: TransferCancelReason = 'error'): void {
    for (const p of this.pendingSends.values()) p.cancelledReason ??= reason;
    for (const id of Array.from(this.senders.keys())) this.cancelSender(id, reason);
  }

  /** Cancels an active or paused receiver, optionally preserving partial bytes on transient errors. */
  cancelReceive(transferId: string, reason: TransferCancelReason = 'error', preservePartial = false): boolean {
    if (this.receivers.has(transferId)) {
      this.cancelReceiver(transferId, reason, true, preservePartial);
      return true;
    }
    const paused = this.pausedReceivers.get(transferId);
    if (!paused) return false;
    if (preservePartial && reason === 'error') return true;
    this.pausedReceivers.delete(transferId);
    this.o.transport.sendControl(
      { type: 'transfer-cancel', transferId, attemptId: paused.attemptId, reason },
      paused.senderSlot,
    );
    this.emitEvent({ type: 'cancelled', role: 'receiver', transferId, reason, remote: false });
    return true;
  }

  getNextExpectedOffset(transferId: string): number | null {
    return (
      this.receivers.get(transferId)?.receiver.getNextExpectedOffset() ??
      this.pausedReceivers.get(transferId)?.bytes.byteLength ??
      null
    );
  }

  getSenderProgress(transferId: string): SenderProgress | null {
    return this.senders.get(transferId)?.sender.getProgress() ?? null;
  }

  hasTransfer(transferId: string): boolean {
    return this.senders.has(transferId) || this.receivers.has(transferId);
  }

  hasActiveTransfers(): boolean {
    return this.senders.size > 0 || this.receivers.size > 0 || this.pendingSends.size > 0;
  }

  /** Cancels in-flight transfers invalidated by the authoritative room state. */
  syncRoomView(view: RoomView): void {
    this.view = view;
    for (const p of this.pendingSends.values()) {
      p.cancelledReason ??= transferCancelReason(view, p.attemptId, p.romSha256, p.recipientSlot);
    }
    for (const [id, rec] of [...this.senders]) {
      const why = transferCancelReason(view, rec.sender.attemptId, rec.romSha256, rec.sender.recipientSlot);
      if (why) this.cancelSender(id, why);
    }
    for (const [id, rec] of [...this.receivers]) {
      const why = transferCancelReason(view, rec.attemptId, rec.romSha256, rec.senderSlot);
      if (why) this.cancelReceiver(id, why === 'recipient-departed' ? 'error' : why, true);
    }
    for (const [id, rec] of [...this.pausedReceivers]) {
      const why = transferCancelReason(view, rec.attemptId, rec.romSha256, rec.senderSlot);
      if (why === 'rom-changed' || why === 'attempt-closed') {
        this.pausedReceivers.delete(id);
        this.emitEvent({ type: 'cancelled', role: 'receiver', transferId: id, reason: why, remote: false });
      }
    }
  }

  /** Stall deadlines + safety pump (covers a missed low-water event). */
  tick(nowMs: number = this.nowMsFn()): void {
    if (this.disposed) return;
    for (const [id, rec] of [...this.senders]) {
      if (rec.completedAtMs !== null) {
        if (nowMs - rec.completedAtMs > this.stallMs) this.senders.delete(id);
      } else if (nowMs - rec.lastProgressAtMs > this.stallMs) this.cancelSender(id, 'error');
      else this.pumpOne(id, rec, nowMs);
    }
    for (const [id, rec] of [...this.receivers]) {
      const partial = rec.receiver.isDeadlineExceeded(nowMs) ? rec.receiver.exportPartialBytes() : null;
      if (rec.receiver.checkDeadline(nowMs).status === 'cancelled') {
        this.cancelReceiver(id, 'error', true, true, partial);
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const p of this.pendingSends.values()) p.cancelledReason ??= 'error';
    for (const off of this.unsubs) off();
    this.senders.clear();
    this.receivers.clear();
    this.pausedReceivers.clear();
    this.eventListeners.clear();
  }

  private pumpAll(nowMs: number): void {
    if (this.disposed) return;
    for (const [id, rec] of [...this.senders]) this.pumpOne(id, rec, nowMs);
  }

  private pumpOne(id: string, rec: SendRec, nowMs: number): SenderProgress {
    if (rec.completedAtMs !== null) return rec.sender.getProgress();
    rec.burstBytes = 0;
    const before = rec.sender.getProgress().bytesSent;
    const progress = rec.sender.pump();
    if (progress.bytesSent > before) rec.lastProgressAtMs = nowMs;
    if (progress.complete && !rec.sentEmitted) {
      // Retain the sender (resumable after a tail drop) until `confirmDelivery` or the bounded expiry in `tick`.
      rec.sentEmitted = true;
      rec.completedAtMs = nowMs;
      this.emitEvent({ type: 'sent', transferId: id, recipientSlot: rec.sender.recipientSlot });
    }
    return progress;
  }

  private cancelSender(id: string, reason: TransferCancelReason, remote = false): void {
    const rec = this.senders.get(id);
    if (!rec) return;
    this.senders.delete(id);
    if (!remote) rec.sender.cancel(reason);
    this.emitEvent({ type: 'cancelled', role: 'sender', transferId: id, reason, remote });
  }

  private cancelReceiver(
    id: string,
    reason: TransferCancelReason,
    notifySender: boolean,
    preservePartial = reason === 'error',
    preCapturedPartial?: Uint8Array | null,
  ): void {
    const rec = this.receivers.get(id);
    if (!rec) return;
    const partial = preCapturedPartial ?? (preservePartial ? rec.receiver.exportPartialBytes() : null);
    this.receivers.delete(id);
    if (preservePartial && reason === 'error' && partial && partial.byteLength > 0) {
      if (this.pausedReceivers.size >= 4) {
        const oldest = this.pausedReceivers.keys().next().value;
        if (oldest !== undefined) this.pausedReceivers.delete(oldest);
      }
      this.pausedReceivers.set(id, {
        senderSlot: rec.senderSlot,
        attemptId: rec.attemptId,
        romSha256: rec.romSha256,
        totalBytes: rec.receiver.totalBytes,
        expectedSha256: rec.receiver.expectedSha256,
        bytes: partial,
      });
    } else {
      this.pausedReceivers.delete(id);
    }
    if (notifySender) {
      this.o.transport.sendControl(
        { type: 'transfer-cancel', transferId: id, attemptId: rec.attemptId, reason },
        rec.senderSlot,
      );
    }
    this.emitEvent({ type: 'cancelled', role: 'receiver', transferId: id, reason, remote: !notifySender });
  }

  private handleControl(fromSlot: number, msg: ControlMessage): void {
    if (this.disposed) return;
    if (msg.type === 'transfer-cancel') {
      const pending = this.pendingSends.get(msg.transferId);
      if (pending && pending.recipientSlot === fromSlot && pending.attemptId === msg.attemptId) {
        pending.cancelledReason ??= msg.reason;
        pending.remoteCancel = true;
      }
      const send = this.senders.get(msg.transferId);
      if (send && send.sender.recipientSlot === fromSlot && send.sender.attemptId === msg.attemptId) {
        this.cancelSender(msg.transferId, msg.reason, true);
      }
      const recv = this.receivers.get(msg.transferId);
      if (recv && recv.senderSlot === fromSlot && recv.attemptId === msg.attemptId) {
        this.cancelReceiver(msg.transferId, msg.reason, false);
      }
      return;
    }
    if (msg.type !== 'transfer-chunk') return;
    const rec = this.receivers.get(msg.transferId);
    if (
      !rec ||
      rec.senderSlot !== fromSlot ||
      msg.recipient !== this.o.transport.localSlot ||
      msg.attemptId !== rec.attemptId ||
      msg.sha256 !== rec.receiver.expectedSha256
    ) {
      return;
    }
    const nowMs = this.nowMsFn();
    const prePartial = rec.receiver.isDeadlineExceeded(nowMs) ? rec.receiver.exportPartialBytes() : null;
    void rec.receiver.ingest(msg, nowMs).then((res) => this.afterIngest(msg.transferId, rec, res, prePartial));
  }

  private afterIngest(id: string, rec: RecvRec, res: ReceiverResult, prePartial: Uint8Array | null = null): void {
    if (this.receivers.get(id) !== rec) return;
    if (res.status === 'in-progress') {
      if (res.receivedBytes > rec.lastNotifiedBytes) {
        rec.lastNotifiedBytes = res.receivedBytes;
        this.emitEvent({
          type: 'progress',
          role: 'receiver',
          transferId: id,
          fromSlot: rec.senderSlot,
          receivedBytes: res.receivedBytes,
          totalBytes: res.totalBytes,
        });
      }
      return;
    }
    if (res.status === 'complete' && res.payload) {
      this.receivers.delete(id);
      this.pausedReceivers.delete(id);
      this.emitEvent({ type: 'received', transferId: id, fromSlot: rec.senderSlot, payload: res.payload });
    } else if (res.status === 'hash-mismatch') {
      this.cancelReceiver(id, 'error', true, false);
      this.emitEvent({ type: 'hash-mismatch', transferId: id, fromSlot: rec.senderSlot });
    } else {
      const reason = res.cancelReason ?? 'error';
      this.cancelReceiver(id, reason, true, reason === 'error', prePartial);
    }
  }
}
