import {
  INPUT_PACKET_MAGIC,
  INPUT_WIRE_VERSION,
  MAX_PLAYERS,
  REDUNDANCY_K,
  STICK_MAX,
  STICK_MIN,
  WIRE_VERSION,
} from '../constants.ts';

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

export const NEUTRAL_INPUT: N64Input = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };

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

export interface EncodeInputPacketOptions {
  readonly ext?: boolean | undefined;
}

export interface DecodeInputFilter {
  readonly expectedAttemptId?: number | undefined;
  readonly expectedResyncGen?: number | undefined;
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

interface SlotAttemptAnchor {
  attemptId: number;
  lastStartFrame: number;
}

interface ResolvedAnchor {
  readonly attemptId: number;
  readonly startFrame: number;
  readonly ackFrame: number | null;
}

/** Per-receiver context for monotonic u8/u16 `startFrame` rollover and 32-bit `attemptId` anchoring. */
export interface InputDecodeContext {
  readonly anchors: ReadonlyArray<Map<number, SlotAttemptAnchor>>;
}

export function createInputDecodeContext(): InputDecodeContext {
  return { anchors: Array.from({ length: MAX_PLAYERS }, () => new Map<number, SlotAttemptAnchor>()) };
}

// Wire v3 layouts (big-endian):
// Form 1 — compact1f / compact2f (3B neutral 1f; 4B+ for non-neutral 1f or 2f):
//   [ver=3(3b)|slot(2b)|resyncGen(2b)|1] [attemptTag4(4b)|ackDelta4(4b)] [startFrameLow8]
//   [if len >= 4: b3 = sameAsPrev(0x80) | hasFrame1(0x40) | mask0(bits 0..5)] + f0 fields
//   [if hasFrame1 && !sameAsPrev: xorMask(bits 0..5) + changed f1 fields]
// Form 2 (5B + optional 12B ext + compact frame0/delta payload):
//   [ver=3(3b)|slot(2b)|resyncGen(2b)|0] [hasExt(1b)|attemptTag4(4b)|countMinus1(3b)]
//   [startFrameLow16(u16)] [ackDelta8(u8, 255=>ack=-1)] [+attemptId(u32)+startFrame(u32)+ackFrame(i32) if hasExt]
//   Frame 0: fieldMask(bits 0..5: blo,bhi,lx,ly,cx,cy) + non-zero bytes
//   Frames 1..N-1: [0x80|runLen(1..7)] OR [xorMask(bits 0..5)] + changed bytes
const SHORT_NEUTRAL_BYTES = 3;
const FORM2_BASE_BYTES = 5;
const FORM2_EXT_BYTES = 12;
const ENCODE_SCRATCH = new Uint8Array(FORM2_BASE_BYTES + FORM2_EXT_BYTES + 7 + (REDUNDANCY_K - 1) * 7);

const [F_BLO, F_BHI, F_LX, F_LY, F_CX, F_CY, RLE_FLAG] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x80];

export function inputsEqual(a: N64Input, b: N64Input): boolean {
  return a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;
}

export function clampAxis(value: number): number {
  const t = Math.trunc(value);
  return t < STICK_MIN ? STICK_MIN : t > STICK_MAX ? STICK_MAX : t;
}

/** Peeks the claimed sender slot (0..3) without full decode, or `null` for non-protocol bytes. */
export function peekInputSlot(bytes: Uint8Array): number | null {
  const len = bytes.byteLength;
  if (len < SHORT_NEUTRAL_BYTES) return null;
  const b0 = bytes[0]!;
  const ver = (b0 >>> 5) & 0x07;
  if (ver === INPUT_WIRE_VERSION) {
    if ((b0 & 0x01) === 0 && len < FORM2_BASE_BYTES) return null;
    const slot = (b0 >>> 3) & 0x03;
    return slot < MAX_PLAYERS ? slot : null;
  }
  if (len >= 16 && b0 === 0x4b && bytes[1] === 0x4e && bytes[2] === WIRE_VERSION) {
    const slot = bytes[3]! & 0x03;
    return slot < MAX_PLAYERS ? slot : null;
  }
  return null;
}

const READ_STATE = new Int32Array(6);

function computeXorMask(a: N64Input, pb: number, plx: number, ply: number, pcx: number, pcy: number): number {
  return (
    ((a.buttons & 0xff) !== (pb & 0xff) ? F_BLO : 0) |
    (((a.buttons >>> 8) & 0xff) !== ((pb >>> 8) & 0xff) ? F_BHI : 0) |
    (clampAxis(a.lx) !== plx ? F_LX : 0) |
    (clampAxis(a.ly) !== ply ? F_LY : 0) |
    (clampAxis(a.cx) !== pcx ? F_CX : 0) |
    (clampAxis(a.cy) !== pcy ? F_CY : 0)
  );
}

function readMaskedFields(bytes: Uint8Array, off: number, mask: number, base: N64Input): void {
  let [b, lx, ly, cx, cy] = [base.buttons, base.lx, base.ly, base.cx, base.cy];
  if ((mask & F_BLO) !== 0) b = (b & 0xff00) | bytes[off++]!;
  if ((mask & F_BHI) !== 0) b = (b & 0x00ff) | (bytes[off++]! << 8);
  if ((mask & F_LX) !== 0) lx = (bytes[off++]! << 24) >> 24;
  if ((mask & F_LY) !== 0) ly = (bytes[off++]! << 24) >> 24;
  if ((mask & F_CX) !== 0) cx = (bytes[off++]! << 24) >> 24;
  if ((mask & F_CY) !== 0) cy = (bytes[off++]! << 24) >> 24;
  [READ_STATE[0], READ_STATE[1], READ_STATE[2], READ_STATE[3], READ_STATE[4], READ_STATE[5]] = [off, b, lx, ly, cx, cy];
}

function writeU32(buf: Uint8Array, off: number, v: number): number {
  const u = v >>> 0;
  [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]] = [
    (u >>> 24) & 0xff,
    (u >>> 16) & 0xff,
    (u >>> 8) & 0xff,
    u & 0xff,
  ];
  return off + 4;
}

function writeFieldBytes(buf: Uint8Array, off: number, mask: number, f: N64Input): number {
  const b = f.buttons & 0xffff;
  if ((mask & F_BLO) !== 0) buf[off++] = b & 0xff;
  if ((mask & F_BHI) !== 0) buf[off++] = (b >>> 8) & 0xff;
  if ((mask & F_LX) !== 0) buf[off++] = clampAxis(f.lx) & 0xff;
  if ((mask & F_LY) !== 0) buf[off++] = clampAxis(f.ly) & 0xff;
  if ((mask & F_CX) !== 0) buf[off++] = clampAxis(f.cx) & 0xff;
  if ((mask & F_CY) !== 0) buf[off++] = clampAxis(f.cy) & 0xff;
  return off;
}

export function encodeInputPacket(packet: InputPacket, opts?: EncodeInputPacketOptions): Uint8Array<ArrayBuffer> {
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

  const slot = packet.slot & 0x03;
  const resyncGen = (packet.resyncGen ?? 0) & 0x03;
  const attemptId = packet.attemptId >>> 0;
  const attemptTag4 = attemptId & 0x0f;
  const startFrame = packet.startFrame >>> 0;
  const ackFrame = Math.trunc(packet.ackFrame) | 0;
  const ackDelta = startFrame - ackFrame;
  const periodic = startFrame < REDUNDANCY_K || (startFrame & 0xff) === 0 || (startFrame & 0xffff) < REDUNDANCY_K;

  const f0 = packet.frames[0]!;
  let pb = f0.buttons & 0xffff;
  let plx = clampAxis(f0.lx);
  let ply = clampAxis(f0.ly);
  let pcx = clampAxis(f0.cx);
  let pcy = clampAxis(f0.cy);
  const f0Mask = computeXorMask(f0, 0, 0, 0, 0, 0);

  const buf = ENCODE_SCRATCH;
  const hdr0 = ((INPUT_WIRE_VERSION & 0x07) << 5) | (slot << 3) | (resyncGen << 1);

  if ((count === 1 || count === 2) && !opts?.ext && !periodic && ackFrame >= 0 && ackDelta >= 0 && ackDelta <= 15) {
    buf[0] = hdr0 | 0x01;
    buf[1] = (attemptTag4 << 4) | (ackDelta & 0x0f);
    buf[2] = startFrame & 0xff;
    if (count === 1) {
      if (f0Mask === 0) return buf.slice(0, SHORT_NEUTRAL_BYTES);
      buf[3] = f0Mask;
      return buf.slice(0, writeFieldBytes(buf, 4, f0Mask, f0));
    }
    const f1 = packet.frames[1]!;
    const xorMask = computeXorMask(f1, pb, plx, ply, pcx, pcy);
    if (xorMask === 0) {
      buf[3] = 0xc0 | f0Mask;
      return buf.slice(0, writeFieldBytes(buf, 4, f0Mask, f0));
    }
    buf[3] = 0x40 | f0Mask;
    const off1 = writeFieldBytes(buf, 4, f0Mask, f0);
    buf[off1] = xorMask;
    return buf.slice(0, writeFieldBytes(buf, off1 + 1, xorMask, f1));
  }

  const ackOutOfRange = ackFrame !== -1 && (ackFrame < 0 || ackDelta < 0 || ackDelta > 254);
  const hasExt = opts?.ext === true || periodic || ackOutOfRange;

  buf[0] = hdr0;
  buf[1] = ((hasExt ? 1 : 0) << 7) | (attemptTag4 << 3) | ((count - 1) & 0x07);
  buf[2] = (startFrame >>> 8) & 0xff;
  buf[3] = startFrame & 0xff;
  buf[4] = ackFrame === -1 ? 255 : ackOutOfRange ? 254 : ackDelta & 0xff;

  let off = FORM2_BASE_BYTES;
  if (hasExt) off = writeU32(buf, writeU32(buf, writeU32(buf, off, attemptId), startFrame), ackFrame);

  buf[off++] = f0Mask;
  off = writeFieldBytes(buf, off, f0Mask, f0);

  for (let i = 1; i < count;) {
    const f = packet.frames[i]!;
    const xorMask = computeXorMask(f, pb, plx, ply, pcx, pcy);
    if (xorMask === 0) {
      let runLen = 1;
      while (i + runLen < count && computeXorMask(packet.frames[i + runLen]!, pb, plx, ply, pcx, pcy) === 0) {
        runLen += 1;
      }
      buf[off++] = RLE_FLAG | runLen;
      i += runLen;
      continue;
    }
    buf[off++] = xorMask;
    off = writeFieldBytes(buf, off, xorMask, f);
    [pb, plx, ply, pcx, pcy] = [f.buttons & 0xffff, clampAxis(f.lx), clampAxis(f.ly), clampAxis(f.cx), clampAxis(f.cy)];
    i += 1;
  }

  return buf.slice(0, off);
}

function reconstructRollover(anchor: number, lowBits: number, bits: 8 | 16): number {
  const period = bits === 8 ? 0x100 : 0x10000;
  const half = period >>> 1;
  let delta = lowBits - (anchor & (period - 1));
  if (delta < -half) delta += period;
  else if (delta > half) delta -= period;
  const candidate = anchor + delta;
  return candidate >= 0 ? candidate : lowBits;
}

function resolveAnchor(
  ctx: InputDecodeContext | undefined,
  slot: number,
  attemptTag4: number,
  lowBits: number,
  bits: 8 | 16,
  ext: ResolvedAnchor | null,
): ResolvedAnchor {
  if (ext !== null) return ext;
  const anchored = ctx?.anchors[slot]?.get(attemptTag4);
  if (!anchored) return { attemptId: attemptTag4, startFrame: lowBits, ackFrame: null };
  return {
    attemptId: anchored.attemptId,
    startFrame: reconstructRollover(anchored.lastStartFrame, lowBits, bits),
    ackFrame: null,
  };
}

function commitAnchor(
  ctx: InputDecodeContext | undefined,
  slot: number,
  attemptTag4: number,
  attemptId: number,
  startFrame: number,
): void {
  const slotMap = ctx?.anchors[slot];
  if (!slotMap) return;
  const prev = slotMap.get(attemptTag4);
  if (prev && prev.attemptId === attemptId) {
    if (startFrame > prev.lastStartFrame) prev.lastStartFrame = startFrame;
  } else {
    slotMap.set(attemptTag4, { attemptId, lastStartFrame: startFrame });
  }
}

function popCount6(mask: number): number {
  let c = 0;
  for (let bit = 0; bit < 6; bit += 1) if ((mask & (1 << bit)) !== 0) c += 1;
  return c;
}

function buildInput(buttons: number, lx: number, ly: number, cx: number, cy: number): N64Input {
  return buttons === 0 && lx === 0 && ly === 0 && cx === 0 && cy === 0 ? NEUTRAL_INPUT : { buttons, lx, ly, cx, cy };
}

function makePacket(
  attemptId: number,
  slot: number,
  startFrame: number,
  ackFrame: number,
  frames: readonly N64Input[],
  resyncGen: number,
): InputPacket {
  return resyncGen !== 0
    ? { version: INPUT_WIRE_VERSION, attemptId, slot, startFrame, ackFrame, frames, resyncGen }
    : { version: INPUT_WIRE_VERSION, attemptId, slot, startFrame, ackFrame, frames };
}

function stateToInput(): N64Input {
  return buildInput(READ_STATE[1]!, READ_STATE[2]!, READ_STATE[3]!, READ_STATE[4]!, READ_STATE[5]!);
}

function finalizePacket(
  ctx: InputDecodeContext | undefined,
  filter: DecodeInputFilter | undefined,
  slot: number,
  resyncGen: number,
  attemptTag4: number,
  lowBits: number,
  bits: 8 | 16,
  ext: ResolvedAnchor | null,
  ackDelta: number,
  ackIsMinusOne: boolean,
  frames: readonly N64Input[],
): DecodeResult {
  const resolved = resolveAnchor(ctx, slot, attemptTag4, lowBits, bits, ext);
  const filterMatch =
    (filter?.expectedAttemptId === undefined || resolved.attemptId === filter.expectedAttemptId) &&
    (filter?.expectedResyncGen === undefined || resyncGen === filter.expectedResyncGen);
  if (filterMatch) commitAnchor(ctx, slot, attemptTag4, resolved.attemptId, resolved.startFrame);
  const ackFrame =
    resolved.ackFrame !== null
      ? resolved.ackFrame
      : ackIsMinusOne
        ? -1
        : resolved.startFrame >= ackDelta
          ? resolved.startFrame - ackDelta
          : -1;
  return { ok: true, packet: makePacket(resolved.attemptId, slot, resolved.startFrame, ackFrame, frames, resyncGen) };
}

export function decodeInputPacket(
  bytes: Uint8Array,
  ctx?: InputDecodeContext,
  filter?: DecodeInputFilter,
): DecodeResult {
  const len = bytes.byteLength;
  if (len < SHORT_NEUTRAL_BYTES) return { ok: false, code: 'truncated_header' };

  const [b0, b1] = [bytes[0]!, bytes[1]!];
  if (b0 === ((INPUT_PACKET_MAGIC >>> 8) & 0xff) && b1 === (INPUT_PACKET_MAGIC & 0xff)) {
    return { ok: false, code: 'unsupported_version' };
  }
  const ver = (b0 >>> 5) & 0x07;
  if (ver === 0) return { ok: false, code: 'bad_magic' };
  if (ver !== INPUT_WIRE_VERSION) return { ok: false, code: 'unsupported_version' };

  const slot = (b0 >>> 3) & 0x03;
  const resyncGen = (b0 >>> 1) & 0x03;

  if ((b0 & 0x01) !== 0) {
    const frames: N64Input[] = [];
    if (len === SHORT_NEUTRAL_BYTES) {
      frames.push(NEUTRAL_INPUT);
    } else {
      const b3 = bytes[3]!;
      const [sameAsPrev, hasFrame1, mask0] = [(b3 & 0x80) !== 0, (b3 & 0x40) !== 0, b3 & 0x3f];
      if (!hasFrame1 && sameAsPrev) return { ok: false, code: 'rle_overflow' };
      if (!hasFrame1 && mask0 === 0) return { ok: false, code: 'trailing_bytes' };
      if (4 + popCount6(mask0) > len) return { ok: false, code: 'truncated_body' };
      readMaskedFields(bytes, 4, mask0, NEUTRAL_INPUT);
      const [p0, f0] = [READ_STATE[0]!, stateToInput()];
      frames.push(f0);
      if (hasFrame1) {
        if (sameAsPrev) {
          if (p0 < len) return { ok: false, code: 'trailing_bytes' };
          frames.push(f0);
        } else {
          if (p0 >= len) return { ok: false, code: 'truncated_body' };
          const xorMask = bytes[p0]!;
          if (xorMask === 0 || (xorMask & 0xc0) !== 0) return { ok: false, code: 'bad_magic' };
          if (p0 + 1 + popCount6(xorMask) > len) return { ok: false, code: 'truncated_body' };
          readMaskedFields(bytes, p0 + 1, xorMask, f0);
          if (READ_STATE[0]! < len) return { ok: false, code: 'trailing_bytes' };
          frames.push(stateToInput());
        }
      } else if (p0 < len) return { ok: false, code: 'trailing_bytes' };
    }
    return finalizePacket(
      ctx,
      filter,
      slot,
      resyncGen,
      (b1 >>> 4) & 0x0f,
      bytes[2]!,
      8,
      null,
      b1 & 0x0f,
      false,
      frames,
    );
  }

  if (len < FORM2_BASE_BYTES) return { ok: false, code: 'truncated_header' };
  const hasExt = (b1 & 0x80) !== 0;
  const attemptTag4 = (b1 >>> 3) & 0x0f;
  const count = (b1 & 0x07) + 1;
  const low16 = ((bytes[2]! << 8) | bytes[3]!) & 0xffff;
  const ackDelta8 = bytes[4]!;

  let off = FORM2_BASE_BYTES;
  let ext: ResolvedAnchor | null = null;
  if (hasExt) {
    if (len < FORM2_BASE_BYTES + FORM2_EXT_BYTES) return { ok: false, code: 'truncated_header' };
    ext = {
      attemptId: ((bytes[5]! << 24) | (bytes[6]! << 16) | (bytes[7]! << 8) | bytes[8]!) >>> 0,
      startFrame: ((bytes[9]! << 24) | (bytes[10]! << 16) | (bytes[11]! << 8) | bytes[12]!) >>> 0,
      ackFrame: (bytes[13]! << 24) | (bytes[14]! << 16) | (bytes[15]! << 8) | bytes[16]!,
    };
    off += FORM2_EXT_BYTES;
  }

  if (off >= len) return { ok: false, code: 'truncated_body' };
  const f0Mask = bytes[off++]!;
  if (off + popCount6(f0Mask) > len) return { ok: false, code: 'truncated_body' };

  readMaskedFields(bytes, off, f0Mask, NEUTRAL_INPUT);
  off = READ_STATE[0]!;
  let curFrame = stateToInput();
  const frames: N64Input[] = [curFrame];

  while (frames.length < count) {
    if (off >= len) return { ok: false, code: 'truncated_body' };
    const tag = bytes[off++]!;
    if ((tag & RLE_FLAG) !== 0) {
      const runLen = tag & 0x7f;
      if (runLen < 1 || frames.length + runLen > count) return { ok: false, code: 'rle_overflow' };
      for (let i = 0; i < runLen; i += 1) frames.push(curFrame);
      continue;
    }
    if (off + popCount6(tag) > len) return { ok: false, code: 'truncated_body' };
    readMaskedFields(bytes, off, tag, curFrame);
    off = READ_STATE[0]!;
    curFrame = stateToInput();
    frames.push(curFrame);
  }

  if (off < len) return { ok: false, code: 'trailing_bytes' };
  return finalizePacket(
    ctx,
    filter,
    slot,
    resyncGen,
    ext ? ext.attemptId & 0x0f : attemptTag4,
    low16,
    16,
    ext,
    ackDelta8,
    ackDelta8 === 255,
    frames,
  );
}
