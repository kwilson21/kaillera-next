import { WIRE_VERSION } from '../../shared/constants.ts';
import { decodeInputPacket, encodeInputPacket } from '../../shared/protocol/wire-codec.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { DeferredSfuTransport } from '../transport/deferred-sfu-transport.ts';
import type { WasmWorkerInMessage, WasmWorkerOutMessage } from '../workers/wasm-core-worker.ts';
import {
  bindLiveInputControls,
  N64_BTN_A,
  N64_BTN_B,
  N64_BTN_START,
  N64_BTN_Z,
  type LiveInputBinding,
} from './controls.ts';
import { listCachedRoms, loadCachedRom, saveRomToLibrary, type LoadedRomRecord } from './rom-library.ts';
import type { PlaySessionController } from './session-controller.ts';

export interface LiveEmulatorOptions {
  readonly doc: Document;
  readonly canvas: HTMLCanvasElement;
  readonly inputSab: SharedArrayBuffer;
  readonly controller: PlaySessionController;
  readonly transport: DeferredSfuTransport;
  readonly roomId: string;
  readonly soloRequested: boolean;
  readonly onStatus: (message: string) => void;
}

export interface LiveEmulatorHandle {
  applyRoomView(view: RoomView): void;
  dispose(): void;
}

function requiredSlotSpan(view: RoomView | null): number {
  if (!view) return 1;
  let maxSlot = -1;
  for (const seat of view.seats) {
    if (seat.pid !== null && seat.connected && seat.slot > maxSlot) {
      maxSlot = seat.slot;
    }
  }
  return Math.max(1, Math.min(4, maxSlot + 1));
}

/**
 * Connects the browser `<canvas>`, ROM drop/library, keyboard/gamepad/touch controls,
 * dedicated WebGL2 WASM Worker (`/static/dist/v2-core-worker.js`), and live SFU transport.
 */
export function mountLiveEmulator(opts: LiveEmulatorOptions): LiveEmulatorHandle {
  const { doc, canvas, inputSab, controller, transport, roomId, soloRequested, onStatus } = opts;
  const rawRomInput = doc.getElementById('v2-rom-file-input');
  const romInput = rawRomInput instanceof HTMLInputElement ? rawRomInput : null;
  const dropZone = doc.getElementById('v2-rom-dropzone');
  const rawCachedSelect = doc.getElementById('v2-cached-rom-select');
  const cachedSelect = rawCachedSelect instanceof HTMLSelectElement ? rawCachedSelect : null;
  const rawCachedLoadBtn = doc.getElementById('v2-cached-rom-load-btn');
  const cachedLoadBtn = rawCachedLoadBtn instanceof HTMLButtonElement ? rawCachedLoadBtn : null;
  const rawStartMatchBtn = doc.getElementById('v2-start-match-btn');
  const startMatchBtn = rawStartMatchBtn instanceof HTMLButtonElement ? rawStartMatchBtn : null;
  const rawCopyInviteBtn = doc.getElementById('v2-copy-invite-btn');
  const copyInviteBtn = rawCopyInviteBtn instanceof HTMLButtonElement ? rawCopyInviteBtn : null;
  const perfReadout = doc.getElementById('v2-perf-readout');
  const romOverlay = doc.getElementById('v2-rom-overlay');

  let worker: Worker | null = null;
  let canvasTransferred = false;
  let loadedRom: LoadedRomRecord | null = null;
  let latestView: RoomView | null = null;
  let activeAttemptId = 0;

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
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', up);
  };
  wireTouchBtn('v2-touch-a', N64_BTN_A);
  wireTouchBtn('v2-touch-b', N64_BTN_B);
  wireTouchBtn('v2-touch-z', N64_BTN_Z);
  wireTouchBtn('v2-touch-start', N64_BTN_START);

  const unsubInputs = transport.onInputs((_fromSlot, payload) => {
    if (!worker) return;
    const decoded = decodeInputPacket(payload);
    if (!decoded.ok) return;
    const pkt = decoded.packet;
    if (pkt.attemptId !== activeAttemptId) return;
    for (let i = 0; i < pkt.frames.length; i += 1) {
      const frame = pkt.startFrame - i;
      const input = pkt.frames[i];
      if (frame >= 0 && input) {
        const msg: WasmWorkerInMessage = { kind: 'remote-input', slot: pkt.slot, frame, input };
        worker.postMessage(msg);
      }
    }
  });

  const bootWorkerWithRom = (rom: LoadedRomRecord): void => {
    if (typeof Worker !== 'function' || typeof canvas.transferControlToOffscreen !== 'function') {
      onStatus('This browser does not support OffscreenCanvas WebGL2 Workers.');
      return;
    }
    const isPlaying = !soloRequested && latestView?.state === 'playing';
    const players = isPlaying ? requiredSlotSpan(latestView) : 1;
    const localSlot = isPlaying ? (controller.getLocalSlot() ?? 0) : 0;
    const attemptId = isPlaying ? (latestView?.attemptId ?? 1) : 0;
    const delayFrames = players === 1 ? 0 : Math.max(1, latestView?.delay ?? 2);
    activeAttemptId = attemptId;

    if (worker) {
      worker.postMessage({ kind: 'stop' } satisfies WasmWorkerInMessage);
      worker.terminate();
      worker = null;
    }
    if (canvasTransferred) {
      onStatus('Reloading canvas for new ROM…');
      globalThis.location.reload();
      return;
    }

    const offscreen = canvas.transferControlToOffscreen();
    canvasTransferred = true;
    const w = new Worker('/workers/v2-core-worker.js', { type: 'module' });
    worker = w;

    w.onmessage = (ev: MessageEvent<WasmWorkerOutMessage>) => {
      const msg = ev.data;
      if (msg.kind === 'ready') {
        if (romOverlay) romOverlay.hidden = true;
        if (doc.activeElement instanceof HTMLElement) doc.activeElement.blur();
        canvas.tabIndex = 0;
        canvas.focus();
        onStatus(`Running ${rom.name} (${players === 1 ? 'Solo 0f' : `${players}P Rollback ${delayFrames}f`})`);
      } else if (msg.kind === 'local-input') {
        const encoded = encodeInputPacket({
          version: WIRE_VERSION,
          attemptId: msg.attemptId,
          slot: msg.slot,
          startFrame: msg.startFrame,
          ackFrame: msg.ackFrame,
          frames: msg.frames,
        });
        transport.sendInputs(encoded);
      } else if (msg.kind === 'stats') {
        if (perfReadout) {
          perfReadout.textContent = `${msg.fps} FPS · Frame ${msg.frame} · Rollbacks ${msg.rollbacks}`;
        }
      } else if (msg.kind === 'error') {
        onStatus(`Emulator error: ${msg.message}`);
      }
    };
    w.onerror = (err) => {
      onStatus(`Core worker failed: ${err.message}`);
    };

    const romCopy = new ArrayBuffer(rom.bytes.byteLength);
    new Uint8Array(romCopy).set(rom.bytes);
    const bootMsg: WasmWorkerInMessage = {
      kind: 'boot',
      canvas: offscreen,
      inputSab,
      romBuffer: romCopy,
      attemptId,
      localSlot,
      numPlayers: players,
      delayFrames,
    };
    w.postMessage(bootMsg, [offscreen, romCopy]);
  };

  const handleRomBytes = async (name: string, bytes: Uint8Array): Promise<void> => {
    onStatus(`Hashing & caching ${name} locally…`);
    const record = await saveRomToLibrary(name, bytes);
    loadedRom = record;
    await refreshCachedRomSelect();
    if (startMatchBtn) startMatchBtn.disabled = false;
    bootWorkerWithRom(record);
  };

  const refreshCachedRomSelect = async (): Promise<void> => {
    if (!cachedSelect) return;
    const metas = await listCachedRoms();
    cachedSelect.innerHTML = '';
    if (metas.length === 0) {
      const opt = doc.createElement('option');
      opt.value = '';
      opt.textContent = 'No saved ROMs yet — drop a .z64 file';
      cachedSelect.appendChild(opt);
      if (cachedLoadBtn) cachedLoadBtn.disabled = true;
      return;
    }
    for (const meta of metas) {
      const opt = doc.createElement('option');
      opt.value = meta.sha256;
      opt.textContent = `${meta.name} (${(meta.sizeBytes / (1024 * 1024)).toFixed(1)} MiB)`;
      cachedSelect.appendChild(opt);
    }
    if (cachedLoadBtn) cachedLoadBtn.disabled = false;
  };

  const onFileSelected = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    const buf = new Uint8Array(await file.arrayBuffer());
    await handleRomBytes(file.name, buf);
  };

  romInput?.addEventListener('change', () => {
    void onFileSelected(romInput.files?.[0]);
  });

  dropZone?.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    dropZone.classList.add('v2-drop-active');
  });
  dropZone?.addEventListener('dragleave', () => {
    dropZone.classList.remove('v2-drop-active');
  });
  dropZone?.addEventListener('drop', (ev) => {
    ev.preventDefault();
    dropZone.classList.remove('v2-drop-active');
    const file = ev.dataTransfer?.files?.[0];
    void onFileSelected(file);
  });

  cachedLoadBtn?.addEventListener('click', () => {
    const sha = cachedSelect?.value ?? '';
    if (!sha) return;
    void loadCachedRom(sha).then((rec) => {
      if (!rec) {
        onStatus('Saved ROM not found in local storage.');
        return;
      }
      loadedRom = rec;
      if (startMatchBtn) startMatchBtn.disabled = false;
      bootWorkerWithRom(rec);
    });
  });

  startMatchBtn?.addEventListener('click', () => {
    if (!loadedRom) {
      onStatus('Load a ROM first before starting the room match.');
      return;
    }
    const mode = latestView?.mode ?? 'rollback';
    const players = requiredSlotSpan(latestView);
    const delay = players === 1 ? 0 : Math.max(1, latestView?.delay ?? 2);
    controller.startAttempt({
      mode,
      delay,
      romSha256: loadedRom.sha256,
      sessionSaveHash: null,
    });
    const modeLabel = mode === 'lockstep' ? 'classic' : mode;
    onStatus(`Starting ${players}P ${modeLabel} match (delay ${delay}f)…`);
  });

  copyInviteBtn?.addEventListener('click', () => {
    const inviteUrl = `${globalThis.location.origin}/play/play-v2.html?room=${encodeURIComponent(roomId)}`;
    void globalThis.navigator.clipboard?.writeText(inviteUrl).then(
      () => onStatus(`Invite link copied: ${inviteUrl}`),
      () => onStatus(`Share this URL: ${inviteUrl}`),
    );
  });

  void refreshCachedRomSelect();

  return {
    applyRoomView(view: RoomView): void {
      latestView = view;
      if (worker && view.state === 'playing' && view.attemptId > activeAttemptId) {
        activeAttemptId = view.attemptId;
        const players = requiredSlotSpan(view);
        const localSlot = controller.getLocalSlot() ?? 0;
        const msg: WasmWorkerInMessage = {
          kind: 'reconfigure',
          attemptId: view.attemptId,
          localSlot,
          numPlayers: players,
          delayFrames: players === 1 ? 0 : Math.max(1, view.delay),
        };
        worker.postMessage(msg);
      }
    },
    dispose(): void {
      unsubInputs();
      controls.dispose();
      if (worker) {
        worker.postMessage({ kind: 'stop' } satisfies WasmWorkerInMessage);
        worker.terminate();
        worker = null;
      }
    },
  };
}
