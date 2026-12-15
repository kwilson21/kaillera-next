import { gzipSync } from 'fflate';
import { Sha256HexSchema } from '../../shared/protocol/control-schemas.ts';
import type { KrecHeader, KrecLifecycle } from '../../shared/protocol/krec-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { z } from '../../shared/zod-jitless.ts';
import type { UploadCapturePolicy } from './diagnostics-capture.ts';
import { setShown } from './dom-visibility.ts';
import { encodeCompressedKrec, KrecRecorder, type KrecMarkerKind } from './krec-v2.ts';
import { PLAY_IDS } from './play-ids.ts';

const CoreManifestSchema = z.object({ coreBuildId: Sha256HexSchema });
const UploadTokenReplySchema = z.object({
  token: z.string().min(1),
  objectKey: z.string().min(1),
  retentionDays: z.number().int().min(0),
  sessionSaveKey: z.string().nullable().optional(),
  expiresAtSec: z.number().int().min(0),
});

const CORE_MANIFEST_TIMEOUT_MS = 3_000;
const UPLOAD_TIMEOUT_MS = 8_000;
const SEEN_RING_SLOTS = 4;
const SEEN_RING_CAP = 64;
const ZERO_SHA256 = '0'.repeat(64);

const isSha256Hex = (v: string | null | undefined): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

async function computeSha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') return null;
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const out = new Uint8Array(await subtle.digest('SHA-256', copy));
  let hex = '';
  for (let i = 0; i < out.byteLength; i += 1) hex += (out[i] ?? 0).toString(16).padStart(2, '0');
  return hex;
}

const failOutcome = (lifecycle: KrecLifecycle, reason: string): KrecUploadOutcome => ({
  uploaded: false,
  lifecycle,
  objectKey: null,
  sessionSaveKey: null,
  reason,
});

function makeBoundedSignal(outer: AbortSignal, timeoutMs: number): AbortSignal {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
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
    const res = await fetchImpl('/core/core-manifest.json', { cache: 'no-store', signal });
    if (!res.ok) return fallback;
    const parsed = CoreManifestSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.coreBuildId : fallback;
  } catch {
    return fallback;
  }
}

export interface KrecRuntimeOptions {
  readonly doc?: Document | undefined;
  readonly roomId: string;
  readonly fetchImpl: typeof fetch;
  readonly launchCoreBuildId?: string | null | undefined;
  readonly getReconnectToken: () => string | null;
  readonly capturePolicy?: UploadCapturePolicy | undefined;
  readonly getLocalSlot: () => number | null;
  readonly getSeatGeneration?: (() => number | undefined) | undefined;
  readonly onToast?: ((message: string, tone?: 'warn' | 'info') => void) | undefined;
  readonly nowIso?: (() => string) | undefined;
  readonly randomId?: (() => string) | undefined;
}

export interface KrecAttemptStart {
  readonly attemptId: number;
  readonly matchId: string;
  readonly romSha256: string;
  readonly delay: number;
  readonly playerCount: number;
  readonly localSlot: number;
  readonly coldBoot?: boolean | undefined;
}

export interface KrecUploadOutcome {
  readonly uploaded: boolean;
  readonly lifecycle: KrecLifecycle;
  readonly objectKey: string | null;
  readonly sessionSaveKey: string | null;
  readonly reason: string | null;
}

export interface KrecRuntimeHandle {
  startAttempt(info: KrecAttemptStart): void;
  markWarmBoot(): void;
  noteRoomConsent(state: { readonly allPlayersConsented: boolean; readonly anyContributorWithdrawn: boolean }): void;
  captureSessionSave(
    readSessionSave: (() => Promise<Uint8Array | null> | Uint8Array | null) | undefined,
  ): Promise<void>;
  onLocalInput(attemptId: number, slot: number, startFrame: number, frames: readonly N64Input[]): void;
  onRemoteInput(
    attemptId: number,
    slot: number,
    frame: number,
    input: N64Input,
    receivedAtMs: number,
    emulatedFrameAtArrival: number,
  ): void;
  onConfirmedHash(attemptId: number, frame: number, hash: number): void;
  onMarker(kind: KrecMarkerKind, frame: number, detail?: string): void;
  onDesync(frame?: number): Promise<KrecUploadOutcome>;
  flushTrainingOnAttemptEnd(): Promise<KrecUploadOutcome>;
  exportSharedReplay(): Promise<KrecUploadOutcome>;
  getRecorder(): KrecRecorder | null;
  getAttemptState(): {
    readonly attemptId: number;
    readonly coldBoot: boolean;
    readonly allPlayersConsented: boolean;
    readonly anyContributorWithdrawn: boolean;
    readonly hasMismatch: boolean;
    readonly hasSessionSave: boolean;
  };
  dispose(): void;
}

interface UploadTokenRequest {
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
}

/**
 * Pure-ESM client `.krec` v2 runtime controller:
 * - Zero synchronous compression/hashing/JSON on the 60 Hz step loop
 * - Bounded in-memory buffers via `KrecRecorder`
 * - Enforces all 3 D15 lifecycles (`diagnostics/`, `training/`, `shared/`) + co-uploaded `session-save`
 */
export function createKrecRuntime(opts: KrecRuntimeOptions): KrecRuntimeHandle {
  const lifecycleAc = new AbortController();
  let coreBuildIdPromise: Promise<string | null> | null = null;
  let disposed = false;
  let recorder: KrecRecorder | null = null;
  let activeAttemptId = -1;
  let activeMatchId = '';
  let activeRomSha256 = '';
  let activeDelay = 0;
  let activePlayerCount = 1;
  let activeLocalSlot = -1;
  let coldBoot = true;
  let hasMismatch = false;
  let allPlayersConsented = false;
  let roomWithdrawn = false;
  let attemptAnyWithdrawn = false;
  let cachedSessionSave: Uint8Array | null = null;
  let pendingSaveCapture: Promise<void> | null = null;
  let lastLocalFrame = -1;
  let diagUploaded = false;
  let trainingUploaded = false;
  let segmentSeq = 0;
  let idSeq = 0;
  const seenRemoteFrames = new Int32Array(SEEN_RING_SLOTS * SEEN_RING_CAP).fill(-1);

  const ensureCoreBuildId = () =>
    (coreBuildIdPromise ??= fetchCoreBuildId(opts.fetchImpl, opts.launchCoreBuildId ?? null));
  const nextIdemKey = (prefix: string): string => {
    idSeq += 1;
    const rand = opts.randomId ? opts.randomId() : (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${idSeq}`);
    return `${prefix}-${rand}`.slice(0, 128);
  };
  const syncExportButton = (): void => {
    const btn = opts.doc?.getElementById(PLAY_IDS.toolbarExportKrec) ?? null;
    if (!btn) return;
    const eligible = !disposed && recorder !== null && allPlayersConsented && coldBoot;
    setShown(btn, eligible);
    btn.setAttribute('aria-disabled', String(!eligible));
    btn.setAttribute('title', eligible ? 'Export full replay (.krec)' : 'Requires all-player consent on cold boot');
  };

  const postSignedUpload = async (req: UploadTokenRequest, bytes: Uint8Array, abortCheck?: () => string | null) => {
    const preErr = abortCheck?.();
    if (preErr) return { ok: false, objectKey: null, reason: preErr };
    const signal = makeBoundedSignal(lifecycleAc.signal, UPLOAD_TIMEOUT_MS);
    try {
      const tokRes = await opts.fetchImpl('/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
        signal,
      });
      if (!tokRes.ok) return { ok: false, objectKey: null, reason: `token-http-${tokRes.status}` };
      const parsed = UploadTokenReplySchema.safeParse(await tokRes.json());
      if (!parsed.success) return { ok: false, objectKey: null, reason: 'invalid-token-response' };
      const midErr = abortCheck?.();
      if (midErr) return { ok: false, objectKey: parsed.data.objectKey, reason: midErr };
      const encodedKey = parsed.data.objectKey.split('/').map(encodeURIComponent).join('/');
      const bodyCopy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
      bodyCopy.set(bytes);
      const putRes = await opts.fetchImpl(`/api/v2/uploads/${encodedKey}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${parsed.data.token}`, 'Content-Type': 'application/gzip' },
        body: bodyCopy,
        signal,
      });
      const postErr = abortCheck?.();
      if (postErr) return { ok: false, objectKey: parsed.data.objectKey, reason: postErr };
      return {
        ok: putRes.ok,
        objectKey: parsed.data.objectKey,
        reason: putRes.ok ? null : `put-http-${putRes.status}`,
      };
    } catch (err) {
      return { ok: false, objectKey: null, reason: err instanceof Error ? err.message : 'upload-error' };
    }
  };

  const uploadLifecycleBundle = async (
    lifecycle: KrecLifecycle,
    optsUpload: { readonly segment?: string; readonly abortCheck?: () => string | null },
  ): Promise<KrecUploadOutcome> => {
    const rec = recorder;
    if (disposed || !rec || activeAttemptId <= 0) return failOutcome(lifecycle, 'no-active-recording');
    const [attId, mId, romSha, delay, pCount, lSlot] = [
      activeAttemptId,
      activeMatchId,
      activeRomSha256,
      activeDelay,
      activePlayerCount,
      activeLocalSlot,
    ];
    const [cold, consented, mismatch, withdrawn, pendingSave] = [
      coldBoot,
      allPlayersConsented,
      hasMismatch,
      attemptAnyWithdrawn || roomWithdrawn,
      pendingSaveCapture,
    ];
    let saveBytes = cachedSessionSave;
    const makeSnapHeader = (coreBuildId: string, saveHash: string | null): KrecHeader => ({
      schemaVersion: 2,
      lifecycle,
      matchId: mId,
      attemptId: attId,
      coreBuildId,
      romSha256: romSha,
      sessionSaveHash: saveHash,
      delay: Math.max(0, Math.min(12, delay)),
      playerCount: Math.max(1, Math.min(4, pCount)),
      coldBoot: cold,
      allPlayersConsented: consented,
      createdAtIso: opts.nowIso ? opts.nowIso() : new Date().toISOString(),
    });
    if (pendingSave) {
      await pendingSave;
      if (!saveBytes && attId === activeAttemptId) saveBytes = cachedSessionSave;
    }
    const token = opts.getReconnectToken();
    if (!token) return failOutcome(lifecycle, 'missing-reconnect-token');
    const coreBuildId = await ensureCoreBuildId();
    if (!coreBuildId) return failOutcome(lifecycle, 'missing-core-build-id');
    const preErr = optsUpload.abortCheck?.();
    if (preErr) return failOutcome(lifecycle, preErr);

    const slot = opts.getLocalSlot() ?? lSlot;
    const validSlot = Number.isInteger(slot) && slot >= 0 && slot <= 3 ? slot : undefined;
    const seatGeneration = opts.getSeatGeneration?.();

    let [sessionSaveHash, sessionSaveKey]: [string | null, string | null] = [null, null];
    if ((lifecycle === 'diagnostics' || lifecycle === 'shared') && saveBytes && saveBytes.byteLength > 0) {
      sessionSaveHash = await computeSha256Hex(saveBytes);
      if (sessionSaveHash) {
        const saveGz = gzipSync(saveBytes, { level: 6 });
        const saveRes = await postSignedUpload(
          {
            roomId: opts.roomId,
            reconnectToken: token,
            slot: validSlot,
            seatGeneration,
            idempotencyKey: nextIdemKey(`save-${lifecycle}-${mId}`),
            maxBytes: Math.max(1, saveGz.byteLength),
            hasMismatch: mismatch,
            anyContributorWithdrawn: withdrawn,
            artifactKind: 'session-save',
            header: makeSnapHeader(coreBuildId, sessionSaveHash),
          },
          saveGz,
          optsUpload.abortCheck,
        );
        if (saveRes.ok) sessionSaveKey = saveRes.objectKey;
        else sessionSaveHash = null;
      }
    }

    const header = makeSnapHeader(coreBuildId, sessionSaveHash);
    let krecGz: Uint8Array;
    try {
      krecGz = encodeCompressedKrec(rec, 6, header);
    } catch (err) {
      return failOutcome(lifecycle, err instanceof Error ? err.message : 'krec-encode-failed');
    }

    const krecRes = await postSignedUpload(
      {
        roomId: opts.roomId,
        reconnectToken: token,
        slot: validSlot,
        seatGeneration,
        receiverSlot: lifecycle === 'training' ? validSlot : undefined,
        segment: lifecycle === 'training' ? optsUpload.segment : undefined,
        idempotencyKey: nextIdemKey(`krec-${lifecycle}-${mId}`),
        maxBytes: Math.max(1, krecGz.byteLength),
        hasMismatch: mismatch,
        anyContributorWithdrawn: withdrawn,
        artifactKind: 'krec',
        header,
      },
      krecGz,
      optsUpload.abortCheck,
    );
    return { uploaded: krecRes.ok, lifecycle, objectKey: krecRes.objectKey, sessionSaveKey, reason: krecRes.reason };
  };

  const exportBtn = opts.doc?.getElementById(PLAY_IDS.toolbarExportKrec) ?? null;
  const onExportClick = (): void => void exportSharedReplay();
  if (exportBtn && typeof exportBtn.addEventListener === 'function') exportBtn.addEventListener('click', onExportClick);
  syncExportButton();

  async function exportSharedReplay(): Promise<KrecUploadOutcome> {
    if (!allPlayersConsented || !coldBoot) {
      opts.onToast?.('Replay export requires all-player consent on a cold-boot match.', 'warn');
      return failOutcome('shared', !allPlayersConsented ? 'consent-required' : 'cold-boot-required');
    }
    const res = await uploadLifecycleBundle('shared', {});
    opts.onToast?.(
      res.uploaded ? 'Replay exported (.krec)!' : 'Unable to export replay.',
      res.uploaded ? 'info' : 'warn',
    );
    return res;
  }

  return {
    startAttempt(info) {
      if (disposed || !isSha256Hex(info.romSha256) || info.attemptId <= 0) return;
      [activeAttemptId, activeMatchId, activeRomSha256] = [info.attemptId, info.matchId, info.romSha256];
      [activeDelay, activePlayerCount, activeLocalSlot] = [info.delay, info.playerCount, info.localSlot];
      [coldBoot, hasMismatch, attemptAnyWithdrawn] = [info.coldBoot ?? true, false, roomWithdrawn];
      [cachedSessionSave, pendingSaveCapture, lastLocalFrame] = [null, null, -1];
      [diagUploaded, trainingUploaded, segmentSeq] = [false, false, 0];
      seenRemoteFrames.fill(-1);
      recorder = new KrecRecorder({
        schemaVersion: 2,
        lifecycle: 'diagnostics',
        matchId: info.matchId,
        attemptId: info.attemptId,
        coreBuildId: isSha256Hex(opts.launchCoreBuildId) ? opts.launchCoreBuildId : ZERO_SHA256,
        romSha256: info.romSha256,
        sessionSaveHash: null,
        delay: Math.max(0, Math.min(12, info.delay)),
        playerCount: Math.max(1, Math.min(4, info.playerCount)),
        coldBoot,
        allPlayersConsented,
        createdAtIso: opts.nowIso ? opts.nowIso() : new Date().toISOString(),
      });
      syncExportButton();
    },
    markWarmBoot: () => void [(coldBoot = false), syncExportButton()],
    noteRoomConsent(state) {
      allPlayersConsented = state.allPlayersConsented;
      roomWithdrawn = state.anyContributorWithdrawn;
      if (state.anyContributorWithdrawn && activeAttemptId > 0) attemptAnyWithdrawn = true;
      syncExportButton();
    },
    async captureSessionSave(readSessionSave) {
      if (disposed || typeof readSessionSave !== 'function') return;
      const attemptAtStart = activeAttemptId;
      const run = Promise.resolve()
        .then(() => readSessionSave())
        .then(
          (bytes) => {
            if (!disposed && attemptAtStart === activeAttemptId && bytes && bytes.byteLength > 0) {
              cachedSessionSave = new Uint8Array(bytes);
            }
          },
          () => {},
        )
        .finally(() => {
          if (pendingSaveCapture === run) pendingSaveCapture = null;
        });
      pendingSaveCapture = run;
      await run;
    },
    onLocalInput(attemptId, slot, startFrame, frames) {
      if (!recorder || attemptId !== activeAttemptId) return;
      for (let i = frames.length - 1; i >= 0; i -= 1) {
        const frame = startFrame - i;
        const inp = frames[i];
        if (frame >= 0 && frame > lastLocalFrame && inp) {
          lastLocalFrame = frame;
          recorder.recordInput(frame, slot, inp);
        }
      }
    },
    onRemoteInput(attemptId, slot, frame, input, receivedAtMs, emulatedFrameAtArrival) {
      if (!recorder || attemptId !== activeAttemptId || frame < 0 || slot < 0 || slot > 3) return;
      const idx = (slot & 3) * SEEN_RING_CAP + (frame & (SEEN_RING_CAP - 1));
      if (seenRemoteFrames[idx] === frame) return;
      seenRemoteFrames[idx] = frame;
      recorder.recordInput(frame, slot, input);
      if (allPlayersConsented && !attemptAnyWithdrawn && !roomWithdrawn) {
        recorder.recordArrivalSample({
          slot: slot & 3,
          frame,
          input: [input.buttons & 0xffff, input.lx, input.ly, input.cx, input.cy],
          receivedAtMs: Math.max(0, Math.trunc(receivedAtMs)),
          emulatedFrameAtArrival: Math.max(0, Math.trunc(emulatedFrameAtArrival)),
        });
      }
    },
    onConfirmedHash: (attemptId, frame, hash) => {
      if (recorder && attemptId === activeAttemptId && frame >= 0) recorder.recordCheckpoint(frame, hash >>> 0, 0);
    },
    onMarker: (kind, frame, detail) => recorder?.recordMarker(kind, frame, detail),
    async onDesync() {
      hasMismatch = true;
      if (diagUploaded) return failOutcome('diagnostics', 'already-uploaded');
      if (opts.capturePolicy && !opts.capturePolicy.allowed()) return failOutcome('diagnostics', 'capture-opted-out');
      diagUploaded = true;
      const startRev = opts.capturePolicy?.revision;
      const res = await uploadLifecycleBundle('diagnostics', {
        abortCheck: () =>
          opts.capturePolicy && (!opts.capturePolicy.allowed() || opts.capturePolicy.revision !== startRev)
            ? 'capture-opted-out'
            : null,
      });
      if (!res.uploaded) diagUploaded = false;
      return res;
    },
    async flushTrainingOnAttemptEnd() {
      if (trainingUploaded) return failOutcome('training', 'already-uploaded');
      if (!allPlayersConsented || attemptAnyWithdrawn || roomWithdrawn) {
        return failOutcome('training', 'consent-withdrawn-or-missing');
      }
      if (!recorder || recorder.getArrivalSampleCount() === 0) return failOutcome('training', 'no-arrival-samples');
      trainingUploaded = true;
      segmentSeq += 1;
      const res = await uploadLifecycleBundle('training', {
        segment: `seg-${segmentSeq}`,
        abortCheck: () =>
          !allPlayersConsented || attemptAnyWithdrawn || roomWithdrawn ? 'consent-withdrawn-or-missing' : null,
      });
      if (!res.uploaded) trainingUploaded = false;
      return res;
    },
    exportSharedReplay,
    getRecorder: () => recorder,
    getAttemptState: () => ({
      attemptId: activeAttemptId,
      coldBoot,
      allPlayersConsented,
      anyContributorWithdrawn: attemptAnyWithdrawn || roomWithdrawn,
      hasMismatch,
      hasSessionSave: cachedSessionSave !== null && cachedSessionSave.byteLength > 0,
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      lifecycleAc.abort();
      if (exportBtn && typeof exportBtn.removeEventListener === 'function')
        exportBtn.removeEventListener('click', onExportClick);
      recorder = null;
      cachedSessionSave = null;
      syncExportButton();
    },
  };
}
