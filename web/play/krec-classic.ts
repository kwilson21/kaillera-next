import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import type { KrecFrameRecord } from './krec-v2.ts';

const KRC0_MAGIC = 'KRC0';
const KRC1_MAGIC = 'KRC1';
const KRC0_HEADER_BYTES = 272;
const KRC1_HEADER_BYTES = 400;
const RMGK_META_BEGIN = 'RMGKMETA';
const RMGK_META_END = 'RMGKEND1';
const RECORD_VALUES = 0x12;
const RECORD_CHAT = 0x08;
const RECORD_DROP = 0x14;
const RECORD_SAVE = 0x16;
const RECORD_GAME_OPTIONS = 0x17;
const RECORD_ROM_SETTINGS = 0x18;
const N64_BTN_L = 1 << 10;
const N64_BTN_R = 1 << 11;
const N64_BTN_Z = 1 << 12;
const CSTICK_THRESHOLD = 32;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const clampS8 = (v: number): number => {
  const clamped = Math.max(-128, Math.min(127, Math.trunc(v)));
  return clamped === 0 ? 0 : clamped;
};

/** Converts internal `N64Input` to little-endian Mupen64Plus `BUTTONS` 32-bit word (RMG-K layout). */
export function n64InputToM64pButtons(input: N64Input): number {
  const b = input.buttons | 0;
  let byte0 = 0;
  if (b & (1 << 7)) byte0 |= 0x01; // R_DPAD
  if (b & (1 << 6)) byte0 |= 0x02; // L_DPAD
  if (b & (1 << 5)) byte0 |= 0x04; // D_DPAD
  if (b & (1 << 4)) byte0 |= 0x08; // U_DPAD
  if (b & (1 << 3)) byte0 |= 0x10; // START
  if (b & N64_BTN_Z) byte0 |= 0x20; // Z_TRIG
  if (b & (1 << 1)) byte0 |= 0x40; // B
  if (b & (1 << 0)) byte0 |= 0x80; // A

  let byte1 = 0;
  if (input.cx <= -CSTICK_THRESHOLD) byte1 |= 0x01; // R_CBUTTON
  if (input.cx >= CSTICK_THRESHOLD) byte1 |= 0x02; // L_CBUTTON
  if (input.cy >= CSTICK_THRESHOLD) byte1 |= 0x04; // D_CBUTTON
  if (input.cy <= -CSTICK_THRESHOLD) byte1 |= 0x08; // U_CBUTTON
  if (b & N64_BTN_R) byte1 |= 0x10; // R_TRIG
  if (b & N64_BTN_L) byte1 |= 0x20; // L_TRIG

  const xAxis = clampS8(input.lx) & 0xff;
  const yAxis = clampS8(-input.ly) & 0xff;
  return (byte0 | (byte1 << 8) | (xAxis << 16) | (yAxis << 24)) >>> 0;
}

/** Converts a 32-bit little-endian Mupen64Plus `BUTTONS` word back to `N64Input`. */
export function m64pButtonsToN64Input(word: number): N64Input {
  const byte0 = word & 0xff;
  const byte1 = (word >>> 8) & 0xff;
  const rawX = (word << 8) >> 24;
  const rawY = word >> 24;
  let buttons = 0;
  if (byte0 & 0x01) buttons |= 1 << 7;
  if (byte0 & 0x02) buttons |= 1 << 6;
  if (byte0 & 0x04) buttons |= 1 << 5;
  if (byte0 & 0x08) buttons |= 1 << 4;
  if (byte0 & 0x10) buttons |= 1 << 3;
  if (byte0 & 0x20) buttons |= N64_BTN_Z;
  if (byte0 & 0x40) buttons |= 1 << 1;
  if (byte0 & 0x80) buttons |= 1 << 0;
  if (byte1 & 0x10) buttons |= N64_BTN_R;
  if (byte1 & 0x20) buttons |= N64_BTN_L;

  const cx = byte1 & 0x01 ? -83 : byte1 & 0x02 ? 83 : 0;
  const cy = byte1 & 0x04 ? 83 : byte1 & 0x08 ? -83 : 0;
  return {
    buttons,
    lx: rawX,
    ly: clampS8(-rawY),
    cx,
    cy,
  };
}

function writeFixedUtf8(dst: Uint8Array, offset: number, maxBytes: number, value: string): void {
  const encoded = textEncoder.encode(value);
  const len = Math.min(maxBytes - 1, encoded.byteLength);
  if (len > 0) dst.set(encoded.subarray(0, len), offset);
}

function readCString(src: Uint8Array, offset: number, maxBytes: number): string {
  const limit = Math.min(src.byteLength, offset + maxBytes);
  let end = offset;
  while (end < limit && src[end] !== 0) end += 1;
  return textDecoder.decode(src.subarray(offset, end));
}

interface NullTerminatedSlice {
  readonly text: string;
  readonly nextOffset: number;
}

function readNullTerminated(src: Uint8Array, offset: number): NullTerminatedSlice {
  let end = offset;
  while (end < src.byteLength && src[end] !== 0) end += 1;
  const text = textDecoder.decode(src.subarray(offset, end));
  return { text, nextOffset: end < src.byteLength ? end + 1 : end };
}

export interface EncodeRmgkKrecOptions {
  readonly appName?: string | undefined;
  readonly gameName: string;
  readonly timestampSec?: number | undefined;
  /** 1-based local player number (`1..4`, default `1`). */
  readonly playerNumber?: number | undefined;
  readonly numPlayers: number;
  readonly playerNames?: readonly string[] | undefined;
  readonly records: readonly KrecFrameRecord[];
  readonly sessionSaveBytes?: Uint8Array | null | undefined;
  readonly metadata?: Record<string, string | number | boolean | null> | undefined;
}

export interface ParsedRmgkKrec {
  readonly magic: 'KRC0' | 'KRC1';
  readonly appName: string;
  readonly gameName: string;
  readonly timestampSec: number;
  readonly playerNumber: number;
  readonly numPlayers: number;
  readonly playerNames: readonly string[];
  readonly frames: readonly (readonly N64Input[])[];
  readonly saveData: Uint8Array | null;
  readonly gameOptions: Uint8Array | null;
  readonly romSettings: Uint8Array | null;
  readonly chats: readonly { readonly frame: number; readonly nick: string; readonly message: string }[];
  readonly portChanges: readonly { readonly frame: number; readonly nick: string; readonly playerNumber: number }[];
  readonly metadataJson: string | null;
}

/** Encodes a native RMG-K `KRC1` `.krec` binary file (header + optional `0x16` save + `0x12` frame words + `RMGKMETA`). */
export function encodeRmgkKrec(opts: EncodeRmgkKrecOptions): Uint8Array {
  const numPlayers = Math.max(1, Math.min(4, Math.trunc(opts.numPlayers)));
  const playerNumber = Math.max(1, Math.min(numPlayers, Math.trunc(opts.playerNumber ?? 1)));
  const timestampSec = Math.max(0, Math.trunc(opts.timestampSec ?? Math.floor(Date.now() / 1000))) >>> 0;

  let maxFrame = 0;
  const byFrame = new Map<number, N64Input[]>();
  for (const rec of opts.records) {
    if (rec.frame < 0 || rec.slot < 0 || rec.slot >= numPlayers) continue;
    if (rec.frame > maxFrame) maxFrame = rec.frame;
    let row = byFrame.get(rec.frame);
    if (!row) {
      row = Array.from({ length: numPlayers }, () => NEUTRAL_INPUT);
      byFrame.set(rec.frame, row);
    }
    row[rec.slot] = rec.input;
  }

  const frameCount = maxFrame + 1;
  const bytesPerFrame = numPlayers * 4;
  const saveBytes = opts.sessionSaveBytes && opts.sessionSaveBytes.byteLength > 0 ? opts.sessionSaveBytes : null;
  const saveSectionBytes = saveBytes ? 1 + 4 + saveBytes.byteLength : 0;
  const metaJsonBytes = opts.metadata ? textEncoder.encode(JSON.stringify(opts.metadata)) : null;
  const metaBeginBytes = textEncoder.encode(RMGK_META_BEGIN);
  const metaEndBytes = textEncoder.encode(RMGK_META_END);
  const trailerBytes = metaJsonBytes
    ? 2 + 4 + metaBeginBytes.byteLength + metaJsonBytes.byteLength + 4 + metaEndBytes.byteLength
    : 0;

  const totalBytes = KRC1_HEADER_BYTES + saveSectionBytes + frameCount * (3 + bytesPerFrame) + trailerBytes;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);

  out.set(textEncoder.encode(KRC1_MAGIC), 0);
  writeFixedUtf8(out, 4, 128, opts.appName ?? 'Kaillera-Next v2');
  writeFixedUtf8(out, 132, 128, opts.gameName);
  dv.setUint32(260, timestampSec, true);
  dv.setInt32(264, playerNumber, true);
  dv.setInt32(268, numPlayers, true);
  for (let i = 0; i < 4; i += 1) {
    const label = opts.playerNames?.[i]?.trim() || (i < numPlayers ? `Player ${i + 1}` : '');
    if (label) writeFixedUtf8(out, 272 + i * 32, 32, label);
  }

  let off = KRC1_HEADER_BYTES;
  if (saveBytes) {
    out[off] = RECORD_SAVE;
    dv.setUint32(off + 1, saveBytes.byteLength, true);
    out.set(saveBytes, off + 5);
    off += 5 + saveBytes.byteLength;
  }

  for (let f = 0; f < frameCount; f += 1) {
    out[off] = RECORD_VALUES;
    dv.setUint16(off + 1, bytesPerFrame, true);
    off += 3;
    const row = byFrame.get(f);
    for (let s = 0; s < numPlayers; s += 1) {
      const word = row ? n64InputToM64pButtons(row[s]!) : 0;
      dv.setUint32(off, word, true);
      off += 4;
    }
  }

  if (metaJsonBytes) {
    out[off] = RECORD_DROP;
    out[off + 1] = 0;
    dv.setInt32(off + 2, playerNumber, true);
    off += 6;
    out.set(metaBeginBytes, off);
    off += metaBeginBytes.byteLength;
    out.set(metaJsonBytes, off);
    off += metaJsonBytes.byteLength;
    dv.setUint32(off, metaJsonBytes.byteLength, true);
    off += 4;
    out.set(metaEndBytes, off);
  }

  return out;
}

interface RmgkMetaSlice {
  readonly limit: number;
  readonly json: string | null;
}

function extractRmgkMetadata(bytes: Uint8Array, minHeaderBytes: number): RmgkMetaSlice {
  const footer = 4 + 8;
  const minTrailer = 6 + 8 + footer;
  if (bytes.byteLength < minHeaderBytes + minTrailer) return { limit: bytes.byteLength, json: null };
  const endTag = textDecoder.decode(bytes.subarray(bytes.byteLength - 8));
  if (endTag !== RMGK_META_END) return { limit: bytes.byteLength, json: null };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLen = dv.getUint32(bytes.byteLength - footer, true);
  if (jsonLen > bytes.byteLength - minHeaderBytes - minTrailer) return { limit: bytes.byteLength, json: null };
  const jsonStart = bytes.byteLength - footer - jsonLen;
  const trailerStart = jsonStart - 8 - 6;
  if (bytes[trailerStart] !== RECORD_DROP || bytes[trailerStart + 1] !== 0)
    return { limit: bytes.byteLength, json: null };
  if (textDecoder.decode(bytes.subarray(jsonStart - 8, jsonStart)) !== RMGK_META_BEGIN) {
    return { limit: bytes.byteLength, json: null };
  }
  return { limit: trailerStart, json: textDecoder.decode(bytes.subarray(jsonStart, jsonStart + jsonLen)) };
}

/** Parses classic `KRC0` and RMG-K `KRC1` `.krec` recordings. */
export function parseRmgkKrec(bytes: Uint8Array): ParsedRmgkKrec {
  if (bytes.byteLength < KRC0_HEADER_BYTES) throw new Error('Truncated classic .krec header');
  const magic = readCString(bytes, 0, 4);
  if (magic !== KRC0_MAGIC && magic !== KRC1_MAGIC) throw new Error('Invalid .krec magic (expected KRC0 or KRC1)');
  const isKrc1 = magic === KRC1_MAGIC;
  const headerSize = isKrc1 ? KRC1_HEADER_BYTES : KRC0_HEADER_BYTES;
  if (bytes.byteLength < headerSize) throw new Error('Incomplete KRC1 .krec header');

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const appName = readCString(bytes, 4, 128);
  const gameName = readCString(bytes, 132, 128);
  const timestampSec = dv.getUint32(260, true);
  const playerNumber = dv.getInt32(264, true);
  const numPlayers = Math.max(1, Math.min(4, dv.getInt32(268, true)));
  const playerNames: string[] = [];
  if (isKrc1) {
    for (let i = 0; i < 4; i += 1) playerNames.push(readCString(bytes, 272 + i * 32, 32));
  }

  const trailer = extractRmgkMetadata(bytes, headerSize);
  const frames: N64Input[][] = [];
  const chats: Array<{ readonly frame: number; readonly nick: string; readonly message: string }> = [];
  const portChanges: Array<{ readonly frame: number; readonly nick: string; readonly playerNumber: number }> = [];
  let [saveData, gameOptions, romSettings]: [Uint8Array | null, Uint8Array | null, Uint8Array | null] = [
    null,
    null,
    null,
  ];

  let off = headerSize;
  while (off < trailer.limit) {
    const type = bytes[off++]!;
    if (type === RECORD_VALUES) {
      if (off + 2 > trailer.limit) break;
      const len = dv.getUint16(off, true);
      off += 2;
      if (off + len > trailer.limit) break;
      const row: N64Input[] = [];
      for (let s = 0; s < numPlayers; s += 1) {
        const word = (s + 1) * 4 <= len ? dv.getUint32(off + s * 4, true) : 0;
        row.push(m64pButtonsToN64Input(word));
      }
      frames.push(row);
      off += len;
    } else if (type === RECORD_CHAT) {
      const nick = readNullTerminated(bytes, off);
      const msg = readNullTerminated(bytes, nick.nextOffset);
      off = msg.nextOffset;
      chats.push({ frame: frames.length, nick: nick.text, message: msg.text });
    } else if (type === RECORD_DROP) {
      const nick = readNullTerminated(bytes, off);
      off = nick.nextOffset;
      if (off + 4 > trailer.limit) break;
      const pNum = dv.getInt32(off, true);
      off += 4;
      portChanges.push({ frame: frames.length, nick: nick.text, playerNumber: pNum });
    } else if (type === RECORD_SAVE || type === RECORD_GAME_OPTIONS || type === RECORD_ROM_SETTINGS) {
      if (off + 4 > trailer.limit) break;
      const len = dv.getUint32(off, true);
      off += 4;
      if (off + len > trailer.limit) break;
      const slice = bytes.slice(off, off + len);
      if (type === RECORD_SAVE) saveData = slice;
      else if (type === RECORD_GAME_OPTIONS) gameOptions = slice;
      else romSettings = slice;
      off += len;
    } else {
      break;
    }
  }

  return {
    magic,
    appName,
    gameName,
    timestampSec,
    playerNumber,
    numPlayers,
    playerNames,
    frames,
    saveData,
    gameOptions,
    romSettings,
    chats,
    portChanges,
    metadataJson: trailer.json,
  };
}
