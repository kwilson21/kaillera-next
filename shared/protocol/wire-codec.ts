import { INPUT_PACKET_MAGIC, MAX_PLAYERS, REDUNDANCY_K, STICK_MAX, STICK_MIN, WIRE_VERSION } from '../constants.ts';

/**
 * Single N64 controller input frame (exact stick matching, zero tolerance).
 * buttons: 16-bit bitmask; lx/ly/cx/cy: signed 8-bit axes [-128, 127].
 */
export interface N64Input {
  readonly buttons: number;
  readonly lx: number;
  readonly ly: number;
  readonly cx: number;
  readonly cy: number;
}

export const NEUTRAL_INPUT: N64Input = {
  buttons: 0,
  lx: 0,
  ly: 0,
  cx: 0,
  cy: 0,
};

export interface InputPacket {
  readonly version: number;
  readonly attemptId: number;
  readonly slot: number;
  /** Newest input frame included in `frames` (descending order: startFrame, startFrame-1, ...). */
  readonly startFrame: number;
  /** Highest contiguous frame received by sender across remote peers (explicit ack, D7). */
  readonly ackFrame: number;
  /** Ordered newest-first: frames[0] belongs to startFrame, frames[i] belongs to startFrame - i. */
  readonly frames: readonly N64Input[];
}

export type DecodeFailureCode =
  | 'truncated_header'
  | 'bad_magic'
  | 'unsupported_version'
  | 'invalid_slot'
  | 'invalid_count'
  | 'truncated_body'
  | 'trailing_bytes'
  | 'rle_overflow';

export type DecodeResult =
  | { readonly ok: true; readonly packet: InputPacket }
  | { readonly ok: false; readonly code: DecodeFailureCode };

// Header layout (16 bytes, big-endian):
//   0..1  uint16 magic (0x4B4E = 'KN')
//   2     uint8  version (WIRE_VERSION = 2)
//   3     uint8  flags: bits 0..1 = slot (0..3), bits 2..5 = frameCount (1..REDUNDANCY_K), bits 6..7 = 0
//   4..7  uint32 attemptId
//   8..11 uint32 startFrame
//  12..15 int32  ackFrame (-1 when none received yet)
//
// Body: RLE runs covering exactly `frameCount` N64Input frames.
// Each run is 7 bytes:
//   0     uint8  runLen (1..REDUNDANCY_K)
//   1..2  uint16 buttons
//   3     int8   lx
//   4     int8   ly
//   5     int8   cx
//   6     int8   cy
const HEADER_BYTES = 16;
const RUN_BYTES = 7;

export function inputsEqual(a: N64Input, b: N64Input): boolean {
  return a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;
}

export function clampAxis(value: number): number {
  const truncated = Math.trunc(value);
  if (truncated < STICK_MIN) return STICK_MIN;
  if (truncated > STICK_MAX) return STICK_MAX;
  return truncated;
}

export function encodeInputPacket(packet: InputPacket): Uint8Array {
  if (!Number.isInteger(packet.slot) || packet.slot < 0 || packet.slot >= MAX_PLAYERS) {
    throw new RangeError(`Invalid slot ${packet.slot}`);
  }
  const count = packet.frames.length;
  if (count < 1 || count > REDUNDANCY_K) {
    throw new RangeError(`Input packet frame count ${count} outside [1, ${REDUNDANCY_K}]`);
  }
  if (!Number.isInteger(packet.attemptId) || packet.attemptId < 0 || packet.attemptId > 0xffffffff) {
    throw new RangeError(`Invalid attemptId ${packet.attemptId}`);
  }
  if (!Number.isInteger(packet.startFrame) || packet.startFrame < 0 || packet.startFrame > 0xffffffff) {
    throw new RangeError(`Invalid startFrame ${packet.startFrame}`);
  }

  const runs: Array<{ len: number; input: N64Input }> = [];
  for (const frame of packet.frames) {
    const normalized: N64Input = {
      buttons: frame.buttons & 0xffff,
      lx: clampAxis(frame.lx),
      ly: clampAxis(frame.ly),
      cx: clampAxis(frame.cx),
      cy: clampAxis(frame.cy),
    };
    const prev = runs[runs.length - 1];
    if (prev && inputsEqual(prev.input, normalized) && prev.len < REDUNDANCY_K) {
      prev.len += 1;
    } else {
      runs.push({ len: 1, input: normalized });
    }
  }

  const out = new Uint8Array(HEADER_BYTES + runs.length * RUN_BYTES);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint16(0, INPUT_PACKET_MAGIC, false);
  view.setUint8(2, WIRE_VERSION);
  view.setUint8(3, (packet.slot & 0x03) | ((count & 0x0f) << 2));
  view.setUint32(4, packet.attemptId >>> 0, false);
  view.setUint32(8, packet.startFrame >>> 0, false);
  view.setInt32(12, Math.trunc(packet.ackFrame), false);

  let offset = HEADER_BYTES;
  for (const run of runs) {
    view.setUint8(offset, run.len);
    view.setUint16(offset + 1, run.input.buttons, false);
    view.setInt8(offset + 3, run.input.lx);
    view.setInt8(offset + 4, run.input.ly);
    view.setInt8(offset + 5, run.input.cx);
    view.setInt8(offset + 6, run.input.cy);
    offset += RUN_BYTES;
  }

  return out;
}

export function decodeInputPacket(bytes: Uint8Array): DecodeResult {
  if (bytes.byteLength < HEADER_BYTES) {
    return { ok: false, code: 'truncated_header' };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint16(0, false);
  if (magic !== INPUT_PACKET_MAGIC) {
    return { ok: false, code: 'bad_magic' };
  }
  const version = view.getUint8(2);
  if (version !== WIRE_VERSION) {
    return { ok: false, code: 'unsupported_version' };
  }
  const flags = view.getUint8(3);
  if ((flags & 0xc0) !== 0) {
    return { ok: false, code: 'invalid_slot' };
  }
  const slot = flags & 0x03;
  if (slot >= MAX_PLAYERS) {
    return { ok: false, code: 'invalid_slot' };
  }
  const count = (flags >> 2) & 0x0f;
  if (count < 1 || count > REDUNDANCY_K) {
    return { ok: false, code: 'invalid_count' };
  }

  const bodyLen = bytes.byteLength - HEADER_BYTES;
  if (bodyLen < RUN_BYTES || bodyLen % RUN_BYTES !== 0) {
    return { ok: false, code: 'truncated_body' };
  }

  const attemptId = view.getUint32(4, false);
  const startFrame = view.getUint32(8, false);
  const ackFrame = view.getInt32(12, false);

  const frames: N64Input[] = [];
  let offset = HEADER_BYTES;
  while (offset < bytes.byteLength) {
    const runLen = view.getUint8(offset);
    if (runLen < 1 || frames.length + runLen > count) {
      return { ok: false, code: 'rle_overflow' };
    }
    const input: N64Input = {
      buttons: view.getUint16(offset + 1, false),
      lx: view.getInt8(offset + 3),
      ly: view.getInt8(offset + 4),
      cx: view.getInt8(offset + 5),
      cy: view.getInt8(offset + 6),
    };
    for (let i = 0; i < runLen; i += 1) {
      frames.push(input);
    }
    offset += RUN_BYTES;
  }

  if (frames.length !== count) {
    return { ok: false, code: 'truncated_body' };
  }

  return {
    ok: true,
    packet: { version, attemptId, slot, startFrame, ackFrame, frames },
  };
}
