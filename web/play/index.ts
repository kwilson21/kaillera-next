import '../../shared/zod-jitless.ts';
import { createAudioRingSab, SabAudioRing } from '../audio/sab-audio-ring.ts';
import { createInputSab } from '../input/input-sab.ts';
import { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
import type { ControlTransferManager } from '../transport/control-transfer-manager.ts';
import type { RoomTransportCoordinator } from '../transport/room-transport-coordinator.ts';
import { RoomWsClient, WS_CONNECT_DEADLINE_MS } from '../transport/room-ws-client.ts';
import type { SfuProviderKind, SfuTransportAdapter } from '../transport/sfu-adapter.ts';
import { queryPlayUiDom, wrapBrowserWebSocket } from './dom-bindings.ts';
import { setShown } from './dom-visibility.ts';
import { mountGamepadUiBinder } from './gamepad-ui-binder.ts';
import * as hostReturn from './host-return-runtime.ts';
import * as hostRom from './host-rom-info.ts';
import type { StorageLike } from './host-settings.ts';
import type { HostSettingsBinderHandle } from './host-settings-binder.ts';
import { parsePlayLaunchParams } from './launch-params.ts';
import { mountLiveEmulator, type LiveEmulatorHandle } from './live-emulator.ts';
import { IndexedDbMatchSaveBackend, MatchSaveStore, type VerifiedMatchSave } from './match-save-v2.ts';
import { createNoticesBinder, type NoticesBinderHandle } from './notices-binder.ts';
import { mountPlayChromeRuntime, type PlayChromeRuntimeHandle } from './play-chrome-runtime.ts';
import { PLAY_IDS } from './play-ids.ts';
import { bindPlayUiDom, PlayUiViewModel, type PlayUiState } from './play-ui.ts';
import { createRoomConnectGuards } from './room-connect-guards.ts';
import { resolveSealFrontier } from './seal-sync.ts';
import * as s3b from './s3b-binders.ts';
import { mountSlice6Binders, type Slice6BindersHandle } from './s6-binders.ts';
import { mountSlice7Binders, type Slice7BindersHandle } from './s7-binders.ts';
import { PlaySessionController } from './session-controller.ts';
import { fetchSfuCredentials } from './sfu-credentials.ts';
import { createShellBinder, type ShellBinder } from './shell-binder.ts';
import { getShellWait, startShellWait, type ShellWaitId } from './shell-waits.ts';
import { createBrowserViewerTarget, mountStreamingRuntime, type StreamingRuntimeHandle } from './streaming-runtime.ts';
import { createRoomSfuConnector, mountPlayTransport } from './transport-runtime.ts';
import { bindViewportDom, type ViewportBinderHandle } from './viewport-binder.ts';

/** Dispatches the pinned recovery event for `waitId` through `shellBinder` when a deadline trips. */
export function recoverShellWait(shellBinder: ShellBinder | null, waitId: ShellWaitId): void {
  shellBinder?.dispatch({ type: getShellWait(waitId).recoveryEvent });
}

/** Reports clipboard confirmation or fallback URL to both `#status-line` and a visible `#toast-container` toast. */
export function reportCopyStatusToast(
  msg: string,
  setStatus: (text: string) => void,
  noticesBinder: Pick<NoticesBinderHandle, 'showToast'>,
): void {
  setStatus(msg);
  const warn = msg.includes('Copy manually') || msg.includes('failed') || msg.startsWith('Copy ');
  noticesBinder.showToast(msg, warn ? 'warn' : 'info', 'clipboard');
}

export { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
export { parsePlayLaunchParams, type PlayLaunchParams } from './launch-params.ts';
export { fetchSfuCredentials };
export async function createSfuTransport(
  provider: SfuProviderKind,
  localSlot: number,
  onRemoteSyncError?: (message: string) => void,
): Promise<SfuTransportAdapter> {
  return provider === 'livekit'
    ? new (await import('../transport/livekit-adapter.ts')).LiveKitAdapter({ localSlot })
    : new (await import('../transport/cf-realtime-adapter.ts')).CfRealtimeAdapter({ localSlot, onRemoteSyncError });
}

export interface MountedPlayApp {
  readonly viewModel: PlayUiViewModel;
  readonly controller: PlaySessionController;
  readonly matchSaveStore: MatchSaveStore;
  readonly transport: DeferredSfuTransport;
  readonly coordinator: RoomTransportCoordinator;
  readonly transfers: ControlTransferManager;
  isAudioMuted(): boolean;
  saveMatchCheckpoint(frame: number, snapshotBytes: Uint8Array): Promise<boolean>;
  showFatalError(message: string): void;
  dispose(): void;
}

export interface MountPlayV2Options {
  readonly fetchImpl?: typeof fetch;
  readonly navigate?: ((url: string) => void) | undefined;
  readonly onGestureAck?: (() => void) | undefined;
  readonly storage?: StorageLike | null | undefined;
  readonly onRestoredSnapshot?: (record: VerifiedMatchSave) => void;
  readonly getHighestContiguousFrame?: (departedSlot: number) => number;
}

export async function mountPlayV2Dom(
  doc: Document = globalThis.document,
  opts: MountPlayV2Options = {},
): Promise<MountedPlayApp | null> {
  const elements = queryPlayUiDom(doc);
  if (!elements) return null;

  const [search, origin] = [globalThis.location?.search ?? '', globalThis.location?.origin ?? ''];
  const launch = parsePlayLaunchParams(search, globalThis.location?.hash ?? '');
  hostReturn.stripReturnParamsFromLocation();
  const s3 = s3b.prepSlice3(doc, origin, launch, opts, () => wsClientRef);
  const slice3Binders = s3b.mountSlice3Binders(s3.options);
  void slice3Binders.siteMeta.loadVersion();
  const watchOnly =
    !slice3Binders.support.verdict.supported &&
    launch.role === 'spectator' &&
    slice3Binders.support.verdict.canWatchInstead;
  if (!slice3Binders.support.verdict.supported) {
    if (!watchOnly) {
      for (const id of [PLAY_IDS.overlay, PLAY_IDS.game, PLAY_IDS.gameLoading, PLAY_IDS.toolbar])
        setShown(doc.getElementById(id), false);
      elements.statusLine.textContent = slice3Binders.support.verdict.detail;
      return null;
    }
    setShown(doc.getElementById(PLAY_IDS.unsupportedBrowser), false);
  }
  const soloRequested = new URLSearchParams(search).get('solo') === '1';
  const identityPlan = hostReturn.resolveInitialIdentityPlan(search, launch, soloRequested);
  let [activePid, isLeaving] = [identityPlan.pid, false];
  const goHome = opts.navigate ?? ((u: string) => globalThis.location?.replace?.(u));
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const wsUrl = `${globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${globalThis.location.host}/api/v2/rooms/${encodeURIComponent(launch.roomId)}/ws`;
  const [inputSab, audioSab] = watchOnly ? [null, null] : [createInputSab(), createAudioRingSab(8192)];
  const [audioRing, transport] = [new SabAudioRing(audioSab), new DeferredSfuTransport()];
  const playTransport = mountPlayTransport({
    sfu: transport,
    fetchImpl,
    roomId: launch.roomId,
    localPid: activePid,
    getLocalPid: () => activePid,
    getReconnectToken: () => wsClientRef?.getReconnectToken() ?? null,
  });
  const { coordinator, transfers } = playTransport;
  const matchSaveStore = new MatchSaveStore({ backend: new IndexedDbMatchSaveBackend() });
  let [audioMuted, lastStatsFrame, resyncCount, lastAttempt] = [false, 0, 0, 0];
  let lastSnapshot: { frame: number; bytes: Uint8Array } | null = null;
  let [viewModel, controllerRef]: [PlayUiViewModel | null, PlaySessionController | null] = [null, null];
  let [wsClientRef, liveEmulator]: [RoomWsClient | null, LiveEmulatorHandle | null] = [null, null];
  let [streamingRuntime, hostCanvas]: [StreamingRuntimeHandle | null, HTMLCanvasElement | null] = [null, null];
  let [shellBinder, hostSettingsBinder]: [ShellBinder | null, HostSettingsBinderHandle | null] = [null, null];
  let [s6BindersRef, s7BindersRef]: [Slice6BindersHandle | null, Slice7BindersHandle | null] = [null, null];
  let chromeRuntime: PlayChromeRuntimeHandle | null = null;
  let gamepadUi: ReturnType<typeof mountGamepadUiBinder> | null = null;
  const hostRomSync = hostRom.createHostRomRuntime(
    doc,
    () => wsClientRef,
    () => activePid,
  );
  const connectGuards = createRoomConnectGuards({
    get localPid() {
      return activePid;
    },
    getShellBinder: () => shellBinder,
    onHostWaitChange: (waiting) => chromeRuntime?.syncHostWait(waiting),
    setStatus: (msg) => viewModel?.setStatusMessage(msg),
    onFatalError: (message) => enterFatalError(message),
  });
  const enterFatalError = (message: string): void => {
    [connectGuards, gamepadUi, streamingRuntime, liveEmulator, s7BindersRef].forEach((d) => d?.dispose());
    [playTransport, chromeRuntime].forEach((d) => d?.dispose());
    [gamepadUi, streamingRuntime, liveEmulator] = [null, null, null];
    [wsClientRef, controllerRef].forEach((c) => c?.close());
    s6BindersRef?.showFatalError(message);
  };
  const ensureSfuConnected = createRoomSfuConnector({
    roomId: launch.roomId,
    get pid() {
      return activePid;
    },
    role: launch.role,
    sfuProvider: launch.sfuProvider,
    fetchImpl,
    transport,
    playTransport,
    getReconnectToken: () => wsClientRef?.getReconnectToken() ?? null,
    createTransport: (provider, slot) => createSfuTransport(provider, slot, (msg) => connectGuards.handleSfuError(msg)),
    onConnected: (slot, provider) => {
      streamingRuntime?.handleTransportState('connected');
      s7BindersRef?.onTransportConnected();
      viewModel?.setStatusMessage(`Connected to ${provider} SFU on P${slot + 1}.`);
    },
    onError: (msg) => void [streamingRuntime?.handleTransportState('disconnected'), connectGuards.handleSfuError(msg)],
  });
  const wsClient = (wsClientRef = new RoomWsClient({
    url: wsUrl,
    pid: activePid,
    name: s3.initialName,
    role: launch.role,
    sfuOnlyPreferred: launch.sfuOnlyPreferred,
    initialReconnectToken: identityPlan.initialToken,
    capabilities: ['rollback-v2', 'manual-resync'],
    createWebSocket: wrapBrowserWebSocket,
    connectDeadlineMs: WS_CONNECT_DEADLINE_MS,
    scheduleReconnect: connectGuards.scheduleWsReconnect,
    onReconnectingChange: (reconnecting) => chromeRuntime?.syncReconnecting(reconnecting),
    onJoined: (info) => hostReturn.persistJoinedReturnTokens(launch.roomId, activePid, info),
    onRoomView: (view) => {
      if (view.attemptId !== lastAttempt) [lastAttempt, resyncCount] = [view.attemptId, 0];
      connectGuards.clearWsReconnectTimer();
      connectGuards.syncOwnerGrace(view);
      viewModel?.applyRoomView(view);
      playTransport.syncRoomView(view);
      coordinator.syncRoomView(view, activePid);
      hostRomSync.onRoomView(view);
      liveEmulator?.applyRoomView(view);
      streamingRuntime?.syncRoomView(view);
      shellBinder?.syncFromRoomView(view, liveEmulator?.hasRom() ?? false);
      chromeRuntime?.syncRoomView(view);
      hostSettingsBinder?.syncFromRoomView(view);
      s3b.syncRoomRoster(slice3Binders.roster, view, activePid, view.state === 'lobby' && isSpectator() && !watchOnly);
      gamepadUi?.vgpRuntime.syncSpectator(isSpectator());
      gamepadUi?.sync();
      s6BindersRef?.syncRoomMeta(view);
      s7BindersRef?.syncRoomView(view);
      ensureSfuConnected(view);
      playTransport.turnIce.syncRoomView(view);
      if (view.sfuPeers) void transport.syncRemotePeers(view.sfuPeers);
    },
    onSealRequest: (req) =>
      void resolveSealFrontier({
        req,
        queryLiveFrontier: liveEmulator ? (slot, attemptId) => liveEmulator!.queryFrontier(slot, attemptId) : null,
        getFallbackFrontier: opts.getHighestContiguousFrame,
        getSnapshotFrame: () => lastSnapshot?.frame ?? null,
        reportSeal: (a, d, f) => controllerRef?.reportDepartedSlotSeal(a, d, f),
      }),
    onError: (c, m) =>
      hostReturn.badTok(c)
        ? hostReturn.recoverInvalid(c, m, doc, launch, activePid, wsClient, shellBinder, viewModel, enterFatalError)
        : connectGuards.handleWsError(c, m),
  }));
  coordinator.attachSignalPort(wsClient);
  const isSpectator = (): boolean => !soloRequested && controller.getLocalSlot() === null;
  const isStreamReceiver = () => /^(watcher|stream-guest)$/.test(streamingRuntime?.getSnapshot().session.role ?? '');
  const controller = (controllerRef = new PlaySessionController({
    localPid: activePid,
    wsClient,
    transport: coordinator,
    inputSab,
    audioSab,
    callbacks: { onDesyncBanner: (n) => viewModel?.applyDesyncNotice(n) },
  }));
  const saveMatchCheckpoint = async (frame: number, snapshotBytes: Uint8Array): Promise<boolean> => {
    lastSnapshot = { frame, bytes: snapshotBytes };
    const v = controller.getLatestView();
    const [romSha256, coreBuildId] = [v?.romSha256 ?? launch.romSha256, launch.coreBuildId];
    if (!romSha256 || !coreBuildId) return false;
    await matchSaveStore.save({
      roomId: launch.roomId,
      matchId: `${launch.roomId}-${v?.attemptId ?? 0}`,
      attemptId: v?.attemptId ?? 0,
      mode: v?.mode ?? 'rollback',
      delay: v?.delay ?? 2,
      frame,
      romSha256,
      coreBuildId,
      sessionSaveHash: v?.sessionSaveHash ?? null,
      snapshotBytes,
    });
    return true;
  };
  viewModel = new PlayUiViewModel({
    controller,
    onManualResyncClick: () => void liveEmulator?.requestManualResync?.(),
    onAudioMuteChange: (m) =>
      void [(audioMuted = m), isStreamReceiver() ? streamingRuntime?.setMediaMuted(m) : liveEmulator?.setAudioMuted(m)],
    onAudioFlush: () => audioRing.flush(),
    onResumeSavedMatch: (meta) =>
      void matchSaveStore
        .load({ roomId: meta.roomId, romSha256: meta.romSha256, coreBuildId: meta.coreBuildId })
        .then((record) => {
          if (!record) return void viewModel?.setStatusMessage('Saved match expired before restore.');
          audioRing.flush();
          lastSnapshot = { frame: record.meta.frame, bytes: record.snapshotBytes };
          opts.onRestoredSnapshot?.(record);
          viewModel?.setStatusMessage(`Restored saved match snapshot at frame ${record.meta.frame}.`);
        })
        .catch(() => viewModel?.setStatusMessage('Unable to load saved match snapshot.')),
    onDiscardSavedMatch: (meta) => void matchSaveStore.deleteRoom(meta.roomId).catch(() => undefined),
    onLeave: () => {
      isLeaving = true;
      for (const d of [streamingRuntime, liveEmulator, connectGuards, gamepadUi, chromeRuntime]) d?.dispose();
      for (const d of [s7BindersRef, playTransport]) d?.dispose();
      [streamingRuntime, liveEmulator, gamepadUi, s7BindersRef] = [null, null, null, null];
      hostReturn.leaveCleanup(launch.roomId, activePid, shellBinder, playSiteChrome, matchSaveStore);
      goHome('/');
    },
  });
  const unbindDom = bindPlayUiDom(viewModel, elements);
  const ac = new AbortController();
  const volSlider = doc.getElementById(PLAY_IDS.audioVolume);
  const onVol = () => {
    if (typeof HTMLInputElement !== 'undefined' && volSlider instanceof HTMLInputElement && isStreamReceiver())
      streamingRuntime?.setMediaVolume(Number(volSlider.value));
  };
  volSlider?.addEventListener('input', onVol, { signal: ac.signal });
  const onPageHide = () =>
    lastSnapshot && void saveMatchCheckpoint(lastSnapshot.frame, lastSnapshot.bytes).catch(() => {});
  globalThis.addEventListener('blur', () => controller.handleWindowBlur(), { signal: ac.signal });
  globalThis.addEventListener('pagehide', onPageHide, { signal: ac.signal });
  const unbindBeforeUnload = hostReturn.guardUnload(() => (isLeaving || soloRequested ? null : shellBinder));
  if (launch.romSha256 && launch.coreBuildId) {
    const m = await matchSaveStore
      .peek({ roomId: launch.roomId, romSha256: launch.romSha256, coreBuildId: launch.coreBuildId })
      .catch(() => null);
    if (m) viewModel.setSavedMatchPrompt(m);
  }
  let playSiteChrome: ReturnType<typeof s3b.mountPlaySiteChrome> | null = null;
  const noticesBinder = createNoticesBinder({ doc });
  noticesBinder.placeNotices(true);
  const applyIdentity = (nextPid: string, nextToken: string | null): void =>
    hostReturn.applyIdentityStorage(launch.roomId, (activePid = nextPid), nextToken, wsClient, controller, shellBinder);
  const leaveHome = () => ((isLeaving = true), goHome('/'));
  const hasPad = () => Object.keys(gamepadUi?.gamepadManager.getAssignments() ?? {}).length > 0;
  const s6Binders = (s6BindersRef = mountSlice6Binders({
    doc,
    notices: noticesBinder,
    getShellBinder: () => shellBinder,
    localPid: activePid,
    getLocalPid: () => activePid,
    origin,
    roomCode: launch.roomId,
    sfuProvider: launch.sfuProvider,
    getPeerRttMs: (slot) => coordinator.getRttMs(slot),
    getInputType: () => (gamepadUi?.vgpRuntime.getSnapshot().visible ? 'Touch' : hasPad() ? 'Gamepad' : 'Keyboard'),
    getResyncCount: () => resyncCount,
    getStreamStats: () => transport.getStreamStats(),
    onLeaveRoom: () => viewModel?.leaveRoom(),
    onHostReturnChoice: (c) => hostReturn.resolveChoice(c, identityPlan.savedHost, applyIdentity, wsClient, leaveHome),
    onTrainingConsentChoice: (c) => s7BindersRef?.onTrainingConsentChoice(c),
  }));
  const getRomHash = (): string | null =>
    liveEmulator?.getRomSha256?.() ?? controllerRef?.getLatestView()?.romSha256 ?? launch.romSha256 ?? null;
  const isPlaying = (): boolean => Boolean(shellBinder?.isGameplayVisible());
  gamepadUi = mountGamepadUiBinder({
    doc,
    inputSab,
    storage: opts.storage,
    getTouchSink: () => liveEmulator?.getTouchSink?.(),
    getRomHash,
    getLocalSlot: () => (soloRequested ? 0 : controller.getLocalSlot()),
    isSpectator,
    isPlaying,
    getS7Binders: () => s7BindersRef,
  });
  const s7Binders = (s7BindersRef = mountSlice7Binders({
    doc,
    getShellBinder: () => shellBinder,
    fetchImpl,
    gamepadManager: gamepadUi.gamepadManager,
    switch2: gamepadUi.switch2,
    vgp: gamepadUi.vgpBridge,
    getRomHash,
    getRoomId: () => launch.roomId,
    getReconnectToken: () => wsClientRef?.getReconnectToken() ?? null,
    getCanvas: () => hostCanvas,
    getSlot: () => controller.getLocalSlot() ?? -1,
    getFrame: () => lastStatsFrame,
    getAudioState: () => liveEmulator?.getAudioState?.() ?? 'none',
    isPlaying,
    sampleRenderHash: () => liveEmulator?.sampleRenderHash?.() ?? 0,
    captureWorkerFrame: () => liveEmulator?.captureFrame?.() ?? Promise.resolve(null),
    getLocalInput: () => liveEmulator?.getLastLocalInput?.() ?? null,
    hasOwnRom: () => liveEmulator?.hasMatchingRom?.(controller.getLatestView()?.romSha256) ?? false,
    transfers,
    controlPort: coordinator,
    onKeyMapChanged: (km) => liveEmulator?.reloadBindings?.(km),
    onRemapActiveChange: (paused) => liveEmulator?.setRemapPaused?.(paused),
    onRomReceived: (r) => void [hostRomSync.noteLocalRom(r), liveEmulator?.installSharedRom?.(r)],
    onSharingToggle: (enabled) => wsClientRef?.sendUpdateRoomSettings({ romSharing: enabled }),
    onDumpLogs: (dump) => chromeRuntime?.onDumpLogs(dump),
    onResetCombo: (mask) => void (!isSpectator() && liveEmulator?.pulseButtons?.(mask)),
    onToast: (msg) => noticesBinder.showToast(msg, 'info'),
  }));
  shellBinder = createShellBinder({
    doc,
    localPid: activePid,
    soloRequested,
    debugUi: launch.debugUi,
    compatSupported: slice3Binders.support.verdict.supported || watchOnly,
    origin,
    roomCode: launch.roomId,
    sfuProvider: launch.sfuProvider,
    onCopyStatus: (msg) => reportCopyStatusToast(msg, (text) => viewModel?.setStatusMessage(text), noticesBinder),
    onScreenChange: (s, l) =>
      void [
        noticesBinder.placeNotices(l),
        playSiteChrome?.feedback.syncVisibility(),
        chromeRuntime?.syncScreen(s),
        gamepadUi?.vgpRuntime.syncScreen(s === 'playing', isSpectator()),
        gamepadUi?.sync(),
      ],
    onHostControlsRender: (h, mode, auth) => hostSettingsBinder?.syncVisibility(h, mode, auth),
    onDialogChange: (dialog) => s6Binders.syncDialog(dialog),
    onOverlayChange: () => s6Binders.syncOverlay(),
    onRemapOverlayClosed: () => s7BindersRef?.remapWizard.cancel(),
    onGestureAck: opts.onGestureAck,
    onGestureAudioUnlock: () => liveEmulator?.unlockAudioOnGesture?.(),
    getAudioState: () => liveEmulator?.getAudioState?.() ?? 'none',
    onWatchInstead: () => controllerRef?.sendReleaseSlot(),
    navigate: opts.navigate,
    onEndMatch: () => void [chromeRuntime?.noteLocalEndMatch(), hostReturn.endHostAttemptIfActive(controller)],
    onLeave: () => viewModel?.leaveRoom(),
  });
  const shared = { doc, notices: noticesBinder, getShellBinder: () => shellBinder, getLocalPid: () => activePid };
  const crArgs = { ...shared, vgpRuntime: gamepadUi.vgpRuntime, isLeaving: () => isLeaving };
  chromeRuntime = mountPlayChromeRuntime({ ...crArgs, hasOwnRom: () => liveEmulator?.hasRom() ?? false });
  const unsubUiBanners = viewModel.subscribe((ui: PlayUiState) => {
    const b = shellBinder?.getState().banners;
    if (b && b.desyncNotice !== ui.desyncBannerVisible)
      shellBinder?.dispatch({ type: 'SET_BANNER', key: 'desyncNotice', open: ui.desyncBannerVisible });
    if (b && b.matchSavePrompt !== (ui.savedMatchPrompt !== null))
      shellBinder?.dispatch({ type: 'SET_BANNER', key: 'matchSavePrompt', open: ui.savedMatchPrompt !== null });
  });
  const getAutoDelayFrames = () => liveEmulator?.getAutoDelayFrames?.() ?? 2;
  hostSettingsBinder = hostReturn.bindSettings(doc, opts.storage, shellBinder, getAutoDelayFrames, () => wsClientRef);
  const siteRest = { fetchImpl: opts.fetchImpl, localPid: activePid, getLatestView: () => controller.getLatestView() };
  playSiteChrome = s3b.mountPlaySiteChrome({ ...shared, ...siteRest });
  let viewportBinder: ViewportBinderHandle | null = null;
  const stage = doc.getElementById(PLAY_IDS.stage);
  if (typeof HTMLElement !== 'undefined' && stage instanceof HTMLElement) {
    viewportBinder = bindViewportDom({ doc, stage });
    streamingRuntime = mountStreamingRuntime({
      ...createBrowserViewerTarget(doc, stage),
      inputSab,
      sfu: transport,
      getLocalSlot: () => controller.getLocalSlot(),
      getSourceCanvas: () => hostCanvas,
      getAudioTrack: () => liveEmulator?.getAudioTrack() ?? null,
      onStatus: (msg) => viewModel?.setStatusMessage(msg),
      onUnmuteBannerChange: (open) => shellBinder?.dispatch({ type: 'SET_BANNER', key: 'unmutePrompt', open }),
      onStreamReady: () => {
        if (shellBinder?.getState().screen === 'lobby') shellBinder.dispatch({ type: 'MATCH_STARTED' });
        if (shellBinder && shellBinder.getState().screen !== 'playing') shellBinder.dispatch({ type: 'CORE_READY' });
      },
    });
    if (!watchOnly && inputSab && audioSab)
      liveEmulator = mountLiveEmulator({
        doc,
        stage,
        inputSab,
        audioSab,
        controller,
        transport: coordinator,
        roomId: launch.roomId,
        soloRequested,
        isPlayerActive: () => soloRequested || !isSpectator(),
        storage: opts.storage ?? undefined,
        gamepadManager: gamepadUi.gamepadManager,
        fetchImpl: opts.fetchImpl,
        onRomLoaded: (r) => void [hostRomSync.noteLocalRom(r), s7Binders.setHostRom(r)],
        deferStartMatch: (r) => void (!s7Binders.deferUntilConsented('start-match', r) && r()),
        onStatus: (msg) => viewModel?.setStatusMessage(msg),
        onToast: (msg, tone) => noticesBinder.showToast(msg, tone ?? 'info', 'audio'),
        onResyncCompleted: () => void [(resyncCount += 1), viewModel?.dismissDesyncBanner()],
        onResyncPhaseChange: (phase) => chromeRuntime?.syncResyncPhase(phase),
        onCanvasReplaced: (c) =>
          void [(hostCanvas = c), viewportBinder?.refresh(), streamingRuntime?.onHostCanvasReplaced(c)],
        onCoreReady: () => streamingRuntime?.onCoreReady(),
        onStreamingGuest: (a, l, h) => streamingRuntime?.onStreamingGuest(a, l, h),
        onShellEvent: (event) => shellBinder?.dispatch(event),
        onOwnRomHashed: (hashed) => shellBinder?.noteOwnRom(hashed, controller.getLatestView()),
        onPreviewToggle: (open) => shellBinder?.setPreviewOverlayOpen(open),
        onBootRejected: (id) => {
          recoverShellWait(shellBinder, 'core-worker-boot-ready');
          shellBinder?.noteBootRejected(id);
        },
        onBootRetry: () => shellBinder?.noteBootRetry?.(controller.getLatestView()),
        onReturnToLobby: () => hostReturn.onBootReturn(shellBinder, controller),
        onRomLoadTimeout: () => {
          recoverShellWait(shellBinder, 'rom-hash-load');
        },
        startSealWait: (onDeadline, timeoutMs) => startShellWait('seal-report', onDeadline, timeoutMs),
        onStats: (s) => void [(lastStatsFrame = s.frame), s6BindersRef?.syncStats(s), s7Binders.syncStats(s)],
      });
  }
  if (soloRequested) viewModel.setStatusMessage('Solo mode ready — drop a .z64 ROM or pick a saved ROM to start.');
  else if (identityPlan.missingReturnError) enterFatalError(identityPlan.missingReturnError);
  else if (identityPlan.promptHostReturn) hostReturn.openHostReturnDialog(doc, shellBinder, true);
  else wsClient.connect();
  const baseApp = { viewModel, controller, matchSaveStore, transport, coordinator, transfers };
  return {
    ...baseApp,
    isAudioMuted: () => audioMuted,
    saveMatchCheckpoint,
    showFatalError: enterFatalError,
    dispose() {
      for (const fn of [() => ac.abort(), unbindBeforeUnload, unsubUiBanners, unbindDom]) fn();
      slice3Binders.dispose();
      const bye = (d?: { dispose(): void } | null) => d?.dispose();
      [connectGuards, playTransport, playSiteChrome, hostSettingsBinder, chromeRuntime, s7Binders].forEach(bye);
      [s6Binders, shellBinder, noticesBinder, liveEmulator, streamingRuntime, gamepadUi, viewportBinder].forEach(bye);
      controller.close();
    },
  };
}

const bootPlayV2 = () => void mountPlayV2Dom(document);
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootPlayV2);
  else bootPlayV2();
}
