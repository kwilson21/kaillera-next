import '../../shared/zod-jitless.ts';
import { createAudioRingSab, SabAudioRing } from '../audio/sab-audio-ring.ts';
import { createInputSab } from '../input/input-sab.ts';
import { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
import { RoomWsClient, WS_CONNECT_DEADLINE_MS } from '../transport/room-ws-client.ts';
import type { SfuProviderKind, SfuTransportAdapter } from '../transport/sfu-adapter.ts';
import { queryPlayUiDom, wrapBrowserWebSocket } from './dom-bindings.ts';
import { setShown } from './dom-visibility.ts';
import { mountGamepadUiBinder } from './gamepad-ui-binder.ts';
import * as hostReturn from './host-return-runtime.ts';
import * as hostRom from './host-rom-info.ts';
import type { HostSettingsBinderHandle } from './host-settings-binder.ts';
import { parsePlayLaunchParams } from './launch-params.ts';
import { mountLiveEmulator, type LiveEmulatorHandle } from './live-emulator.ts';
import { reportCopyStatusToast } from './clipboard.ts';
import { withCoordinatedInputs } from './netsim-dev.ts';
import { createNoticesBinder, type NoticesBinderHandle } from './notices-binder.ts';
import * as obsWire from './observability-wiring.ts';
import type { MountedPlayApp, MountPlayV2Options } from './play-app-types.ts';
import { mountPlayChromeRuntime, type PlayChromeRuntimeHandle } from './play-chrome-runtime.ts';
import { PLAY_IDS } from './play-ids.ts';
import { mountPlayMatchSaveRuntime } from './play-match-save-runtime.ts';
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

export { reportCopyStatusToast, fetchSfuCredentials };
export { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
export { parsePlayLaunchParams, type PlayLaunchParams } from './launch-params.ts';
export type { MountedPlayApp, MountPlayV2Options } from './play-app-types.ts';
export async function createSfuTransport(
  provider: SfuProviderKind,
  localSlot: number,
  onRemoteSyncError?: (message: string) => void,
): Promise<SfuTransportAdapter> {
  return provider === 'livekit'
    ? new (await import('../transport/livekit-adapter.ts')).LiveKitAdapter({ localSlot })
    : new (await import('../transport/cf-realtime-adapter.ts')).CfRealtimeAdapter({ localSlot, onRemoteSyncError });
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
      [PLAY_IDS.overlay, PLAY_IDS.game, PLAY_IDS.gameLoading, PLAY_IDS.toolbar].forEach((id) =>
        setShown(doc.getElementById(id), false),
      );
      elements.statusLine.textContent = slice3Binders.support.verdict.detail;
      return null;
    }
    setShown(doc.getElementById(PLAY_IDS.unsupportedBrowser), false);
  }
  const soloRequested = new URLSearchParams(search).get('solo') === '1';
  const identityPlan = hostReturn.resolveInitialIdentityPlan(search, launch, soloRequested);
  let [activePid, isLeaving] = [identityPlan.pid, false];
  const localHints = s3b.createLocalRosterHints();
  const goHome = opts.navigate ?? ((u: string) => globalThis.location?.replace?.(u));
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const wsUrl = `${globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${globalThis.location.host}/api/v2/rooms/${encodeURIComponent(launch.roomId)}/ws`;
  const [inputSab, audioSab] = watchOnly ? [null, null] : [createInputSab(), createAudioRingSab(8192)];
  const [audioRing, transport] = [new SabAudioRing(audioSab), new DeferredSfuTransport()];
  const getPid = () => activePid;
  const getTok = () => wsClientRef?.getReconnectToken() ?? null;
  const playTransport = mountPlayTransport({
    sfu: transport,
    fetchImpl,
    roomId: launch.roomId,
    localPid: activePid,
    getLocalPid: getPid,
    getReconnectToken: getTok,
  });
  const { coordinator, transfers } = playTransport;
  let [audioMuted, lastStatsFrame, resyncCount, lastAttempt] = [false, 0, 0, 0];
  let [viewModel, controllerRef]: [PlayUiViewModel | null, PlaySessionController | null] = [null, null];
  let [wsClientRef, liveEmulator]: [RoomWsClient | null, LiveEmulatorHandle | null] = [null, null];
  let [streamingRuntime, hostCanvas]: [StreamingRuntimeHandle | null, HTMLCanvasElement | null] = [null, null];
  let [shellBinder, hostSettingsBinder]: [ShellBinder | null, HostSettingsBinderHandle | null] = [null, null];
  let [s6BindersRef, s7BindersRef]: [Slice6BindersHandle | null, Slice7BindersHandle | null] = [null, null];
  let [chromeRuntime, noticesBinderRef]: [PlayChromeRuntimeHandle | null, NoticesBinderHandle | null] = [null, null];
  const { netsimDev, observability } = obsWire.mountPlayDevAndObs({
    doc,
    coordinator,
    search,
    roomId: launch.roomId,
    fetchImpl,
    launchCoreBuildId: launch.coreBuildId,
    getReconnectToken: getTok,
    getLocalSlot: () => controllerRef?.getLocalSlot() ?? null,
    getPlayerName: () => s3.initialName,
    sendTrainingConsent: (c) => wsClientRef?.send({ type: 'set-training-consent', consent: c }) ?? false,
    getCapturePolicy: () => s7BindersRef?.capturePolicy,
    getTrainingConsent: () => s7BindersRef?.consent,
    onToast: (msg, tone) => noticesBinderRef?.showToast(msg, tone ?? 'info', 'krec'),
  });
  let gamepadUi: ReturnType<typeof mountGamepadUiBinder> | null = null;
  const hostRomSync = hostRom.createHostRomRuntime(doc, () => wsClientRef, getPid);
  const connectGuards = createRoomConnectGuards({
    get localPid() {
      return activePid;
    },
    getShellBinder: () => shellBinder,
    onHostWaitChange: (w) => chromeRuntime?.syncHostWait(w),
    setStatus: (m) => viewModel?.setStatusMessage(m),
    onFatalError: (m) => enterFatalError(m),
  });
  const bye = (d?: { dispose(): void } | null) => d?.dispose();
  const disposeActive = () => {
    [streamingRuntime, liveEmulator, connectGuards, gamepadUi, chromeRuntime].forEach(bye);
    [s7BindersRef, observability, netsimDev, playTransport].forEach(bye);
    [streamingRuntime, liveEmulator, gamepadUi, s7BindersRef] = [null, null, null, null];
  };
  const enterFatalError = (m: string): void =>
    void [disposeActive(), [wsClientRef, controllerRef].forEach((c) => c?.close()), s6BindersRef?.showFatalError(m)];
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
    ...localHints,
    initialReconnectToken: identityPlan.initialToken,
    capabilities: ['rollback-v2', 'manual-resync'],
    createWebSocket: wrapBrowserWebSocket,
    connectDeadlineMs: WS_CONNECT_DEADLINE_MS,
    scheduleReconnect: connectGuards.scheduleWsReconnect,
    onReconnectingChange: (reconnecting) => chromeRuntime?.syncReconnecting(reconnecting),
    onJoined: (info) =>
      void [hostReturn.persistJoinedReturnTokens(launch.roomId, activePid, info), observability.onJoined()],
    onRoomView: (view) => {
      if (view.attemptId !== lastAttempt) [lastAttempt, resyncCount] = [view.attemptId, 0];
      connectGuards.clearWsReconnectTimer();
      connectGuards.syncOwnerGrace(view);
      viewModel?.applyRoomView(view);
      [observability, playTransport, matchSaveRuntime].forEach((t) => t.syncRoomView(view));
      coordinator.syncRoomView(view, activePid);
      hostRomSync.onRoomView(view);
      liveEmulator?.applyRoomView(view);
      streamingRuntime?.syncRoomView(view);
      shellBinder?.syncFromRoomView(view, liveEmulator?.hasRom() ?? false);
      [chromeRuntime, s7BindersRef].forEach((t) => t?.syncRoomView(view));
      hostSettingsBinder?.syncFromRoomView(view);
      const canClaim = view.state === 'lobby' && isSpectator() && !watchOnly;
      s3b.syncRoomRoster(slice3Binders.roster, view, activePid, canClaim, localHints);
      gamepadUi?.vgpRuntime.syncSpectator(isSpectator());
      gamepadUi?.sync();
      s6BindersRef?.syncRoomMeta(view);
      ensureSfuConnected(view);
      playTransport.turnIce.syncRoomView(view);
      if (view.sfuPeers) void transport.syncRemotePeers(view.sfuPeers);
    },
    onSealRequest: (req) =>
      void resolveSealFrontier({
        req,
        queryLiveFrontier: liveEmulator ? (slot, attemptId) => liveEmulator!.queryFrontier(slot, attemptId) : null,
        getFallbackFrontier: opts.getHighestContiguousFrame,
        getSnapshotFrame: () => matchSaveRuntime.getLastSnapshotFrame(),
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
    callbacks: { onDesyncBanner: (n) => void [viewModel?.applyDesyncNotice(n), observability.onDesyncNotice(n)] },
  }));
  const matchSaveRuntime = mountPlayMatchSaveRuntime({
    launch,
    soloRequested,
    fetchImpl,
    getLocalPid: getPid,
    controller,
    getLiveEmulator: () => liveEmulator,
    initialHostAllowed:
      launch.role !== 'spectator' && !launch.returnPlayer && (launch.returnHost || identityPlan.savedHost !== null),
    flushAudio: () => audioRing.flush(),
    getViewModel: () => viewModel,
    onRestoredSnapshot: (rec) => void [observability.onRestoredSnapshot(), opts.onRestoredSnapshot?.(rec)],
  });
  viewModel = new PlayUiViewModel({
    controller,
    onManualResyncClick: () => void liveEmulator?.requestManualResync?.(),
    shouldShowDesyncBanner: () =>
      shellBinder?.getState().role !== 'host' || (hostSettingsBinder?.getSettings().resync ?? 'auto') === 'auto',
    onAudioMuteChange: (m) =>
      void [(audioMuted = m), isStreamReceiver() ? streamingRuntime?.setMediaMuted(m) : liveEmulator?.setAudioMuted(m)],
    onAudioFlush: () => audioRing.flush(),
    onResumeSavedMatch: (meta) => void matchSaveRuntime.onResumeSavedMatch(meta),
    onDiscardSavedMatch: (meta) => matchSaveRuntime.onDiscardSavedMatch(meta),
    onLeave: () =>
      void [
        (isLeaving = true),
        observability.onPageHide(),
        matchSaveRuntime.clearSavedMatch(false),
        disposeActive(),
        hostReturn.leaveCleanup(launch.roomId, activePid, shellBinder, playSiteChrome, matchSaveRuntime.store),
        goHome('/'),
      ],
  });
  const unbindDom = bindPlayUiDom(viewModel, elements);
  const ac = new AbortController();
  obsWire.bindPlayWindowEvents({
    doc,
    volumeSliderId: PLAY_IDS.audioVolume,
    signal: ac.signal,
    onVolume: (v) => void (isStreamReceiver() && streamingRuntime?.setMediaVolume(v)),
    onBlur: () => controller.handleWindowBlur(),
    onPageHide: () => void [matchSaveRuntime.flushOnPageHide(), observability.onPageHide()],
  });
  const unbindBeforeUnload = hostReturn.guardUnload(() => (isLeaving || soloRequested ? null : shellBinder));
  await matchSaveRuntime.peekOnMount();
  let playSiteChrome: ReturnType<typeof s3b.mountPlaySiteChrome> | null = null;
  const noticesBinder = (noticesBinderRef = createNoticesBinder({ doc }));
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
    onTrainingConsentChoice: (c) =>
      void [s7BindersRef?.onTrainingConsentChoice(c), observability.onTrainingConsentChoice(c)],
  }));
  const getRomHash = (): string | null =>
    liveEmulator?.getRomSha256?.() ?? controllerRef?.getLatestView()?.romSha256 ?? launch.romSha256 ?? null;
  const getLocalSlot = (): number | null => (soloRequested ? 0 : controller.getLocalSlot());
  const isPlaying = (): boolean => Boolean(shellBinder?.isGameplayVisible());
  gamepadUi = mountGamepadUiBinder({
    doc,
    inputSab,
    storage: opts.storage,
    getTouchSink: () => liveEmulator?.getTouchSink?.(),
    getRomHash,
    getLocalSlot,
    isSpectator,
    isPlaying,
    getS7Binders: () => s7BindersRef,
    onGamepadPresenceChange: (has) =>
      void (
        localHints.deviceType === 'desktop' &&
        wsClient.sendInputType((localHints.inputType = has ? 'gamepad' : 'keyboard'))
      ),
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
    onRemapActiveChange: (p) => void [liveEmulator?.setRemapPaused?.(p), chromeRuntime?.refreshContextualReset()],
    onRomReceived: (r) => void [hostRomSync.noteLocalRom(r), liveEmulator?.installSharedRom?.(r)],
    onSharingToggle: (enabled) => wsClientRef?.sendUpdateRoomSettings({ romSharing: enabled }),
    ...obsWire.buildS7ObservabilityHooks(observability),
    onDumpLogs: (dump) => chromeRuntime?.onDumpLogs(dump),
    isNativePaused: () => liveEmulator?.isNativePaused?.() ?? false,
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
    onScreenChange: (s, l) => {
      void [noticesBinder.placeNotices(l), playSiteChrome?.feedback.syncVisibility(), chromeRuntime?.syncScreen(s)];
      void [gamepadUi?.vgpRuntime.syncScreen(s === 'playing', isSpectator()), gamepadUi?.sync()];
    },
    onHostControlsRender: (h, mode, auth) => hostSettingsBinder?.syncVisibility(h, mode, auth),
    onDialogChange: (dialog) => s6Binders.syncDialog(dialog),
    onOverlayChange: () => s6Binders.syncOverlay(),
    onRemapOverlayClosed: () => s7BindersRef?.remapWizard.cancel(),
    onGestureAck: opts.onGestureAck,
    onGestureAudioUnlock: () => liveEmulator?.unlockAudioOnGesture?.(),
    getAudioState: () => liveEmulator?.getAudioState?.() ?? 'none',
    onWatchInstead: () => controllerRef?.sendReleaseSlot(),
    navigate: opts.navigate,
    onEndMatch: () =>
      void [
        observability.onEndMatch(),
        chromeRuntime?.noteLocalEndMatch(),
        matchSaveRuntime.clearSavedMatch(),
        hostReturn.endHostAttemptIfActive(controller),
      ],
    onLeave: () => viewModel?.leaveRoom(),
  });
  const shared = { doc, notices: noticesBinder, getShellBinder: () => shellBinder, getLocalPid: getPid };
  chromeRuntime = mountPlayChromeRuntime({
    ...shared,
    roomId: launch.roomId,
    vgpRuntime: gamepadUi.vgpRuntime,
    isLeaving: () => isLeaving,
    getLocalSlot,
    getRomHash,
    isPlaying,
    isRemapActive: () => s7Binders.remapWizard.isActive(),
    onResetComboHold: (held) => void (!isSpectator() && liveEmulator?.setResetComboHeld?.(held)),
    onManualResync: () => viewModel?.clickManualResync() ?? false,
    hasOwnRom: () => liveEmulator?.hasRom() ?? false,
  });
  const unsubUiBanners = viewModel.subscribe((ui: PlayUiState) => {
    const b = shellBinder?.getState().banners;
    if (b && b.desyncNotice !== ui.desyncBannerVisible)
      shellBinder?.dispatch({ type: 'SET_BANNER', key: 'desyncNotice', open: ui.desyncBannerVisible });
    if (b && b.matchSavePrompt !== (ui.savedMatchPrompt !== null))
      shellBinder?.dispatch({ type: 'SET_BANNER', key: 'matchSavePrompt', open: ui.savedMatchPrompt !== null });
  });
  const getDelay = () => liveEmulator?.getAutoDelayFrames?.() ?? 2;
  hostSettingsBinder = hostReturn.bindSettings(doc, opts.storage, shellBinder, getDelay, () => wsClientRef);
  const siteRest = { fetchImpl: opts.fetchImpl, localPid: activePid, getLatestView: () => controller.getLatestView() };
  playSiteChrome = s3b.mountPlaySiteChrome({ ...shared, ...siteRest });
  let viewportBinder: ViewportBinderHandle | null = null;
  const stage = doc.getElementById(PLAY_IDS.stage);
  if (typeof HTMLElement !== 'undefined' && stage instanceof HTMLElement) {
    viewportBinder = bindViewportDom({ doc, stage });
    streamingRuntime = mountStreamingRuntime({
      ...createBrowserViewerTarget(doc, stage),
      inputSab,
      sfu: withCoordinatedInputs(transport, netsimDev.transport),
      getLocalSlot: () => controller.getLocalSlot(),
      getSourceCanvas: () => hostCanvas,
      getAudioTrack: () => liveEmulator?.getAudioTrack() ?? null,
      onStatus: (msg) => viewModel?.setStatusMessage(msg),
      onUnmuteBannerChange: (open) => shellBinder?.dispatch({ type: 'SET_BANNER', key: 'unmutePrompt', open }),
      onStreamReady: () =>
        void [
          shellBinder?.getState().screen === 'lobby' && shellBinder.dispatch({ type: 'MATCH_STARTED' }),
          shellBinder && shellBinder.getState().screen !== 'playing' && shellBinder.dispatch({ type: 'CORE_READY' }),
        ],
    });
    if (!watchOnly && inputSab && audioSab) {
      liveEmulator = mountLiveEmulator({
        doc,
        stage,
        inputSab,
        audioSab,
        controller,
        transport: netsimDev.transport,
        roomId: launch.roomId,
        soloRequested,
        isPlayerActive: () => soloRequested || !isSpectator(),
        storage: opts.storage ?? undefined,
        gamepadManager: gamepadUi.gamepadManager,
        fetchImpl: opts.fetchImpl,
        onRomLoaded: (r) =>
          void [hostRomSync.noteLocalRom(r), s7Binders.setHostRom(r), matchSaveRuntime.onRomLoaded(r)],
        deferStartMatch: (r) => void (!s7Binders.deferUntilConsented('start-match', r) && r()),
        onStatus: (msg) => viewModel?.setStatusMessage(msg),
        onToast: (msg, tone) => noticesBinder.showToast(msg, tone ?? 'info', 'audio'),
        onResyncPhaseChange: (phase) => chromeRuntime?.syncResyncPhase(phase),
        onNativePauseChange: (pause) => chromeRuntime?.syncNativePause(pause),
        onCanvasReplaced: (c) =>
          void [(hostCanvas = c), viewportBinder?.refresh(), streamingRuntime?.onHostCanvasReplaced(c)],
        onStreamingGuest: (a, l, h) => streamingRuntime?.onStreamingGuest(a, l, h),
        onShellEvent: (event) => shellBinder?.dispatch(event),
        onOwnRomHashed: (hashed) => shellBinder?.noteOwnRom(hashed, controller.getLatestView()),
        onPreviewToggle: (open) => shellBinder?.setPreviewOverlayOpen(open),
        onBootRetry: () => shellBinder?.noteBootRetry?.(controller.getLatestView()),
        onReturnToLobby: () => hostReturn.onBootReturn(shellBinder, controller),
        onRomLoadTimeout: () => {
          recoverShellWait(shellBinder, 'rom-hash-load');
        },
        startSealWait: (onDeadline, timeoutMs) => startShellWait('seal-report', onDeadline, timeoutMs),
        ...obsWire.buildEmulatorObservabilityHooks(observability, () => liveEmulator, {
          onCoreReady: () => streamingRuntime?.onCoreReady(),
          onResyncCompleted: () => void [(resyncCount += 1), viewModel?.dismissDesyncBanner()],
          onBootRejected: (id) => {
            recoverShellWait(shellBinder, 'core-worker-boot-ready');
            shellBinder?.noteBootRejected(id);
          },
          onStats: (s) => {
            lastStatsFrame = s.frame;
            [s6BindersRef, s7Binders].forEach((b) => b?.syncStats(s));
            matchSaveRuntime.onStats(s.frame);
          },
        }),
      });
    }
  }
  if (soloRequested) viewModel.setStatusMessage('Solo mode ready — drop a .z64 ROM or pick a saved ROM to start.');
  else if (identityPlan.missingReturnError) enterFatalError(identityPlan.missingReturnError);
  else if (identityPlan.promptHostReturn) hostReturn.openHostReturnDialog(doc, shellBinder, true);
  else wsClient.connect();
  return {
    viewModel,
    controller,
    matchSaveStore: matchSaveRuntime.store,
    transport,
    coordinator,
    transfers,
    isAudioMuted: () => audioMuted,
    saveMatchCheckpoint: matchSaveRuntime.saveMatchCheckpoint,
    showFatalError: enterFatalError,
    dispose() {
      ac.abort();
      [unbindBeforeUnload, unsubUiBanners, unbindDom, disposeActive].forEach((f) => f());
      slice3Binders.dispose();
      [playSiteChrome, hostSettingsBinder, matchSaveRuntime, s6Binders].forEach(bye);
      [shellBinder, noticesBinder, viewportBinder].forEach(bye);
      controller.close();
    },
  };
}

const bootPlayV2 = () => void mountPlayV2Dom(document);
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootPlayV2);
  else bootPlayV2();
}
