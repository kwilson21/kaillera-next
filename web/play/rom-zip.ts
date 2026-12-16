import { Unzip, UnzipInflate, UnzipPassThrough, type UnzipFile } from 'fflate';

export const MAX_EXTRACTED_ROM_BYTES = 128 * 1024 * 1024;
const SLICE_BYTES = 32 * 1024;
const ASYNC_YIELD_BYTES = 256 * 1024;
const ROM_ENTRY_RE = /\.(z64|n64|v64|ndd)$/i;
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

function createZipExtractor(maxBytes: number): ZipExtractor {
  let [settled, picked, oversized] = [false, false, false];
  let failErr: ZipRomError | null = null;
  let result: ExtractedRomEntry | null = null;
  let activeFile: UnzipFile | null = null;
  const fail = (code: ZipRomErrorCode, msg: string) => {
    [settled, failErr] = [true, new ZipRomError(code, msg)];
    activeFile?.terminate();
  };

  const unzipper = new Unzip((file) => {
    if (settled || picked) return;
    const base = entryBasename(file.name);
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
      [chunks.length, result, settled] = [0, { name: base, bytes }, true];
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
  const ext = createZipExtractor(maxBytes);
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
  const ext = createZipExtractor(maxBytes);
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
