import { Unzip, UnzipInflate, UnzipPassThrough, type UnzipFile } from 'fflate';

export const MAX_EXTRACTED_ROM_BYTES = 128 * 1024 * 1024;
const SLICE_BYTES = 32 * 1024;
const ASYNC_YIELD_BYTES = 256 * 1024;
const ROM_ENTRY_RE = /\.(z64|n64|v64|ndd)$/i;
const UTF8_DECODER = new TextDecoder('utf-8');
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC32_TABLE[i] = c >>> 0;
}
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) c = (CRC32_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const decodeZipName = (raw: Uint8Array, utf8: boolean): string => {
  if (utf8) return UTF8_DECODER.decode(raw);
  let out = '';
  for (let i = 0; i < raw.byteLength; i++) out += String.fromCharCode(raw[i] ?? 0);
  return out;
};
interface CdMatch {
  readonly crc: number;
  readonly lhOffset: number;
}
function findCdEntry(dv: DataView, b: Uint8Array, rawName: string, entryIdx: number, len: number): CdMatch | null {
  const minEocd = Math.max(0, b.byteLength - 65557);
  let eocd = -1;
  for (let i = b.byteLength - 22; i >= minEocd; i--) {
    if (dv.getUint32(i, true) === 0x06054b50 && i + 22 + dv.getUint16(i + 20, true) === b.byteLength) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const [cdSize, cdOffset] = [dv.getUint32(eocd + 12, true), dv.getUint32(eocd + 16, true)];
  const cdEnd = cdOffset + cdSize;
  if (cdOffset === 0xffffffff || cdEnd > eocd) return null;
  let fallback: CdMatch | null = null;
  for (let p = cdOffset, idx = 0; p + 46 <= cdEnd && dv.getUint32(p, true) === 0x02014b50; idx++) {
    const [flags, crc, uncomp] = [dv.getUint16(p + 8, true), dv.getUint32(p + 16, true), dv.getUint32(p + 24, true)];
    const [fnl, exl, cml, lhOffset] = [
      dv.getUint16(p + 28, true),
      dv.getUint16(p + 30, true),
      dv.getUint16(p + 32, true),
      dv.getUint32(p + 42, true),
    ];
    if (p + 46 + fnl > cdEnd) return null;
    const name = decodeZipName(b.subarray(p + 46, p + 46 + fnl), (flags & 0x800) !== 0);
    if (name === rawName && (uncomp === len || uncomp === 0xffffffff)) {
      const hit: CdMatch = { crc, lhOffset };
      if (idx === entryIdx) return hit;
      fallback ??= hit;
    }
    p += 46 + fnl + exl + cml;
  }
  return fallback;
}
function verifyZipEntryCrc32(zipBytes: Uint8Array, rawName: string, entryIdx: number, extracted: Uint8Array): boolean {
  const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const cd = findCdEntry(dv, zipBytes, rawName, entryIdx, extracted.byteLength);
  if (!cd) return false;
  const actual = crc32(extracted);
  if (cd.crc !== actual) return false;
  if (cd.lhOffset !== 0xffffffff) {
    if (cd.lhOffset + 30 > zipBytes.byteLength || dv.getUint32(cd.lhOffset, true) !== 0x04034b50) return false;
    const lhFlags = dv.getUint16(cd.lhOffset + 6, true);
    if ((lhFlags & 0x08) === 0 && dv.getUint32(cd.lhOffset + 14, true) !== actual) return false;
  }
  return true;
}
const hasZipMagic = (b: Uint8Array): boolean =>
  b.byteLength >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

export interface ExtractedRomEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
}
export type ZipRomErrorCode = 'no-rom' | 'oversized' | 'corrupt';
export class ZipRomError extends Error {
  readonly code: ZipRomErrorCode;
  constructor(code: ZipRomErrorCode, message: string) {
    super(message);
    this.name = 'ZipRomError';
    this.code = code;
  }
}

export const isZipArchive = (name: string, bytes: Uint8Array): boolean =>
  name.trim().toLowerCase().endsWith('.zip') || hasZipMagic(bytes);

function entryBasename(rawName: string): string | null {
  const norm = rawName.replace(/\\/g, '/'),
    lower = norm.toLowerCase();
  const base = norm.split('/').pop() ?? norm,
    lowerBase = base.toLowerCase();
  if (lower.startsWith('__macosx/') || lower.includes('/__macosx/') || lowerBase.startsWith('._')) return null;
  return ROM_ENTRY_RE.test(lowerBase) ? base : null;
}

interface ZipExtractor {
  readonly unzipper: Unzip;
  isSettled(): boolean;
  finish(): ExtractedRomEntry;
}

function createZipExtractor(zipBytes: Uint8Array, maxBytes: number): ZipExtractor {
  let [settled, picked, oversized, entryCount] = [false, false, false, 0];
  let failErr: ZipRomError | null = null;
  let result: ExtractedRomEntry | null = null;
  let activeFile: UnzipFile | null = null;
  const fail = (code: ZipRomErrorCode, msg: string) => {
    [settled, failErr] = [true, new ZipRomError(code, msg)];
    activeFile?.terminate();
  };

  const unzipper = new Unzip((file) => {
    const idx = entryCount++;
    if (settled || picked) return;
    const rawName = file.name;
    const base = entryBasename(rawName);
    if (!base || file.originalSize === 0) return;
    if (typeof file.originalSize === 'number' && file.originalSize > maxBytes) {
      [oversized, activeFile] = [true, file];
      return fail('oversized', 'Extracted ROM exceeds 128 MiB limit.');
    }
    [picked, activeFile] = [true, file];
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    file.ondata = (err, chunk, final) => {
      if (settled) return;
      if (err) return ((chunks.length = 0), fail('corrupt', 'Could not extract ROM from .zip archive.'));
      if (chunk && chunk.byteLength > 0) {
        if ((totalBytes += chunk.byteLength) > maxBytes) {
          [chunks.length, oversized] = [0, true];
          return fail('oversized', 'Extracted ROM exceeds 128 MiB limit.');
        }
        chunks.push(chunk);
      }
      if (!final) return;
      if (totalBytes === 0) return void ([picked, activeFile, chunks.length] = [false, null, 0]);
      const bytes = new Uint8Array(totalBytes);
      let off = 0;
      for (const part of chunks) (bytes.set(part, off), (off += part.byteLength));
      chunks.length = 0;
      if (!verifyZipEntryCrc32(zipBytes, rawName, idx, bytes)) {
        return fail('corrupt', 'ZIP entry failed CRC-32 integrity check.');
      }
      [result, settled] = [{ name: base, bytes }, true];
      file.terminate();
    };
    file.start();
  });
  unzipper.register(UnzipPassThrough);
  unzipper.register(UnzipInflate);

  return {
    unzipper,
    isSettled: () => settled,
    finish(): ExtractedRomEntry {
      if (failErr) throw failErr;
      if (result) return result;
      if (oversized) throw new ZipRomError('oversized', 'Extracted ROM exceeds 128 MiB limit.');
      throw new ZipRomError('no-rom', 'No .z64/.n64/.v64 ROM found inside .zip archive.');
    },
  };
}

/** Extracts first non-empty `.z64`/`.n64`/`.v64`/`.ndd` from `.zip` via `fflate` `Unzip` with `128 MiB` ceiling. */
export function extractRomFromZip(zipBytes: Uint8Array, maxBytes = MAX_EXTRACTED_ROM_BYTES): ExtractedRomEntry {
  if (!hasZipMagic(zipBytes)) throw new ZipRomError('corrupt', 'Could not extract ROM from .zip archive.');
  const ext = createZipExtractor(zipBytes, maxBytes);
  try {
    for (let pos = 0; pos < zipBytes.byteLength && !ext.isSettled(); pos += SLICE_BYTES) {
      const end = Math.min(pos + SLICE_BYTES, zipBytes.byteLength);
      ext.unzipper.push(zipBytes.subarray(pos, end), end >= zipBytes.byteLength);
    }
  } catch {
    return ext.finish();
  }
  return ext.finish();
}

function yieldMacrotask(): Promise<void> {
  if (typeof MessageChannel === 'function') {
    return new Promise<void>((resolve) => {
      const mc = new MessageChannel();
      mc.port1.onmessage = () => {
        mc.port1.close();
        mc.port2.close();
        resolve();
      };
      mc.port2.postMessage(undefined);
    });
  }
  return Promise.resolve();
}

/** Chunk-yielding async variant of `extractRomFromZip` that avoids blocking the main thread on large zips. */
export async function extractRomFromZipAsync(
  zipBytes: Uint8Array,
  maxBytes = MAX_EXTRACTED_ROM_BYTES,
  yieldEveryBytes = ASYNC_YIELD_BYTES,
): Promise<ExtractedRomEntry> {
  if (!hasZipMagic(zipBytes)) throw new ZipRomError('corrupt', 'Could not extract ROM from .zip archive.');
  const ext = createZipExtractor(zipBytes, maxBytes);
  let sinceYield = 0;
  try {
    for (let pos = 0; pos < zipBytes.byteLength && !ext.isSettled(); pos += SLICE_BYTES) {
      const end = Math.min(pos + SLICE_BYTES, zipBytes.byteLength);
      ext.unzipper.push(zipBytes.subarray(pos, end), end >= zipBytes.byteLength);
      sinceYield += end - pos;
      if (!ext.isSettled() && end < zipBytes.byteLength && sinceYield >= yieldEveryBytes) {
        sinceYield = 0;
        await yieldMacrotask();
      }
    }
  } catch {
    return ext.finish();
  }
  return ext.finish();
}
