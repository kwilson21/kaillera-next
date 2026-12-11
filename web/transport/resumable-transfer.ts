import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';

export const DEFAULT_TRANSFER_CHUNK_BYTES = 16_384;
export const DEFAULT_HIGH_WATER_BYTES = 256 * 1024;
export const DEFAULT_LOW_WATER_BYTES = 64 * 1024;
export const DEFAULT_TRANSFER_STALL_DEADLINE_MS = 15_000;

export type TransferCancelReason = 'rom-changed' | 'attempt-closed' | 'recipient-departed' | 'error';

export interface TransferSink {
  getBufferedAmount(): number;
  sendControl(message: ControlMessage, targetSlot: number): void;
}

export interface SenderProgress {
  readonly transferId: string;
  readonly bytesSent: number;
  readonly totalBytes: number;
  readonly pausedForBackpressure: boolean;
  readonly cancelled: boolean;
  readonly complete: boolean;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.byteLength; i += 1) {
    hex += (view[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Resumable chunked sender over the reliable `control` DataChannel (ADR v3.1 D9, D18).
 * - Enforces `bufferedAmount` high-water pacing so large transfers never starve live inputs.
 * - Supports explicit cancellation (`rom-changed`, `attempt-closed`, `recipient-departed`).
 * - Supports disconnect resume via `rewindToOffset(offset)`.
 */
export class ResumableTransferSender {
  readonly transferId: string;
  readonly attemptId: number;
  readonly recipientSlot: number;
  readonly payloadSha256: string;

  private readonly payload: Uint8Array;
  private readonly sink: TransferSink;
  private readonly chunkBytes: number;
  private readonly highWaterBytes: number;
  private offset = 0;
  private cancelled = false;
  private paused = false;

  constructor(opts: {
    readonly transferId: string;
    readonly attemptId: number;
    readonly recipientSlot: number;
    readonly payload: Uint8Array;
    readonly payloadSha256: string;
    readonly sink: TransferSink;
    readonly chunkBytes?: number;
    readonly highWaterBytes?: number;
  }) {
    this.transferId = opts.transferId;
    this.attemptId = opts.attemptId;
    this.recipientSlot = opts.recipientSlot;
    this.payload = opts.payload;
    this.payloadSha256 = opts.payloadSha256;
    this.sink = opts.sink;
    this.chunkBytes = Math.max(1024, Math.min(32_768, opts.chunkBytes ?? DEFAULT_TRANSFER_CHUNK_BYTES));
    this.highWaterBytes = Math.max(this.chunkBytes, opts.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES);
  }

  /** Pump chunks until either `highWaterBytes` is hit or payload completes. */
  pump(): SenderProgress {
    if (this.cancelled) return this.getProgress();
    this.paused = false;

    while (this.offset < this.payload.byteLength) {
      if (this.sink.getBufferedAmount() >= this.highWaterBytes) {
        this.paused = true;
        break;
      }
      const end = Math.min(this.payload.byteLength, this.offset + this.chunkBytes);
      const slice = this.payload.subarray(this.offset, end);
      this.sink.sendControl(
        {
          type: 'transfer-chunk',
          transferId: this.transferId,
          attemptId: this.attemptId,
          recipient: this.recipientSlot,
          offset: this.offset,
          sha256: this.payloadSha256,
          dataB64: bytesToBase64(slice),
        },
        this.recipientSlot,
      );
      this.offset = end;
    }

    return this.getProgress();
  }

  /** Rewind cursor on peer reconnect so transfer resumes cleanly from receiver's last contiguous byte. */
  rewindToOffset(nextOffset: number): void {
    if (this.cancelled) return;
    if (!Number.isInteger(nextOffset) || nextOffset < 0 || nextOffset > this.payload.byteLength) {
      throw new RangeError(`Invalid resume offset ${nextOffset}`);
    }
    this.offset = nextOffset;
    this.paused = false;
  }

  cancel(reason: TransferCancelReason): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.sink.sendControl(
      {
        type: 'transfer-cancel',
        transferId: this.transferId,
        attemptId: this.attemptId,
        reason,
      },
      this.recipientSlot,
    );
  }

  getProgress(): SenderProgress {
    return {
      transferId: this.transferId,
      bytesSent: this.offset,
      totalBytes: this.payload.byteLength,
      pausedForBackpressure: this.paused,
      cancelled: this.cancelled,
      complete: !this.cancelled && this.offset >= this.payload.byteLength,
    };
  }
}

export interface ReceiverResult {
  readonly status: 'in-progress' | 'complete' | 'cancelled' | 'hash-mismatch';
  readonly receivedBytes: number;
  readonly totalBytes: number;
  readonly payload: Uint8Array | null;
  readonly cancelReason: TransferCancelReason | null;
}

/**
 * Resumable transfer reassembler verifying final SHA-256 before delivering payload,
 * with a bounded wall-clock stall deadline so dropped transfers cancel and free memory.
 */
export class ResumableTransferReceiver {
  readonly transferId: string;
  readonly expectedSha256: string;
  readonly totalBytes: number;
  readonly stallDeadlineMs: number;

  private buffer: Uint8Array | null;
  private receivedBytes = 0;
  private cancelReason: TransferCancelReason | null = null;
  private completed = false;
  private lastProgressAtMs: number;

  constructor(opts: {
    readonly transferId: string;
    readonly totalBytes: number;
    readonly expectedSha256: string;
    readonly stallDeadlineMs?: number;
    readonly startedAtMs?: number;
    readonly initialBytes?: Uint8Array | undefined;
  }) {
    if (!Number.isInteger(opts.totalBytes) || opts.totalBytes < 1) {
      throw new RangeError(`Invalid totalBytes ${opts.totalBytes}`);
    }
    this.transferId = opts.transferId;
    this.totalBytes = opts.totalBytes;
    this.expectedSha256 = opts.expectedSha256;
    this.stallDeadlineMs = Math.max(1, opts.stallDeadlineMs ?? DEFAULT_TRANSFER_STALL_DEADLINE_MS);
    this.lastProgressAtMs = opts.startedAtMs ?? Date.now();
    this.buffer = new Uint8Array(opts.totalBytes);
    if (opts.initialBytes && opts.initialBytes.byteLength > 0 && opts.initialBytes.byteLength < opts.totalBytes) {
      this.buffer.set(opts.initialBytes, 0);
      this.receivedBytes = opts.initialBytes.byteLength;
    }
  }

  getNextExpectedOffset(): number {
    return this.receivedBytes;
  }

  exportPartialBytes(): Uint8Array | null {
    if (!this.buffer || this.completed || this.receivedBytes <= 0 || this.receivedBytes >= this.totalBytes) {
      return null;
    }
    return this.buffer.subarray(0, this.receivedBytes).slice();
  }

  isDeadlineExceeded(nowMs: number): boolean {
    return this.cancelReason === null && !this.completed && nowMs - this.lastProgressAtMs > this.stallDeadlineMs;
  }

  /** Enforce wall-clock stall deadline; cancels transfer and releases buffer when exceeded. */
  checkDeadline(nowMs: number): ReceiverResult {
    if (this.cancelReason !== null) {
      return {
        status: 'cancelled',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: this.cancelReason,
      };
    }
    if (this.completed) {
      return {
        status: 'complete',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: null,
      };
    }
    if (nowMs - this.lastProgressAtMs > this.stallDeadlineMs) {
      this.cancelReason = 'error';
      this.buffer = null;
      return {
        status: 'cancelled',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: 'error',
      };
    }
    return {
      status: 'in-progress',
      receivedBytes: this.receivedBytes,
      totalBytes: this.totalBytes,
      payload: null,
      cancelReason: null,
    };
  }

  async ingest(message: ControlMessage, nowMs?: number): Promise<ReceiverResult> {
    if (this.cancelReason !== null) {
      return {
        status: 'cancelled',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: this.cancelReason,
      };
    }

    if (nowMs !== undefined) {
      const deadlineCheck = this.checkDeadline(nowMs);
      if (deadlineCheck.status === 'cancelled') {
        return deadlineCheck;
      }
    }

    if (message.type === 'transfer-cancel' && message.transferId === this.transferId) {
      this.cancelReason = message.reason;
      this.buffer = null;
      return {
        status: 'cancelled',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: message.reason,
      };
    }

    if (message.type !== 'transfer-chunk' || message.transferId !== this.transferId || this.buffer === null) {
      return {
        status: 'in-progress',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: null,
      };
    }

    // Ignore duplicate retransmitted prefix chunks safely; require contiguous offset.
    if (message.offset !== this.receivedBytes) {
      return {
        status: 'in-progress',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: null,
      };
    }

    const chunk = base64ToBytes(message.dataB64);
    if (this.receivedBytes + chunk.byteLength > this.totalBytes) {
      this.cancelReason = 'error';
      this.buffer = null;
      return {
        status: 'cancelled',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: 'error',
      };
    }

    this.buffer.set(chunk, this.receivedBytes);
    this.receivedBytes += chunk.byteLength;
    this.lastProgressAtMs = nowMs ?? Date.now();

    if (this.receivedBytes < this.totalBytes) {
      return {
        status: 'in-progress',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: null,
      };
    }

    const assembled = this.buffer;
    this.buffer = null;
    const actualSha = await computeSha256Hex(assembled);
    if (actualSha !== this.expectedSha256) {
      return {
        status: 'hash-mismatch',
        receivedBytes: this.receivedBytes,
        totalBytes: this.totalBytes,
        payload: null,
        cancelReason: null,
      };
    }

    this.completed = true;
    return {
      status: 'complete',
      receivedBytes: this.receivedBytes,
      totalBytes: this.totalBytes,
      payload: assembled.slice(),
      cancelReason: null,
    };
  }
}
