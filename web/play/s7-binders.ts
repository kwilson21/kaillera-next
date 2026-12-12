import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import {
  createBrowserGamepadEnv,
  createGamepadManager,
  type GamepadManager,
  type GamepadStorageLike,
} from '../input/gamepad-manager.ts';
import { createRemapWizardBinder, type RemapWizardBinder } from '../input/remap-wizard.ts';
import type {
  ControllerSettingsPanel,
  KeyMap,
  PanelGamepads,
  Switch2PanelBridge,
} from '../ui/controller-settings/model.ts';
import { mountControllerSettingsPanel } from '../ui/controller-settings/panel.ts';
import type { ControllerSettingsVgpBridge } from '../ui/controller-settings/panel-vgp-section.ts';
import {
  startCapturePolicy,
  uploadOgPreview,
  type CapturePolicy,
  type CaptureStorageLike,
  type UploadArtifactResult,
} from './diagnostics-capture.ts';
import { createDiagnosticsMonitor, type DiagnosticsMonitorOptions, type ScreenshotCapture } from './diagnostics-v2.ts';
import type { TrainingConsentChoice } from './dialogs-binder.ts';
import { PLAY_IDS } from './play-ids.ts';
import type { RomSharingBinderHandle, RomSharingUiState } from './rom-sharing-binder.ts';
import {
  mountRomSharingSession,
  type RomSharingControlPort,
  type RomSharingTransfersPort,
} from './rom-sharing-session.ts';
import type { HostShareableRom, RomTransferCoordinator, RomTransferCoordinatorOptions } from './rom-transfer.ts';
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

type ShellBinderPort = Pick<ShellBinder, 'getState' | 'dispatch'> &
  Partial<Pick<ShellBinder, 'getActiveOverlay' | 'isGameplayVisible'>>;

export interface Slice7BindersOptions {
  readonly doc: Document;
  readonly shellBinder?: ShellBinderPort | null | undefined;
  readonly getShellBinder?: (() => ShellBinderPort | null) | undefined;
  readonly location?: { readonly hostname: string; readonly search: string } | undefined;
  readonly isLocalDev?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly localStorage?: (CaptureStorageLike & TrainingStorageLike) | null | undefined;
  readonly sessionStorage?: CaptureStorageLike | null | undefined;
  readonly storageEventTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null | undefined;
  readonly storage?: GamepadStorageLike | undefined;
  readonly gamepadManager?: PanelGamepads | undefined;
  readonly switch2?: Switch2PanelBridge | undefined;
  readonly vgp?: ControllerSettingsVgpBridge | undefined;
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
  readonly captureWorkerFrame?: DiagnosticsMonitorOptions['captureWorkerFrame'];
  readonly isNativePaused?: DiagnosticsMonitorOptions['isNativePaused'];
  readonly isPlaying?: DiagnosticsMonitorOptions['isPlaying'];
  readonly hasOwnRom?: (() => boolean) | undefined;
  readonly transfers?: RomSharingTransfersPort | undefined;
  readonly controlPort?: RomSharingControlPort | undefined;
  readonly getLocalInput?: (() => N64Input | null) | undefined;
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
  readonly remapWizard: RemapWizardBinder;
  getSettingsPanel(): ControllerSettingsPanel | null;
  openControllerSettings(mode?: 'settings' | 'remapping'): ControllerSettingsPanel | null;
  setHostRom(rom: HostShareableRom | null): void;
  onTransportConnected(): void;
  deferUntilConsented(key: string, resume: () => void): boolean;
  onTrainingConsentChoice(choice: TrainingConsentChoice): void;
  syncRoomView(view: RoomView): void;
  syncStats(stats: { readonly frame: number; readonly fps?: number; readonly rollbacks?: number }): void;
  renderRomSharing(state: RomSharingUiState): void;
  uploadOgPreviewFrame(): Promise<UploadArtifactResult | null>;
  dispose(): void;
}

const OG_PREVIEW_INTERVAL_MS = 30_000;
const ZERO_INPUT: N64Input = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };

type WizardGm = Pick<
  GamepadManager,
  | 'getAssignments'
  | 'getDetected'
  | 'hasCustomProfile'
  | 'getDefaultProfile'
  | 'saveGamepadProfile'
  | 'nativeGetGamepads'
>;
function asWizardGamepadManager(gm: PanelGamepads): WizardGm | null {
  const ok =
    'hasCustomProfile' in gm &&
    typeof gm.hasCustomProfile === 'function' &&
    'getDefaultProfile' in gm &&
    typeof gm.getDefaultProfile === 'function';
  // SAFETY: verified runtime presence of `hasCustomProfile` & `getDefaultProfile` alongside `PanelGamepads` methods.
  return ok ? (gm as GamepadManager) : null;
}

/** Unites Stage 7 pure-ESM, strict-CSP Play binders (consent, controller settings, diagnostics/OG, ROM sharing). */
export function mountSlice7Binders(opts: Slice7BindersOptions): Slice7BindersHandle {
  const { doc } = opts;
  const location = opts.location ?? {
    hostname: globalThis.location?.hostname ?? '',
    search: globalThis.location?.search ?? '',
  };
  let disposed = false;
  let latestView: RoomView | null = null;
  let lastFrame = 0;
  let lastOgUploadMs: number | null = null;
  let ogUploadInFlight = false;
  let ogUploadGen = 0;
  let settingsPanel: ControllerSettingsPanel | null = null;
  const detach: Array<() => void> = [];

  const canUploadOgForView = (v: RoomView | null, slot: number | undefined, pol: boolean): v is RoomView => {
    if (!v || v.state !== 'playing' || !v.listed || v.hasPassword || !v.captureAllowed || !pol) return false;
    if (slot === undefined || slot < 0 || slot >= v.seats.length) return false;
    if (v.matchHostSlot !== null && slot === v.matchHostSlot) return true;
    const seatPid = v.seats[slot]?.pid ?? null;
    return seatPid !== null && seatPid === v.roomOwnerId;
  };
  const postOg = (roomId: string, v: RoomView, token: string, bytes: Uint8Array): Promise<UploadArtifactResult> =>
    uploadOgPreview({
      fetchImpl: opts.fetchImpl!,
      roomId,
      reconnectToken: token,
      bytes,
      policy: capturePolicy,
      isHost: true,
      listed: v.listed,
      hasPassword: v.hasPassword,
      roomCaptureAllowed: v.captureAllowed,
    });

  const getShell = (): ShellBinderPort | null =>
    opts.getShellBinder ? opts.getShellBinder() : (opts.shellBinder ?? null);
  const isIngameRemapOpen = (sb: ShellBinderPort): boolean =>
    (sb.getActiveOverlay?.() ?? sb.getState().activeOverlay) === PLAY_IDS.ingameRemap;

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
    opts.getMatchId?.() ?? (latestView?.state === 'playing' ? `${latestView.roomId}-${latestView.attemptId}` : null);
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
    captureWorkerFrame: opts.captureWorkerFrame,
    isNativePaused: opts.isNativePaused,
    isPlaying: opts.isPlaying,
    onLog: opts.onLog,
    onDumpLogs: opts.onDumpLogs,
    onResetCombo: opts.onResetCombo,
    onScreenshot: (shot) => {
      opts.onScreenshot?.(shot);
      const token = opts.getReconnectToken?.();
      const roomId = resolveRoomId();
      if (
        shot.reason !== 'og' &&
        opts.fetchImpl &&
        token &&
        roomId &&
        canUploadOgForView(latestView, opts.getSlot?.(), capturePolicy.allowed())
      ) {
        void postOg(roomId, latestView, token, shot.jpegBytes);
      }
    },
  });

  const romSession = mountRomSharingSession({
    doc,
    transfers: opts.transfers,
    controlPort: opts.controlPort,
    getSlot: opts.getSlot,
    hasOwnRom: opts.hasOwnRom,
    onRomReceived: opts.onRomReceived,
    onSharingToggle: opts.onSharingToggle,
    onRomAccept: opts.onRomAccept,
    onRomCancel: opts.onRomCancel,
    onRomRetry: opts.onRomRetry,
  });

  const baseEnv = createBrowserGamepadEnv({ getRomHash: resolveRomHash });
  const gamepadManager =
    opts.gamepadManager ?? createGamepadManager(opts.storage ? { ...baseEnv, storage: opts.storage } : baseEnv);

  const remapWizard = createRemapWizardBinder({
    doc,
    gamepadManager: asWizardGamepadManager(gamepadManager),
    storage: opts.storage,
    getLocalSlot: () => Math.max(0, opts.getSlot?.() ?? 0),
    onActiveChange: (active) => {
      const sb = !active ? getShell() : null;
      if (sb && isIngameRemapOpen(sb)) sb.dispatch({ type: 'CLOSE_OVERLAY' });
      opts.onRemapActiveChange?.(active);
    },
    onSaved: ({ keyMap }) => void [opts.onKeyMapChanged?.(keyMap), settingsPanel?.refreshGrid()],
    onToast: (message) => opts.onToast?.(message),
  });

  const startRemapWizard = (): void => {
    if (disposed) return;
    if (settingsPanel?.isOpen()) settingsPanel.close();
    const inGame = Boolean(opts.isPlaying?.());
    remapWizard.start(inGame);
    const sb = inGame ? getShell() : null;
    if (sb && !isIngameRemapOpen(sb)) sb.dispatch({ type: 'OPEN_OVERLAY', overlay: PLAY_IDS.ingameRemap });
    opts.onStartRemap?.();
  };

  const rawVgpSel = doc.getElementById(PLAY_IDS.vgpVisibilitySelect);
  // SAFETY: `#v2-vgp-visibility` is a `<select>` element with string `.value` when present in DOM.
  const vgpSel = rawVgpSel && 'value' in rawVgpSel ? (rawVgpSel as HTMLSelectElement) : null;
  const syncVgpSel = (m?: 'auto' | 'show' | 'hide') =>
    void (vgpSel && opts.vgp && (vgpSel.value = m ?? opts.vgp.getVisibilityMode()));
  const panelVgp = opts.vgp && {
    ...opts.vgp,
    setVisibilityMode: (m: 'auto' | 'show' | 'hide') => void [opts.vgp!.setVisibilityMode(m), syncVgpSel(m)],
  };

  const ensureSettingsPanel = (): ControllerSettingsPanel => {
    if (!settingsPanel) {
      settingsPanel = mountControllerSettingsPanel({
        document: doc,
        gamepadManager,
        storage: opts.storage,
        switch2: opts.switch2,
        vgp: panelVgp,
        getSlot: opts.getSlot,
        getRomHash: resolveRomHash,
        onKeyMapChanged: opts.onKeyMapChanged,
        onRemapActiveChange: opts.onRemapActiveChange,
        onStartRemap: startRemapWizard,
        isRemapWizardActive: () => Boolean(opts.isRemapWizardActive?.() || remapWizard.isActive()),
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
      if (panel.isOpen()) panel.close();
      startRemapWizard();
    } else panel.toggle();
    return panel;
  };

  const wireMenu = (id: string, fn?: () => void) =>
    wireClick(id, () => void [getShell()?.dispatch({ type: 'CLOSE_OVERLAY' }), fn?.()]);
  wireClick(PLAY_IDS.overlaySettingsBtn, () => openControllerSettings('settings'));
  wireMenu(PLAY_IDS.toolbarSettings, () => openControllerSettings('settings'));
  wireMenu(PLAY_IDS.toolbarRemap, () => openControllerSettings('remapping'));
  wireMenu(PLAY_IDS.toolbarCustomizeTouch, () => opts.vgp?.openDesignMode());
  if (vgpSel && typeof vgpSel.addEventListener === 'function') {
    syncVgpSel();
    const onVis = () => {
      const v = vgpSel.value;
      if (!disposed && opts.vgp && (v === 'auto' || v === 'show' || v === 'hide')) opts.vgp.setVisibilityMode(v);
    };
    vgpSel.addEventListener('change', onVis);
    detach.push(() => vgpSel.removeEventListener('change', onVis));
  }
  for (const id of [
    PLAY_IDS.toolbarTrainingConsent,
    PLAY_IDS.toolbarDiagnosticImages,
    PLAY_IDS.toolbarLogs,
    PLAY_IDS.toolbarResetCombo,
  ])
    wireMenu(id);

  const uploadOgPreviewFrame = async (): Promise<UploadArtifactResult | null> => {
    if (
      disposed ||
      ogUploadInFlight ||
      !opts.fetchImpl ||
      !canUploadOgForView(latestView, opts.getSlot?.(), capturePolicy.allowed())
    )
      return null;
    if (!opts.getReconnectToken?.()) return null;
    const gen = ogUploadGen;
    ogUploadInFlight = true;
    try {
      const shot = await diagnostics.captureScreenshotAsync('og');
      if (!shot || disposed || !canUploadOgForView(latestView, opts.getSlot?.(), capturePolicy.allowed())) return null;
      lastOgUploadMs = Date.now();
      const token = opts.getReconnectToken?.();
      return token ? await postOg(latestView.roomId, latestView, token, shot.jpegBytes) : null;
    } finally {
      if (gen === ogUploadGen) ogUploadInFlight = false;
    }
  };

  const maybeUploadListedOg = (): void => {
    if (disposed || ogUploadInFlight || !canUploadOgForView(latestView, opts.getSlot?.(), capturePolicy.allowed()))
      return;
    if (lastOgUploadMs !== null && Date.now() - lastOgUploadMs < OG_PREVIEW_INTERVAL_MS) return;
    void uploadOgPreviewFrame();
  };

  const syncRoomView = (view: RoomView): void => {
    if (disposed) return;
    const prevState = latestView?.state;
    latestView = view;
    if (view.state !== 'playing') [lastOgUploadMs, ogUploadInFlight, ogUploadGen] = [null, false, ogUploadGen + 1];
    capturePolicy.setMatch(view.state === 'playing' ? `${view.roomId}-${view.attemptId}` : null);
    romSession.syncRoomView(view);
    consent.setRoomConsentState(
      opts.getRoomConsentState
        ? opts.getRoomConsentState(view)
        : { allPlayersConsented: false, anyContributorWithdrawn: false },
    );
    if (view.state === 'playing' && prevState !== 'playing') maybeUploadListedOg();
  };

  const syncStats = (stats: { readonly frame: number; readonly fps?: number; readonly rollbacks?: number }): void => {
    if (disposed) return;
    const frameChanged = stats.frame !== lastFrame;
    lastFrame = stats.frame;
    if (frameChanged && opts.isPlaying?.()) diagnostics.checkFreeze(opts.getLocalInput?.() ?? ZERO_INPUT);
    maybeUploadListedOg();
  };

  return {
    consent,
    capturePolicy,
    diagnostics,
    romSharing: romSession.romSharing,
    romCoordinator: romSession.romCoordinator,
    remapWizard,
    getSettingsPanel: () => settingsPanel,
    openControllerSettings,
    setHostRom: (rom) => romSession.setHostRom(rom),
    onTransportConnected: () => romSession.onTransportConnected(),
    deferUntilConsented: (key: string, resume: () => void): boolean => (disposed ? false : consent.defer(key, resume)),
    onTrainingConsentChoice: (c: TrainingConsentChoice): void => {
      if (!disposed) consent.applyChoice(c);
    },
    syncRoomView,
    syncStats,
    renderRomSharing: (state: RomSharingUiState): void => romSession.render(state),
    uploadOgPreviewFrame,
    dispose(): void {
      if (disposed) return;
      [disposed, ogUploadInFlight, ogUploadGen] = [true, false, ogUploadGen + 1];
      for (const off of detach.splice(0)) off();
      remapWizard.dispose();
      settingsPanel?.dispose();
      romSession.dispose();
      diagnostics.dispose();
      capturePolicy.dispose();
      consent.dispose();
    },
  };
}
