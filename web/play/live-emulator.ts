import { WIRE_VERSION } from '../../shared/constants.ts';
import { decodeInputPacket, encodeInputPacket } from '../../shared/protocol/wire-codec.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { VgpInputSink } from '../ui/virtual-gamepad/vgp-view.ts';
import type { WasmWorkerOutMessage } from '../workers/worker-protocol.ts';
import { connectedPlayerCount, delayForStart, popcount } from './attempt-plan.ts';
import { createAudioGraph } from './audio-graph.ts';
import { computeAutoDelayFrames, formatEffectiveDelayText } from './auto-delay.ts';
import { bindLiveInputControls, N64_BTN_A, N64_BTN_B, N64_BTN_START, N64_BTN_Z } from './controls.ts';
import { CoreHost, type FrontierWaitHandle } from './core-host.ts';
import { EngineSession } from './engine-session.ts';
import { hostModeToGameMode } from './host-settings.ts';
import { LiveNetplaySync } from './live-netplay-sync.ts';
import * as neuralWeights from './neural-weights.ts';
import type { NeuralStorageLike } from './neural-weights.ts';
import { PLAY_IDS } from './play-ids.ts';
import { mountResyncCoordinator } from './resync-coordinator.ts';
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
  readonly storage?: NeuralStorageLike | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly onReturnToLobby?: (() => void) | undefined;
  readonly deferStartMatch?: ((resume: () => void) => void) | undefined;
  readonly onStats?:
    | ((stats: { readonly fps: number; readonly frame: number; readonly rollbacks: number }) => void)
    | undefined;
}

export interface LiveEmulatorHandle {
  applyRoomView(view: RoomView): void;
  setAudioMuted(muted: boolean): void;
  getAudioTrack(): MediaStreamTrack | null;
  hasRom(): boolean;
  getAutoDelayFrames(): number;
  getTouchSink?(): VgpInputSink;
  queryFrontier(departedSlot: number, attemptId?: number): Promise<number | null>;
  sampleRenderHash?(): Promise<number>;
  dispose(): void;
}

const CORE_WORKER_URL = '/workers/v2-core-worker.js';
const slotLabels = (slots: readonly number[]): string => slots.map((s) => `P${s + 1}`).join(', ');
const isRoomHost = (view: RoomView | null, localSlot: number | null): boolean => {
  if (!view || localSlot === null) return false;
  const localPid = view.seats.find((s) => s.slot === localSlot)?.pid ?? null;
  return (localPid !== null && localPid === view.roomOwnerId) || localSlot === view.matchHostSlot;
};

/**
 * Connects the stage `<canvas>`, ROM drop/library, keyboard/gamepad/touch controls, the generation-tagged
 * WebGL2 WASM Worker (`CoreHost`, fresh Worker + canvas per boot) and the live SFU transport.
 */
export function mountLiveEmulator(opts: LiveEmulatorOptions): LiveEmulatorHandle {
  const { doc, stage, inputSab, audioSab, controller, transport, soloRequested, onStatus } = opts;
  const [rawStartMatchBtn, rawVolSlider, rawModeSelect, rawDelaySelect, rawDelayAuto, rawOptNeural] = [
    doc.getElementById(PLAY_IDS.startBtn),
    doc.getElementById(PLAY_IDS.audioVolume),
    doc.getElementById(PLAY_IDS.modeSelect),
    doc.getElementById(PLAY_IDS.delaySelect),
    doc.getElementById(PLAY_IDS.delayAuto),
    doc.getElementById(PLAY_IDS.optNeuralPrediction),
  ];
  const startMatchBtn = rawStartMatchBtn instanceof HTMLButtonElement ? rawStartMatchBtn : null;
  const volSlider = rawVolSlider instanceof HTMLInputElement ? rawVolSlider : null;
  const modeSelect = rawModeSelect instanceof HTMLSelectElement ? rawModeSelect : null;
  const delaySelect = rawDelaySelect instanceof HTMLSelectElement ? rawDelaySelect : null;
  const delayAuto = rawDelayAuto instanceof HTMLInputElement ? rawDelayAuto : null;
  const optNeural = rawOptNeural instanceof HTMLInputElement ? rawOptNeural : null;
  const [perfReadout, romOverlay, gameScreen, toolbar, hostControls, roomBtn, delayEffective, predictorSetting] = [
    doc.getElementById(PLAY_IDS.perfReadout),
    doc.getElementById(PLAY_IDS.overlay),
    doc.getElementById(PLAY_IDS.game),
    doc.getElementById(PLAY_IDS.toolbar),
    doc.getElementById(PLAY_IDS.hostControls),
    doc.getElementById(PLAY_IDS.roomBtn),
    doc.getElementById(PLAY_IDS.delayEffective),
    doc.getElementById(PLAY_IDS.inputPredictorSetting),
  ];

  const audio = createAudioGraph(audioSab);
  const showOverlay = (): void => {
    opts.onShellEvent?.({ type: 'RETURN_TO_LOBBY' });
    setShown(romOverlay, true);
    setShown(gameScreen, false);
    setShown(toolbar, false);
  };
  let retryInFlight = false;
  const failBoot = (message: string): void => {
    retryInFlight = false;
    opts.onBootRejected?.(controller.getLatestView()?.attemptId ?? null);
    showOverlay();
    onStatus(message);
  };
  const focusGame = (): void => {
    if (doc.activeElement instanceof HTMLElement) doc.activeElement.blur();
    const canvas = host.getCanvas();
    canvas.tabIndex = 0;
    canvas.focus();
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
  const getAutoDelayFrames = (): number =>
    computeAutoDelayFrames(controller.getLatestView(), controller.getLocalSlot(), getPeerRttMs);

  let neuralEnabled = neuralWeights.loadNeuralPredictionEnabled(opts.storage);
  if (optNeural) optNeural.checked = neuralEnabled;
  let neuralModelB64: string | null = null;
  let syncStallClear: () => void = () => {};
  let [resyncGen, resyncPaused] = [0, false];
  let resyncAttempt: number | null = null;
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
        opts.onShellEvent?.({ type: 'CORE_READY' });
        setShown(romOverlay, false);
        setShown(gameScreen, true);
        setShown(toolbar, true);
        focusGame();
        runningText = describeRunning();
        onStatus(runningText);
        opts.onCoreReady?.();
        break;
      }
      case 'local-input': {
        const payload = encodeInputPacket({
          version: WIRE_VERSION,
          attemptId: msg.attemptId,
          slot: msg.slot,
          startFrame: msg.startFrame,
          ackFrame: msg.ackFrame,
          frames: msg.frames,
          resyncGen,
        });
        if (msg.targetSlot !== undefined) transport.sendInputs(payload, msg.targetSlot);
        else transport.sendInputs(payload);
        break;
      }
      case 'gap-ask':
        sync.sendGapAsk(msg.attemptId, msg.targetSlot, msg.fromFrame, msg.toFrame);
        break;
      case 'stats':
        if (perfReadout) perfReadout.textContent = `${msg.fps} FPS · Frame ${msg.frame} · Rollbacks ${msg.rollbacks}`;
        opts.onStats?.({ fps: msg.fps, frame: msg.frame, rollbacks: msg.rollbacks });
        break;
      case 'confirmed-hash':
        sync.handleWorkerConfirmedHash(msg.attemptId, controller.getLocalSlot() ?? 0, msg.frame, msg.hash);
        break;
      case 'seal-tail':
        sync.sendSealTail(msg.attemptId, msg.departedSlot, msg.sealFrame, msg.inputs);
        break;
      case 'stalled': {
        // Non-fatal: the status line lives in the (hidden) ROM overlay, so also show it in the toolbar readout.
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
    onCanvasReplaced: (canvas) => opts.onCanvasReplaced?.(canvas),
    onWorkerError: (message) => failBoot(`Core worker failed: ${message}`),
  });

  const session = new EngineSession({
    host,
    inputSab,
    audioSab,
    soloRequested,
    getLocalSlot: () => controller.getLocalSlot(),
    getNeuralConfig: () => ({ enabled: neuralEnabled, modelB64: neuralModelB64 }),
    ensureAudioStarted: () => audio.ensureStarted(),
    onStreamingGuest: opts.onStreamingGuest,
    onSpectating: (attemptId: number) => {
      if (opts.onStreamingGuest && controller.getLatestView()?.mode === 'streaming') return;
      opts.onBootRejected?.(attemptId);
      showOverlay();
      onStatus(`Match #${attemptId} is in progress and you do not hold a seat in it.`);
    },
    onBootFailed: (message: string) => failBoot(message),
    onTornDown: () => {
      [retryInFlight, resyncPaused, resyncGen, resyncAttempt] = [false, false, 0, null];
      syncStallClear();
      showOverlay();
      runningText = '';
      if (perfReadout) perfReadout.textContent = 'Idle';
      onStatus('Match ended — back in the lobby.');
    },
  });

  resync = mountResyncCoordinator({
    doc,
    transport,
    core: host,
    getView: () => controller.getLatestView(),
    getLocalSlot: () => controller.getLocalSlot(),
    getAttemptId: () => session.getEngineAttemptId(),
    onPauseStateChange: (paused) => (resyncPaused = paused),
    onResyncCompleted: (frame, gen) =>
      void [(resyncGen = gen), sync.resetResyncBaseline(frame), session.clearRemoteInputs()],
    onStatus,
    onCommitTimeout: () => {
      void host.stop();
      failBoot('Resync confirmation failed — match stopped.');
      stallRecovery.show('Resync commit failed — Retry or Return to Lobby.');
    },
  });

  // Everything attached to the page's own DOM is detached again by `dispose()` (the page outlives the emulator).
  let disposed = false;
  const detach: Array<() => void> = [];
  const listen = (target: EventTarget, type: string, handler: (ev: Event) => void): void => {
    target.addEventListener(type, handler);
    detach.push(() => target.removeEventListener(type, handler));
  };
  if (volSlider) listen(volSlider, 'input', () => audio.setVolume(Number(volSlider.value)));
  listen(doc, 'pointerdown', () => audio.resumeOnGesture());
  listen(doc, 'keydown', () => audio.resumeOnGesture());

  const controls = bindLiveInputControls(inputSab, doc);
  const wireTouchBtn = (id: string, mask: number): void => {
    const el = doc.getElementById(id);
    if (!el) return;
    const up = (ev: Event): void => void [ev.preventDefault(), controls.setTouchButton(mask, false)];
    listen(el, 'pointerdown', (ev) => void [ev.preventDefault(), controls.setTouchButton(mask, true)]);
    for (const evt of ['pointerup', 'pointercancel', 'pointerleave']) listen(el, evt, up);
  };
  wireTouchBtn(PLAY_IDS.touchA, N64_BTN_A);
  wireTouchBtn(PLAY_IDS.touchB, N64_BTN_B);
  wireTouchBtn(PLAY_IDS.touchZ, N64_BTN_Z);
  wireTouchBtn(PLAY_IDS.touchStart, N64_BTN_START);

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
    if (localSlot === null) return { isHost: false, isSpectator: true };
    return { isHost: isRoomHost(view, localSlot), isSpectator: false };
  };

  const romLoader = bindRomLoader({
    doc,
    onStatus,
    isHost: () => resolveLibraryRole().isHost,
    isSpectator: () => resolveLibraryRole().isSpectator,
    getHostHash: () => controller.getLatestView()?.romSha256 ?? null,
    onLoadTimeout: () => {
      opts.onRomLoadTimeout?.();
    },
    onRom: (record) => {
      if (disposed) return; // a load that was still hashing/caching when the user left
      if (startMatchBtn) startMatchBtn.disabled = false;
      opts.onOwnRomHashed?.(true);
      void session.setRom(record);
    },
  });

  const syncDelayEffective = (): void => {
    if (delaySelect && delayAuto) delaySelect.disabled = delayAuto.checked;
    if (!delayEffective) return;
    const view = controller.getLatestView();
    const mode = hostModeToGameMode(modeSelect?.value, view?.mode ?? 'rollback');
    const fixed = Number(delaySelect?.value ?? 2);
    delayEffective.textContent = formatEffectiveDelayText(
      delayAuto?.checked ?? true,
      getAutoDelayFrames(),
      fixed,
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
  if (optNeural) {
    listen(optNeural, 'change', () => {
      neuralEnabled = optNeural.checked;
      neuralWeights.saveNeuralPredictionEnabled(neuralEnabled, opts.storage);
      host.postSetNeuralEnabled(neuralEnabled);
    });
  }
  void neuralWeights.fetchNeuralWeightsB64(opts.fetchImpl).then((b64) => {
    if (disposed || !b64) return;
    neuralModelB64 = b64;
    if (session.getEngineAttemptId() !== null) host.postLoadNeuralWeights(b64);
  });

  const onStartMatch = (): void => {
    syncStallClear();
    const rom = session.getRom();
    if (!rom) {
      onStatus('Load a ROM first before starting the room match.');
      return;
    }
    const view = controller.getLatestView();
    const mode = hostModeToGameMode(modeSelect?.value, view?.mode ?? 'rollback');
    const players = connectedPlayerCount(view);
    const delay = delayForStart(players, delayAuto?.checked ? String(getAutoDelayFrames()) : delaySelect?.value);
    const launch = (): void => {
      if (disposed) return;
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
      retryInFlight = false;
      stallRecovery.clear();
      void session.abortAttempt();
      showOverlay();
      opts.onReturnToLobby?.();
      const view = controller.getLatestView();
      if (view) setShown(hostControls, isRoomHost(view, controller.getLocalSlot()));
      onStatus('Returned to lobby.');
    },
  });
  syncStallClear = () => stallRecovery.clear();
  let streamAudioClone: MediaStreamTrack | null = null;
  let streamAudioSource: MediaStreamTrack | null = null;
  const getAudioTrack = (): MediaStreamTrack | null => {
    const raw = audio.getStreamTrack();
    if (!raw || raw.readyState === 'ended') return null;
    if (streamAudioSource === raw && streamAudioClone && streamAudioClone.readyState === 'live')
      return streamAudioClone;
    streamAudioSource = raw;
    streamAudioClone = typeof raw.clone === 'function' ? raw.clone() : raw;
    return streamAudioClone;
  };

  // The lobby preview (attempt 0) hides the overlay on `ready`, and Start Game lives in it: keep a way back.
  const onToggleRoom = (): void => {
    if (!romOverlay || (session.getEngineAttemptId() ?? 0) > 0) return; // a real attempt owns the screen
    const nextOverlayVisible = Boolean(romOverlay.hidden);
    opts.onPreviewToggle?.(nextOverlayVisible);
    setShown(romOverlay, nextOverlayVisible);
    setShown(gameScreen, !nextOverlayVisible);
    setShown(toolbar, true);
    if (!nextOverlayVisible) focusGame();
  };
  if (roomBtn) listen(roomBtn, 'click', onToggleRoom);

  return {
    applyRoomView(view: RoomView): void {
      if (view.attemptId !== resyncAttempt) [resyncAttempt, resyncGen, resyncPaused] = [view.attemptId, 0, false];
      sync.syncRoomView(view);
      resync?.syncRoomView(view);
      session.applyRoomView(view);
      const localSlot = controller.getLocalSlot();
      const isHost = isRoomHost(view, localSlot);
      setShown(hostControls, isHost && (view.state !== 'playing' || session.getEngineAttemptId() === null));
      syncPredictorVisibility();
      syncDelayEffective();
      const libraryKey = `${soloRequested || isHost}:${!soloRequested && localSlot === null}:${view.romSha256 ?? ''}`;
      if (libraryKey !== lastLibraryKey && ((lastLibraryKey = libraryKey), true)) void romLoader.refreshLibrary?.();
    },
    setAudioMuted: (muted: boolean): void => audio.setMuted(muted),
    getAudioTrack,
    hasRom: (): boolean => session.getRom() !== null,
    getAutoDelayFrames,
    getTouchSink: () => ({
      setTouchButton: controls.setTouchButton,
      setTouchStick: controls.setTouchStick,
      setTouchCStick: controls.setTouchCStick,
      clearLatches: controls.clearTouchLatches,
    }),
    queryFrontier(departedSlot: number, attemptId?: number): Promise<number | null> {
      if (disposed) return Promise.resolve(null);
      if (attemptId !== undefined && session.getEngineAttemptId() !== attemptId) return Promise.resolve(null);
      return host.queryFrontier(departedSlot);
    },
    sampleRenderHash: (): Promise<number> => (disposed ? Promise.resolve(0) : host.sampleRenderHash()),
    dispose(): void {
      disposed = true;
      for (const off of detach.splice(0)) off();
      unsubInputs();
      stallRecovery.dispose();
      resync?.dispose();
      sync.dispose();
      controls.dispose();
      romLoader.dispose();
      session.dispose(); // before the audio graph: an in-flight boot must not recreate it
      if (streamAudioClone && typeof streamAudioClone.stop === 'function') streamAudioClone.stop();
      [streamAudioClone, streamAudioSource] = [null, null];
      audio.dispose();
    },
  };
}
