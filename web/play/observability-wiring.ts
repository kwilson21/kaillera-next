import type { RoomView, TrainingConsentStatus } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { UploadCapturePolicy } from './diagnostics-capture.ts';
import type { ScreenshotCapture } from './diagnostics-v2.ts';
import type { EngineBootInfo } from './engine-session.ts';
import { createKrecRuntime, type KrecRuntimeHandle } from './krec-runtime.ts';
import type { LiveEmulatorStats } from './live-emulator-types.ts';
import { mountPlayNetsimDev, type DevNetsimHandle } from './netsim-dev.ts';
import { createObservabilityBatcher, type ObservabilityBatcherHandle } from './observability-batcher.ts';
import type { RoomTrainingConsentState } from './s7-binders.ts';
import type { TrainingAuthorization, TrainingPreference } from './training-consent.ts';

/** Computes authoritative room-level training consent state from `RoomView`. */
export function computeRoomConsentState(view: RoomView): RoomTrainingConsentState {
  const anyContributorWithdrawn = Boolean(
    view.anyContributorWithdrawn || view.seats.some((s) => s.pid !== null && s.trainingConsent === 'withdrawn'),
  );
  const occupied = view.seats.filter((s) => s.pid !== null);
  const allPlayersConsented = Boolean(
    view.captureAllowed &&
    occupied.length > 0 &&
    !anyContributorWithdrawn &&
    occupied.every((s) => s.trainingConsent === 'consented'),
  );
  return { allPlayersConsented, anyContributorWithdrawn };
}

/** Projects local training preference + active authorization into a wire `TrainingConsentStatus`. */
export function deriveLocalConsentStatus(
  pref: TrainingPreference | null,
  auth: TrainingAuthorization | undefined,
  prevStatus: TrainingConsentStatus = 'unknown',
): TrainingConsentStatus {
  if (auth && pref?.state === 'sharing') return 'consented';
  if (pref?.state === 'withdrawing' || prevStatus === 'consented') return 'withdrawn';
  if (pref?.state === 'off') return 'declined';
  return 'unknown';
}

export interface PlayObservabilityOptions {
  readonly doc?: Document | undefined;
  readonly roomId: string;
  readonly fetchImpl: typeof fetch;
  readonly launchCoreBuildId?: string | null | undefined;
  readonly getReconnectToken: () => string | null;
  readonly getLocalSlot: () => number | null;
  readonly getPlayerName?: (() => string | undefined) | undefined;
  readonly sendTrainingConsent: (consent: TrainingConsentStatus) => boolean;
  readonly getCapturePolicy?: (() => UploadCapturePolicy | undefined) | undefined;
  readonly getTrainingConsent?:
    | (() =>
        | { authorization(): TrainingAuthorization | undefined; getPreference(): TrainingPreference | null }
        | undefined)
    | undefined;
  readonly onToast?: ((message: string, tone?: 'warn' | 'info') => void) | undefined;
  readonly sendBeacon?: ((url: string, data: Blob) => boolean) | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly nowIso?: (() => string) | undefined;
  readonly randomId?: (() => string) | undefined;
  readonly userAgent?: string | undefined;
}

export interface PlayObservabilityHandle {
  readonly batcher: ObservabilityBatcherHandle;
  readonly krec: KrecRuntimeHandle;
  getRoomConsentState(view: RoomView): RoomTrainingConsentState;
  getLocalConsentStatus(): TrainingConsentStatus;
  onJoined(): void;
  onTrainingAuthChange(auth: TrainingAuthorization | undefined): void;
  onTrainingConsentChoice(choice: 'share' | 'decline'): void;
  syncRoomView(view: RoomView): void;
  onCoreReady(bootInfo: EngineBootInfo | null, readSessionSave?: () => Promise<Uint8Array | null>): void;
  onRestoredSnapshot(): void;
  onLocalInput(attemptId: number, slot: number, startFrame: number, frames: readonly N64Input[]): void;
  onRemoteInput(attemptId: number, slot: number, frame: number, input: N64Input): void;
  onConfirmedHash(attemptId: number, frame: number, hash: number): void;
  onStats(stats: LiveEmulatorStats): void;
  onStalled(waitingSlots: readonly number[], elapsedMs: number): void;
  onDesyncNotice(notice: DesyncNotice): void;
  onResyncCompleted(frame: number): void;
  onBootRejected(attemptId: number | null): void;
  onError(code: string, message: string): void;
  onLog(line: string): void;
  onScreenshot(shot: ScreenshotCapture): void;
  onEndMatch(): void;
  onPageHide(): void;
  dispose(): void;
}

/** Projects `PlayObservabilityHandle` into `mountLiveEmulator` callback hooks, composing caller hooks. */
export function buildEmulatorObservabilityHooks(
  obs: PlayObservabilityHandle,
  getEmulator: () => {
    getBootInfo?: () => EngineBootInfo | null;
    readSessionSave?: () => Promise<Uint8Array | null>;
  } | null,
  extra?: {
    readonly onCoreReady?: () => void;
    readonly onResyncCompleted?: (frame: number) => void;
    readonly onBootRejected?: (attemptId: number | null) => void;
    readonly onStats?: (s: LiveEmulatorStats) => void;
  },
) {
  return {
    onCoreReady: () => {
      extra?.onCoreReady?.();
      obs.onCoreReady(
        getEmulator()?.getBootInfo?.() ?? null,
        () => getEmulator()?.readSessionSave?.() ?? Promise.resolve(null),
      );
    },
    onResyncCompleted: (f: number) => {
      extra?.onResyncCompleted?.(f);
      obs.onResyncCompleted(f);
    },
    onBootRejected: (id: number | null) => {
      extra?.onBootRejected?.(id);
      obs.onBootRejected(id);
    },
    onStats: (s: LiveEmulatorStats) => {
      extra?.onStats?.(s);
      obs.onStats(s);
    },
    onLocalInput: obs.onLocalInput,
    onRemoteInput: obs.onRemoteInput,
    onConfirmedHash: obs.onConfirmedHash,
    onStalled: obs.onStalled,
    onError: obs.onError,
  };
}

/** Projects `PlayObservabilityHandle` into `mountSlice7Binders` consent & diagnostics hooks. */
export function buildS7ObservabilityHooks(obs: PlayObservabilityHandle) {
  return {
    getRoomConsentState: obs.getRoomConsentState,
    onTrainingAuthChange: (a: TrainingAuthorization | undefined) => obs.onTrainingAuthChange(a),
    onLog: (l: string) => obs.onLog(l),
    onScreenshot: (s: ScreenshotCapture) => obs.onScreenshot(s),
  };
}

export interface PlayDevAndObsBundle {
  readonly netsimDev: DevNetsimHandle;
  readonly observability: PlayObservabilityHandle;
}

/** Mounts both dev-only `_knNetsim` (loopback opt-in) and `PlayObservabilityHandle` for `mountPlayV2Dom`. */
export function mountPlayDevAndObs(
  opts: PlayObservabilityOptions & { readonly coordinator: TransportAdapter; readonly search: string },
): PlayDevAndObsBundle {
  const netsimDev = mountPlayNetsimDev({
    inner: opts.coordinator,
    location: { hostname: globalThis.location?.hostname ?? '', search: opts.search },
  });
  return { netsimDev, observability: mountPlayObservability(opts) };
}

/** Binds `input` on volume slider plus global `blur` and `pagehide` handlers under an `AbortSignal`. */
export function bindPlayWindowEvents(opts: {
  readonly doc: Document;
  readonly volumeSliderId: string;
  readonly signal: AbortSignal;
  readonly onVolume: (val: number) => void;
  readonly onBlur: () => void;
  readonly onPageHide: () => void;
}): void {
  const volSlider = opts.doc.getElementById(opts.volumeSliderId);
  volSlider?.addEventListener(
    'input',
    () => {
      if (typeof HTMLInputElement !== 'undefined' && volSlider instanceof HTMLInputElement)
        opts.onVolume(Number(volSlider.value));
    },
    { signal: opts.signal },
  );
  globalThis.addEventListener('blur', opts.onBlur, { signal: opts.signal });
  globalThis.addEventListener('pagehide', opts.onPageHide, { signal: opts.signal });
}

/** Coordinates client `.krec` v2 lifecycles, observability batching, and room consent propagation. */
export function mountPlayObservability(opts: PlayObservabilityOptions): PlayObservabilityHandle {
  const nowMs = opts.nowMs ?? (() => Date.now());
  let disposed = false;
  let localConsentStatus: TrainingConsentStatus = 'unknown';
  let lastSentConsent: TrainingConsentStatus | null = null;
  let activeView: RoomView | null = null;
  let activeAttemptId = 0;
  let attemptStartMs = 0;
  let frames = 0;
  let rollbacks = 0;
  let predictions = 0;
  let mismatchCount = 0;
  let firstDivergenceFrame: number | null = null;
  let lastCleanFrame: number | null = null;

  const rawUa = opts.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : undefined);
  const batcher = createObservabilityBatcher({
    roomId: opts.roomId,
    fetchImpl: opts.fetchImpl,
    getReconnectToken: opts.getReconnectToken,
    sendBeacon: opts.sendBeacon,
    nowMs,
    nowIso: opts.nowIso,
    randomId: opts.randomId,
    userAgent: rawUa ? rawUa.slice(0, 256) : undefined,
  });

  const krec = createKrecRuntime({
    doc: opts.doc,
    roomId: opts.roomId,
    fetchImpl: opts.fetchImpl,
    launchCoreBuildId: opts.launchCoreBuildId,
    getReconnectToken: opts.getReconnectToken,
    capturePolicy: {
      allowed: () => opts.getCapturePolicy?.()?.allowed() ?? false,
      get revision() {
        return opts.getCapturePolicy?.()?.revision ?? 0;
      },
      onChange: (fn) => opts.getCapturePolicy?.()?.onChange?.(fn) ?? (() => {}),
    },
    getLocalSlot: opts.getLocalSlot,
    getSeatGeneration: () => {
      const slot = opts.getLocalSlot();
      return slot !== null ? activeView?.seats[slot]?.seatGeneration : undefined;
    },
    onToast: opts.onToast,
    nowIso: opts.nowIso,
    randomId: opts.randomId,
  });

  const matchIdFor = (attemptId: number): string => `${opts.roomId}-${attemptId}`;

  const propagateConsent = (next: TrainingConsentStatus, force = false): void => {
    localConsentStatus = next;
    if (next === 'unknown' || (!force && lastSentConsent === next)) return;
    if (opts.sendTrainingConsent(next)) lastSentConsent = next;
  };

  const pushMetricsSnapshot = (endedBy?: string): void => {
    if (activeAttemptId <= 0 || !activeView) return;
    const slot = opts.getLocalSlot();
    const peerCount = activeView.seats.filter((s) => s.pid !== null && s.sealedAtFrame === null).length;
    batcher.updateMatchMetrics({
      matchId: matchIdFor(activeAttemptId),
      attemptId: activeAttemptId,
      slot: slot !== null && slot >= 0 ? slot : undefined,
      mode: activeView.mode,
      peerCount: Math.max(1, Math.min(4, peerCount || 1)),
      frames,
      durationSec: attemptStartMs > 0 ? Math.max(0, (nowMs() - attemptStartMs) / 1000) : 0,
      endedBy,
      mismatchCount,
      firstDivergenceFrame,
      lastCleanFrame,
      rollbacks,
      predictions,
      gameplayDiagnosis: mismatchCount > 0 ? 'desync-detected' : 'clean',
    });
  };

  return {
    batcher,
    krec,
    getRoomConsentState: computeRoomConsentState,
    getLocalConsentStatus: () => {
      const tc = opts.getTrainingConsent?.();
      if (!tc) return localConsentStatus;
      return deriveLocalConsentStatus(tc.getPreference(), tc.authorization(), localConsentStatus);
    },
    onJoined() {
      if (disposed) return;
      const tc = opts.getTrainingConsent?.();
      const status = tc
        ? deriveLocalConsentStatus(tc.getPreference(), tc.authorization(), localConsentStatus)
        : localConsentStatus;
      propagateConsent(status, true);
    },
    onTrainingAuthChange(auth) {
      if (disposed) return;
      const pref = opts.getTrainingConsent?.()?.getPreference() ?? null;
      propagateConsent(deriveLocalConsentStatus(pref, auth, localConsentStatus));
    },
    onTrainingConsentChoice(choice) {
      if (disposed) return;
      if (choice === 'decline') {
        const next: TrainingConsentStatus = localConsentStatus === 'consented' ? 'withdrawn' : 'declined';
        propagateConsent(next);
      } else {
        const tc = opts.getTrainingConsent?.();
        if (tc?.authorization()) propagateConsent('consented');
      }
    },
    syncRoomView(view) {
      if (disposed) return;
      const prevState = activeView?.state ?? null;
      const prevAttempt = activeAttemptId;
      activeView = view;
      krec.noteRoomConsent(computeRoomConsentState(view));

      const slot = opts.getLocalSlot();
      const validSlot = slot !== null && slot >= 0 ? slot : 0;
      if (view.state === 'playing' && view.attemptId > 0 && view.attemptId !== prevAttempt) {
        if (prevAttempt > 0) {
          pushMetricsSnapshot('attempt-switch');
          void krec.flushTrainingOnAttemptEnd();
          void batcher.flush({ endedBy: 'attempt-switch' });
        }
        activeAttemptId = view.attemptId;
        attemptStartMs = nowMs();
        frames = 0;
        rollbacks = 0;
        predictions = 0;
        mismatchCount = 0;
        firstDivergenceFrame = null;
        lastCleanFrame = null;
        const matchId = matchIdFor(view.attemptId);
        const playerCount = Math.max(1, view.seats.filter((s) => s.pid !== null).length);
        batcher.setSessionContext({
          matchId,
          attemptId: view.attemptId,
          slot: validSlot,
          playerName: opts.getPlayerName?.(),
          mode: view.mode,
        });
        if (view.romSha256) {
          krec.startAttempt({
            attemptId: view.attemptId,
            matchId,
            romSha256: view.romSha256,
            delay: view.delay,
            playerCount,
            localSlot: validSlot,
            coldBoot: true,
          });
        }
        batcher.enqueueClientEvent({ type: 'attempt_started', matchId, slot: validSlot });
      } else if (prevState === 'playing' && view.state === 'lobby' && prevAttempt > 0) {
        pushMetricsSnapshot('match-end');
        void krec.flushTrainingOnAttemptEnd();
        void batcher.flush({ endedBy: 'match-end' });
        activeAttemptId = 0;
      }
    },
    onCoreReady(bootInfo, readSessionSave) {
      if (disposed) return;
      if (readSessionSave && activeAttemptId > 0) void krec.captureSessionSave(readSessionSave);
      if (bootInfo && bootInfo.attemptId > 0) {
        const slot = opts.getLocalSlot();
        batcher.enqueueClientEvent({
          type: 'emulator_booted',
          matchId: matchIdFor(bootInfo.attemptId),
          slot: slot !== null && slot >= 0 ? slot : undefined,
          meta: { delay: bootInfo.delayFrames, mode: bootInfo.mode },
        });
      }
    },
    onRestoredSnapshot() {
      krec.markWarmBoot();
    },
    onLocalInput(attemptId, slot, startFrame, f) {
      if (attemptId === activeAttemptId && startFrame > frames) frames = startFrame;
      krec.onLocalInput(attemptId, slot, startFrame, f);
    },
    onRemoteInput(attemptId, slot, frame, input) {
      krec.onRemoteInput(attemptId, slot, frame, input, nowMs(), frames);
    },
    onConfirmedHash(attemptId, frame, hash) {
      if (attemptId === activeAttemptId && frame > frames) frames = frame;
      krec.onConfirmedHash(attemptId, frame, hash);
      if (mismatchCount === 0) lastCleanFrame = frame;
    },
    onStats(stats) {
      if (disposed) return;
      frames = stats.frame;
      if (stats.rollbacks > rollbacks) {
        krec.onMarker('rollback', stats.frame, `rb=${stats.rollbacks}`);
      }
      rollbacks = stats.rollbacks;
      if (stats.predictions !== undefined) predictions = stats.predictions;
      pushMetricsSnapshot();
    },
    onStalled(waitingSlots, elapsedMs) {
      if (disposed) return;
      krec.onMarker('stall', frames, `slots=${waitingSlots.join(',')} ms=${elapsedMs}`);
      if (activeAttemptId > 0) {
        const slot = opts.getLocalSlot();
        batcher.enqueueClientEvent({
          type: 'stall',
          matchId: matchIdFor(activeAttemptId),
          slot: slot !== null && slot >= 0 ? slot : undefined,
          meta: { frame: frames, elapsedMs },
        });
      }
    },
    onDesyncNotice(notice) {
      if (disposed) return;
      mismatchCount += 1;
      if (firstDivergenceFrame === null) firstDivergenceFrame = notice.frame;
      pushMetricsSnapshot();
      const matchId = matchIdFor(notice.attemptId);
      const slot = opts.getLocalSlot();
      const validSlot = slot !== null && slot >= 0 ? slot : undefined;
      batcher.enqueueClientEvent({
        type: 'desync',
        matchId,
        slot: validSlot,
        meta: { frame: notice.frame, remoteSlot: notice.remoteSlot },
      });
      void batcher.recordDesyncEvent({
        matchId,
        attemptId: notice.attemptId,
        slot: validSlot,
        frame: notice.frame,
        field: 'rdram',
        trigger: 'confirmed-hash',
        hashes: {
          local: notice.localRdramHash,
          remote: notice.remoteRdramHash,
          remoteSlot: notice.remoteSlot,
        },
      });
      void krec.onDesync(notice.frame);
    },
    onResyncCompleted(frame) {
      if (disposed) return;
      krec.markWarmBoot();
      krec.onMarker('resync', frame);
      if (activeAttemptId > 0) {
        const slot = opts.getLocalSlot();
        batcher.enqueueClientEvent({
          type: 'resync',
          matchId: matchIdFor(activeAttemptId),
          slot: slot !== null && slot >= 0 ? slot : undefined,
          meta: { frame },
        });
      }
    },
    onBootRejected(attemptId) {
      if (disposed) return;
      const slot = opts.getLocalSlot();
      batcher.enqueueClientEvent({
        type: 'boot_rejected',
        matchId: attemptId && attemptId > 0 ? matchIdFor(attemptId) : undefined,
        slot: slot !== null && slot >= 0 ? slot : undefined,
      });
      void batcher.flush();
    },
    onError(code, message) {
      if (disposed) return;
      const slot = opts.getLocalSlot();
      batcher.enqueueClientEvent({
        type: code,
        message: message.slice(0, 512),
        matchId: activeAttemptId > 0 ? matchIdFor(activeAttemptId) : undefined,
        slot: slot !== null && slot >= 0 ? slot : undefined,
      });
      void batcher.flush();
    },
    onLog(line) {
      batcher.enqueueLog(line, 'log');
    },
    onScreenshot(shot) {
      if (disposed || activeAttemptId <= 0 || (shot.reason !== 'desync' && shot.reason !== 'freeze')) return;
      if (!(opts.getCapturePolicy?.()?.allowed() ?? false)) return;
      void batcher.uploadScreenshot({
        matchId: matchIdFor(activeAttemptId),
        attemptId: activeAttemptId,
        frame: shot.frame,
        reason: shot.reason,
        jpegBytes: shot.jpegBytes,
        slot: shot.slot >= 0 ? shot.slot : undefined,
      });
    },
    onEndMatch() {
      if (disposed || activeAttemptId <= 0) return;
      pushMetricsSnapshot('match-end');
      void krec.flushTrainingOnAttemptEnd();
      void batcher.flush({ endedBy: 'match-end' });
      activeAttemptId = 0;
    },
    onPageHide() {
      if (disposed) return;
      if (activeAttemptId > 0) {
        pushMetricsSnapshot('pagehide');
        void krec.flushTrainingOnAttemptEnd();
      }
      batcher.flushOnPageHide();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      krec.dispose();
      batcher.dispose();
    },
  };
}
