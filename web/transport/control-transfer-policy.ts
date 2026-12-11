import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { TransferCancelReason } from './resumable-transfer.ts';

/** Per-`pumpOne` burst for transports that expose no real control `bufferedAmount` (4 x 16 KiB chunks). */
export const DEFAULT_UNMONITORED_BURST_BYTES = 64 * 1024;

/** Structural control-channel backpressure port (`RoomTransportCoordinator` satisfies it). */
export interface ControlBufferPort {
  getControlBufferedAmount(): number;
  onControlBufferLow(handler: () => void): () => void;
  /** `false` when the active SFU adapter reports no real buffering; absent means monitored. */
  hasControlBufferMonitor?(): boolean;
}

export type TransferEvent =
  | {
      readonly type: 'progress';
      readonly role: 'receiver';
      readonly transferId: string;
      readonly fromSlot: number;
      readonly receivedBytes: number;
      readonly totalBytes: number;
    }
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

/** A `startSend` suspended on the async payload hash; room changes during the await cancel it. */
export interface PendingSend {
  readonly recipientSlot: number;
  readonly attemptId: number;
  readonly romSha256: string | null;
  cancelledReason: TransferCancelReason | null;
  remoteCancel: boolean;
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
