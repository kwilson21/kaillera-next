import type { RoomView, TrainingConsentStatus } from '../../shared/protocol/room-schemas.ts';
import type { GameplayQualitySummary } from '../netcode/gameplay-quality.ts';
import {
  classifyStatusFromGameplayQuality,
  NetworkQualityHysteresis,
  type NetworkQualityStatus,
} from '../netcode/network-quality.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import { createKrecRuntime } from './krec-runtime.ts';
import { mountMatchHistoryBinder, type MatchHistoryBinderHandle } from './match-history-binder.ts';
import { mountPlayNetsimDev, type DevNetsimHandle } from './netsim-dev.ts';
import { createObservabilityBatcher } from './observability-batcher.ts';
import {
  computeRoomConsentState,
  deriveLocalConsentStatus,
  type PlayObservabilityHandle,
  type PlayObservabilityOptions,
} from './observability-wiring-hooks.ts';

export * from './observability-wiring-hooks.ts';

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
  let endedAttemptId = 0;
  let activeDelay = 0;
  let pendingWarmBoot = false;
  let attemptAnyDeclined = false;
  let attemptStartMs = 0;
  let frames = 0;
  let emulatedFrame = 0;
  let rollbacks = 0;
  let predictions = 0;
  let mismatchCount = 0;
  let firstDivergenceFrame: number | null = null;
  let lastCleanFrame: number | null = null;
  let latestGameplayQuality: GameplayQualitySummary | null = null;
  let latestNetworkQuality: NetworkQualityStatus = 'unknown';
  let lastGqiWindowKey = '';
  const qualityHysteresis = new NetworkQualityHysteresis();

  const rawUa = opts.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : undefined);
  const batcher = createObservabilityBatcher({
    roomId: opts.roomId,
    fetchImpl: opts.fetchImpl,
    apiOrigin: opts.apiOrigin,
    getReconnectToken: opts.getReconnectToken,
    sendBeacon: opts.sendBeacon,
    nowMs,
    nowIso: opts.nowIso,
    randomId: opts.randomId,
    userAgent: rawUa ? rawUa.slice(0, 256) : undefined,
  });

  let matchHistory: MatchHistoryBinderHandle | null = null;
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
    getTrainingReceipt: () => opts.getTrainingConsent?.()?.authorization()?.receipt ?? null,
    getGameName: () => activeView?.romName ?? activeView?.gameId ?? 'N64 Netplay',
    getPlayerNames: () => (activeView ? activeView.seats.map((s) => s.name ?? '') : []),
    onToast: opts.onToast,
    nowIso: opts.nowIso,
    randomId: opts.randomId,
    matchKrecStore: opts.matchKrecStore,
    onMatchKrecUploaded: (attemptId) => {
      opts.onMatchKrecUploaded?.(attemptId);
      void matchHistory?.refresh();
    },
  });
  const matchKrecStore = krec.getMatchKrecStore();
  if (opts.doc && !opts.soloRequested) {
    matchHistory = mountMatchHistoryBinder({
      doc: opts.doc,
      roomId: opts.roomId,
      fetchImpl: opts.fetchImpl,
      matchKrecStore,
      getAuthToken: () => opts.getReconnectToken() ?? opts.getSpectatorToken?.() ?? null,
      onToast: opts.onToast,
    });
  }

  const matchIdFor = (attemptId: number): string => `${opts.roomId}-${attemptId}`;

  const propagateConsent = (next: TrainingConsentStatus, force = false): void => {
    localConsentStatus = next;
    if (next === 'unknown' || (!force && lastSentConsent === next)) return;
    if (opts.sendTrainingConsent(next)) lastSentConsent = next;
  };

  const pushSessionSummary = (): void => {
    if (activeAttemptId <= 0 || !activeView || !latestGameplayQuality) return;
    const slot = opts.getLocalSlot();
    const gq = latestGameplayQuality;
    batcher.setSessionContext({
      matchId: matchIdFor(activeAttemptId),
      attemptId: activeAttemptId,
      slot: slot !== null && slot >= 0 ? slot : 0,
      playerName: opts.getPlayerName?.(),
      mode: activeView.mode,
      summary: {
        networkQuality: latestNetworkQuality,
        gameplayQuality: { ...gq },
      },
    });
  };

  const pushMetricsSnapshot = (endedBy?: string): void => {
    if (activeAttemptId <= 0 || !activeView) return;
    pushSessionSummary();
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
    matchKrecStore,
    matchHistory,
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
      if (view.state === 'lobby' || (view.attemptId > 0 && view.attemptId > endedAttemptId)) {
        endedAttemptId = 0;
      }
      const consentState = computeRoomConsentState(view);

      const slot = opts.getLocalSlot();
      const validSlot = slot !== null && slot >= 0 ? slot : 0;
      if (
        view.state === 'playing' &&
        view.attemptId > 0 &&
        view.attemptId !== prevAttempt &&
        view.attemptId !== endedAttemptId
      ) {
        if (prevAttempt > 0) {
          krec.snapshotCurrentAttempt();
          pushMetricsSnapshot('attempt-switch');
          void krec.flushTrainingOnAttemptEnd();
          void batcher.flush({ endedBy: 'attempt-switch' });
        }
        attemptAnyDeclined = !consentState.allPlayersConsented || consentState.anyContributorWithdrawn;
        krec.noteRoomConsent({
          ...consentState,
          allPlayersConsented: consentState.allPlayersConsented && !attemptAnyDeclined,
        });
        activeAttemptId = view.attemptId;
        activeDelay = Math.max(0, view.delay);
        attemptStartMs = nowMs();
        frames = 0;
        emulatedFrame = 0;
        rollbacks = 0;
        predictions = 0;
        mismatchCount = 0;
        firstDivergenceFrame = null;
        lastCleanFrame = null;
        latestGameplayQuality = null;
        latestNetworkQuality = 'unknown';
        lastGqiWindowKey = '';
        qualityHysteresis.reset();
        const matchId = matchIdFor(view.attemptId);
        const playerCount = Math.max(1, view.seats.filter((s) => s.pid !== null).length);
        batcher.setSessionContext({
          matchId,
          attemptId: view.attemptId,
          slot: validSlot,
          playerName: opts.getPlayerName?.(),
          mode: view.mode,
        });
        const coldBoot = view.sessionSaveHash === null && !pendingWarmBoot;
        pendingWarmBoot = false;
        if (view.romSha256) {
          krec.startAttempt({
            attemptId: view.attemptId,
            matchId,
            romSha256: view.romSha256,
            delay: view.delay,
            playerCount,
            localSlot: validSlot,
            coldBoot,
            mode: view.mode,
          });
        }
        batcher.enqueueClientEvent({ type: 'attempt_started', matchId, slot: validSlot });
      } else {
        if (view.state === 'playing' && (!consentState.allPlayersConsented || consentState.anyContributorWithdrawn)) {
          attemptAnyDeclined = true;
        }
        krec.noteRoomConsent({
          ...consentState,
          allPlayersConsented: consentState.allPlayersConsented && !attemptAnyDeclined,
        });
        if (prevState === 'playing' && view.state === 'lobby' && prevAttempt > 0) {
          krec.snapshotCurrentAttempt();
          pushMetricsSnapshot('match-end');
          void krec.flushTrainingOnAttemptEnd();
          void batcher.flush({ endedBy: 'match-end' });
          activeAttemptId = 0;
        }
      }
      matchHistory?.syncRoomView(view);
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
      if (activeAttemptId > 0) krec.markWarmBoot();
      else pendingWarmBoot = true;
    },
    onLocalInput(attemptId, slot, startFrame, f) {
      if (attemptId === activeAttemptId) {
        const simAtEmit = Math.max(0, startFrame - activeDelay);
        if (simAtEmit > emulatedFrame) emulatedFrame = simAtEmit;
        if (simAtEmit > frames) frames = simAtEmit;
      }
      krec.onLocalInput(attemptId, slot, startFrame, f);
    },
    onRemoteInput(attemptId, slot, frame, input) {
      krec.onRemoteInput(attemptId, slot, frame, input, nowMs(), emulatedFrame);
    },
    onRecoveredRemoteInput(attemptId, slot, frame, input) {
      krec.onRecoveredRemoteInput(attemptId, slot, frame, input);
    },
    onConfirmedHash(attemptId, frame, hash) {
      if (attemptId === activeAttemptId) {
        if (frame > emulatedFrame) emulatedFrame = frame;
        if (frame > frames) frames = frame;
      }
      krec.onConfirmedHash(attemptId, frame, hash);
      if (mismatchCount === 0) lastCleanFrame = frame;
    },
    onStats(stats) {
      if (disposed) return;
      frames = stats.frame;
      if (stats.frame > emulatedFrame) emulatedFrame = stats.frame;
      if (stats.rollbacks > rollbacks) {
        krec.onMarker('rollback', stats.frame, `rb=${stats.rollbacks}`);
      }
      rollbacks = stats.rollbacks;
      if (stats.predictions !== undefined) predictions = stats.predictions;
      if (stats.gameplayQuality) {
        const gq = stats.gameplayQuality;
        latestGameplayQuality = gq;
        const windowKey = `${gq.durationMs}:${gq.forwardTicks}:${gq.profiledTicks}`;
        if (windowKey !== lastGqiWindowKey && gq.durationMs >= 5000 && gq.forwardTicks >= 120) {
          lastGqiWindowKey = windowKey;
          latestNetworkQuality = qualityHysteresis.update(classifyStatusFromGameplayQuality(gq));
        }
      }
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
      endedAttemptId = activeAttemptId;
      krec.snapshotCurrentAttempt();
      pushMetricsSnapshot('match-end');
      void krec.flushTrainingOnAttemptEnd();
      void batcher.flush({ endedBy: 'match-end' });
      activeAttemptId = 0;
    },
    onPageHide() {
      if (disposed) return;
      if (activeAttemptId > 0) {
        krec.snapshotCurrentAttempt({ keepalive: true });
        pushMetricsSnapshot('pagehide');
        void krec.flushTrainingOnAttemptEnd({ exit: true });
      }
      batcher.flushOnPageHide();
    },
    dispose() {
      if (disposed) return;
      if (activeAttemptId > 0) krec.snapshotCurrentAttempt({ keepalive: true });
      disposed = true;
      endedAttemptId = 0;
      pendingWarmBoot = false;
      attemptAnyDeclined = false;
      matchHistory?.dispose();
      krec.dispose();
      batcher.dispose();
    },
  };
}
