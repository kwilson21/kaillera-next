import { WIRE_VERSION } from '../../shared/constants.ts';
import {
  decodeInputPacket,
  encodeInputPacket,
  NEUTRAL_INPUT,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { InputSabReader } from '../input/input-sab.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { VgpInputSink } from '../ui/virtual-gamepad/vgp-view.ts';
import type { WasmWorkerOutMessage } from '../workers/worker-protocol.ts';
import { connectedPlayerCount, delayForStart, popcount } from './attempt-plan.ts';
import { mountPlayAudioRuntime } from './play-audio-runtime.ts';
import { computeAutoDelayFrames, formatEffectiveDelayText } from './auto-delay.ts';
import { bindLiveInputControls, type LiveInputOptions } from './controls.ts';
import { CoreHost, type FrontierWaitHandle } from './core-host.ts';
import { queryLiveEmulatorDom } from './dom-bindings.ts';
import { EngineSession } from './engine-session.ts';
import { hostModeToGameMode } from './host-settings.ts';
import { LiveNetplaySync } from './live-netplay-sync.ts';
import * as neuralWeights from './neural-weights.ts';
import type { MatchRecoveryPhase } from './notices-model.ts';
import { mountResyncCoordinator } from './resync-coordinator.ts';
import type { LoadedRomRecord } from './rom-library.ts';
import { bindRomLoader } from './rom-loader.ts';
import type { PlaySessionController } from './session-controller.ts';
import { setShown } from './shell-binder.ts';
import type { ShellEvent } from './shell-machine.ts';
import { bindStallRecoveryDom } from './stall-recovery.ts';

export interface LiveEmulatorOptions {
  readonly doc: Document;
  /** Persistent container (`#v2-stage`) that owns the game canvas; the canvas itself is replaced on every boot. */
  readonly stage: HTMLElement;
  readonly inputSab: SharedArrayBuffer;
  readonly audioSab: SharedArrayBuffer;
  readonly controller: PlaySessionController;
  readonly transport: TransportAdapter;
  readonly roomId: string;
  readonly soloRequested: boolean;
  readonly onStatus: (message: string) => void;
  readonly onCanvasReplaced?: (canvas: HTMLCanvasElement) => void;
  readonly onShellEvent?: (event: ShellEvent) => void;
  readonly onOwnRomHashed?: (hashed: boolean) => void;
  readonly onPreviewToggle?: (overlayOpen: boolean) => void;
  readonly onBootRejected?: (attemptId: number | null) => void;
  readonly onBootRetry?: (attemptId: number | null) => void;
  readonly onRomLoadTimeout?: () => void;
  readonly onCoreReady?: () => void;
  readonly onStreamingGuest?: (attemptId: number, localSlot: number, hostSlot: number) => void;
  readonly startSealWait?: ((onDeadline: () => void, timeoutMs: number) => FrontierWaitHandle) | undefined;
  readonly storage?: neuralWeights.NeuralStorageLike | undefined;
  readonly gamepadManager?: LiveInputOptions['gamepadManager'] | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly onReturnToLobby?: (() => void) | undefined;
  readonly deferStartMatch?: ((resume: () => void) => void) | undefined;
  readonly onRomLoaded?: ((rom: LoadedRomRecord) => void) | undefined;
  readonly onToast?: ((message: string, tone?: 'warn' | 'info') => void) | undefined;
  readonly onResyncCompleted?: ((frame: number, gen: number) => void) | undefined;
  readonly onResyncPhaseChange?: ((phase: MatchRecoveryPhase | null) => void) | undefined;
  readonly isPlayerActive?: (() => boolean) | undefined;
  readonly onStats?:
    | ((s: {
        readonly fps: number;
        readonly frame: number;
        readonly rollbacks: number;
        readonly predictions?: number | undefined;
      }) => void)
    | undefined;
}

export interface LiveEmulatorHandle {
  applyRoomView(view: RoomView): void;
  setAudioMuted(muted: boolean): void;
  getAudioTrack(): MediaStreamTrack | null;
  getAudioState?(): string;
  unlockAudioOnGesture?(): void;
  pulseButtons?(mask: number): void;
  requestManualResync?(): Promise<boolean>;
  hasRom(): boolean;
  getRomSha256?(): string | null;
  hasMatchingRom?(expectedSha256?: string | null): boolean;
  getAutoDelayFrames(): number;
  getTouchSink?(): VgpInputSink;
  reloadBindings(nextKeyMap?: Readonly<Record<string, number>> | null): void;
  setRemapPaused(paused: boolean): void;
  getLastLocalInput(): N64Input;
  installSharedRom(rom: { readonly sha256: string; readonly name: string; readonly bytes: Uint8Array }): Promise<void>;
  queryFrontier(departedSlot: number, attemptId?: number): Promise<number | null>;
  sampleRenderHash?(): Promise<number>;
  captureFrame?(): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null>;
  exportCheckpointSnapshot(timeoutMs?: number): Promise<{ frame: number; snapshotBytes: Uint8Array | null }>;
  restoreMatchSnapshot(frame: number, snapshotBytes: Uint8Array, expectedRomSha256?: string | null): Promise<boolean>;
  dispose(): void;
}

const CORE_WORKER_URL = '/workers/v2-core-worker.js';
const slotLabels = (slots: readonly number[]): string => slots.map((s) => `P${s + 1}`).join(', ');
const isRoomHost = (view: RoomView | null, localSlot: number | null): boolean => {
  if (!view || localSlot === null) return false;
  const localPid = view.seats.find((s) => s.slot === localSlot)?.pid ?? null;
  return (localPid !== null && localPid === view.roomOwnerId) || localSlot === view.matchHostSlot;
};

/** Connects stage `<canvas>`, ROM loader/library, controls, generation-tagged WebGL2 Worker, and SFU transport. */
export function mountLiveEmulator(opts: LiveEmulatorOptions): LiveEmulatorHandle {
  const { doc, stage, inputSab, audioSab, controller, transport, soloRequested, onStatus } = opts;
  const dom = queryLiveEmulatorDom(doc);
  const { startMatchBtn, volSlider, delayAuto, optNeural, modeSelect, delaySelect, perfReadout } = dom;
  const { romOverlay, gameScreen, toolbar, hostControls, roomBtn, delayEffective, predictorSetting } = dom;

  const audioRuntime = mountPlayAudioRuntime({
    doc,
    audioSab,
    volSlider,
    isPlayerActive: opts.isPlayerActive ?? (() => !resolveLibraryRole().isSpectator),
    onToast: opts.onToast,
  });
  const setOverlay = (show: boolean, bar = !show): void =>
    void [setShown(romOverlay, show), setShown(gameScreen, !show), setShown(toolbar, bar)];
  const showOverlay = (): void => void [opts.onShellEvent?.({ type: 'RETURN_TO_LOBBY' }), setOverlay(true)];
  let retryInFlight = false;
  const aid = () => controller.getLatestView()?.attemptId ?? null;
  const failBoot = (m: string): void =>
    void [(retryInFlight = false), opts.onBootRejected?.(aid()), showOverlay(), onStatus(m)];
  const focusGame = (): void => {
    if (doc.activeElement instanceof HTMLElement) doc.activeElement.blur();
    const canvas = host.getCanvas();
    void [(canvas.tabIndex = 0), canvas.focus()];
  };

  let runningText = '';
  const describeRunning = (): string => {
    const info = session.getBootInfo();
    if (!info) return 'Running';
    const players = popcount(info.activeSlotMask);
    const mode = info.mode === 'lockstep' ? 'Classic' : 'Rollback';
    return `Running ${info.rom.name} (${players === 1 ? 'Solo 0f' : `${players}P ${mode} ${info.delayFrames}f`})`;
  };

  const connAwareTransport: TransportAdapter & { readonly isConnected?: () => boolean } = transport;
  const getPeerRttMs = (slot: number): number | null => {
    if (connAwareTransport.isConnected && !connAwareTransport.isConnected()) return null;
    if (typeof transport.getMeasuredRttMs === 'function') return transport.getMeasuredRttMs(slot);
    return typeof transport.getRttMs === 'function' ? transport.getRttMs(slot) : null;
  };
  const getAutoDelayFrames = () =>
    computeAutoDelayFrames(controller.getLatestView(), controller.getLocalSlot(), getPeerRttMs);

  let neuralEnabled = neuralWeights.loadNeuralPredictionEnabled(opts.storage);
  if (optNeural) optNeural.checked = neuralEnabled;
  let neuralModelB64: string | null = null;
  let syncStallClear: () => void = () => {};
  let [resyncGen, resyncPaused, resyncAttempt]: [number, boolean, number | null] = [0, false, null];
  let resync: ReturnType<typeof mountResyncCoordinator> | null = null;

  const sync = new LiveNetplaySync({
    transport,
    getLocalSlot: () => controller.getLocalSlot(),
    onDesyncNotice: (notice) => void [controller.handleDesyncNotice(notice), resync?.onDesyncNotice(notice)],
    onSealTailInput: (a, s, f, inp) => session.routeRemoteInput(a, s, f, inp),
    onGapAsk: (a, f, t, ff, tf) => session.routeGapAsk(a, f, t, ff, tf),
  });

  const handleWorkerMessage = (msg: WasmWorkerOutMessage): void => {
    switch (msg.kind) {
      case 'ready': {
        retryInFlight = false;
        syncStallClear();
        if (neuralModelB64) host.postLoadNeuralWeights(neuralModelB64);
        const hp = session.hasPendingRestore();
        void session.notifyCoreReady().then((ok) => {
          if (hp && !ok) onStatus('Unable to restore saved match snapshot.');
        });
        const audioState = audioRuntime.getAudioState();
        const needGesture =
          (session.getBootInfo()?.attemptId ?? 0) > 0 &&
          !resolveLibraryRole().isSpectator &&
          /suspended|interrupted/.test(audioState);
        opts.onShellEvent?.({ type: needGesture ? 'NEED_GESTURE' : 'CORE_READY' });
        if (!opts.onShellEvent) setOverlay(false);
        if (!needGesture) focusGame();
        onStatus((runningText = describeRunning()));
        opts.onCoreReady?.();
        break;
      }
      case 'local-input': {
        const { attemptId, slot, startFrame, ackFrame, frames } = msg;
        const p = encodeInputPacket({
          version: WIRE_VERSION,
          attemptId,
          slot,
          startFrame,
          ackFrame,
          frames,
          resyncGen,
        });
        if (msg.targetSlot !== undefined) transport.sendInputs(p, msg.targetSlot);
        else transport.sendInputs(p);
        break;
      }
      case 'gap-ask':
        sync.sendGapAsk(msg.attemptId, msg.targetSlot, msg.fromFrame, msg.toFrame);
        break;
      case 'stats':
        if (perfReadout) perfReadout.textContent = `${msg.fps} FPS · Frame ${msg.frame} · Rollbacks ${msg.rollbacks}`;
        opts.onStats?.({ fps: msg.fps, frame: msg.frame, rollbacks: msg.rollbacks, predictions: msg.predictions });
        break;
      case 'confirmed-hash':
        sync.handleWorkerConfirmedHash(msg.attemptId, controller.getLocalSlot() ?? 0, msg.frame, msg.hash);
        break;
      case 'seal-tail':
        sync.sendSealTail(msg.attemptId, msg.departedSlot, msg.sealFrame, msg.inputs);
        break;
      case 'stalled': {
        const text = `Waiting for ${slotLabels(msg.waitingSlots)}… (${Math.floor(msg.elapsedMs / 1000)}s)`;
        if (perfReadout) perfReadout.textContent = text;
        onStatus(text);
        break;
      }
      case 'stall-cleared':
        onStatus(runningText || describeRunning());
        break;
      case 'error':
        failBoot(`Emulator error (${msg.code}): ${msg.message}`);
        if (msg.code === 'stall-timeout') stallRecovery.show(msg.message);
        break;
    }
  };

  const host = new CoreHost<HTMLCanvasElement>({
    doc,
    stage,
    workerUrl: CORE_WORKER_URL,
    startSealWait: opts.startSealWait,
    onMessage: handleWorkerMessage,
    onCanvasReplaced: (c) => opts.onCanvasReplaced?.(c),
    onWorkerError: (message) => failBoot(`Core worker failed: ${message}`),
  });

  const session = new EngineSession({
    host,
    inputSab,
    audioSab,
    soloRequested,
    getLocalSlot: () => controller.getLocalSlot(),
    getNeuralConfig: () => ({ enabled: neuralEnabled, modelB64: neuralModelB64 }),
    ensureAudioStarted: () => audioRuntime.ensureStarted(),
    deferRestoreUntilReady: true,
    pushHostSnapshot: (f, b) => resync?.pushHostSnapshot(f, b) ?? Promise.resolve(false),
    onStreamingGuest: opts.onStreamingGuest,
    onSpectating: (attemptId: number) => {
      const [view, slot] = [controller.getLatestView(), controller.getLocalSlot()];
      const inAtt =
        view !== null && slot !== null && (view.attemptSlots?.includes(slot) ?? view.seats[slot]?.pid != null);
      if (opts.onStreamingGuest && (view?.mode === 'streaming' || !inAtt)) return;
      opts.onBootRejected?.(attemptId);
      showOverlay();
      onStatus(`Match #${attemptId} is in progress and you do not hold a seat in it.`);
    },
    onBootFailed: failBoot,
    onTornDown: () => {
      [retryInFlight, resyncPaused, resyncGen, resyncAttempt, runningText] = [false, false, 0, null, ''];
      audioRuntime.fadeIn?.(0);
      syncStallClear();
      showOverlay();
      if (perfReadout) perfReadout.textContent = 'Idle';
      onStatus('Match ended — back in the lobby.');
    },
  });

  const onPauseStateChange = (p: boolean) =>
    void [(resyncPaused = p), p ? audioRuntime.fadeOut?.(30) : audioRuntime.fadeIn?.(30)];
  resync = mountResyncCoordinator({
    doc,
    transport,
    core: host,
    getView: () => controller.getLatestView(),
    getLocalSlot: () => controller.getLocalSlot(),
    getAttemptId: () => session.getEngineAttemptId(),
    onPauseStateChange,
    onResyncPhaseChange: opts.onResyncPhaseChange,
    onResyncCompleted: (f, g) =>
      void [(resyncGen = g), sync.resetResyncBaseline(f), session.clearRemoteInputs(), opts.onResyncCompleted?.(f, g)],
    onStatus,
    onCommitTimeout: () =>
      void [
        (resyncPaused = false),
        audioRuntime.fadeIn?.(0),
        host.stop(),
        failBoot('Resync confirmation failed — match stopped.'),
        stallRecovery.show('Resync commit failed — Retry or Return to Lobby.'),
      ],
  });

  let [disposed, detach]: [boolean, Array<() => void>] = [false, []];
  const listen = (t: EventTarget, type: string, fn: (ev: Event) => void): void =>
    void [t.addEventListener(type, fn), detach.push(() => t.removeEventListener(type, fn))];
  const hasSab = typeof SharedArrayBuffer !== 'undefined' && inputSab instanceof SharedArrayBuffer;
  const sabReader = hasSab ? new InputSabReader(inputSab) : null;
  const controls = bindLiveInputControls(inputSab, doc, {
    gamepadManager: opts.gamepadManager,
    storage: opts.storage,
    getLocalSlot: () => controller.getLocalSlot(),
  });

  const unsubInputs = transport.onInputs((fromSlot, payload) => {
    const decoded = decodeInputPacket(payload);
    if (!decoded.ok) return;
    const pkt = decoded.packet;
    if (pkt.slot !== fromSlot || resyncPaused || (pkt.resyncGen ?? 0) !== resyncGen) return;
    if (session.isStreamingHost()) {
      if (pkt.frames[0]) session.routeStreamingInput(pkt.attemptId, pkt.slot, pkt.frames[0]);
      return;
    }
    for (let i = 0; i < pkt.frames.length; i += 1) {
      const frame = pkt.startFrame - i;
      const input = pkt.frames[i];
      if (frame >= 0 && input) session.routeRemoteInput(pkt.attemptId, pkt.slot, frame, input);
    }
    session.routeRemoteAck(pkt.attemptId, pkt.slot, pkt.ackFrame);
  });

  let lastLibraryKey = '';
  const resolveLibraryRole = () => {
    if (soloRequested) return { isHost: true, isSpectator: false };
    const view = controller.getLatestView();
    if (!view) return { isHost: true, isSpectator: false };
    const localSlot = controller.getLocalSlot();
    return localSlot === null
      ? { isHost: false, isSpectator: true }
      : { isHost: isRoomHost(view, localSlot), isSpectator: false };
  };

  const applyLoadedRom = (record: LoadedRomRecord): Promise<void> => {
    if (startMatchBtn) startMatchBtn.disabled = false;
    opts.onOwnRomHashed?.(true);
    const inLobby = !soloRequested && controller.getLatestView()?.state !== 'playing';
    if (inLobby) onStatus(`Selected ${record.name} — ready to start.`);
    return session.setRom(record);
  };
  const romLoader = bindRomLoader({
    doc,
    onStatus,
    isHost: () => resolveLibraryRole().isHost,
    isSpectator: () => resolveLibraryRole().isSpectator,
    onUserGesture: () => audioRuntime.preloadIfPlayerActive(),
    getHostHash: () => controller.getLatestView()?.romSha256 ?? null,
    onLoadTimeout: () => {
      opts.onRomLoadTimeout?.();
    },
    onRom: (record) => {
      if (disposed) return; // a load that was still hashing/caching when the user left
      opts.onRomLoaded?.(record);
      void applyLoadedRom(record);
    },
  });

  const syncDelayEffective = (): void => {
    if (delaySelect && delayAuto) delaySelect.disabled = delayAuto.checked;
    if (!delayEffective) return;
    const mode = hostModeToGameMode(modeSelect?.value, controller.getLatestView()?.mode ?? 'rollback');
    delayEffective.textContent = formatEffectiveDelayText(
      delayAuto?.checked ?? true,
      getAutoDelayFrames(),
      Number(delaySelect?.value ?? 2),
      mode,
    );
  };
  const syncPredictorVisibility = (): void => {
    const view = controller.getLatestView();
    const localSlot = controller.getLocalSlot();
    const isHost = isRoomHost(view, localSlot);
    const effectiveMode = view ? (isHost ? hostModeToGameMode(modeSelect?.value, view.mode) : view.mode) : 'rollback';
    setShown(predictorSetting, !soloRequested && localSlot !== null && effectiveMode === 'rollback');
  };
  syncDelayEffective();
  if (delayAuto) listen(delayAuto, 'change', syncDelayEffective);
  if (delaySelect) listen(delaySelect, 'change', syncDelayEffective);
  if (modeSelect) listen(modeSelect, 'change', () => (syncDelayEffective(), syncPredictorVisibility()));
  if (optNeural)
    listen(optNeural, 'change', () => {
      neuralWeights.saveNeuralPredictionEnabled((neuralEnabled = optNeural.checked), opts.storage);
      host.postSetNeuralEnabled(neuralEnabled);
    });
  void neuralWeights.fetchNeuralWeightsB64(opts.fetchImpl).then((b64) => {
    if (disposed || !b64) return;
    neuralModelB64 = b64;
    if (session.getEngineAttemptId() !== null) host.postLoadNeuralWeights(b64);
  });

  const onStartMatch = (): void => {
    audioRuntime.preloadIfPlayerActive();
    syncStallClear();
    const initialRom = session.getRom();
    if (!initialRom) return void onStatus('Load a ROM first before starting the room match.');
    const launch = (): void => {
      if (disposed) return;
      const rom = session.getRom() ?? initialRom;
      const view = controller.getLatestView();
      const mode = hostModeToGameMode(modeSelect?.value, view?.mode ?? 'rollback');
      const players = connectedPlayerCount(view);
      const delay = delayForStart(players, delayAuto?.checked ? String(getAutoDelayFrames()) : delaySelect?.value);
      controller.startAttempt({ mode, delay, romSha256: rom.sha256, sessionSaveHash: null });
      const modeLabel = mode === 'lockstep' ? 'classic' : mode;
      onStatus(`Starting ${players}P ${modeLabel} match (delay ${delay}f)…`);
    };
    if (opts.deferStartMatch) opts.deferStartMatch(launch);
    else launch();
  };
  if (startMatchBtn) listen(startMatchBtn, 'click', onStartMatch);

  const stallRecovery = bindStallRecoveryDom({
    doc,
    onRetry: () => {
      if (retryInFlight) return;
      stallRecovery.clear();
      const view = controller.getLatestView();
      if (view?.state === 'playing' ? soloRequested || connectedPlayerCount(view) <= 1 : soloRequested && !view) {
        retryInFlight = true;
        opts.onBootRetry?.(view?.attemptId ?? null);
        void session.retryBoot();
        onStatus('Retrying match connection…');
        return;
      }
      if (soloRequested || isRoomHost(view, controller.getLocalSlot())) onStartMatch();
      else onStatus('Waiting for the host to start a new match.');
    },
    onReturnToLobby: () => {
      [retryInFlight, resyncPaused] = [false, false];
      void [audioRuntime.fadeIn?.(0), stallRecovery.clear(), session.abortAttempt(), showOverlay()];
      opts.onReturnToLobby?.();
      const v = controller.getLatestView();
      if (v) setShown(hostControls, isRoomHost(v, controller.getLocalSlot()));
      onStatus('Returned to lobby.');
    },
  });
  syncStallClear = () => stallRecovery.clear();
  if (roomBtn)
    listen(roomBtn, 'click', () => {
      if (!romOverlay || (session.getEngineAttemptId() ?? 0) > 0) return; // a real attempt owns the screen
      const open = Boolean(romOverlay.hidden);
      void [opts.onPreviewToggle?.(open), setOverlay(open, true), !open && focusGame()];
    });

  return {
    applyRoomView(view: RoomView): void {
      if (view.attemptId !== resyncAttempt)
        void [([resyncAttempt, resyncGen, resyncPaused] = [view.attemptId, 0, false]), audioRuntime.fadeIn?.(0)];
      sync.syncRoomView(view);
      resync?.syncRoomView(view);
      session.applyRoomView(view);
      const localSlot = controller.getLocalSlot();
      if (localSlot !== null && localSlot >= 0) opts.gamepadManager?.setPlayerSlot(localSlot);
      const isHost = isRoomHost(view, localSlot);
      setShown(hostControls, isHost && (view.state !== 'playing' || session.getEngineAttemptId() === null));
      syncPredictorVisibility();
      syncDelayEffective();
      const libraryKey = `${soloRequested || isHost}:${!soloRequested && localSlot === null}:${view.romSha256 ?? ''}`;
      if (libraryKey !== lastLibraryKey && ((lastLibraryKey = libraryKey), true)) void romLoader.refreshLibrary?.();
    },
    setAudioMuted: (muted: boolean): void => audioRuntime.setMuted(muted),
    getAudioTrack: () => audioRuntime.getAudioTrack(),
    getAudioState: () => audioRuntime.getAudioState(),
    unlockAudioOnGesture: () => audioRuntime.preloadIfPlayerActive(),
    pulseButtons: (mask: number) => controls.pulseButtons(mask),
    requestManualResync: () => resync?.requestManualResync() ?? Promise.resolve(false),
    hasRom: (): boolean => session.getRom() !== null,
    getRomSha256: (): string | null => session.getRom()?.sha256 ?? null,
    hasMatchingRom: (sha) => ((r) => r !== null && (!sha || r.sha256 === sha))(session.getRom()),
    getAutoDelayFrames,
    getTouchSink: () => ({ ...controls, clearLatches: controls.clearTouchLatches }),
    reloadBindings: (nextKeyMap) => controls.reloadBindings(nextKeyMap),
    setRemapPaused: (paused) => controls.setRemapPaused(paused),
    getLastLocalInput: () => sabReader?.readLatest() ?? NEUTRAL_INPUT,
    async installSharedRom({ sha256, name, bytes }) {
      if (disposed) return;
      const [sizeBytes, savedAtMs] = [bytes.byteLength, Date.now()];
      await applyLoadedRom({ sha256, name, sizeBytes, savedAtMs, source: 'p2p', verified: true, bytes });
      onStatus(`Loaded shared ROM: ${name}`);
    },
    queryFrontier: (departedSlot, attemptId) =>
      disposed || (attemptId !== undefined && session.getEngineAttemptId() !== attemptId)
        ? Promise.resolve(null)
        : host.queryFrontier(departedSlot),
    sampleRenderHash: (): Promise<number> => (disposed ? Promise.resolve(0) : host.sampleRenderHash()),
    captureFrame: () => (disposed ? Promise.resolve(null) : host.captureFrame()),
    exportCheckpointSnapshot: (ms) => session.exportCheckpointSnapshot(ms),
    restoreMatchSnapshot: (f, b, sha) => session.restoreMatchSnapshot(f, b, sha),
    dispose(): void {
      disposed = true;
      for (const off of [unsubInputs, ...detach.splice(0)]) off();
      for (const d of [stallRecovery, resync, sync, controls, romLoader, session, audioRuntime]) d?.dispose();
    },
  };
}
