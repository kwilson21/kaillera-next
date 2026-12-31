import { decodeControlEnvelope, encodeControlEnvelope } from '../../shared/protocol/control-codec.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { peekInputSlot } from '../../shared/protocol/wire-codec.ts';
import type { DataChannelPayload } from './browser-rtc-wrappers.ts';

export const CONTROL_CHUNK_BYTES = 32_768;
const CHUNK_HDR = 8;
const [MAGIC_0, MAGIC_1, MAGIC_2, MAX_PENDING, MAX_CHUNKS] = [0x00, 0x4b, 0x4e, 32, 64];

export interface PendingControlChunkEntry {
  readonly total: number;
  readonly parts: Map<number, Uint8Array>;
}

/** Splits encoded control frames above 32 KiB so SCTP/SFU packet caps (e.g. 64 KiB) never drop or stall them. */
export function encodeControlFrames(raw: Uint8Array, slot: number, msgId: number): readonly Uint8Array<ArrayBuffer>[] {
  if (raw.byteLength <= CONTROL_CHUNK_BYTES) {
    const f = new Uint8Array(new ArrayBuffer(raw.byteLength));
    return (f.set(raw), [f]);
  }
  const total = Math.ceil(raw.byteLength / CONTROL_CHUNK_BYTES);
  if (total > MAX_CHUNKS) return [];
  return Array.from({ length: total }, (_, i) => {
    const start = i * CONTROL_CHUNK_BYTES;
    const chunk = raw.subarray(start, start + CONTROL_CHUNK_BYTES);
    const f = new Uint8Array(new ArrayBuffer(CHUNK_HDR + chunk.byteLength));
    f.set([MAGIC_0, MAGIC_1, MAGIC_2, slot & 0x03, (msgId >> 8) & 0xff, msgId & 0xff, i & 0xff, total & 0xff]);
    return (f.set(chunk, CHUNK_HDR), f);
  });
}

/** Reassembles framed >32 KiB control chunks; returns unchunked payloads untouched and null while incomplete. */
export function reassembleControlChunk(
  p: Map<string, PendingControlChunkEntry>,
  buf: Uint8Array,
  verifiedSlot?: number | null,
): Uint8Array | null {
  if (buf.byteLength < CHUNK_HDR || buf[0] !== MAGIC_0 || buf[1] !== MAGIC_1 || buf[2] !== MAGIC_2) return buf;
  const [claimedSlot, msgId, idx, total] = [
    (buf[3] ?? 0) & 0x03,
    ((buf[4] ?? 0) << 8) | (buf[5] ?? 0),
    buf[6] ?? 0,
    buf[7] ?? 0,
  ];
  const slot = verifiedSlot ?? claimedSlot;
  if (total === 0 || total > MAX_CHUNKS || idx >= total) return null;
  const key = `${slot}:${msgId}`;
  let entry = p.get(key);
  if (!entry) {
    if (p.size >= MAX_PENDING) p.delete(p.keys().next().value ?? '');
    p.set(key, (entry = { total, parts: new Map() }));
  }
  if (entry.total !== total) return null;
  entry.parts.set(idx, buf.slice(CHUNK_HDR));
  if (entry.parts.size < total) return null;
  p.delete(key);
  const parts = Array.from({ length: total }, (_, i) => entry.parts.get(i));
  if (parts.some((x) => !x)) return null;
  const merged = new Uint8Array(parts.reduce((acc, x) => acc + (x?.byteLength ?? 0), 0));
  for (let off = 0, i = 0; i < total; i += 1) {
    const part = parts[i];
    if (!part) continue;
    merged.set(part, off);
    off += part.byteLength;
  }
  return merged;
}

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

export function sendChunkedControl(
  send: (frame: Uint8Array<ArrayBuffer>) => void,
  slot: number,
  message: ControlMessage,
  msgId: number,
) {
  const frames = encodeControlFrames(encodeControlBytes(slot, message), slot, msgId & 0xffff);
  let bytesSent = 0;
  for (const frame of frames) {
    send(frame);
    bytesSent += frame.byteLength;
  }
  return { nextMsgId: frames.length > 1 ? (msgId + 1) & 0xffff : msgId, bytesSent };
}

export function decodeChunkedControlPayload(
  pending: Map<string, PendingControlChunkEntry>,
  data: DataChannelPayload,
  verifiedSlot?: number | null,
): { fromSlot: number; message: ControlMessage; length: number } | null {
  if (typeof data === 'string') return decodeControlPayload(data);
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const assembled = reassembleControlChunk(pending, bytes, verifiedSlot);
  if (!assembled) return null;
  const decoded = decodeControlEnvelope(assembled);
  if (!decoded) return null;
  return { fromSlot: decoded.fromSlot, message: decoded.message, length: bytes.byteLength };
}
