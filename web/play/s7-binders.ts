import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createBrowserGamepadEnv, createGamepadManager, type GamepadStorageLike } from '../input/gamepad-manager.ts';
import type {
  ControllerSettingsPanel,
  KeyMap,
  PanelGamepads,
  Switch2PanelBridge,
} from '../ui/controller-settings/model.ts';
import { mountControllerSettingsPanel } from '../ui/controller-settings/panel.ts';
import {
  startCapturePolicy,
  uploadOgPreview,
  uploadRoomFrame,
  type CapturePolicy,
  type CaptureStorageLike,
  type UploadArtifactResult,
} from './diagnostics-capture.ts';
import { createDiagnosticsMonitor, type DiagnosticsMonitorOptions, type ScreenshotCapture } from './diagnostics-v2.ts';
import type { TrainingConsentChoice } from './dialogs-binder.ts';
import { PLAY_IDS } from './play-ids.ts';
import { bindRomSharingDom, type RomSharingBinderHandle, type RomSharingUiState } from './rom-sharing-binder.ts';
import { IDLE, RomTransferCoordinator, type RomTransferCoordinatorOptions } from './rom-transfer.ts';
import type { ShellBinder } from './shell-binder.ts';
import {
  startInputTrainingConsent,
  type TrainingAuthorization,
  type TrainingConsentHandle,
  type TrainingStorageLike,
} from './training-consent.ts';

/** Current input-training consent notice revision (aligned with `/api/input-training/consent`). */
export const TRAINING_NOTICE_VERSION = 1;

export interface RoomTrainingConsentState {
  readonly allPlayersConsented: boolean;
  readonly anyContributorWithdrawn: boolean;
}

export interface Slice7BindersOptions {
  readonly doc: Document;
  readonly shellBinder?: Pick<ShellBinder, 'getState' | 'dispatch'> | null | undefined;
  readonly getShellBinder?: (() => Pick<ShellBinder, 'getState' | 'dispatch'> | null) | undefined;
  readonly location?: { readonly hostname: string; readonly search: string } | undefined;
  readonly isLocalDev?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly localStorage?: (CaptureStorageLike & TrainingStorageLike) | null | undefined;
  readonly sessionStorage?: CaptureStorageLike | null | undefined;
  readonly storageEventTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null | undefined;
  readonly storage?: GamepadStorageLike | undefined;
  readonly gamepadManager?: PanelGamepads | undefined;
  readonly switch2?: Switch2PanelBridge | undefined;
  readonly trainingNoticeVersion?: number | undefined;
  readonly randomUuid?: (() => string) | undefined;
  readonly randomBytes?: ((length: number) => Uint8Array) | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly getRoomId?: (() => string | null) | undefined;
  readonly getMatchId?: (() => string | null) | undefined;
  readonly getSlot?: (() => number) | undefined;
  readonly getRomHash?: (() => string | null) | undefined;
  readonly getGameName?: (() => string | null) | undefined;
  readonly getReconnectToken?: (() => string | null) | undefined;
  readonly getCanvas?: DiagnosticsMonitorOptions['getCanvas'];
  readonly getFrame?: DiagnosticsMonitorOptions['getFrame'];
  readonly getAudioState?: DiagnosticsMonitorOptions['getAudioState'];
  readonly sampleRenderHash?: DiagnosticsMonitorOptions['sampleRenderHash'];
  readonly isNativePaused?: DiagnosticsMonitorOptions['isNativePaused'];
  readonly isPlaying?: DiagnosticsMonitorOptions['isPlaying'];
  readonly hasOwnRom?: (() => boolean) | undefined;
  readonly transfers?: RomTransferCoordinatorOptions['transfers'] | undefined;
  readonly onRomReceived?: RomTransferCoordinatorOptions['onRomReceived'];
  readonly getRoomConsentState?: ((view: RoomView) => RoomTrainingConsentState) | undefined;
  readonly onTrainingAuthChange?: ((auth: TrainingAuthorization | undefined) => void) | undefined;
  readonly onKeyMapChanged?: ((keyMap: KeyMap) => void) | undefined;
  readonly onRemapActiveChange?: ((active: boolean) => void) | undefined;
  readonly onStartRemap?: (() => void) | undefined;
  readonly isRemapWizardActive?: (() => boolean) | undefined;
  readonly onToast?: ((message: string) => void) | undefined;
  readonly requestAnimationFrame?: ((cb: () => void) => number) | undefined;
  readonly cancelAnimationFrame?: ((id: number) => void) | undefined;
  readonly onSharingToggle?: ((enabled: boolean) => void) | undefined;
  readonly onRomAccept?: (() => void) | undefined;
  readonly onRomCancel?: (() => void) | undefined;
  readonly onRomRetry?: (() => void) | undefined;
  readonly onLog?: ((line: string) => void) | undefined;
  readonly onScreenshot?: ((shot: ScreenshotCapture) => void) | undefined;
  readonly onDumpLogs?: ((dumpText: string) => void) | undefined;
  readonly onResetCombo?: ((mask: number) => void) | undefined;
}

export interface Slice7BindersHandle {
  readonly consent: TrainingConsentHandle;
  readonly capturePolicy: CapturePolicy;
  readonly diagnostics: ReturnType<typeof createDiagnosticsMonitor>;
  readonly romSharing: RomSharingBinderHandle;
  readonly romCoordinator: RomTransferCoordinator | null;
  getSettingsPanel(): ControllerSettingsPanel | null;
  openControllerSettings(mode?: 'settings' | 'remapping'): ControllerSettingsPanel | null;
  deferUntilConsented(key: string, resume: () => void): boolean;
  onTrainingConsentChoice(choice: TrainingConsentChoice): void;
  syncRoomView(view: RoomView): void;
  syncStats(stats: { readonly frame: number; readonly fps?: number; readonly rollbacks?: number }): void;
  renderRomSharing(state: RomSharingUiState): void;
  uploadOgPreviewFrame(): Promise<UploadArtifactResult | null>;
  dispose(): void;
}

const OG_PREVIEW_INTERVAL_MS = 30_000;

/**
 * Unites Stage 7 pure-ESM, strict-CSP Play binders:
 * - Input-training consent (`startInputTrainingConsent`) + `ShellBinder` dialog host
 * - Lazy Controller Settings & Quick Remap panel (`mountControllerSettingsPanel`)
 * - Diagnostics capture policy + monitor (`createDiagnosticsMonitor`, `#700`/`#702` ready)
 * - In-room ROM sharing UI (`bindRomSharingDom`)
 */
export function mountSlice7Binders(opts: Slice7BindersOptions): Slice7BindersHandle {
  const { doc } = opts;
  const location = opts.location ?? {
    hostname: globalThis.location?.hostname ?? '',
    search: globalThis.location?.search ?? '',
  };
  let disposed = false;
  let latestView: RoomView | null = null;
  let lastFrame = 0;
  let lastOgUploadMs = 0;
  let settingsPanel: ControllerSettingsPanel | null = null;
  const detach: Array<() => void> = [];

  const getShell = (): Pick<ShellBinder, 'getState' | 'dispatch'> | null =>
    opts.getShellBinder ? opts.getShellBinder() : (opts.shellBinder ?? null);

  const wireClick = (id: string, fn: () => void): void => {
    const el = doc.getElementById(id);
    if (!el || typeof el.addEventListener !== 'function') return;
    const onClick = (): void => {
      if (!disposed) fn();
    };
    el.addEventListener('click', onClick);
    detach.push(() => el.removeEventListener('click', onClick));
  };

  const consent = startInputTrainingConsent({
    doc,
    noticeVersion: opts.trainingNoticeVersion ?? TRAINING_NOTICE_VERSION,
    fetchImpl: opts.fetchImpl,
    storage: opts.localStorage,
    storageEventTarget: opts.storageEventTarget,
    randomUuid: opts.randomUuid,
    randomBytes: opts.randomBytes,
    requestTimeoutMs: opts.requestTimeoutMs,
    onAuthorizationChange: opts.onTrainingAuthChange,
    dialogHost: {
      open: () => {
        const sb = getShell();
        if (!sb) return false;
        sb.dispatch({ type: 'OPEN_DIALOG', dialog: PLAY_IDS.trainingConsentDialog });
        return sb.getState().activeDialog === PLAY_IDS.trainingConsentDialog;
      },
      isOpen: () => getShell()?.getState().activeDialog === PLAY_IDS.trainingConsentDialog,
    },
  });

  const capturePolicy = startCapturePolicy({
    doc,
    search: location.search,
    isLocalDev: opts.isLocalDev,
    localStorage: opts.localStorage,
    sessionStorage: opts.sessionStorage,
    storageEventTarget: opts.storageEventTarget,
  });

  const resolveRoomId = (): string | null => opts.getRoomId?.() ?? latestView?.roomId ?? null;
  const resolveMatchId = (): string | null =>
    opts.getMatchId?.() ?? (latestView ? `${latestView.roomId}-${latestView.attemptId}` : null);
  const resolveRomHash = (): string | null => opts.getRomHash?.() ?? latestView?.romSha256 ?? null;

  const diagnostics = createDiagnosticsMonitor({
    doc,
    policy: capturePolicy,
    location,
    localStorage: opts.localStorage,
    getCanvas: opts.getCanvas,
    getFrame: () => opts.getFrame?.() ?? lastFrame,
    getSlot: opts.getSlot,
    getRoomId: resolveRoomId,
    getMatchId: resolveMatchId,
    getAudioState: opts.getAudioState,
    sampleRenderHash: opts.sampleRenderHash,
    isNativePaused: opts.isNativePaused,
    isPlaying: opts.isPlaying,
    onLog: opts.onLog,
    onDumpLogs: opts.onDumpLogs,
    onResetCombo: opts.onResetCombo,
    onScreenshot: (shot) => {
      opts.onScreenshot?.(shot);
      const token = opts.getReconnectToken?.();
      const roomId = resolveRoomId();
      if (shot.reason !== 'og' && opts.fetchImpl && token && roomId && capturePolicy.allowed()) {
        void uploadRoomFrame({
          fetchImpl: opts.fetchImpl,
          roomId,
          reconnectToken: token,
          bytes: shot.jpegBytes,
          policy: capturePolicy,
        });
      }
    },
  });

  let romCoordinator: RomTransferCoordinator | null = null;
  const syncRomUi = (): void => {
    if (disposed || !latestView) return;
    const slot = opts.getSlot?.() ?? -1;
    const mySeat = slot >= 0 ? latestView.seats[slot] : undefined;
    const isHost = latestView.matchHostSlot === slot || (mySeat?.pid != null && mySeat.pid === latestView.roomOwnerId);
    romSharing.render({
      isHost,
      isSpectator: slot < 0,
      hasMatchingRom: opts.hasOwnRom?.() ?? false,
      hostHasRom: Boolean(latestView.romSha256),
      sharingEnabled: romCoordinator?.isSharingEnabled() ?? false,
      receiver: romCoordinator?.getReceiverState() ?? IDLE,
    });
  };
  romCoordinator = opts.transfers
    ? new RomTransferCoordinator({
        transfers: opts.transfers,
        onReceiverStep: () => syncRomUi(),
        onRomReceived: opts.onRomReceived,
      })
    : null;

  const romSharing = bindRomSharingDom({
    doc,
    onSharingToggle: (enabled) => {
      romCoordinator?.setSharingEnabled(enabled);
      opts.onSharingToggle?.(enabled);
      syncRomUi();
    },
    onAccept: () => {
      opts.onRomAccept?.();
      syncRomUi();
    },
    onCancel: () => {
      romCoordinator?.cancel();
      opts.onRomCancel?.();
      syncRomUi();
    },
    onRetry: () => {
      romCoordinator?.retry();
      opts.onRomRetry?.();
      syncRomUi();
    },
  });

  const ensureSettingsPanel = (): ControllerSettingsPanel => {
    if (!settingsPanel) {
      const baseEnv = createBrowserGamepadEnv({ getRomHash: resolveRomHash });
      const gamepadManager =
        opts.gamepadManager ?? createGamepadManager(opts.storage ? { ...baseEnv, storage: opts.storage } : baseEnv);
      settingsPanel = mountControllerSettingsPanel({
        document: doc,
        gamepadManager,
        storage: opts.storage,
        switch2: opts.switch2,
        getSlot: opts.getSlot,
        getRomHash: () => opts.getGameName?.() ?? resolveRomHash(),
        onKeyMapChanged: opts.onKeyMapChanged,
        onRemapActiveChange: opts.onRemapActiveChange,
        onStartRemap: opts.onStartRemap,
        isRemapWizardActive: opts.isRemapWizardActive,
        onToast: opts.onToast,
        requestAnimationFrame: opts.requestAnimationFrame,
        cancelAnimationFrame: opts.cancelAnimationFrame,
      });
    }
    return settingsPanel;
  };

  const openControllerSettings = (mode: 'settings' | 'remapping' = 'settings'): ControllerSettingsPanel | null => {
    if (disposed) return null;
    const panel = ensureSettingsPanel();
    if (mode === 'remapping') {
      panel.open();
      panel.startQuickSetup();
    } else {
      panel.toggle();
    }
    return panel;
  };

  wireClick(PLAY_IDS.overlaySettingsBtn, () => {
    openControllerSettings('settings');
  });
  wireClick(PLAY_IDS.toolbarSettings, () => {
    getShell()?.dispatch({ type: 'CLOSE_OVERLAY' });
    openControllerSettings('settings');
  });
  wireClick(PLAY_IDS.toolbarRemap, () => {
    getShell()?.dispatch({ type: 'CLOSE_OVERLAY' });
    openControllerSettings('remapping');
  });
  for (const id of [
    PLAY_IDS.toolbarTrainingConsent,
    PLAY_IDS.toolbarDiagnosticImages,
    PLAY_IDS.toolbarLogs,
    PLAY_IDS.toolbarResetCombo,
  ]) {
    wireClick(id, () => getShell()?.dispatch({ type: 'CLOSE_OVERLAY' }));
  }

  const uploadOgPreviewFrame = async (): Promise<UploadArtifactResult | null> => {
    if (
      disposed ||
      !latestView ||
      !opts.fetchImpl ||
      latestView.state !== 'playing' ||
      !latestView.listed ||
      latestView.hasPassword ||
      !capturePolicy.allowed() ||
      opts.getSlot?.() !== latestView.matchHostSlot
    ) {
      return null;
    }
    const token = opts.getReconnectToken?.();
    if (!token) return null;
    const shot = diagnostics.captureScreenshot('og');
    if (!shot) return null;
    return uploadOgPreview({
      fetchImpl: opts.fetchImpl,
      roomId: latestView.roomId,
      reconnectToken: token,
      bytes: shot.jpegBytes,
      policy: capturePolicy,
      isHost: true,
      listed: latestView.listed,
      hasPassword: latestView.hasPassword,
    });
  };

  const maybeUploadListedOg = (): void => {
    if (disposed || !latestView || latestView.state !== 'playing' || !latestView.listed || latestView.hasPassword) {
      return;
    }
    if (!capturePolicy.allowed() || opts.getSlot?.() !== latestView.matchHostSlot) return;
    const now = Date.now();
    if (now - lastOgUploadMs < OG_PREVIEW_INTERVAL_MS) return;
    lastOgUploadMs = now;
    void uploadOgPreviewFrame();
  };

  const syncRoomView = (view: RoomView): void => {
    if (disposed) return;
    const prevState = latestView?.state;
    latestView = view;
    if (view.state !== 'playing') lastOgUploadMs = 0;
    capturePolicy.setMatch(`${view.roomId}-${view.attemptId}`);
    romCoordinator?.syncRoomView(view);
    syncRomUi();
    const roomConsent = opts.getRoomConsentState
      ? opts.getRoomConsentState(view)
      : { allPlayersConsented: false, anyContributorWithdrawn: false };
    consent.setRoomConsentState(roomConsent);
    if (view.state === 'playing' && prevState !== 'playing') maybeUploadListedOg();
  };

  const syncStats = (stats: { readonly frame: number; readonly fps?: number; readonly rollbacks?: number }): void => {
    if (disposed) return;
    const frameChanged = stats.frame !== lastFrame;
    lastFrame = stats.frame;
    if (frameChanged && opts.isPlaying?.()) {
      diagnostics.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    }
    maybeUploadListedOg();
  };

  return {
    consent,
    capturePolicy,
    diagnostics,
    romSharing,
    romCoordinator,
    getSettingsPanel: () => settingsPanel,
    openControllerSettings,
    deferUntilConsented: (key: string, resume: () => void): boolean => (disposed ? false : consent.defer(key, resume)),
    onTrainingConsentChoice: (choice: TrainingConsentChoice): void => {
      if (!disposed) consent.applyChoice(choice);
    },
    syncRoomView,
    syncStats,
    renderRomSharing: (state: RomSharingUiState): void => {
      if (!disposed) romSharing.render(state);
    },
    uploadOgPreviewFrame,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const off of detach.splice(0)) off();
      settingsPanel?.dispose();
      romSharing.dispose();
      diagnostics.dispose();
      capturePolicy.dispose();
      consent.dispose();
    },
  };
}
