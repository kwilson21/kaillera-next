import type { RoomView, TrainingConsentStatus } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { DesyncNotice } from '../netcode/rollback-types.ts';
import type { UploadCapturePolicy } from './diagnostics-capture.ts';
import type { ScreenshotCapture } from './diagnostics-v2.ts';
import type { EngineBootInfo } from './engine-session.ts';
import type { KrecRuntimeHandle } from './krec-runtime.ts';
import type { LiveEmulatorStats } from './live-emulator-types.ts';
import type { MatchHistoryBinderHandle } from './match-history-binder.ts';
import type { MatchKrecStore } from './match-krec-store.ts';
import type { ObservabilityBatcherHandle } from './observability-batcher.ts';
import type { RoomTrainingConsentState } from './controls-diagnostics-binders.ts';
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
  readonly apiOrigin?: string | undefined;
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
  readonly soloRequested?: boolean | undefined;
  readonly getSpectatorToken?: (() => string | null) | undefined;
  readonly matchKrecStore?: MatchKrecStore | undefined;
  readonly onMatchKrecUploaded?: ((attemptId: number) => void) | undefined;
}

export interface PlayObservabilityHandle {
  readonly batcher: ObservabilityBatcherHandle;
  readonly krec: KrecRuntimeHandle;
  readonly matchKrecStore: MatchKrecStore;
  readonly matchHistory: MatchHistoryBinderHandle | null;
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
  onRecoveredRemoteInput(attemptId: number, slot: number, frame: number, input: N64Input): void;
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
    onRecoveredRemoteInput: obs.onRecoveredRemoteInput,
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
