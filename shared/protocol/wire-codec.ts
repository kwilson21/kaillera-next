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
  /** 2-bit generation counter (0..3) stamped across paused resync boundaries. */
  readonly resyncGen?: number | undefined;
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
//   3     uint8  flags: bits 0..1 = slot (0..3), bits 2..5 = frameCount (1..REDUNDANCY_K), bits 6..7 = resyncGen (0..3)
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
const ENCODE_SCRATCH = new Uint8Array(HEADER_BYTES + REDUNDANCY_K * RUN_BYTES);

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

  const buf = ENCODE_SCRATCH;
  buf[0] = (INPUT_PACKET_MAGIC >>> 8) & 0xff;
  buf[1] = INPUT_PACKET_MAGIC & 0xff;
  buf[2] = WIRE_VERSION;
  const resyncGen = (packet.resyncGen ?? 0) & 0x03;
  buf[3] = (packet.slot & 0x03) | ((count & 0x0f) << 2) | (resyncGen << 6);

  const attemptId = packet.attemptId >>> 0;
  buf[4] = (attemptId >>> 24) & 0xff;
  buf[5] = (attemptId >>> 16) & 0xff;
  buf[6] = (attemptId >>> 8) & 0xff;
  buf[7] = attemptId & 0xff;

  const startFrame = packet.startFrame >>> 0;
  buf[8] = (startFrame >>> 24) & 0xff;
  buf[9] = (startFrame >>> 16) & 0xff;
  buf[10] = (startFrame >>> 8) & 0xff;
  buf[11] = startFrame & 0xff;

  const ackFrame = Math.trunc(packet.ackFrame) | 0;
  buf[12] = (ackFrame >>> 24) & 0xff;
  buf[13] = (ackFrame >>> 16) & 0xff;
  buf[14] = (ackFrame >>> 8) & 0xff;
  buf[15] = ackFrame & 0xff;

  let offset = HEADER_BYTES;
  let hasPrev = false;
  let prevButtons = 0;
  let prevLx = 0;
  let prevLy = 0;
  let prevCx = 0;
  let prevCy = 0;
  let prevRunLen = 0;

  for (let i = 0; i < count; i += 1) {
    const frame = packet.frames[i]!;
    const buttons = frame.buttons & 0xffff;
    const lx = clampAxis(frame.lx);
    const ly = clampAxis(frame.ly);
    const cx = clampAxis(frame.cx);
    const cy = clampAxis(frame.cy);

    if (
      hasPrev &&
      buttons === prevButtons &&
      lx === prevLx &&
      ly === prevLy &&
      cx === prevCx &&
      cy === prevCy &&
      prevRunLen < REDUNDANCY_K
    ) {
      prevRunLen += 1;
      buf[offset - RUN_BYTES] = prevRunLen;
    } else {
      buf[offset] = 1;
      buf[offset + 1] = (buttons >>> 8) & 0xff;
      buf[offset + 2] = buttons & 0xff;
      buf[offset + 3] = lx & 0xff;
      buf[offset + 4] = ly & 0xff;
      buf[offset + 5] = cx & 0xff;
      buf[offset + 6] = cy & 0xff;
      offset += RUN_BYTES;
      hasPrev = true;
      prevButtons = buttons;
      prevLx = lx;
      prevLy = ly;
      prevCx = cx;
      prevCy = cy;
      prevRunLen = 1;
    }
  }

  return buf.slice(0, offset);
}

export function decodeInputPacket(bytes: Uint8Array): DecodeResult {
  const len = bytes.byteLength;
  if (len < HEADER_BYTES) {
    return { ok: false, code: 'truncated_header' };
  }
  const magic = ((bytes[0]! << 8) | bytes[1]!) >>> 0;
  if (magic !== INPUT_PACKET_MAGIC) {
    return { ok: false, code: 'bad_magic' };
  }
  const version = bytes[2]!;
  if (version !== WIRE_VERSION) {
    return { ok: false, code: 'unsupported_version' };
  }
  const flags = bytes[3]!;
  const resyncGen = (flags >>> 6) & 0x03;
  const slot = flags & 0x03;
  if (slot >= MAX_PLAYERS) {
    return { ok: false, code: 'invalid_slot' };
  }
  const count = (flags >> 2) & 0x0f;
  if (count < 1 || count > REDUNDANCY_K) {
    return { ok: false, code: 'invalid_count' };
  }

  const bodyLen = len - HEADER_BYTES;
  if (bodyLen < RUN_BYTES || bodyLen % RUN_BYTES !== 0) {
    return { ok: false, code: 'truncated_body' };
  }

  const attemptId = ((bytes[4]! << 24) | (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!) >>> 0;
  const startFrame = ((bytes[8]! << 24) | (bytes[9]! << 16) | (bytes[10]! << 8) | bytes[11]!) >>> 0;
  const ackFrame = (bytes[12]! << 24) | (bytes[13]! << 16) | (bytes[14]! << 8) | bytes[15]!;

  const frames: N64Input[] = [];
  let offset = HEADER_BYTES;
  while (offset < len) {
    const runLen = bytes[offset]!;
    if (runLen < 1 || frames.length + runLen > count) {
      return { ok: false, code: 'rle_overflow' };
    }
    const input: N64Input = {
      buttons: ((bytes[offset + 1]! << 8) | bytes[offset + 2]!) & 0xffff,
      lx: (bytes[offset + 3]! << 24) >> 24,
      ly: (bytes[offset + 4]! << 24) >> 24,
      cx: (bytes[offset + 5]! << 24) >> 24,
      cy: (bytes[offset + 6]! << 24) >> 24,
    };
    for (let i = 0; i < runLen; i += 1) {
      frames.push(input);
    }
    offset += RUN_BYTES;
  }

  if (frames.length !== count) {
    return { ok: false, code: 'truncated_body' };
  }

  const packet: InputPacket =
    resyncGen !== 0
      ? { version, attemptId, slot, startFrame, ackFrame, frames, resyncGen }
      : { version, attemptId, slot, startFrame, ackFrame, frames };
  return { ok: true, packet };
}
