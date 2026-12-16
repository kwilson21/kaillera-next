import { gzipSync } from 'fflate';
import { Sha256HexSchema } from '../../shared/protocol/control-schemas.ts';
import type { KrecHeader } from '../../shared/protocol/krec-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import { encodeRmgkKrec, type EncodeRmgkKrecOptions } from './krec-classic.ts';
import { encodeCompressedKrec, KrecRecorder } from './krec-v2.ts';

const CoreManifestSchema = z.object({ coreBuildId: Sha256HexSchema });
const UploadTokenReplySchema = z.object({
  token: z.string().min(1),
  objectKey: z.string().min(1),
  retentionDays: z.number().int().min(0),
  sessionSaveKey: z.string().nullable().optional(),
  expiresAtSec: z.number().int().min(0),
});

export const CORE_MANIFEST_TIMEOUT_MS = 3_000;
export const UPLOAD_TIMEOUT_MS = 8_000;
export const KEEPALIVE_UPLOAD_MAX_BYTES = 56 * 1024;

export interface UploadTokenRequest {
  readonly roomId: string;
  readonly reconnectToken: string;
  readonly idempotencyKey: string;
  readonly maxBytes: number;
  readonly hasMismatch: boolean;
  readonly anyContributorWithdrawn: boolean;
  readonly header: KrecHeader;
  readonly artifactKind: 'krec' | 'session-save';
  readonly slot?: number | undefined;
  readonly seatGeneration?: number | undefined;
  readonly receiverSlot?: number | undefined;
  readonly segment?: string | undefined;
  readonly trainingReceipt?: string | undefined;
}

export const isSha256Hex = (v: string | null | undefined): v is string =>
  typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

export async function computeSha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') return null;
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const out = new Uint8Array(await subtle.digest('SHA-256', copy));
  let hex = '';
  for (let i = 0; i < out.byteLength; i += 1) hex += (out[i] ?? 0).toString(16).padStart(2, '0');
  return hex;
}

export function makeBoundedSignal(outer: AbortSignal | null, timeoutMs: number): AbortSignal | undefined {
  const hasTimeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
  if (!outer) return hasTimeout ? AbortSignal.timeout(timeoutMs) : undefined;
  if (hasTimeout) {
    const t = AbortSignal.timeout(timeoutMs);
    return typeof AbortSignal.any === 'function' ? AbortSignal.any([outer, t]) : t;
  }
  return outer;
}

/** Fetches `/core/core-manifest.json` once, falling back only to a valid 64-hex `fallbackCoreBuildId`. */
export async function fetchCoreBuildId(
  fetchImpl: typeof fetch,
  fallbackCoreBuildId: string | null = null,
): Promise<string | null> {
  const fallback = isSha256Hex(fallbackCoreBuildId) ? fallbackCoreBuildId : null;
  const ac = new AbortController();
  const signal = makeBoundedSignal(ac.signal, CORE_MANIFEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(
      '/core/core-manifest.json',
      signal ? { cache: 'no-store', signal } : { cache: 'no-store' },
    );
    if (!res.ok) return fallback;
    const parsed = CoreManifestSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.coreBuildId : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Encodes compressed `.krec`, bounding trailing training arrival samples + records
 * to fit within browser `keepalive` body budgets on `pagehide` / room exit.
 */
export function encodeBoundedTrainingGz(
  rec: KrecRecorder,
  header: KrecHeader,
  maxGzBytes = KEEPALIVE_UPLOAD_MAX_BYTES,
): Uint8Array {
  const full = encodeCompressedKrec(rec, 6, header);
  if (full.byteLength <= maxGzBytes) return full;
  const allSamples = rec.getArrivalSamples();
  const allRecords = rec.getRecords();
  if (allSamples.length === 0) {
    throw new Error(`Training .krec (${full.byteLength} B) exceeds keepalive cap (${maxGzBytes} B) without samples`);
  }

  for (let keepCount = Math.max(1, Math.floor(allSamples.length / 2)); ;) {
    const tailSamples = allSamples.slice(-keepCount);
    const minFrame = tailSamples[0]?.frame ?? 0;
    const maxFrame = tailSamples[tailSamples.length - 1]?.frame ?? minFrame;
    const sub = new KrecRecorder(header);
    for (const s of tailSamples) sub.recordArrivalSample(s);
    for (const r of allRecords) {
      if (r.frame >= minFrame && r.frame <= maxFrame) sub.recordInput(r.frame, r.slot, r.input);
    }
    const gz = encodeCompressedKrec(sub, 6, header);
    if (gz.byteLength <= maxGzBytes) return gz;
    if (keepCount <= 1) break;
    keepCount = Math.max(1, Math.floor(keepCount / 2));
  }

  const tiny = new KrecRecorder(header);
  tiny.recordArrivalSample(allSamples[allSamples.length - 1]!);
  const tinyGz = encodeCompressedKrec(tiny, 6, header);
  if (tinyGz.byteLength <= maxGzBytes) return tinyGz;
  throw new Error(`Bounded training .krec (${tinyGz.byteLength} B) still exceeds keepalive cap (${maxGzBytes} B)`);
}

export async function postSignedUpload(
  fetchImpl: typeof fetch,
  req: UploadTokenRequest,
  bytes: Uint8Array,
  opts: {
    readonly lifecycleSignal: AbortSignal;
    readonly abortCheck?: (() => string | null) | undefined;
    readonly keepalive?: boolean | undefined;
  },
): Promise<{ readonly ok: boolean; readonly objectKey: string | null; readonly reason: string | null }> {
  const preErr = opts.abortCheck?.();
  if (preErr) return { ok: false, objectKey: null, reason: preErr };
  const signal = makeBoundedSignal(opts.keepalive ? null : opts.lifecycleSignal, UPLOAD_TIMEOUT_MS);
  try {
    const tokInit: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    };
    if (signal) tokInit.signal = signal;
    if (opts.keepalive) tokInit.keepalive = true;
    const tokRes = await fetchImpl('/api/v2/uploads/token', tokInit);
    if (!tokRes.ok) return { ok: false, objectKey: null, reason: `token-http-${tokRes.status}` };
    const parsed = UploadTokenReplySchema.safeParse(await tokRes.json());
    if (!parsed.success) return { ok: false, objectKey: null, reason: 'invalid-token-response' };
    const midErr = opts.abortCheck?.();
    if (midErr) return { ok: false, objectKey: parsed.data.objectKey, reason: midErr };
    const encodedKey = parsed.data.objectKey.split('/').map(encodeURIComponent).join('/');
    const bodyCopy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    bodyCopy.set(bytes);
    const putInit: RequestInit = {
      method: 'PUT',
      headers: { Authorization: `Bearer ${parsed.data.token}`, 'Content-Type': 'application/gzip' },
      body: bodyCopy,
    };
    if (signal) putInit.signal = signal;
    if (opts.keepalive) putInit.keepalive = true;
    const putRes = await fetchImpl(`/api/v2/uploads/${encodedKey}`, putInit);
    const postErr = opts.abortCheck?.();
    if (postErr) return { ok: false, objectKey: parsed.data.objectKey, reason: postErr };
    return {
      ok: putRes.ok,
      objectKey: parsed.data.objectKey,
      reason: putRes.ok ? null : `put-http-${putRes.status}`,
    };
  } catch (err) {
    return { ok: false, objectKey: null, reason: err instanceof Error ? err.message : 'upload-error' };
  }
}

export interface SharedRmgkKrecBundle {
  readonly raw: Uint8Array;
  readonly gz: Uint8Array;
}

export function encodeSharedRmgkKrecBundle(opts: EncodeRmgkKrecOptions): SharedRmgkKrecBundle {
  const raw = encodeRmgkKrec(opts);
  return { raw, gz: gzipSync(raw, { level: 6 }) };
}

/** Triggers a client download of a `.krec` replay file without `window.*` or `.style.*`. */
export function triggerKrecFileDownload(doc: Document | undefined, matchId: string, bytes: Uint8Array): void {
  if (!doc || typeof doc.createElement !== 'function') return;
  if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: 'application/octet-stream' }));
  const link = doc.createElement('a');
  const safeName = (matchId.replace(/[^A-Za-z0-9._-]/g, '_') || 'replay').slice(0, 96);
  link.href = url;
  link.download = `${safeName}.krec`;
  const host = doc.body ?? doc.documentElement;
  host?.append?.(link);
  link.click();
  link.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
