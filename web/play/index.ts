import '../../shared/zod-jitless.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createAudioRingSab, SabAudioRing } from '../audio/sab-audio-ring.ts';
import { createInputSab } from '../input/input-sab.ts';
import { DeferredSfuTransport, DEFAULT_SFU_ATTACH_TIMEOUT_MS } from '../transport/deferred-sfu-transport.ts';
import type { ControlTransferManager } from '../transport/control-transfer-manager.ts';
import type { RoomTransportCoordinator } from '../transport/room-transport-coordinator.ts';
import { RoomWsClient, WS_CONNECT_DEADLINE_MS } from '../transport/room-ws-client.ts';
import type { SfuProviderKind, SfuTransportAdapter } from '../transport/sfu-adapter.ts';
import { queryPlayUiDom, wrapBrowserWebSocket } from './dom-bindings.ts';
import type { StorageLike } from './host-settings.ts';
import { bindHostSettingsDom, type HostSettingsBinderHandle } from './host-settings-binder.ts';
import { parsePlayLaunchParams } from './launch-params.ts';
import { mountLiveEmulator, type LiveEmulatorHandle } from './live-emulator.ts';
import { IndexedDbMatchSaveBackend, MatchSaveStore, type VerifiedMatchSave } from './match-save-v2.ts';
import { createNoticesBinder, type NoticesBinderHandle } from './notices-binder.ts';
import { PLAY_IDS } from './play-ids.ts';
import { bindPlayUiDom, PlayUiViewModel, type PlayUiState } from './play-ui.ts';
import { createRoomConnectGuards } from './room-connect-guards.ts';
import { resolveSealFrontier } from './seal-sync.ts';
import { mountPlaySiteChrome, mountSlice3Binders } from './s3b-binders.ts';
import { mountSlice6Binders, type Slice6BindersHandle } from './s6-binders.ts';
import { mountSlice7Binders, type Slice7BindersHandle } from './s7-binders.ts';
import { PlaySessionController } from './session-controller.ts';
import { DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS, fetchSfuCredentials } from './sfu-credentials.ts';
import { createShellBinder, type ShellBinder } from './shell-binder.ts';
import { getShellWait, startShellWait, type ShellWaitId } from './shell-waits.ts';
import { createBrowserViewerTarget, mountStreamingRuntime, type StreamingRuntimeHandle } from './streaming-runtime.ts';
import { mountPlayTransport } from './transport-runtime.ts';
import { mountVgpRuntime, type VgpRuntimeHandle } from './vgp-runtime.ts';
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
  const tone = msg.includes('Copy manually') || msg.includes('failed') || msg.startsWith('Copy ') ? 'warn' : 'info';
  noticesBinder.showToast(msg, tone, 'clipboard');
}

export { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
export { parsePlayLaunchParams, type PlayLaunchParams } from './launch-params.ts';
export { fetchSfuCredentials };

/**
 * Creates the configured SFU transport adapter.
 * LiveKit (`livekit-client`) and CF Realtime are dynamically imported after Zod jitless setup.
 */
export async function createSfuTransport(
  provider: SfuProviderKind,
  localSlot: number,
  onRemoteSyncError?: (message: string) => void,
): Promise<SfuTransportAdapter> {
  if (provider === 'livekit') {
    const mod = await import('../transport/livekit-adapter.ts');
    return new mod.LiveKitAdapter({ localSlot });
  }
  const mod = await import('../transport/cf-realtime-adapter.ts');
  return new mod.CfRealtimeAdapter({ localSlot, onRemoteSyncError });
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

  const launch = parsePlayLaunchParams(globalThis.location?.search ?? '');
  const origin = globalThis.location?.origin ?? '';
  const slice3Binders = mountSlice3Binders({ doc, fetchImpl: opts.fetchImpl, initialName: launch.name });
  void slice3Binders.siteMeta.loadVersion();

  if (!slice3Binders.support.verdict.supported) {
    elements.statusLine.textContent = slice3Binders.support.verdict.detail;
    return null;
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const wsUrl = `${globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${globalThis.location.host}/api/v2/rooms/${encodeURIComponent(launch.roomId)}/ws`;

  const inputSab = createInputSab();
  const audioSab = createAudioRingSab(8192);
  const audioRing = new SabAudioRing(audioSab);
  const transport = new DeferredSfuTransport();
  const playTransport = mountPlayTransport({
    sfu: transport,
    fetchImpl,
    roomId: launch.roomId,
    localPid: launch.pid,
    getReconnectToken: () => wsClientRef?.getReconnectToken() ?? null,
  });
  const { coordinator, transfers } = playTransport;
  const matchSaveStore = new MatchSaveStore({ backend: new IndexedDbMatchSaveBackend() });

  let audioMuted = false;
  let connectedSlot: number | null = null;
  let lastSfuAttempt: { readonly slot: number; readonly atMs: number } | null = null;
  let lastSnapshot: { frame: number; bytes: Uint8Array } | null = null;
  let viewModel: PlayUiViewModel | null = null;
  let controllerRef: PlaySessionController | null = null;
  let wsClientRef: RoomWsClient | null = null;
  let liveEmulator: LiveEmulatorHandle | null = null;
  let streamingRuntime: StreamingRuntimeHandle | null = null;
  let hostCanvas: HTMLCanvasElement | null = null;
  let shellBinder: ShellBinder | null = null;
  let hostSettingsBinder: HostSettingsBinderHandle | null = null;
  let s6BindersRef: Slice6BindersHandle | null = null;
  let s7BindersRef: Slice7BindersHandle | null = null;
  let vgpRuntime: VgpRuntimeHandle | null = null;
  let lastStatsFrame = 0;
  const soloRequested = new URLSearchParams(globalThis.location.search).get('solo') === '1';

  const connectGuards = createRoomConnectGuards({
    localPid: launch.pid,
    getShellBinder: () => shellBinder,
    setStatus: (msg) => viewModel?.setStatusMessage(msg),
    onFatalError: (message) => enterFatalError(message),
  });

  const enterFatalError = (message: string): void => {
    [connectGuards, vgpRuntime, streamingRuntime, liveEmulator, s7BindersRef, playTransport].forEach((d) =>
      d?.dispose(),
    );
    vgpRuntime = null;
    streamingRuntime = null;
    liveEmulator = null;
    wsClientRef?.close();
    controllerRef?.close();
    s6BindersRef?.showFatalError(message);
  };

  const ensureSfuConnected = (view: RoomView): void => {
    const mySeat = view.seats.find((s) => s.pid === launch.pid);
    const assignedSlot = mySeat ? mySeat.slot : launch.role === 'spectator' ? 0 : null;
    if (assignedSlot === null || assignedSlot === connectedSlot) return;

    const reconnectToken = wsClientRef?.getReconnectToken() ?? null;
    if (mySeat && !reconnectToken) return; // wait for the RoomDO `joined` reply carrying the HMAC reconnectToken
    const now = Date.now();
    if (lastSfuAttempt && lastSfuAttempt.slot === assignedSlot && now - lastSfuAttempt.atMs < 2_000) return;
    lastSfuAttempt = { slot: assignedSlot, atMs: now };
    connectedSlot = assignedSlot;
    void (async () => {
      try {
        const baseCred = {
          roomId: launch.roomId,
          provider: launch.sfuProvider,
          timeoutMs: DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS,
        };
        const rawCreds = await fetchSfuCredentials(
          fetchImpl,
          mySeat && reconnectToken ? { ...baseCred, reconnectToken } : { ...baseCred, spectatorPid: launch.pid },
        );
        playTransport.turnIce.noteInitialIceServers(view.attemptId, rawCreds.iceServers, rawCreds.iceServersTtlSec);
        const creds =
          rawCreds.provider === 'cloudflare-realtime' && reconnectToken
            ? { ...rawCreds, endpointUrl: `${globalThis.location.origin}/api/v2/sfu/cf`, token: reconnectToken }
            : rawCreds;
        const connected = await transport.attachAndConnect(
          assignedSlot,
          creds,
          (provider, slot) =>
            playTransport.track(createSfuTransport(provider, slot, (msg) => connectGuards.handleSfuError(msg))),
          DEFAULT_SFU_ATTACH_TIMEOUT_MS,
        );
        if (connected) {
          playTransport.onSfuConnected(creds);
          streamingRuntime?.handleTransportState('connected');
          viewModel?.setStatusMessage(`Connected to ${creds.provider} SFU on P${assignedSlot + 1}.`);
        }
      } catch (err) {
        connectedSlot = null;
        streamingRuntime?.handleTransportState('disconnected');
        const msg = err instanceof Error ? err.message : 'SFU connect failed';
        connectGuards.handleSfuError(msg);
      }
    })();
  };

  const wsClient = new RoomWsClient({
    url: wsUrl,
    pid: launch.pid,
    name: launch.name,
    role: launch.role,
    sfuOnlyPreferred: launch.sfuOnlyPreferred,
    capabilities: ['rollback-v2', 'manual-resync'],
    createWebSocket: wrapBrowserWebSocket,
    connectDeadlineMs: WS_CONNECT_DEADLINE_MS,
    scheduleReconnect: connectGuards.scheduleWsReconnect,
    onRoomView: (view) => {
      connectGuards.clearWsReconnectTimer();
      connectGuards.syncOwnerGrace(view);
      viewModel?.applyRoomView(view);
      playTransport.syncRoomView(view);
      liveEmulator?.applyRoomView(view);
      streamingRuntime?.syncRoomView(view);
      shellBinder?.syncFromRoomView(view, liveEmulator?.hasRom() ?? false);
      vgpRuntime?.syncSpectator(isSpectator());
      s6BindersRef?.syncRoomMeta(view);
      s7BindersRef?.syncRoomView(view);
      ensureSfuConnected(view);
      playTransport.turnIce.syncRoomView(view);
      if (view.sfuPeers) void transport.syncRemotePeers(view.sfuPeers);
    },
    onSealRequest: (req) => {
      void resolveSealFrontier({
        req,
        queryLiveFrontier: liveEmulator ? (slot, attemptId) => liveEmulator!.queryFrontier(slot, attemptId) : null,
        getFallbackFrontier: opts.getHighestContiguousFrame,
        getSnapshotFrame: () => lastSnapshot?.frame ?? null,
        reportSeal: (attemptId, departedSlot, frontier) =>
          controllerRef?.reportDepartedSlotSeal(attemptId, departedSlot, frontier),
      });
    },
    onError: connectGuards.handleWsError,
  });
  wsClientRef = wsClient;
  coordinator.attachSignalPort(wsClient);

  const isSpectator = (): boolean => !soloRequested && controller.getLocalSlot() === null;
  const controller = new PlaySessionController({
    localPid: launch.pid,
    wsClient,
    transport: coordinator,
    inputSab,
    audioSab,
  });
  controllerRef = controller;

  const saveMatchCheckpoint = async (frame: number, snapshotBytes: Uint8Array): Promise<boolean> => {
    lastSnapshot = { frame, bytes: snapshotBytes };
    const latestView = controller.getLatestView();
    const romSha = latestView?.romSha256 ?? launch.romSha256;
    const coreId = launch.coreBuildId;
    if (!romSha || !coreId) return false;
    await matchSaveStore.save({
      roomId: launch.roomId,
      matchId: `${launch.roomId}-${latestView?.attemptId ?? 0}`,
      attemptId: latestView?.attemptId ?? 0,
      mode: latestView?.mode ?? 'rollback',
      delay: latestView?.delay ?? 2,
      frame,
      romSha256: romSha,
      coreBuildId: coreId,
      sessionSaveHash: latestView?.sessionSaveHash ?? null,
      snapshotBytes,
    });
    return true;
  };

  viewModel = new PlayUiViewModel({
    controller,
    onAudioMuteChange: (muted) => {
      audioMuted = muted;
      liveEmulator?.setAudioMuted(muted);
      if (muted) audioRing.flush();
    },
    onAudioFlush: () => audioRing.flush(),
    onResumeSavedMatch: (meta) => {
      void matchSaveStore
        .load({ roomId: meta.roomId, romSha256: meta.romSha256, coreBuildId: meta.coreBuildId })
        .then((record) => {
          if (!record) {
            viewModel?.setStatusMessage('Saved match expired before restore.');
            return;
          }
          audioRing.flush();
          lastSnapshot = { frame: record.meta.frame, bytes: record.snapshotBytes };
          opts.onRestoredSnapshot?.(record);
          viewModel?.setStatusMessage(`Restored saved match snapshot at frame ${record.meta.frame}.`);
        })
        .catch(() => viewModel?.setStatusMessage('Unable to load saved match snapshot.'));
    },
    onDiscardSavedMatch: (meta) => void matchSaveStore.deleteRoom(meta.roomId).catch(() => undefined),
    onLeave: () => {
      streamingRuntime?.dispose();
      streamingRuntime = null;
      liveEmulator?.dispose();
      liveEmulator = null;
      shellBinder?.dispatch({ type: 'RETURN_TO_LOBBY' });
      playSiteChrome?.feedback.prompt();
      void matchSaveStore.deleteRoom(launch.roomId).catch(() => undefined);
    },
  });

  const unbindDom = bindPlayUiDom(viewModel, elements);
  const onBlur = (): void => controller.handleWindowBlur();
  const onPageHide = (): void => {
    if (lastSnapshot) void saveMatchCheckpoint(lastSnapshot.frame, lastSnapshot.bytes).catch(() => {});
  };
  globalThis.addEventListener('blur', onBlur);
  globalThis.addEventListener('pagehide', onPageHide);

  if (launch.romSha256 && launch.coreBuildId) {
    try {
      const savedMeta = await matchSaveStore.peek({
        roomId: launch.roomId,
        romSha256: launch.romSha256,
        coreBuildId: launch.coreBuildId,
      });
      if (savedMeta) viewModel.setSavedMatchPrompt(savedMeta);
    } catch {
      // IndexedDB may be disabled in private browsing; proceed cleanly.
    }
  }

  let playSiteChrome: ReturnType<typeof mountPlaySiteChrome> | null = null;
  const noticesBinder = createNoticesBinder({ doc });
  noticesBinder.placeNotices(true);
  const s6Binders = mountSlice6Binders({
    doc,
    notices: noticesBinder,
    getShellBinder: () => shellBinder,
    localPid: launch.pid,
    origin,
    roomCode: launch.roomId,
    sfuProvider: launch.sfuProvider,
    getPeerRttMs: (slot) => coordinator.getRttMs(slot),
    onLeaveRoom: () => viewModel?.leaveRoom(),
    onTrainingConsentChoice: (choice) => s7BindersRef?.onTrainingConsentChoice(choice),
  });
  s6BindersRef = s6Binders;
  const s7Binders = mountSlice7Binders({
    doc,
    getShellBinder: () => shellBinder,
    fetchImpl,
    getRoomId: () => launch.roomId,
    getReconnectToken: () => wsClientRef?.getReconnectToken() ?? null,
    getCanvas: () => hostCanvas,
    getSlot: () => controller.getLocalSlot() ?? -1,
    getFrame: () => lastStatsFrame,
    isPlaying: () => shellBinder?.getState().screen === 'playing',
    sampleRenderHash: () => liveEmulator?.sampleRenderHash?.() ?? 0,
    transfers,
    onToast: (msg) => noticesBinder.showToast(msg, 'info'),
  });
  s7BindersRef = s7Binders;
  const getTouchSink = () => liveEmulator?.getTouchSink?.();
  vgpRuntime = mountVgpRuntime({ doc, inputSab, storage: opts.storage, getTouchSink });
  shellBinder = createShellBinder({
    doc,
    localPid: launch.pid,
    soloRequested,
    debugUi: launch.debugUi,
    compatSupported: slice3Binders.support.verdict.supported,
    origin,
    roomCode: launch.roomId,
    sfuProvider: launch.sfuProvider,
    onCopyStatus: (msg) => reportCopyStatusToast(msg, (text) => viewModel?.setStatusMessage(text), noticesBinder),
    onScreenChange: (screen, inLobby) => {
      noticesBinder.placeNotices(inLobby);
      playSiteChrome?.feedback.syncVisibility();
      vgpRuntime?.syncScreen(screen === 'playing', isSpectator());
    },
    onHostControlsRender: (h, mode, auth) => hostSettingsBinder?.syncVisibility(h, mode, auth),
    onDialogChange: (dialog) => s6Binders.syncDialog(dialog),
    onGestureAck: opts.onGestureAck,
    navigate: opts.navigate,
    onLeave: () => viewModel?.leaveRoom(),
  });
  const unsubUiBanners = viewModel.subscribe((ui: PlayUiState) => {
    const b = shellBinder?.getState().banners;
    if (b && b.desyncNotice !== ui.desyncBannerVisible)
      shellBinder?.dispatch({ type: 'SET_BANNER', key: 'desyncNotice', open: ui.desyncBannerVisible });
    if (b && b.matchSavePrompt !== (ui.savedMatchPrompt !== null))
      shellBinder?.dispatch({ type: 'SET_BANNER', key: 'matchSavePrompt', open: ui.savedMatchPrompt !== null });
  });
  const getAutoDelayFrames = () => liveEmulator?.getAutoDelayFrames?.() ?? 2;
  hostSettingsBinder = bindHostSettingsDom({ doc, storage: opts.storage, shellBinder, getAutoDelayFrames });
  playSiteChrome = mountPlaySiteChrome({
    doc,
    fetchImpl: opts.fetchImpl,
    localPid: launch.pid,
    getShellBinder: () => shellBinder,
    getLatestView: () => controller.getLatestView(),
    notices: noticesBinder,
  });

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
      onStreamReady: () => {
        if (shellBinder?.getState().screen === 'lobby') shellBinder.dispatch({ type: 'MATCH_STARTED' });
        if (shellBinder && shellBinder.getState().screen !== 'playing') shellBinder.dispatch({ type: 'CORE_READY' });
      },
    });
    liveEmulator = mountLiveEmulator({
      doc,
      stage,
      inputSab,
      audioSab,
      controller,
      transport: coordinator,
      roomId: launch.roomId,
      soloRequested,
      storage: opts.storage ?? undefined,
      fetchImpl: opts.fetchImpl,
      deferStartMatch: (resume) => {
        if (!s7Binders.deferUntilConsented('start-match', resume)) resume();
      },
      onStatus: (msg) => viewModel?.setStatusMessage(msg),
      onCanvasReplaced: (c) =>
        void [(hostCanvas = c), viewportBinder?.refresh(), streamingRuntime?.onHostCanvasReplaced(c)],
      onCoreReady: () => streamingRuntime?.onCoreReady(),
      onStreamingGuest: (a, l, h) => streamingRuntime?.onStreamingGuest(a, l, h),
      onShellEvent: (event) => shellBinder?.dispatch(event),
      onOwnRomHashed: (hashed) => shellBinder?.noteOwnRom(hashed, controller.getLatestView()),
      onPreviewToggle: (open) => shellBinder?.setPreviewOverlayOpen(open),
      onBootRejected: (attemptId) => {
        recoverShellWait(shellBinder, 'core-worker-boot-ready');
        shellBinder?.noteBootRejected(attemptId);
      },
      onBootRetry: () => shellBinder?.noteBootRetry?.(controller.getLatestView()),
      onReturnToLobby: () => {
        recoverShellWait(shellBinder, 'core-worker-boot-ready');
        const view = controller.getLatestView();
        shellBinder?.noteBootRejected(view?.attemptId ?? null);
        const slot = controller.getLocalSlot();
        const isHost =
          view !== null && slot !== null && (view.matchHostSlot === slot || view.seats[slot]?.pid === view.roomOwnerId);
        if (isHost && view.state === 'playing' && view.attemptId > 0) controller.endAttempt(view.attemptId);
      },
      onRomLoadTimeout: () => {
        recoverShellWait(shellBinder, 'rom-hash-load');
      },
      startSealWait: (onDeadline, timeoutMs) => startShellWait('seal-report', onDeadline, timeoutMs),
      onStats: (stats) =>
        void [(lastStatsFrame = stats.frame), s6BindersRef?.syncStats(stats), s7Binders.syncStats(stats)],
    });
  }

  if (soloRequested) viewModel.setStatusMessage('Solo mode ready — drop a .z64 ROM or pick a saved ROM to start.');
  else wsClient.connect();

  return {
    viewModel,
    controller,
    matchSaveStore,
    transport,
    coordinator,
    transfers,
    isAudioMuted: () => audioMuted,
    saveMatchCheckpoint,
    showFatalError: enterFatalError,
    dispose() {
      globalThis.removeEventListener('blur', onBlur);
      globalThis.removeEventListener('pagehide', onPageHide);
      unsubUiBanners();
      unbindDom();
      slice3Binders.dispose();
      for (const d of [connectGuards, playTransport, playSiteChrome, hostSettingsBinder]) d?.dispose();
      for (const d of [s7Binders, s6Binders, shellBinder, noticesBinder]) d?.dispose();
      for (const d of [liveEmulator, streamingRuntime, vgpRuntime, viewportBinder]) d?.dispose();
      controller.close();
    },
  };
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => void mountPlayV2Dom(document));
