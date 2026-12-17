import { INPUT_WIRE_VERSION, MAX_PLAYERS } from '../constants.ts';
import { ControlMessageSchema, type ControlMessage } from './control-schemas.ts';

export const CONTROL_PACKET_MAGIC = 0x4b43; // 'KC'

const [MAGIC_0, MAGIC_1, HEADER_BYTES] = [0x4b, 0x43, 4];
const [OP_CONFIRMED_HASH, OP_GAP_ASK, OP_TRANSFER_CHUNK, OP_NATIVE_PAUSE] = [0x01, 0x02, 0x03, 0x04];
const [OP_SEAL_TAIL, OP_TELEMETRY_SNAPSHOT, OP_ADMISSION_HEADER] = [0x05, 0x06, 0x07];
const [OP_CONFIRMED_HASH_EXT, OP_GAP_ASK_EXT, OP_JSON] = [0x11, 0x12, 0x3f];

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LUT = new Int16Array(128).fill(-1);
for (let i = 0; i < B64.length; i += 1) B64_LUT[B64.charCodeAt(i)] = i;

export interface DecodedControlEnvelope {
  readonly fromSlot: number;
  readonly message: ControlMessage;
}

type Msg<K extends ControlMessage['type']> = Extract<ControlMessage, { type: K }>;

function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  const parts: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const [b0, has1, has2] = [bytes[i]!, i + 1 < len, i + 2 < len];
    const t = (b0 << 16) | ((has1 ? bytes[i + 1]! : 0) << 8) | (has2 ? bytes[i + 2]! : 0);
    parts.push(
      B64[(t >>> 18) & 0x3f]! +
        B64[(t >>> 12) & 0x3f]! +
        (has1 ? B64[(t >>> 6) & 0x3f]! : '=') +
        (has2 ? B64[t & 0x3f]! : '='),
    );
  }
  return parts.join('');
}

function base64ToBytes(b64: string): Uint8Array | null {
  const len = b64.length;
  if (len === 0 || (len & 3) !== 0) return null;
  const pad = (b64.charCodeAt(len - 1) === 61 ? 1 : 0) + (b64.charCodeAt(len - 2) === 61 ? 1 : 0);
  const out = new Uint8Array((len >>> 2) * 3 - pad);
  let pos = 0;
  for (let i = 0; i < len; i += 4) {
    const [c0, c1, c2, c3] = [b64.charCodeAt(i), b64.charCodeAt(i + 1), b64.charCodeAt(i + 2), b64.charCodeAt(i + 3)];
    if (c0 > 127 || c1 > 127 || c2 > 127 || c3 > 127) return null;
    const [v0, v1, v2, v3] = [B64_LUT[c0]!, B64_LUT[c1]!, c2 === 61 ? 0 : B64_LUT[c2]!, c3 === 61 ? 0 : B64_LUT[c3]!];
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const t = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[pos++] = (t >>> 16) & 0xff;
    if (pos < out.byteLength) out[pos++] = (t >>> 8) & 0xff;
    if (pos < out.byteLength) out[pos++] = t & 0xff;
  }
  return out;
}

const writeU16 = (b: Uint8Array, o: number, v: number): number => (
  (b[o] = (v >>> 8) & 0xff),
  (b[o + 1] = v & 0xff),
  o + 2
);
const writeU32 = (b: Uint8Array, o: number, v: number): number => {
  const u = v >>> 0;
  [b[o], b[o + 1], b[o + 2], b[o + 3]] = [(u >>> 24) & 0xff, (u >>> 16) & 0xff, (u >>> 8) & 0xff, u & 0xff];
  return o + 4;
};
const readU16 = (b: Uint8Array, o: number): number => ((b[o]! << 8) | b[o + 1]!) >>> 0;
const readU32 = (b: Uint8Array, o: number): number =>
  ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const readI32 = (b: Uint8Array, o: number): number => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;
const readI8 = (b: Uint8Array, o: number): number => (b[o]! << 24) >> 24;
const fitsInt32 = (n: number): boolean => Number.isInteger(n) && n >= -0x80000000 && n <= 0x7fffffff;

function writeInputTuple(b: Uint8Array, o: number, t: readonly [number, number, number, number, number]): number {
  o = writeU16(b, o, t[0] & 0xffff);
  [b[o], b[o + 1], b[o + 2], b[o + 3]] = [t[1] & 0xff, t[2] & 0xff, t[3] & 0xff, t[4] & 0xff];
  return o + 4;
}

function readInputTuple(b: Uint8Array, o: number): [number, number, number, number, number] {
  return [readU16(b, o), readI8(b, o + 2), readI8(b, o + 3), readI8(b, o + 4), readI8(b, o + 5)];
}

function writeSha256Hex(buf: Uint8Array, off: number, hex: string): number {
  for (let i = 0; i < 32; i += 1) buf[off + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return off + 32;
}

function readSha256Hex(buf: Uint8Array, off: number): string {
  let out = '';
  for (let i = 0; i < 32; i += 1) out += buf[off + i]!.toString(16).padStart(2, '0');
  return out;
}

function makeHeader(fromSlot: number, opcode: number, totalBytes: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(totalBytes);
  [out[0], out[1], out[2], out[3]] = [MAGIC_0, MAGIC_1, INPUT_WIRE_VERSION, ((fromSlot & 0x03) << 6) | (opcode & 0x3f)];
  return out;
}

function encodeJsonFallback(fromSlot: number, message: ControlMessage): Uint8Array<ArrayBuffer> {
  const body = TEXT_ENCODER.encode(JSON.stringify(message));
  const out = makeHeader(fromSlot, OP_JSON, HEADER_BYTES + body.byteLength);
  out.set(body, HEADER_BYTES);
  return out;
}

function encodeConfirmedHash(fromSlot: number, msg: Msg<'confirmed-hash'>): Uint8Array<ArrayBuffer> {
  if (msg.slot === fromSlot && msg.pageHashesB64 === undefined) {
    const out = makeHeader(fromSlot, OP_CONFIRMED_HASH, 20);
    let off = writeU32(out, HEADER_BYTES, msg.attemptId);
    off = writeU32(out, off, msg.frame);
    writeU32(out, writeU32(out, off, msg.rdramHash), msg.cpuHash);
    return out;
  }
  const pages = msg.pageHashesB64 !== undefined ? TEXT_ENCODER.encode(msg.pageHashesB64) : null;
  if (pages && pages.byteLength > 0xffff) return encodeJsonFallback(fromSlot, msg);
  const out = makeHeader(fromSlot, OP_CONFIRMED_HASH_EXT, 22 + (pages ? 2 + pages.byteLength : 0));
  let off = writeU32(out, writeU32(out, HEADER_BYTES, msg.attemptId), msg.frame);
  off = writeU32(out, writeU32(out, off, msg.rdramHash), msg.cpuHash);
  out[off++] = msg.slot & 0x03;
  out[off++] = pages ? 1 : 0;
  if (pages) out.set(pages, writeU16(out, off, pages.byteLength));
  return out;
}

function encodeGapAsk(fromSlot: number, msg: Msg<'gap-ask'>): Uint8Array<ArrayBuffer> {
  const delta = msg.toFrame - msg.fromFrame;
  if (delta >= 0 && delta <= 0x3fff) {
    const out = makeHeader(fromSlot, OP_GAP_ASK, 14);
    const off = writeU32(out, writeU32(out, HEADER_BYTES, msg.attemptId), msg.fromFrame);
    writeU16(out, off, ((msg.targetSlot & 0x03) << 14) | (delta & 0x3fff));
    return out;
  }
  const out = makeHeader(fromSlot, OP_GAP_ASK_EXT, 17);
  let off = writeU32(out, HEADER_BYTES, msg.attemptId);
  out[off++] = msg.targetSlot & 0x03;
  writeU32(out, writeU32(out, off, msg.fromFrame), msg.toFrame);
  return out;
}

function encodeTransferChunk(fromSlot: number, msg: Msg<'transfer-chunk'>): Uint8Array<ArrayBuffer> {
  if (msg.offset > 0xffffffff) return encodeJsonFallback(fromSlot, msg);
  const idBytes = TEXT_ENCODER.encode(msg.transferId);
  const raw = base64ToBytes(msg.dataB64);
  if (
    idBytes.byteLength === 0 ||
    idBytes.byteLength > 255 ||
    !raw ||
    raw.byteLength === 0 ||
    bytesToBase64(raw) !== msg.dataB64
  ) {
    return encodeJsonFallback(fromSlot, msg);
  }
  const out = makeHeader(fromSlot, OP_TRANSFER_CHUNK, HEADER_BYTES + 46 + idBytes.byteLength + raw.byteLength);
  let off = writeU32(out, HEADER_BYTES, msg.attemptId);
  out[off++] = msg.recipient & 0x03;
  off = writeSha256Hex(out, writeU32(out, off, msg.offset), msg.sha256);
  out[off++] = idBytes.byteLength;
  out.set(idBytes, off);
  off = writeU32(out, off + idBytes.byteLength, raw.byteLength);
  out.set(raw, off);
  return out;
}

function encodeNativePause(fromSlot: number, msg: Msg<'native-pause'>): Uint8Array<ArrayBuffer> {
  const out = makeHeader(fromSlot, OP_NATIVE_PAUSE, 9);
  const off = writeU32(out, HEADER_BYTES, msg.attemptId);
  const p = msg.pause;
  out[off] = p === null ? 0 : 0x80 | ((p.owner & 0x03) << 2) | (p.mode === '12cb' ? 0x02 : 0) | (p.requested ? 1 : 0);
  return out;
}

function encodeSealTail(fromSlot: number, msg: Msg<'seal-tail'>): Uint8Array<ArrayBuffer> {
  const out = makeHeader(fromSlot, OP_SEAL_TAIL, HEADER_BYTES + 11 + msg.inputs.length * 10);
  let off = writeU32(out, HEADER_BYTES, msg.attemptId);
  out[off++] = msg.departedSlot & 0x03;
  off = writeU16(out, writeU32(out, off, msg.sealFrame), msg.inputs.length);
  for (const [frame, tuple] of msg.inputs) off = writeInputTuple(out, writeU32(out, off, frame), tuple);
  return out;
}

function encodeTelemetrySnapshot(fromSlot: number, msg: Msg<'telemetry-snapshot'>): Uint8Array<ArrayBuffer> {
  const entries = Object.entries(msg.fields);
  if (entries.length > 0xffff) return encodeJsonFallback(fromSlot, msg);
  const encodedKeys: Uint8Array[] = [];
  let fieldsBytes = 0;
  for (const [k, v] of entries) {
    if (!fitsInt32(v)) return encodeJsonFallback(fromSlot, msg);
    const kb = TEXT_ENCODER.encode(k);
    if (kb.byteLength > 0xffff) return encodeJsonFallback(fromSlot, msg);
    encodedKeys.push(kb);
    fieldsBytes += 2 + kb.byteLength + 4;
  }
  const out = makeHeader(fromSlot, OP_TELEMETRY_SNAPSHOT, HEADER_BYTES + 43 + fieldsBytes);
  let off = writeSha256Hex(
    out,
    writeU32(out, writeU32(out, HEADER_BYTES, msg.attemptId), msg.confirmedFrame),
    msg.romSha256,
  );
  out[off++] = msg.sceneCurr & 0xff;
  off = writeU16(out, off, entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    const kb = encodedKeys[i]!;
    off = writeU16(out, off, kb.byteLength);
    out.set(kb, off);
    off = writeU32(out, off + kb.byteLength, entries[i]![1] | 0);
  }
  return out;
}

function encodeAdmissionHeader(fromSlot: number, msg: Msg<'admission-header'>): Uint8Array<ArrayBuffer> {
  const idBytes = TEXT_ENCODER.encode(msg.transferId);
  if (idBytes.byteLength === 0 || idBytes.byteLength > 255) return encodeJsonFallback(fromSlot, msg);
  for (const [, tag] of msg.appliedTagFrames) if (!fitsInt32(tag)) return encodeJsonFallback(fromSlot, msg);
  const total = HEADER_BYTES + 86 + idBytes.byteLength + msg.appliedTagFrames.length * 8 + msg.inputTail.length * 11;
  const out = makeHeader(fromSlot, OP_ADMISSION_HEADER, total);
  let off = writeU32(out, HEADER_BYTES, msg.attemptId);
  out[off++] = idBytes.byteLength;
  out.set(idBytes, off);
  off = writeSha256Hex(out, off + idBytes.byteLength, msg.coreBuildId);
  off = writeU32(out, writeU32(out, off, msg.snapshotFrame), msg.admissionFrame);
  out[off++] = msg.delay & 0xff;
  off = writeSha256Hex(out, writeU32(out, off, msg.totalBytes), msg.sha256);
  off = writeU16(out, off, msg.appliedTagFrames.length);
  for (const [frame, tag] of msg.appliedTagFrames) off = writeU32(out, writeU32(out, off, frame), tag | 0);
  off = writeU16(out, off, msg.inputTail.length);
  for (const item of msg.inputTail) {
    out[off++] = item.slot & 0x03;
    off = writeInputTuple(out, writeU32(out, off, item.frame), item.input);
  }
  return out;
}

export function encodeControlEnvelope(fromSlot: number, message: ControlMessage): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(fromSlot) || fromSlot < 0 || fromSlot >= MAX_PLAYERS) {
    throw new RangeError(`Invalid control fromSlot ${fromSlot}`);
  }
  switch (message.type) {
    case 'confirmed-hash':
      return encodeConfirmedHash(fromSlot, message);
    case 'gap-ask':
      return encodeGapAsk(fromSlot, message);
    case 'transfer-chunk':
      return encodeTransferChunk(fromSlot, message);
    case 'native-pause':
      return encodeNativePause(fromSlot, message);
    case 'seal-tail':
      return encodeSealTail(fromSlot, message);
    case 'telemetry-snapshot':
      return encodeTelemetrySnapshot(fromSlot, message);
    case 'admission-header':
      return encodeAdmissionHeader(fromSlot, message);
    default:
      return encodeJsonFallback(fromSlot, message);
  }
}

function validateEnvelope(fromSlot: number, message: ControlMessage): DecodedControlEnvelope | null {
  const checked = ControlMessageSchema.safeParse(message);
  return checked.success ? { fromSlot, message: checked.data } : null;
}

function decodeLegacyJsonText(text: string): DecodedControlEnvelope | null {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || !('fromSlot' in parsed) || !('message' in parsed)) return null;
  const { fromSlot, message } = parsed;
  if (typeof fromSlot !== 'number' || !Number.isInteger(fromSlot) || fromSlot < 0 || fromSlot >= MAX_PLAYERS)
    return null;
  const checked = ControlMessageSchema.safeParse(message);
  return checked.success ? { fromSlot, message: checked.data } : null;
}

function decodeBinaryControl(bytes: Uint8Array): DecodedControlEnvelope | null {
  const len = bytes.byteLength;
  if (len < HEADER_BYTES || bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1 || bytes[2] !== INPUT_WIRE_VERSION)
    return null;
  const fromSlot = (bytes[3]! >>> 6) & 0x03;
  const opcode = bytes[3]! & 0x3f;
  let off = HEADER_BYTES;

  switch (opcode) {
    case OP_CONFIRMED_HASH: {
      if (len !== 20) return null;
      const [attemptId, frame, rdramHash, cpuHash] = [
        readU32(bytes, off),
        readU32(bytes, off + 4),
        readU32(bytes, off + 8),
        readU32(bytes, off + 12),
      ];
      return validateEnvelope(fromSlot, {
        type: 'confirmed-hash',
        attemptId,
        slot: fromSlot,
        frame,
        rdramHash,
        cpuHash,
      });
    }
    case OP_CONFIRMED_HASH_EXT: {
      if (len < 22) return null;
      const [attemptId, frame, rdramHash, cpuHash] = [
        readU32(bytes, off),
        readU32(bytes, off + 4),
        readU32(bytes, off + 8),
        readU32(bytes, off + 12),
      ];
      const [slot, hasPages] = [bytes[off + 16]!, bytes[off + 17]!];
      off += 18;
      if (hasPages === 0) {
        return off === len
          ? validateEnvelope(fromSlot, { type: 'confirmed-hash', attemptId, slot, frame, rdramHash, cpuHash })
          : null;
      }
      if (hasPages !== 1 || off + 2 > len) return null;
      const pLen = readU16(bytes, off);
      off += 2;
      if (off + pLen !== len) return null;
      const pageHashesB64 = TEXT_DECODER.decode(bytes.subarray(off, off + pLen));
      return validateEnvelope(fromSlot, {
        type: 'confirmed-hash',
        attemptId,
        slot,
        frame,
        rdramHash,
        cpuHash,
        pageHashesB64,
      });
    }
    case OP_GAP_ASK: {
      if (len !== 14) return null;
      const fromFrame = readU32(bytes, off + 4);
      const packed = readU16(bytes, off + 8);
      return validateEnvelope(fromSlot, {
        type: 'gap-ask',
        attemptId: readU32(bytes, off),
        targetSlot: (packed >>> 14) & 0x03,
        fromFrame,
        toFrame: fromFrame + (packed & 0x3fff),
      });
    }
    case OP_GAP_ASK_EXT: {
      if (len !== 17) return null;
      return validateEnvelope(fromSlot, {
        type: 'gap-ask',
        attemptId: readU32(bytes, off),
        targetSlot: bytes[off + 4]!,
        fromFrame: readU32(bytes, off + 5),
        toFrame: readU32(bytes, off + 9),
      });
    }
    case OP_TRANSFER_CHUNK: {
      if (len < HEADER_BYTES + 46) return null;
      const attemptId = readU32(bytes, off);
      const recipient = bytes[off + 4]!;
      const offset = readU32(bytes, off + 5);
      const sha256 = readSha256Hex(bytes, off + 9);
      const idLen = bytes[off + 41]!;
      off += 42;
      if (off + idLen + 4 > len) return null;
      const transferId = TEXT_DECODER.decode(bytes.subarray(off, off + idLen));
      const dataLen = readU32(bytes, off + idLen);
      off += idLen + 4;
      if (dataLen === 0 || dataLen > 72 * 1024 || off + dataLen !== len) return null;
      const dataB64 = bytesToBase64(bytes.subarray(off, off + dataLen));
      const msg: ControlMessage = {
        type: 'transfer-chunk',
        transferId,
        attemptId,
        recipient,
        offset,
        sha256,
        dataB64,
      };
      return validateEnvelope(fromSlot, msg);
    }
    case OP_NATIVE_PAUSE: {
      if (len !== 9) return null;
      const flags = bytes[off + 4]!;
      if (flags !== 0 && (flags & 0xf0) !== 0x80) return null;
      const mode: 'normal' | '12cb' = (flags & 0x02) !== 0 ? '12cb' : 'normal';
      const pause = flags === 0 ? null : { owner: (flags >>> 2) & 0x03, mode, requested: (flags & 0x01) !== 0 };
      return validateEnvelope(fromSlot, { type: 'native-pause', attemptId: readU32(bytes, off), pause });
    }
    case OP_SEAL_TAIL: {
      if (len < HEADER_BYTES + 11) return null;
      const attemptId = readU32(bytes, off);
      const departedSlot = bytes[off + 4]!;
      const sealFrame = readU32(bytes, off + 5);
      const count = readU16(bytes, off + 9);
      off += 11;
      if (off + count * 10 !== len) return null;
      const inputs: Array<[number, [number, number, number, number, number]]> = [];
      for (let i = 0; i < count; i += 1, off += 10) inputs.push([readU32(bytes, off), readInputTuple(bytes, off + 4)]);
      return validateEnvelope(fromSlot, { type: 'seal-tail', attemptId, departedSlot, sealFrame, inputs });
    }
    case OP_TELEMETRY_SNAPSHOT: {
      if (len < HEADER_BYTES + 43) return null;
      const attemptId = readU32(bytes, off);
      const confirmedFrame = readU32(bytes, off + 4);
      const romSha256 = readSha256Hex(bytes, off + 8);
      const sceneCurr = bytes[off + 40]!;
      const fieldCount = readU16(bytes, off + 41);
      if (fieldCount > 256) return null;
      off += 43;
      const fields: Record<string, number> = {};
      for (let i = 0; i < fieldCount; i += 1) {
        if (off + 2 > len) return null;
        const kLen = readU16(bytes, off);
        off += 2;
        if (kLen > 64 || off + kLen + 4 > len) return null;
        const key = TEXT_DECODER.decode(bytes.subarray(off, off + kLen));
        const val = readI32(bytes, off + kLen);
        Object.defineProperty(fields, key, { value: val, enumerable: true, writable: true, configurable: true });
        off += kLen + 4;
      }
      const msg: ControlMessage = {
        type: 'telemetry-snapshot',
        attemptId,
        confirmedFrame,
        romSha256,
        sceneCurr,
        fields,
      };
      return off === len ? validateEnvelope(fromSlot, msg) : null;
    }
    case OP_ADMISSION_HEADER: {
      if (len < HEADER_BYTES + 86) return null;
      const attemptId = readU32(bytes, off);
      const idLen = bytes[off + 4]!;
      off += 5;
      if (off + idLen + 79 > len) return null;
      const transferId = TEXT_DECODER.decode(bytes.subarray(off, off + idLen));
      off += idLen;
      const coreBuildId = readSha256Hex(bytes, off);
      const snapshotFrame = readU32(bytes, off + 32);
      const admissionFrame = readU32(bytes, off + 36);
      const delay = bytes[off + 40]!;
      const totalBytes = readU32(bytes, off + 41);
      const sha256 = readSha256Hex(bytes, off + 45);
      off += 77;
      const tagCount = readU16(bytes, off);
      off += 2;
      if (tagCount > 256 || off + tagCount * 8 + 2 > len) return null;
      const appliedTagFrames: Array<[number, number]> = [];
      for (let i = 0; i < tagCount; i += 1, off += 8)
        appliedTagFrames.push([readU32(bytes, off), readI32(bytes, off + 4)]);
      const tailCount = readU16(bytes, off);
      off += 2;
      if (tailCount > 1024 || off + tailCount * 11 !== len) return null;
      const inputTail: Array<{ slot: number; frame: number; input: [number, number, number, number, number] }> = [];
      for (let i = 0; i < tailCount; i += 1, off += 10) {
        const slot = bytes[off++]!;
        inputTail.push({ slot, frame: readU32(bytes, off), input: readInputTuple(bytes, off + 4) });
      }
      const msg: ControlMessage = {
        type: 'admission-header',
        transferId,
        attemptId,
        coreBuildId,
        snapshotFrame,
        admissionFrame,
        delay,
        totalBytes,
        sha256,
        appliedTagFrames,
        inputTail,
      };
      return validateEnvelope(fromSlot, msg);
    }
    case OP_JSON: {
      const checked = ControlMessageSchema.safeParse(JSON.parse(TEXT_DECODER.decode(bytes.subarray(HEADER_BYTES))));
      return checked.success ? { fromSlot, message: checked.data } : null;
    }
    default:
      return null;
  }
}

export function decodeControlEnvelope(raw: Uint8Array | ArrayBuffer | string): DecodedControlEnvelope | null {
  try {
    if (typeof raw === 'string') return decodeLegacyJsonText(raw);
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.byteLength === 0) return null;
    return bytes[0] === 0x7b ? decodeLegacyJsonText(TEXT_DECODER.decode(bytes)) : decodeBinaryControl(bytes);
  } catch {
    return null;
  }
}
