import {
  INPUT_PACKET_MAGIC,
  INPUT_WIRE_VERSION,
  MAX_PLAYERS,
  REDUNDANCY_K,
  STICK_MAX,
  STICK_MIN,
  WIRE_VERSION,
} from '../constants.ts';
import { commitAnchor, reconstructRollover, type InputDecodeContext, type ResolvedAnchor } from './wire-anchors.ts';
export { createInputDecodeContext, type InputDecodeContext } from './wire-anchors.ts';

/** Single N64 controller input frame (exact stick matching, zero tolerance). */
export interface N64Input {
  readonly buttons: number;
  readonly lx: number;
  readonly ly: number;
  readonly cx: number;
  readonly cy: number;
}

export const NEUTRAL_INPUT: N64Input = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
const NEUTRAL_FRAMES: readonly N64Input[] = [NEUTRAL_INPUT];

export interface InputPacket {
  readonly version: number;
  readonly attemptId: number;
  readonly slot: number;
  readonly startFrame: number; // Newest frame in `frames` (descending order).
  readonly ackFrame: number; // Highest contiguous frame received across remote peers (-1 unknown).
  readonly frames: readonly N64Input[];
  readonly resyncGen?: number | undefined; // 2-bit generation counter (0..3).
  readonly nackMask?: number | undefined; // Optional 8-bit hole mask relative to ackFrame + 1.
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

// Wire v3 (big-endian): Form 1 = 3B neutral or 4B+ compact 1f/2f; Form 2 = 5B (+12B ext) + f0/nack + RLE/XOR deltas.
const SHORT_NEUTRAL_BYTES = 3;
const FORM2_BASE_BYTES = 5;
const FORM2_EXT_BYTES = 12;
const ENCODE_SCRATCH = new Uint8Array(FORM2_BASE_BYTES + FORM2_EXT_BYTES + 8 + (REDUNDANCY_K - 1) * 7);

const [F_BLO, F_BHI, F_LX, F_LY, F_CX, F_CY, F_HAS_NACK, RLE_FLAG] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];

export function inputsEqual(a: N64Input, b: N64Input): boolean {
  return a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;
}

const POPCOUNT6 = new Uint8Array(64);
for (let i = 0; i < 64; i += 1) {
  let c = 0;
  for (let bit = 0; bit < 6; bit += 1) if ((i & (1 << bit)) !== 0) c += 1;
  POPCOUNT6[i] = c;
}

export function clampAxis(value: number): number {
  if ((value | 0) === value) return value < STICK_MIN ? STICK_MIN : value > STICK_MAX ? STICK_MAX : value;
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

function computeRawMask(
  b: number,
  lx: number,
  ly: number,
  cx: number,
  cy: number,
  pb: number,
  plx: number,
  ply: number,
  pcx: number,
  pcy: number,
): number {
  return (
    ((b & 0xff) !== (pb & 0xff) ? F_BLO : 0) |
    (((b >>> 8) & 0xff) !== ((pb >>> 8) & 0xff) ? F_BHI : 0) |
    (lx !== plx ? F_LX : 0) |
    (ly !== ply ? F_LY : 0) |
    (cx !== pcx ? F_CX : 0) |
    (cy !== pcy ? F_CY : 0)
  );
}

function readMaskedFields(bytes: Uint8Array, off: number, mask: number, base: N64Input): void {
  let b = base.buttons;
  let lx = base.lx;
  let ly = base.ly;
  let cx = base.cx;
  let cy = base.cy;
  if ((mask & F_BLO) !== 0) b = (b & 0xff00) | bytes[off++]!;
  if ((mask & F_BHI) !== 0) b = (b & 0x00ff) | (bytes[off++]! << 8);
  if ((mask & F_LX) !== 0) lx = (bytes[off++]! << 24) >> 24;
  if ((mask & F_LY) !== 0) ly = (bytes[off++]! << 24) >> 24;
  if ((mask & F_CX) !== 0) cx = (bytes[off++]! << 24) >> 24;
  if ((mask & F_CY) !== 0) cy = (bytes[off++]! << 24) >> 24;
  READ_STATE[0] = off;
  READ_STATE[1] = b;
  READ_STATE[2] = lx;
  READ_STATE[3] = ly;
  READ_STATE[4] = cx;
  READ_STATE[5] = cy;
}

function writeU32(buf: Uint8Array, off: number, v: number): number {
  const u = v >>> 0;
  buf[off] = (u >>> 24) & 0xff;
  buf[off + 1] = (u >>> 16) & 0xff;
  buf[off + 2] = (u >>> 8) & 0xff;
  buf[off + 3] = u & 0xff;
  return off + 4;
}

function writeRawFields(
  buf: Uint8Array,
  off: number,
  mask: number,
  b: number,
  lx: number,
  ly: number,
  cx: number,
  cy: number,
): number {
  if ((mask & F_BLO) !== 0) buf[off++] = b & 0xff;
  if ((mask & F_BHI) !== 0) buf[off++] = (b >>> 8) & 0xff;
  if ((mask & F_LX) !== 0) buf[off++] = lx & 0xff;
  if ((mask & F_LY) !== 0) buf[off++] = ly & 0xff;
  if ((mask & F_CX) !== 0) buf[off++] = cx & 0xff;
  if ((mask & F_CY) !== 0) buf[off++] = cy & 0xff;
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
  const f0Mask = computeRawMask(pb, plx, ply, pcx, pcy, 0, 0, 0, 0, 0);

  const buf = ENCODE_SCRATCH;
  const hdr0 = ((INPUT_WIRE_VERSION & 0x07) << 5) | (slot << 3) | (resyncGen << 1);
  const nackMask = (packet.nackMask ?? 0) & 0xff;

  if (
    (count === 1 || count === 2) &&
    !opts?.ext &&
    !periodic &&
    nackMask === 0 &&
    ackFrame >= 0 &&
    ackDelta >= 0 &&
    ackDelta <= 15
  ) {
    buf[0] = hdr0 | 0x01;
    buf[1] = (attemptTag4 << 4) | (ackDelta & 0x0f);
    buf[2] = startFrame & 0xff;
    if (count === 1) {
      if (f0Mask === 0) return buf.slice(0, SHORT_NEUTRAL_BYTES);
      buf[3] = f0Mask;
      return buf.slice(0, writeRawFields(buf, 4, f0Mask, pb, plx, ply, pcx, pcy));
    }
    const f1 = packet.frames[1]!;
    const b1 = f1.buttons & 0xffff;
    const lx1 = clampAxis(f1.lx);
    const ly1 = clampAxis(f1.ly);
    const cx1 = clampAxis(f1.cx);
    const cy1 = clampAxis(f1.cy);
    const xorMask = computeRawMask(b1, lx1, ly1, cx1, cy1, pb, plx, ply, pcx, pcy);
    if (xorMask === 0) {
      buf[3] = 0xc0 | f0Mask;
      return buf.slice(0, writeRawFields(buf, 4, f0Mask, pb, plx, ply, pcx, pcy));
    }
    buf[3] = 0x40 | f0Mask;
    const off1 = writeRawFields(buf, 4, f0Mask, pb, plx, ply, pcx, pcy);
    buf[off1] = xorMask;
    return buf.slice(0, writeRawFields(buf, off1 + 1, xorMask, b1, lx1, ly1, cx1, cy1));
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

  buf[off++] = f0Mask | (nackMask !== 0 ? F_HAS_NACK : 0);
  if (nackMask !== 0) buf[off++] = nackMask;
  off = writeRawFields(buf, off, f0Mask, pb, plx, ply, pcx, pcy);

  for (let i = 1; i < count;) {
    const f = packet.frames[i]!;
    const fb = f.buttons & 0xffff,
      flx = clampAxis(f.lx),
      fly = clampAxis(f.ly),
      fcx = clampAxis(f.cx),
      fcy = clampAxis(f.cy);
    const xorMask = computeRawMask(fb, flx, fly, fcx, fcy, pb, plx, ply, pcx, pcy);
    if (xorMask === 0) {
      let runLen = 1;
      for (let j = i + 1; j < count; j += 1) {
        const nf = packet.frames[j]!;
        if (
          computeRawMask(
            nf.buttons & 0xffff,
            clampAxis(nf.lx),
            clampAxis(nf.ly),
            clampAxis(nf.cx),
            clampAxis(nf.cy),
            pb,
            plx,
            ply,
            pcx,
            pcy,
          ) !== 0
        )
          break;
        runLen += 1;
      }
      buf[off++] = RLE_FLAG | runLen;
      i += runLen;
      continue;
    }
    buf[off++] = xorMask;
    off = writeRawFields(buf, off, xorMask, fb, flx, fly, fcx, fcy);
    pb = fb;
    plx = flx;
    ply = fly;
    pcx = fcx;
    pcy = fcy;
    i += 1;
  }

  return buf.slice(0, off);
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
  nackMask: number,
): InputPacket {
  const base: InputPacket = { version: INPUT_WIRE_VERSION, attemptId, slot, startFrame, ackFrame, frames };
  if (resyncGen !== 0 && nackMask !== 0) return { ...base, resyncGen, nackMask };
  if (resyncGen !== 0) return { ...base, resyncGen };
  return nackMask !== 0 ? { ...base, nackMask } : base;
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
  nackMask = 0,
): DecodeResult {
  let attemptId: number, startFrame: number, ackOut: number;
  if (ext !== null) {
    attemptId = ext.attemptId;
    startFrame = ext.startFrame;
    ackOut =
      ext.ackFrame !== null ? ext.ackFrame : ackIsMinusOne ? -1 : startFrame >= ackDelta ? startFrame - ackDelta : -1;
  } else {
    const anchored = ctx?.anchors[slot]?.get(attemptTag4);
    attemptId = anchored ? anchored.attemptId : attemptTag4;
    startFrame = anchored ? reconstructRollover(anchored.lastStartFrame, lowBits, bits) : lowBits;
    ackOut = ackIsMinusOne ? -1 : startFrame >= ackDelta ? startFrame - ackDelta : -1;
  }
  const filterMatch =
    (filter?.expectedAttemptId === undefined || attemptId === filter.expectedAttemptId) &&
    (filter?.expectedResyncGen === undefined || resyncGen === filter.expectedResyncGen);
  if (filterMatch) commitAnchor(ctx, slot, attemptTag4, attemptId, startFrame);
  return { ok: true, packet: makePacket(attemptId, slot, startFrame, ackOut, frames, resyncGen, nackMask) };
}

export function decodeInputPacket(
  bytes: Uint8Array,
  ctx?: InputDecodeContext,
  filter?: DecodeInputFilter,
): DecodeResult {
  const len = bytes.byteLength;
  if (len < SHORT_NEUTRAL_BYTES) return { ok: false, code: 'truncated_header' };

  const b0 = bytes[0]!;
  const b1 = bytes[1]!;
  if (b0 === ((INPUT_PACKET_MAGIC >>> 8) & 0xff) && b1 === (INPUT_PACKET_MAGIC & 0xff)) {
    return { ok: false, code: 'unsupported_version' };
  }
  const ver = (b0 >>> 5) & 0x07;
  if (ver === 0) return { ok: false, code: 'bad_magic' };
  if (ver !== INPUT_WIRE_VERSION) return { ok: false, code: 'unsupported_version' };

  const slot = (b0 >>> 3) & 0x03;
  const resyncGen = (b0 >>> 1) & 0x03;

  if ((b0 & 0x01) !== 0) {
    let frames: readonly N64Input[];
    if (len === SHORT_NEUTRAL_BYTES) frames = NEUTRAL_FRAMES;
    else {
      const b3 = bytes[3]!;
      const sameAsPrev = (b3 & 0x80) !== 0;
      const hasFrame1 = (b3 & 0x40) !== 0;
      const mask0 = b3 & 0x3f;
      if (!hasFrame1 && sameAsPrev) return { ok: false, code: 'rle_overflow' };
      if (!hasFrame1 && mask0 === 0) return { ok: false, code: 'trailing_bytes' };
      if (4 + POPCOUNT6[mask0]! > len) return { ok: false, code: 'truncated_body' };
      readMaskedFields(bytes, 4, mask0, NEUTRAL_INPUT);
      const p0 = READ_STATE[0]!;
      const f0 = stateToInput();
      if (!hasFrame1) {
        if (p0 < len) return { ok: false, code: 'trailing_bytes' };
        frames = [f0];
      } else if (sameAsPrev) {
        if (p0 < len) return { ok: false, code: 'trailing_bytes' };
        frames = [f0, f0];
      } else {
        if (p0 >= len) return { ok: false, code: 'truncated_body' };
        const xorMask = bytes[p0]!;
        if (xorMask === 0 || (xorMask & 0xc0) !== 0) return { ok: false, code: 'bad_magic' };
        if (p0 + 1 + POPCOUNT6[xorMask]! > len) return { ok: false, code: 'truncated_body' };
        readMaskedFields(bytes, p0 + 1, xorMask, f0);
        if (READ_STATE[0]! < len) return { ok: false, code: 'trailing_bytes' };
        frames = [f0, stateToInput()];
      }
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
    const startFrame = ((bytes[9]! << 24) | (bytes[10]! << 16) | (bytes[11]! << 8) | bytes[12]!) >>> 0;
    const ackU32 = ((bytes[13]! << 24) | (bytes[14]! << 16) | (bytes[15]! << 8) | bytes[16]!) >>> 0;
    const ackFrame = ackU32 === 0xffffffff ? -1 : ackU32;
    if (startFrame >= 0x80000000 || (ackFrame !== -1 && ackFrame >= 0x80000000)) {
      return { ok: false, code: 'bad_magic' };
    }
    ext = {
      attemptId: ((bytes[5]! << 24) | (bytes[6]! << 16) | (bytes[7]! << 8) | bytes[8]!) >>> 0,
      startFrame,
      ackFrame,
    };
    off += FORM2_EXT_BYTES;
  }

  if (off >= len) return { ok: false, code: 'truncated_body' };
  const rawF0Mask = bytes[off++]!;
  const f0Mask = rawF0Mask & 0x3f;
  let nackMask = 0;
  if ((rawF0Mask & F_HAS_NACK) !== 0) {
    if (off >= len) return { ok: false, code: 'truncated_body' };
    nackMask = bytes[off++]!;
  }
  if (off + POPCOUNT6[f0Mask]! > len) return { ok: false, code: 'truncated_body' };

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
    if ((tag & 0x40) !== 0) return { ok: false, code: 'bad_magic' };
    if (off + POPCOUNT6[tag]! > len) return { ok: false, code: 'truncated_body' };
    readMaskedFields(bytes, off, tag, curFrame);
    off = READ_STATE[0]!;
    curFrame = stateToInput();
    frames.push(curFrame);
  }

  if (off !== len) return { ok: false, code: off < len ? 'trailing_bytes' : 'truncated_body' };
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
    nackMask,
  );
}
