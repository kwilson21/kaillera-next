import { gzipSync } from 'fflate';
import type { KrecHeader, KrecLifecycle } from '../../shared/protocol/krec-schemas.ts';
import type { GameMode } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { UploadCapturePolicy } from './diagnostics-capture.ts';
import { setShown } from './dom-visibility.ts';
import {
  computeSha256Hex,
  encodeBoundedTrainingGz,
  encodeSharedRmgkKrecBundle,
  fetchCoreBuildId,
  isSha256Hex,
  postSignedUpload,
  triggerKrecFileDownload,
} from './krec-upload-helpers.ts';
import { encodeCompressedKrec, KrecRecorder, type KrecFrameRecord, type KrecMarkerKind } from './krec-v2.ts';
import { PLAY_IDS } from './play-ids.ts';

export { fetchCoreBuildId } from './krec-upload-helpers.ts';

const SEEN_RING_SLOTS = 4;
const SEEN_RING_CAP = 64;
const ZERO_SHA256 = '0'.repeat(64);

const failOutcome = (lifecycle: KrecLifecycle, reason: string): KrecUploadOutcome => ({
  uploaded: false,
  lifecycle,
  objectKey: null,
  sessionSaveKey: null,
  reason,
});

export interface KrecRuntimeOptions {
  readonly doc?: Document | undefined;
  readonly roomId: string;
  readonly fetchImpl: typeof fetch;
  readonly launchCoreBuildId?: string | null | undefined;
  readonly getReconnectToken: () => string | null;
  readonly capturePolicy?: UploadCapturePolicy | undefined;
  readonly getLocalSlot: () => number | null;
  readonly getSeatGeneration?: (() => number | undefined) | undefined;
  readonly getTrainingReceipt?: (() => string | null | undefined) | undefined;
  readonly getGameName?: (() => string) | undefined;
  readonly getPlayerNames?: (() => readonly string[]) | undefined;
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
  readonly mode?: GameMode | undefined;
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
  onRecoveredRemoteInput(attemptId: number, slot: number, frame: number, input: N64Input): void;
  onConfirmedHash(attemptId: number, frame: number, hash: number): void;
  onMarker(kind: KrecMarkerKind, frame: number, detail?: string): void;
  onDesync(frame?: number): Promise<KrecUploadOutcome>;
  flushTrainingOnAttemptEnd(opts?: { readonly exit?: boolean | undefined }): Promise<KrecUploadOutcome>;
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
  let activeMode: GameMode = 'rollback';
  let coldBoot = true;
  let recordsTruncated = false;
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
  const hasActiveConsent = (): boolean => allPlayersConsented && !attemptAnyWithdrawn && !roomWithdrawn;
  const syncExportButton = (): void => {
    const btn = opts.doc?.getElementById(PLAY_IDS.toolbarExportKrec) ?? null;
    if (!btn) return;
    const eligible =
      !disposed &&
      recorder !== null &&
      hasActiveConsent() &&
      coldBoot &&
      activeMode !== 'streaming' &&
      !recordsTruncated &&
      recorder.getDroppedCounts().records === 0;
    setShown(btn, eligible);
    btn.setAttribute('aria-disabled', String(!eligible));
    btn.setAttribute(
      'title',
      eligible
        ? 'Export full replay (.krec)'
        : activeMode === 'streaming'
          ? 'Replay export is unavailable for streaming matches'
          : recordsTruncated
            ? 'Replay export is unavailable once earliest frames roll out of memory'
            : 'Requires all-player consent on cold boot',
    );
  };
  const noteRecordTruncation = (): void => {
    if (!recordsTruncated && recorder && recorder.getDroppedCounts().records > 0) {
      recordsTruncated = true;
      syncExportButton();
    }
  };

  const recordSeenRemote = (attemptId: number, slot: number, frame: number, input: N64Input): boolean => {
    if (!recorder || attemptId !== activeAttemptId || frame < 0 || slot < 0 || slot > 3) return false;
    const idx = (slot & 3) * SEEN_RING_CAP + (frame & (SEEN_RING_CAP - 1));
    if (seenRemoteFrames[idx] === frame) return false;
    seenRemoteFrames[idx] = frame;
    recorder.recordInput(frame, slot, input);
    noteRecordTruncation();
    return true;
  };

  const uploadLifecycleBundle = async (
    lifecycle: KrecLifecycle,
    optsUpload: {
      readonly segment?: string;
      readonly abortCheck?: () => string | null;
      readonly keepalive?: boolean;
      readonly sharedRecords?: readonly KrecFrameRecord[];
    },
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
    const [token, slot, seatGeneration] = [
      opts.getReconnectToken(),
      opts.getLocalSlot() ?? lSlot,
      opts.getSeatGeneration?.(),
    ];
    if (!token) return failOutcome(lifecycle, 'missing-reconnect-token');
    const trainingReceipt = lifecycle === 'training' ? (opts.getTrainingReceipt?.() ?? null) : null;
    if (lifecycle === 'training' && !trainingReceipt) return failOutcome('training', 'missing-training-receipt');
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
      checkpointHashMode: 'combined',
      createdAtIso: opts.nowIso ? opts.nowIso() : new Date().toISOString(),
    });
    if (pendingSave && !optsUpload.keepalive) {
      await pendingSave;
      if (!saveBytes && attId === activeAttemptId) saveBytes = cachedSessionSave;
    }
    const coreBuildId = await ensureCoreBuildId();
    if (!coreBuildId) return failOutcome(lifecycle, 'missing-core-build-id');
    const preErr = optsUpload.abortCheck?.();
    if (preErr) return failOutcome(lifecycle, preErr);

    const validSlot = Number.isInteger(slot) && slot >= 0 && slot <= 3 ? slot : undefined;
    const uploadOpts = {
      lifecycleSignal: lifecycleAc.signal,
      abortCheck: optsUpload.abortCheck,
      keepalive: optsUpload.keepalive,
    };
    const postPart = (artifactKind: 'session-save' | 'krec', bytes: Uint8Array, hdr: KrecHeader, training: boolean) =>
      postSignedUpload(
        opts.fetchImpl,
        {
          roomId: opts.roomId,
          reconnectToken: token,
          slot: validSlot,
          seatGeneration,
          receiverSlot: training ? validSlot : undefined,
          segment: training ? optsUpload.segment : undefined,
          trainingReceipt: training ? (trainingReceipt ?? undefined) : undefined,
          idempotencyKey: nextIdemKey(`${artifactKind === 'session-save' ? 'save' : 'krec'}-${lifecycle}-${mId}`),
          maxBytes: Math.max(1, bytes.byteLength),
          hasMismatch: mismatch,
          anyContributorWithdrawn: withdrawn,
          artifactKind,
          header: hdr,
        },
        bytes,
        uploadOpts,
      );

    let [sessionSaveHash, sessionSaveKey]: [string | null, string | null] = [null, null];
    if ((lifecycle === 'diagnostics' || lifecycle === 'shared') && saveBytes && saveBytes.byteLength > 0) {
      const saveGz = gzipSync(saveBytes, { level: 6 });
      // Hash the exact compressed bytes stored & verified on PUT /api/v2/uploads/:key.
      sessionSaveHash = await computeSha256Hex(saveGz);
      if (sessionSaveHash) {
        const saveRes = await postPart('session-save', saveGz, makeSnapHeader(coreBuildId, sessionSaveHash), false);
        if (saveRes.ok) sessionSaveKey = saveRes.objectKey;
        else sessionSaveHash = null;
      }
    }

    const header = makeSnapHeader(coreBuildId, sessionSaveHash);
    let krecGz: Uint8Array;
    let sharedRawKrec: Uint8Array | null = null;
    try {
      if (lifecycle === 'shared') {
        const recs = optsUpload.sharedRecords;
        if (!recs && (recordsTruncated || rec.getDroppedCounts().records > 0)) {
          return failOutcome('shared', 'recording-truncated');
        }
        const sharedBundle = encodeSharedRmgkKrecBundle({
          appName: 'Kaillera-Next v2',
          gameName: opts.getGameName?.() || romSha,
          playerNumber: validSlot !== undefined ? validSlot + 1 : 1,
          numPlayers: pCount,
          playerNames: opts.getPlayerNames?.(),
          records: recs ?? rec.getRecords(),
          sessionSaveBytes: saveBytes,
          metadata: { matchId: mId, attemptId: attId, romSha256: romSha, coreBuildId, delay, sessionSaveHash },
        });
        sharedRawKrec = sharedBundle.raw;
        krecGz = sharedBundle.gz;
      } else {
        krecGz = optsUpload.keepalive ? encodeBoundedTrainingGz(rec, header) : encodeCompressedKrec(rec, 6, header);
      }
    } catch (err) {
      return failOutcome(lifecycle, err instanceof Error ? err.message : 'krec-encode-failed');
    }

    const krecRes = await postPart('krec', krecGz, header, lifecycle === 'training');
    if (krecRes.ok && sharedRawKrec) triggerKrecFileDownload(opts.doc, mId, sharedRawKrec);
    return { uploaded: krecRes.ok, lifecycle, objectKey: krecRes.objectKey, sessionSaveKey, reason: krecRes.reason };
  };

  const exportBtn = opts.doc?.getElementById(PLAY_IDS.toolbarExportKrec) ?? null;
  const onExportClick = (): void => void exportSharedReplay();
  if (exportBtn && typeof exportBtn.addEventListener === 'function') exportBtn.addEventListener('click', onExportClick);
  syncExportButton();

  async function exportSharedReplay(): Promise<KrecUploadOutcome> {
    if (!hasActiveConsent()) {
      opts.onToast?.('Replay export requires all-player active consent.', 'warn');
      return failOutcome('shared', 'consent-withdrawn-or-missing');
    }
    if (!coldBoot) {
      opts.onToast?.('Replay export requires a cold-boot match.', 'warn');
      return failOutcome('shared', 'cold-boot-required');
    }
    if (activeMode === 'streaming') {
      opts.onToast?.('Replay export is unavailable for streaming matches.', 'warn');
      return failOutcome('shared', 'streaming-unsupported');
    }
    if (!recorder || recordsTruncated || recorder.getDroppedCounts().records > 0) {
      opts.onToast?.('Replay recording exceeded the in-memory ring and cannot export from boot.', 'warn');
      return failOutcome('shared', 'recording-truncated');
    }
    const sharedRecords = recorder.getRecords();
    if (recorder.getDroppedCounts().records > 0) {
      noteRecordTruncation();
      opts.onToast?.('Replay recording exceeded the in-memory ring and cannot export from boot.', 'warn');
      return failOutcome('shared', 'recording-truncated');
    }
    const res = await uploadLifecycleBundle('shared', {
      sharedRecords,
      abortCheck: () => (!hasActiveConsent() ? 'consent-withdrawn-or-missing' : null),
    });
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
      activeMode = info.mode ?? 'rollback';
      [coldBoot, recordsTruncated, hasMismatch, attemptAnyWithdrawn] = [
        info.coldBoot ?? true,
        false,
        false,
        roomWithdrawn,
      ];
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
        checkpointHashMode: 'combined',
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
      noteRecordTruncation();
    },
    onRemoteInput(attemptId, slot, frame, input, receivedAtMs, emulatedFrameAtArrival) {
      if (!recordSeenRemote(attemptId, slot, frame, input) || !hasActiveConsent() || !recorder) return;
      recorder.recordArrivalSample({
        slot: slot & 3,
        frame,
        input: [input.buttons & 0xffff, input.lx, input.ly, input.cx, input.cy],
        receivedAtMs: Math.max(0, Math.trunc(receivedAtMs)),
        emulatedFrameAtArrival: Math.max(0, Math.trunc(emulatedFrameAtArrival)),
      });
    },
    onRecoveredRemoteInput(attemptId, slot, frame, input) {
      recordSeenRemote(attemptId, slot, frame, input);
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
    async flushTrainingOnAttemptEnd(flushOpts) {
      if (trainingUploaded) return failOutcome('training', 'already-uploaded');
      if (!hasActiveConsent()) {
        return failOutcome('training', 'consent-withdrawn-or-missing');
      }
      if (!recorder || recorder.getArrivalSampleCount() === 0) return failOutcome('training', 'no-arrival-samples');
      trainingUploaded = true;
      segmentSeq += 1;
      const res = await uploadLifecycleBundle('training', {
        segment: `seg-${segmentSeq}`,
        keepalive: flushOpts?.exit === true,
        abortCheck: () => (!hasActiveConsent() ? 'consent-withdrawn-or-missing' : null),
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
