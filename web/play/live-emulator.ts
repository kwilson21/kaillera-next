import { WIRE_VERSION } from '../../shared/constants.ts';
import { decodeInputPacket, encodeInputPacket } from '../../shared/protocol/wire-codec.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { WasmWorkerOutMessage } from '../workers/worker-protocol.ts';
import { connectedPlayerCount, delayForStart, popcount } from './attempt-plan.ts';
import { createAudioGraph } from './audio-graph.ts';
import {
  bindLiveInputControls,
  N64_BTN_A,
  N64_BTN_B,
  N64_BTN_START,
  N64_BTN_Z,
  type LiveInputBinding,
} from './controls.ts';
import { CoreHost, type FrontierWaitHandle } from './core-host.ts';
import { EngineSession } from './engine-session.ts';
import { hostModeToGameMode } from './host-settings.ts';
import { LiveNetplaySync } from './live-netplay-sync.ts';
import { PLAY_IDS } from './play-ids.ts';
import { bindRomLoader } from './rom-loader.ts';
import type { PlaySessionController } from './session-controller.ts';
import { setShown } from './shell-binder.ts';
import type { ShellEvent } from './shell-machine.ts';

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
  readonly onRomLoadTimeout?: () => void;
  readonly startSealWait?: ((onDeadline: () => void, timeoutMs: number) => FrontierWaitHandle) | undefined;
  readonly onStats?:
    | ((stats: { readonly fps: number; readonly frame: number; readonly rollbacks: number }) => void)
    | undefined;
}

export interface LiveEmulatorHandle {
  applyRoomView(view: RoomView): void;
  setAudioMuted(muted: boolean): void;
  hasRom(): boolean;
  queryFrontier(departedSlot: number, attemptId?: number): Promise<number | null>;
  dispose(): void;
}

const CORE_WORKER_URL = '/workers/v2-core-worker.js';

function slotLabels(slots: readonly number[]): string {
  return slots.map((s) => `P${s + 1}`).join(', ');
}

/**
 * Connects the stage `<canvas>`, ROM drop/library, keyboard/gamepad/touch controls, the generation-tagged
 * WebGL2 WASM Worker (`CoreHost`, fresh Worker + canvas per boot) and the live SFU transport.
 */
export function mountLiveEmulator(opts: LiveEmulatorOptions): LiveEmulatorHandle {
  const { doc, stage, inputSab, audioSab, controller, transport, soloRequested, onStatus } = opts;
  const [rawStartMatchBtn, rawVolSlider, rawModeSelect, rawDelaySelect, rawDelayAuto] = [
    doc.getElementById(PLAY_IDS.startBtn),
    doc.getElementById(PLAY_IDS.audioVolume),
    doc.getElementById(PLAY_IDS.modeSelect),
    doc.getElementById(PLAY_IDS.delaySelect),
    doc.getElementById(PLAY_IDS.delayAuto),
  ];
  const startMatchBtn = rawStartMatchBtn instanceof HTMLButtonElement ? rawStartMatchBtn : null;
  const volSlider = rawVolSlider instanceof HTMLInputElement ? rawVolSlider : null;
  const modeSelect = rawModeSelect instanceof HTMLSelectElement ? rawModeSelect : null;
  const delaySelect = rawDelaySelect instanceof HTMLSelectElement ? rawDelaySelect : null;
  const delayAuto = rawDelayAuto instanceof HTMLInputElement ? rawDelayAuto : null;
  const [perfReadout, romOverlay, gameScreen, toolbar, hostControls, roomBtn] = [
    doc.getElementById(PLAY_IDS.perfReadout),
    doc.getElementById(PLAY_IDS.overlay),
    doc.getElementById(PLAY_IDS.game),
    doc.getElementById(PLAY_IDS.toolbar),
    doc.getElementById(PLAY_IDS.hostControls),
    doc.getElementById(PLAY_IDS.roomBtn),
  ];

  const audio = createAudioGraph(audioSab);
  const showOverlay = (): void => {
    opts.onShellEvent?.({ type: 'RETURN_TO_LOBBY' });
    setShown(romOverlay, true);
    setShown(gameScreen, false);
    setShown(toolbar, false);
  };
  const failBoot = (message: string): void => {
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

  const sync = new LiveNetplaySync({
    transport,
    getLocalSlot: () => controller.getLocalSlot(),
    onDesyncNotice: (notice) => {
      controller.handleDesyncNotice(notice);
    },
    onSealTailInput: (attemptId, slot, frame, input) => {
      session.routeRemoteInput(attemptId, slot, frame, input);
    },
  });

  const handleWorkerMessage = (msg: WasmWorkerOutMessage): void => {
    switch (msg.kind) {
      case 'ready': {
        opts.onShellEvent?.({ type: 'CORE_READY' });
        setShown(romOverlay, false);
        setShown(gameScreen, true);
        setShown(toolbar, true);
        focusGame();
        runningText = describeRunning();
        onStatus(runningText);
        break;
      }
      case 'local-input':
        transport.sendInputs(
          encodeInputPacket({
            version: WIRE_VERSION,
            attemptId: msg.attemptId,
            slot: msg.slot,
            startFrame: msg.startFrame,
            ackFrame: msg.ackFrame,
            frames: msg.frames,
          }),
        );
        break;
      case 'stats':
        if (perfReadout) {
          perfReadout.textContent = `${msg.fps} FPS · Frame ${msg.frame} · Rollbacks ${msg.rollbacks}`;
        }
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
        // Fatal: the Worker stopped its loop. Bring the overlay (and its status line) back so the user sees why.
        failBoot(`Emulator error (${msg.code}): ${msg.message}`);
        break;
      default:
        break;
    }
  };

  const host = new CoreHost<HTMLCanvasElement>({
    doc,
    stage,
    workerUrl: CORE_WORKER_URL,
    startSealWait: opts.startSealWait,
    onMessage: handleWorkerMessage,
    onCanvasReplaced: (canvas) => {
      opts.onCanvasReplaced?.(canvas);
    },
    onWorkerError: (message) => {
      failBoot(`Core worker failed: ${message}`);
    },
  });

  const session: EngineSession = new EngineSession({
    host,
    inputSab,
    audioSab,
    soloRequested,
    getLocalSlot: () => controller.getLocalSlot(),
    ensureAudioStarted: () => audio.ensureStarted(),
    onSpectating: (attemptId) => {
      opts.onBootRejected?.(attemptId);
      showOverlay();
      onStatus(`Match #${attemptId} is in progress and you do not hold a seat in it.`);
    },
    onBootFailed: (message) => {
      failBoot(message);
    },
    onTornDown: () => {
      showOverlay();
      runningText = '';
      if (perfReadout) perfReadout.textContent = 'Idle';
      onStatus('Match ended — back in the lobby.');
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
  const resumeAudioOnGesture = (): void => {
    audio.resumeOnGesture();
  };
  listen(doc, 'pointerdown', resumeAudioOnGesture);
  listen(doc, 'keydown', resumeAudioOnGesture);

  const controls: LiveInputBinding = bindLiveInputControls(inputSab, doc);
  const wireTouchBtn = (id: string, mask: number): void => {
    const el = doc.getElementById(id);
    if (!el) return;
    const down = (ev: Event): void => {
      ev.preventDefault();
      controls.setTouchButton(mask, true);
    };
    const up = (ev: Event): void => {
      ev.preventDefault();
      controls.setTouchButton(mask, false);
    };
    listen(el, 'pointerdown', down);
    listen(el, 'pointerup', up);
    listen(el, 'pointercancel', up);
    listen(el, 'pointerleave', up);
  };
  wireTouchBtn(PLAY_IDS.touchA, N64_BTN_A);
  wireTouchBtn(PLAY_IDS.touchB, N64_BTN_B);
  wireTouchBtn(PLAY_IDS.touchZ, N64_BTN_Z);
  wireTouchBtn(PLAY_IDS.touchStart, N64_BTN_START);

  const unsubInputs = transport.onInputs((fromSlot, payload) => {
    const decoded = decodeInputPacket(payload);
    if (!decoded.ok) return;
    const pkt = decoded.packet;
    if (pkt.slot !== fromSlot) return;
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
    const localPid = view.seats.find((s) => s.slot === localSlot)?.pid ?? null;
    const isHost = (localPid !== null && localPid === view.roomOwnerId) || localSlot === view.matchHostSlot;
    return { isHost, isSpectator: false };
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

  const syncDelaySelect = (): void => {
    if (delaySelect && delayAuto) delaySelect.disabled = delayAuto.checked;
  };
  syncDelaySelect();
  if (delayAuto) listen(delayAuto, 'change', syncDelaySelect);

  const onStartMatch = (): void => {
    const rom = session.getRom();
    if (!rom) {
      onStatus('Load a ROM first before starting the room match.');
      return;
    }
    const view = controller.getLatestView();
    const mode = hostModeToGameMode(modeSelect?.value, view?.mode ?? 'rollback');
    const players = connectedPlayerCount(view);
    const delay = delayForStart(players, delayAuto?.checked ? 'auto' : delaySelect?.value);
    controller.startAttempt({ mode, delay, romSha256: rom.sha256, sessionSaveHash: null });
    const modeLabel = mode === 'lockstep' ? 'classic' : mode;
    onStatus(`Starting ${players}P ${modeLabel} match (delay ${delay}f)…`);
  };
  if (startMatchBtn) listen(startMatchBtn, 'click', onStartMatch);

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
      sync.syncRoomView(view);
      session.applyRoomView(view);
      const localSlot = controller.getLocalSlot();
      const localPid = localSlot === null ? null : (view.seats.find((s) => s.slot === localSlot)?.pid ?? null);
      const isHost =
        (localPid !== null && localPid === view.roomOwnerId) ||
        (localSlot !== null && localSlot === view.matchHostSlot);
      setShown(hostControls, isHost && view.state !== 'playing');
      const libraryKey = `${soloRequested || isHost}:${!soloRequested && localSlot === null}:${view.romSha256 ?? ''}`;
      if (libraryKey !== lastLibraryKey) {
        lastLibraryKey = libraryKey;
        void romLoader.refreshLibrary?.();
      }
    },
    setAudioMuted(muted: boolean): void {
      audio.setMuted(muted);
    },
    hasRom(): boolean {
      return session.getRom() !== null;
    },
    queryFrontier(departedSlot: number, attemptId?: number): Promise<number | null> {
      if (disposed) return Promise.resolve(null);
      if (attemptId !== undefined && session.getEngineAttemptId() !== attemptId) return Promise.resolve(null);
      return host.queryFrontier(departedSlot);
    },
    dispose(): void {
      disposed = true;
      for (const off of detach.splice(0)) off();
      unsubInputs();
      sync.dispose();
      controls.dispose();
      romLoader.dispose();
      session.dispose(); // before the audio graph: an in-flight boot must not recreate it
      audio.dispose();
    },
  };
}
