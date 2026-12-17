import { decodeControlEnvelope, encodeControlEnvelope } from '../../shared/protocol/control-codec.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { peekInputSlot } from '../../shared/protocol/wire-codec.ts';
import type { DataChannelPayload } from './browser-rtc-wrappers.ts';

/** Verifies an inbound input packet's claimed slot matches the authenticated transport slot when present. */
export function isValidInputOrigin(body: Uint8Array, expectedSlot: number | null | undefined): boolean {
  if (expectedSlot === null || expectedSlot === undefined) return true;
  const claimed = peekInputSlot(body);
  return claimed === null || claimed === expectedSlot;
}

export function encodeControlBytes(fromSlot: number, message: ControlMessage): Uint8Array<ArrayBuffer> {
  return encodeControlEnvelope(fromSlot, message);
}

export function decodeControlPayload(
  data: DataChannelPayload,
): { fromSlot: number; message: ControlMessage; length: number } | null {
  const decoded = decodeControlEnvelope(data);
  if (!decoded) return null;
  const length = typeof data === 'string' ? data.length : data.byteLength;
  return { fromSlot: decoded.fromSlot, message: decoded.message, length };
}
