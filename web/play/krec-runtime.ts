import { gzipSync } from 'fflate';
import type { KrecHeader, KrecLifecycle } from '../../shared/protocol/krec-schemas.ts';
import type { GameMode } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { UploadCapturePolicy } from './diagnostics-capture.ts';
import {
  computeSha256Hex,
  encodeBoundedTrainingGz,
  fetchCoreBuildId,
  isSha256Hex,
  postSignedUpload,
  triggerKrecFileDownload,
} from './krec-upload-helpers.ts';
import { encodeCompressedKrec, KrecRecorder, type KrecFrameRecord, type KrecMarkerKind } from './krec-v2.ts';
import {
  buildKrecAttemptHeader,
  createMatchKrecStore,
  encodeSharedLifecycleBundle,
  resetAttemptState,
  snapshotAndMaybeUploadMatchKrec,
  syncToolbarExportButton,
  validateSharedExportPrecondition,
  type KrecRuntimeAttemptFields,
  type MatchKrecStore,
} from './match-krec-store.ts';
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
  readonly matchKrecStore?: MatchKrecStore | undefined;
  readonly onMatchKrecUploaded?: ((attemptId: number) => void) | undefined;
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
  snapshotCurrentAttempt(opts?: { readonly keepalive?: boolean | undefined }): void;
  getMatchKrecStore(): MatchKrecStore;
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
  const matchKrecStore = opts.matchKrecStore ?? createMatchKrecStore();
  let coreBuildIdPromise: Promise<string | null> | null = null;
  let resolvedCoreBuildId: string | null = isSha256Hex(opts.launchCoreBuildId) ? opts.launchCoreBuildId : null;
  let disposed = false;
  let exportInFlight = false;
  let recorder: KrecRecorder | null = null;
  let pendingSaveCapture: Promise<void> | null = null;
  let [lastLocalFrame, diagUploaded, trainingUploaded, segmentSeq, idSeq] = [-1, false, false, 0, 0];
  let roomWithdrawn = false;
  const seenRemoteFrames = new Int32Array(SEEN_RING_SLOTS * SEEN_RING_CAP).fill(-1);
  const st: KrecRuntimeAttemptFields = {
    attemptId: -1,
    matchId: '',
    romSha256: '',
    delay: 0,
    playerCount: 1,
    localSlot: -1,
    mode: 'rollback',
    coldBoot: true,
    recordsTruncated: false,
    hasMismatch: false,
    allPlayersConsented: false,
    attemptAnyWithdrawn: false,
    cachedSessionSave: null,
  };

  const ensureCoreBuildId = () =>
    (coreBuildIdPromise ??= fetchCoreBuildId(opts.fetchImpl, opts.launchCoreBuildId ?? null).then((id) => {
      if (id) resolvedCoreBuildId = id;
      return id;
    }));
  const prefetchCoreBuildId = (): void => {
    if (!resolvedCoreBuildId && st.attemptId > 0 && hasActiveConsent() && st.coldBoot && st.mode !== 'streaming') {
      void ensureCoreBuildId();
    }
  };
  const nextIdemKey = (prefix: string): string => {
    idSeq += 1;
    const rand = opts.randomId ? opts.randomId() : (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${idSeq}`);
    return `${prefix}-${rand}`.slice(0, 128);
  };
  const hasActiveConsent = (): boolean => st.allPlayersConsented && !st.attemptAnyWithdrawn && !roomWithdrawn;
  const syncExportButton = (): void =>
    syncToolbarExportButton(opts.doc?.getElementById(PLAY_IDS.toolbarExportKrec) ?? null, {
      disposed,
      hasRecorder: recorder !== null,
      hasActiveConsent: hasActiveConsent(),
      coldBoot: st.coldBoot,
      activeMode: st.mode,
      recordsTruncated: st.recordsTruncated,
      droppedRecords: recorder?.getDroppedCounts().records ?? 0,
    });
  const snapshotCurrentAttempt = (snapOpts?: { readonly keepalive?: boolean | undefined }): void => {
    if (disposed || st.attemptId <= 0) return;
    snapshotAndMaybeUploadMatchKrec({
      ...st,
      store: matchKrecStore,
      recorder,
      localSlot: opts.getLocalSlot() ?? st.localSlot,
      coreBuildId: resolvedCoreBuildId,
      anyContributorWithdrawn: st.attemptAnyWithdrawn || roomWithdrawn,
      gameName: opts.getGameName?.() ?? st.romSha256,
      playerNames: opts.getPlayerNames?.() ?? [],
      sessionSaveBytes: st.cachedSessionSave,
      roomId: opts.roomId,
      fetchImpl: opts.fetchImpl,
      getReconnectToken: opts.getReconnectToken,
      keepalive: snapOpts?.keepalive,
      onUploaded: opts.onMatchKrecUploaded,
    });
  };
  const noteRecordTruncation = (): void => {
    if (!st.recordsTruncated && recorder && recorder.getDroppedCounts().records > 0) {
      st.recordsTruncated = true;
      syncExportButton();
    }
  };

  const recordSeenRemote = (attemptId: number, slot: number, frame: number, input: N64Input): boolean => {
    if (!recorder || attemptId !== st.attemptId || frame < 0 || slot < 0 || slot > 3) return false;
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
    if (disposed || !rec || st.attemptId <= 0) return failOutcome(lifecycle, 'no-active-recording');
    const snap = { ...st, withdrawn: st.attemptAnyWithdrawn || roomWithdrawn, pendingSave: pendingSaveCapture };
    const [token, slot, seatGeneration] = [
      opts.getReconnectToken(),
      opts.getLocalSlot() ?? snap.localSlot,
      opts.getSeatGeneration?.(),
    ];
    if (!token) return failOutcome(lifecycle, 'missing-reconnect-token');
    const trainingReceipt = lifecycle === 'training' ? (opts.getTrainingReceipt?.() ?? null) : null;
    if (lifecycle === 'training' && !trainingReceipt) return failOutcome('training', 'missing-training-receipt');
    let saveBytes = snap.cachedSessionSave;
    const makeSnapHeader = (coreBuildId: string, sessionSaveHash: string | null): KrecHeader =>
      buildKrecAttemptHeader({
        lifecycle,
        matchId: snap.matchId,
        attemptId: snap.attemptId,
        coreBuildId,
        romSha256: snap.romSha256,
        sessionSaveHash,
        delay: snap.delay,
        playerCount: snap.playerCount,
        coldBoot: snap.coldBoot,
        allPlayersConsented: snap.allPlayersConsented,
        createdAtIso: opts.nowIso ? opts.nowIso() : new Date().toISOString(),
      });
    if (snap.pendingSave && !optsUpload.keepalive) {
      await snap.pendingSave;
      if (!saveBytes && snap.attemptId === st.attemptId) saveBytes = st.cachedSessionSave;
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
          idempotencyKey: nextIdemKey(
            `${artifactKind === 'session-save' ? 'save' : 'krec'}-${lifecycle}-${snap.matchId}`,
          ),
          maxBytes: Math.max(1, bytes.byteLength),
          hasMismatch: snap.hasMismatch,
          anyContributorWithdrawn: snap.withdrawn,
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
        if (!recs && (st.recordsTruncated || rec.getDroppedCounts().records > 0)) {
          return failOutcome('shared', 'recording-truncated');
        }
        const sharedBundle = encodeSharedLifecycleBundle({
          ...snap,
          gameName: opts.getGameName?.() || snap.romSha256,
          validSlot,
          playerNames: opts.getPlayerNames?.(),
          records: recs ?? rec.getRecords(),
          sessionSaveBytes: saveBytes,
          coreBuildId,
          sessionSaveHash,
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
    if (krecRes.ok && sharedRawKrec) triggerKrecFileDownload(opts.doc, snap.matchId, sharedRawKrec);
    return { uploaded: krecRes.ok, lifecycle, objectKey: krecRes.objectKey, sessionSaveKey, reason: krecRes.reason };
  };

  const exportBtn = opts.doc?.getElementById(PLAY_IDS.toolbarExportKrec) ?? null;
  const onExportClick = (): void => void exportSharedReplay();
  if (exportBtn && typeof exportBtn.addEventListener === 'function') exportBtn.addEventListener('click', onExportClick);
  syncExportButton();

  async function exportSharedReplay(): Promise<KrecUploadOutcome> {
    if (exportInFlight) return failOutcome('shared', 'export-in-flight');
    const check = validateSharedExportPrecondition({
      recorder,
      hasActiveConsent: hasActiveConsent(),
      coldBoot: st.coldBoot,
      activeMode: st.mode,
      recordsTruncated: st.recordsTruncated,
    });
    if (!check.ok) {
      if (check.truncatedNow) noteRecordTruncation();
      opts.onToast?.(check.message, 'warn');
      return failOutcome('shared', check.reason);
    }
    exportInFlight = true;
    try {
      const res = await uploadLifecycleBundle('shared', {
        sharedRecords: check.records,
        abortCheck: () => (!hasActiveConsent() ? 'consent-withdrawn-or-missing' : null),
      });
      opts.onToast?.(
        res.uploaded ? 'Replay exported (.krec)!' : 'Unable to export replay.',
        res.uploaded ? 'info' : 'warn',
      );
      return res;
    } finally {
      exportInFlight = false;
    }
  }

  return {
    startAttempt(info) {
      if (disposed || !isSha256Hex(info.romSha256) || info.attemptId <= 0) return;
      resetAttemptState(st, info, roomWithdrawn);
      prefetchCoreBuildId();
      [pendingSaveCapture, lastLocalFrame, diagUploaded, trainingUploaded, segmentSeq] = [null, -1, false, false, 0];
      seenRemoteFrames.fill(-1);
      recorder = new KrecRecorder(
        buildKrecAttemptHeader({
          lifecycle: 'diagnostics',
          matchId: info.matchId,
          attemptId: info.attemptId,
          coreBuildId: isSha256Hex(opts.launchCoreBuildId) ? opts.launchCoreBuildId : ZERO_SHA256,
          romSha256: info.romSha256,
          sessionSaveHash: null,
          delay: info.delay,
          playerCount: info.playerCount,
          coldBoot: st.coldBoot,
          allPlayersConsented: st.allPlayersConsented,
          createdAtIso: opts.nowIso ? opts.nowIso() : new Date().toISOString(),
        }),
      );
      syncExportButton();
    },
    markWarmBoot: () => void [(st.coldBoot = false), syncExportButton()],
    noteRoomConsent(state) {
      st.allPlayersConsented = state.allPlayersConsented;
      roomWithdrawn = state.anyContributorWithdrawn;
      if (state.anyContributorWithdrawn && st.attemptId > 0) st.attemptAnyWithdrawn = true;
      prefetchCoreBuildId();
      syncExportButton();
    },
    async captureSessionSave(readSessionSave) {
      if (disposed || typeof readSessionSave !== 'function') return;
      const attemptAtStart = st.attemptId;
      const run = Promise.resolve()
        .then(() => readSessionSave())
        .then(
          (bytes) => {
            if (!disposed && attemptAtStart === st.attemptId && bytes && bytes.byteLength > 0) {
              st.cachedSessionSave = new Uint8Array(bytes);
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
      if (!recorder || attemptId !== st.attemptId) return;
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
      if (recorder && attemptId === st.attemptId && frame >= 0) recorder.recordCheckpoint(frame, hash >>> 0, 0);
    },
    onMarker: (kind, frame, detail) => recorder?.recordMarker(kind, frame, detail),
    async onDesync() {
      st.hasMismatch = true;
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
      if (!hasActiveConsent()) return failOutcome('training', 'consent-withdrawn-or-missing');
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
    snapshotCurrentAttempt,
    getMatchKrecStore: () => matchKrecStore,
    getRecorder: () => recorder,
    getAttemptState: () => ({
      attemptId: st.attemptId,
      coldBoot: st.coldBoot,
      allPlayersConsented: st.allPlayersConsented,
      anyContributorWithdrawn: st.attemptAnyWithdrawn || roomWithdrawn,
      hasMismatch: st.hasMismatch,
      hasSessionSave: st.cachedSessionSave !== null && st.cachedSessionSave.byteLength > 0,
    }),
    dispose() {
      if (disposed) return;
      snapshotCurrentAttempt({ keepalive: true });
      disposed = true;
      lifecycleAc.abort();
      if (exportBtn && typeof exportBtn.removeEventListener === 'function')
        exportBtn.removeEventListener('click', onExportClick);
      recorder = null;
      st.cachedSessionSave = null;
      syncExportButton();
    },
  };
}
