import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import {
  computeSha256Hex,
  DEFAULT_HIGH_WATER_BYTES,
  DEFAULT_TRANSFER_STALL_DEADLINE_MS,
  ResumableTransferReceiver,
  ResumableTransferSender,
  type ReceiverResult,
  type SenderProgress,
  type TransferCancelReason,
} from './resumable-transfer.ts';

export { DEFAULT_TRANSFER_STALL_DEADLINE_MS };

/** Structural control-channel backpressure port (`RoomTransportCoordinator` satisfies it). */
export interface ControlBufferPort {
  getControlBufferedAmount(): number;
  onControlBufferLow(handler: () => void): () => void;
}

export type TransferEvent =
  | { readonly type: 'received'; readonly transferId: string; readonly fromSlot: number; readonly payload: Uint8Array }
  | { readonly type: 'sent'; readonly transferId: string; readonly recipientSlot: number }
  | { readonly type: 'hash-mismatch'; readonly transferId: string; readonly fromSlot: number }
  | {
      readonly type: 'cancelled';
      readonly role: 'sender' | 'receiver';
      readonly transferId: string;
      readonly reason: TransferCancelReason;
      readonly remote: boolean;
    };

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
}

interface RecvRec {
  readonly receiver: ResumableTransferReceiver;
  readonly senderSlot: number;
  readonly attemptId: number;
  readonly romSha256: string | null;
}

/**
 * Pure cancel policy for an in-flight transfer against the latest authoritative `RoomView`:
 * attempt change -> `attempt-closed`, ROM change -> `rom-changed`, peer seat freed/sealed -> `recipient-departed`.
 */
export function transferCancelReason(
  view: RoomView,
  attemptId: number,
  romSha256: string | null,
  peerSlot: number,
): TransferCancelReason | null {
  if (view.attemptId !== attemptId) return 'attempt-closed';
  if (romSha256 !== null && view.romSha256 !== romSha256) return 'rom-changed';
  const seat = view.seats.find((s) => s.slot === peerSlot);
  return !seat || seat.pid === null || seat.sealedAtFrame !== null ? 'recipient-departed' : null;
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
  private readonly receivers = new Map<string, RecvRec>();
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

  async startSend(opts: {
    readonly transferId: string;
    readonly recipientSlot: number;
    readonly payload: Uint8Array;
    readonly payloadSha256?: string;
    readonly attemptId?: number;
  }): Promise<SenderProgress> {
    if (this.disposed) throw new Error('ControlTransferManager disposed');
    if (this.senders.has(opts.transferId)) throw new Error(`Duplicate transfer ${opts.transferId}`);
    const payloadSha256 = opts.payloadSha256 ?? (await computeSha256Hex(opts.payload));
    const buffer = this.o.buffer;
    const sender = new ResumableTransferSender({
      transferId: opts.transferId,
      attemptId: opts.attemptId ?? this.view?.attemptId ?? 0,
      recipientSlot: opts.recipientSlot,
      payload: opts.payload,
      payloadSha256,
      highWaterBytes: this.o.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES,
      sink: {
        getBufferedAmount: () => buffer.getControlBufferedAmount(),
        sendControl: (message, target) => this.o.transport.sendControl(message, target),
      },
    });
    const rec: SendRec = { sender, romSha256: this.view?.romSha256 ?? null, lastProgressAtMs: this.nowMsFn() };
    this.senders.set(opts.transferId, rec);
    return this.pumpOne(opts.transferId, rec, this.nowMsFn());
  }

  expectReceive(opts: {
    readonly transferId: string;
    readonly senderSlot: number;
    readonly totalBytes: number;
    readonly expectedSha256: string;
    readonly attemptId?: number;
  }): void {
    if (this.disposed || this.receivers.has(opts.transferId)) return;
    this.receivers.set(opts.transferId, {
      receiver: new ResumableTransferReceiver({
        transferId: opts.transferId,
        totalBytes: opts.totalBytes,
        expectedSha256: opts.expectedSha256,
        stallDeadlineMs: this.stallMs,
        startedAtMs: this.nowMsFn(),
      }),
      senderSlot: opts.senderSlot,
      attemptId: opts.attemptId ?? this.view?.attemptId ?? 0,
      romSha256: this.view?.romSha256 ?? null,
    });
  }

  /** Rewinds a sender to the receiver's last contiguous byte (disconnect resume) and pumps immediately. */
  resumeTransfer(transferId: string, offset: number): SenderProgress | null {
    const rec = this.senders.get(transferId);
    if (!rec) return null;
    rec.sender.rewindToOffset(offset);
    rec.lastProgressAtMs = this.nowMsFn();
    return this.pumpOne(transferId, rec, rec.lastProgressAtMs);
  }

  getNextExpectedOffset(transferId: string): number | null {
    return this.receivers.get(transferId)?.receiver.getNextExpectedOffset() ?? null;
  }

  getSenderProgress(transferId: string): SenderProgress | null {
    return this.senders.get(transferId)?.sender.getProgress() ?? null;
  }

  hasTransfer(transferId: string): boolean {
    return this.senders.has(transferId) || this.receivers.has(transferId);
  }

  /** Cancels in-flight transfers invalidated by the authoritative room state. */
  syncRoomView(view: RoomView): void {
    this.view = view;
    for (const [id, rec] of [...this.senders]) {
      const why = transferCancelReason(view, rec.sender.attemptId, rec.romSha256, rec.sender.recipientSlot);
      if (why) this.cancelSender(id, why);
    }
    for (const [id, rec] of [...this.receivers]) {
      const why = transferCancelReason(view, rec.attemptId, rec.romSha256, rec.senderSlot);
      if (why) this.cancelReceiver(id, why === 'recipient-departed' ? 'error' : why, true);
    }
  }

  /** Stall deadlines + safety pump (covers a missed low-water event). */
  tick(nowMs: number = this.nowMsFn()): void {
    if (this.disposed) return;
    for (const [id, rec] of [...this.senders]) {
      if (nowMs - rec.lastProgressAtMs > this.stallMs) this.cancelSender(id, 'error');
      else this.pumpOne(id, rec, nowMs);
    }
    for (const [id, rec] of [...this.receivers]) {
      if (rec.receiver.checkDeadline(nowMs).status === 'cancelled') this.cancelReceiver(id, 'error', true);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.unsubs) off();
    this.senders.clear();
    this.receivers.clear();
  }

  private pumpAll(nowMs: number): void {
    if (this.disposed) return;
    for (const [id, rec] of [...this.senders]) this.pumpOne(id, rec, nowMs);
  }

  private pumpOne(id: string, rec: SendRec, nowMs: number): SenderProgress {
    const before = rec.sender.getProgress().bytesSent;
    const progress = rec.sender.pump();
    if (progress.bytesSent > before) rec.lastProgressAtMs = nowMs;
    if (progress.complete && this.senders.get(id) === rec) {
      this.senders.delete(id);
      this.o.onEvent?.({ type: 'sent', transferId: id, recipientSlot: rec.sender.recipientSlot });
    }
    return progress;
  }

  private cancelSender(id: string, reason: TransferCancelReason, remote = false): void {
    const rec = this.senders.get(id);
    if (!rec) return;
    this.senders.delete(id);
    if (!remote) rec.sender.cancel(reason);
    this.o.onEvent?.({ type: 'cancelled', role: 'sender', transferId: id, reason, remote });
  }

  private cancelReceiver(id: string, reason: TransferCancelReason, notifySender: boolean): void {
    const rec = this.receivers.get(id);
    if (!rec) return;
    this.receivers.delete(id);
    if (notifySender) {
      this.o.transport.sendControl(
        { type: 'transfer-cancel', transferId: id, attemptId: rec.attemptId, reason },
        rec.senderSlot,
      );
    }
    this.o.onEvent?.({ type: 'cancelled', role: 'receiver', transferId: id, reason, remote: !notifySender });
  }

  private handleControl(fromSlot: number, msg: ControlMessage): void {
    if (this.disposed) return;
    if (msg.type === 'transfer-cancel') {
      const send = this.senders.get(msg.transferId);
      if (send && send.sender.recipientSlot === fromSlot) this.cancelSender(msg.transferId, msg.reason, true);
      const recv = this.receivers.get(msg.transferId);
      if (recv && recv.senderSlot === fromSlot) this.cancelReceiver(msg.transferId, msg.reason, false);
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
    void rec.receiver.ingest(msg, this.nowMsFn()).then((res) => this.afterIngest(msg.transferId, rec, res));
  }

  private afterIngest(id: string, rec: RecvRec, res: ReceiverResult): void {
    if (this.receivers.get(id) !== rec || res.status === 'in-progress') return;
    if (res.status === 'complete' && res.payload) {
      this.receivers.delete(id);
      this.o.onEvent?.({ type: 'received', transferId: id, fromSlot: rec.senderSlot, payload: res.payload });
    } else if (res.status === 'hash-mismatch') {
      this.cancelReceiver(id, 'error', true);
      this.o.onEvent?.({ type: 'hash-mismatch', transferId: id, fromSlot: rec.senderSlot });
    } else {
      this.cancelReceiver(id, res.cancelReason ?? 'error', true);
    }
  }
}
