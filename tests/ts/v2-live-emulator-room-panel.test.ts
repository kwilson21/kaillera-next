import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { INPUT_WIRE_VERSION } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { encodeInputPacket, NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import type { DesyncNotice } from '../../web/netcode/rollback-types.ts';
import type { LiveEmulatorHandle, LiveEmulatorOptions } from '../../web/play/live-emulator.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { LoadedRomRecord } from '../../web/play/rom-library.ts';
import type { PlaySessionController } from '../../web/play/session-controller.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';
import type { WasmWorkerOutMessage } from '../../web/workers/worker-protocol.ts';

/**
 * The real `live-emulator.ts`, `EngineSession` and `attempt-plan.ts` run as shipped. Only the browser-bound modules
 * (CoreHost/Worker, AudioContext, key/gamepad binding, ROM picker) are replaced, bundle-time, by stubs that report
 * `ready` for every boot. Pins the host flow: a ROM loaded in the lobby boots the attempt-0 preview, whose `ready`
 * hides the overlay that holds Start Game, so a toolbar control must bring the overlay (and Start) back.
 */
const STUBS = {
  'core-host': `
export const DEFAULT_BOOT_READY_TIMEOUT_MS = 10000;
export const DEFAULT_TEARDOWN_TIMEOUT_MS = 2000;
export class CoreHost {
  constructor(o) { this.o = o; this.canvas = { tabIndex: -1, focus() { globalThis.knRoomProbe.focus += 1; } }; }
  getCanvas() { return this.canvas; }
  async boot(p) {
    globalThis.knRoomProbe.onWorkerMessage = this.o.onMessage;
    globalThis.knRoomProbe.bootParams.push(p);
    queueMicrotask(() => this.o.onMessage({ kind: 'ready', generation: 1, frame: 0, numPlayers: 1, activeSlotMask: p.activeSlotMask }));
  }
  async stop() { globalThis.knRoomProbe.stops = (globalThis.knRoomProbe.stops ?? 0) + 1; }
  pause() {} resume() {} async installResyncSnapshot() { return false; }
  postRemoteInput(slot, frame) { globalThis.knRoomProbe.remoteInputs.push({ slot, frame }); }
  postStreamingInput(slot, input) { (globalThis.knRoomProbe.streamingInputs ??= []).push({ slot, input }); }
  postRemoteAck(slot, ackFrame) { globalThis.knRoomProbe.remoteAcks.push({ slot, ackFrame }); }
  postGapAsk(fromSlot, targetSlot, fromFrame, toFrame) { globalThis.knRoomProbe.gapAsks.push({ fromSlot, targetSlot, fromFrame, toFrame }); }
  postSetNeuralEnabled(enabled) { globalThis.knRoomProbe.neuralToggles.push(enabled); }
  postLoadNeuralWeights(modelB64) { globalThis.knRoomProbe.neuralWeights.push(modelB64); }
}`,
  'audio-graph': `
export function createAudioGraph() {
  return { ensureStarted: async () => 48000, getStreamTrack: () => globalThis.knRoomProbe.audioTrack ?? null, resumeOnGesture() {}, setVolume() {}, setMuted() {}, dispose() {} };
}`,
  controls: `
export const N64_BTN_A = 1, N64_BTN_B = 2, N64_BTN_START = 4, N64_BTN_Z = 8;
export function bindLiveInputControls() { return { setTouchButton() {}, setTouchStick() {}, dispose() {} }; }`,
  'rom-loader': `
export const DEFAULT_ROM_LOAD_TIMEOUT_MS = 10000;
export function bindRomLoader(o) {
  globalThis.knRoomProbe.onRom = o.onRom;
  globalThis.knRoomProbe.loaderOpts = o;
  return { refreshLibrary() { globalThis.knRoomProbe.refreshes = (globalThis.knRoomProbe.refreshes ?? 0) + 1; }, dispose() {} };
}`,
} satisfies Record<string, string>;

interface FakeAudioTrack {
  kind: string;
  readyState: string;
  stop(): void;
  clone(): FakeAudioTrack;
}

interface Probe {
  focus: number;
  stops?: number;
  refreshes?: number;
  loaderOpts?: { isHost?: () => boolean; isSpectator?: () => boolean; getHostHash?: () => string | null };
  onRom: ((record: LoadedRomRecord) => void) | null;
  remoteInputs: Array<{ slot: number; frame: number }>;
  streamingInputs?: Array<{ slot: number; input: typeof NEUTRAL_INPUT }>;
  audioTrack?: FakeAudioTrack | null;
  remoteAcks: Array<{ slot: number; ackFrame: number }>;
  gapAsks: Array<{ fromSlot: number; targetSlot: number; fromFrame: number; toFrame: number }>;
  neuralToggles: boolean[];
  neuralWeights: string[];
  bootParams: Array<{ readonly neuralEnabled?: boolean; readonly neuralModelB64?: string }>;
  onWorkerMessage?: (msg: WasmWorkerOutMessage) => void;
}

class FakeEl {
  hidden = false;
  disabled = false;
  textContent = '';
  tabIndex = -1;
  readonly handlers: Array<() => void> = [];
  addEventListener(_type: string, fn: () => void): void {
    this.handlers.push(fn);
  }
  removeEventListener(_type: string, fn: () => void): void {
    this.handlers.splice(this.handlers.indexOf(fn), 1);
  }
  click(): void {
    for (const fn of this.handlers) fn();
  }
}
class FakeButton extends FakeEl {}

class FakeInput extends FakeEl {
  checked = false;
  type = 'checkbox';
}
class FakeSelect extends FakeEl {
  value = '1';
}

let tmp = '';
let mountLiveEmulator: ((opts: LiveEmulatorOptions) => LiveEmulatorHandle) | null = null;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'kn-room-panel-'));
  const stubFiles = new Map<string, string>();
  for (const [name, src] of Object.entries(STUBS)) {
    const path = join(tmp, `stub-${name}.mjs`);
    writeFileSync(path, src);
    stubFiles.set(name, path);
  }
  const outfile = join(tmp, 'live-emulator.mjs');
  await build({
    entryPoints: [resolve('web/play/live-emulator.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-browser-modules',
        setup(b) {
          for (const [name, path] of stubFiles) b.onResolve({ filter: new RegExp(`/${name}\\.ts$`) }, () => ({ path }));
        },
      },
    ],
  });
  Reflect.set(globalThis, 'HTMLButtonElement', FakeButton);
  Reflect.set(globalThis, 'HTMLElement', FakeEl);
  Reflect.set(globalThis, 'HTMLInputElement', FakeInput);
  Reflect.set(globalThis, 'HTMLSelectElement', FakeSelect);
  const mod: { readonly mountLiveEmulator: (opts: LiveEmulatorOptions) => LiveEmulatorHandle } = await import(
    pathToFileURL(outfile).href
  );
  mountLiveEmulator = mod.mountLiveEmulator;
});

after(() => {
  for (const name of ['HTMLButtonElement', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'knRoomProbe']) {
    Reflect.deleteProperty(globalThis, name);
  }
  rmSync(tmp, { recursive: true, force: true });
});

function roomView(state: 'lobby' | 'playing', attemptId: number): RoomView {
  const seats = [0, 1, 2, 3].map((slot) => ({
    slot,
    pid: slot < 2 ? `p${slot}` : null,
    name: null,
    seatGeneration: 1,
    connected: slot < 2,
    disconnectedAtMs: null,
    sfuOnlyPreferred: false,
    romReady: true,
    sealedAtFrame: null,
  }));
  return {
    roomId: 'R',
    roomVersion: attemptId + 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId,
    delay: 2,
    gameId: 'ssb64',
    romSha256: 'a'.repeat(64),
    sessionSaveHash: null,
    seats,
    spectatorCount: 0,
    state,
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('host flow: selecting a ROM in lobby keeps overlay visible and enables Start Game without auto-booting', async () => {
  if (!mountLiveEmulator) throw new Error('live-emulator bundle was not built');
  const probe: Probe = {
    focus: 0,
    onRom: null,
    remoteInputs: [],
    remoteAcks: [],
    gapAsks: [],
    neuralToggles: [],
    neuralWeights: [],
    bootParams: [],
  };
  Reflect.set(globalThis, 'knRoomProbe', probe);
  const overlay = new FakeEl();
  const startBtn = Object.assign(new FakeButton(), { disabled: true });
  const [gameScreen, toolbar, hostControls, roomBtn] = [new FakeEl(), new FakeEl(), new FakeEl(), new FakeEl()];
  gameScreen.hidden = toolbar.hidden = hostControls.hidden = true;
  const delayAuto = Object.assign(new FakeInput(), { checked: true });
  const delaySelect = Object.assign(new FakeSelect(), { value: '5' });
  const modeSelect = Object.assign(new FakeSelect(), { value: 'rollback' });
  const byId = new Map<string, FakeEl>([
    [PLAY_IDS.overlay, overlay],
    [PLAY_IDS.game, gameScreen],
    [PLAY_IDS.toolbar, toolbar],
    [PLAY_IDS.hostControls, hostControls],
    [PLAY_IDS.modeSelect, modeSelect],
    [PLAY_IDS.delayAuto, delayAuto],
    [PLAY_IDS.delaySelect, delaySelect],
    [PLAY_IDS.startBtn, startBtn],
    [PLAY_IDS.roomBtn, roomBtn],
  ]);
  const doc = Object.assign(Object.create(null), {
    activeElement: null,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: () => new FakeEl(),
    addEventListener() {},
    removeEventListener() {},
  });
  const lobby = roomView('lobby', 0);
  let localSlot: number | null = 0;
  let currentView = lobby;
  const started: Array<Parameters<PlaySessionController['startAttempt']>[0]> = [];
  const desyncNotices: DesyncNotice[] = [];
  const sentControls: ControlMessage[] = [];
  const inputListeners: Array<(fromSlot: number, payload: Uint8Array) => void> = [];
  const controlListeners: Array<(fromSlot: number, msg: ControlMessage) => void> = [];
  const handle = mountLiveEmulator({
    doc,
    stage: Object.create(null),
    inputSab: Object.create(null),
    audioSab: Object.create(null),
    controller: Object.assign(Object.create(null), {
      getLocalSlot: () => localSlot,
      getLatestView: () => currentView,
      handleDesyncNotice: (notice: DesyncNotice) => {
        desyncNotices.push(notice);
      },
      startAttempt: (o: Parameters<PlaySessionController['startAttempt']>[0]) => {
        started.push(o);
        return true;
      },
    }),
    transport: Object.assign(Object.create(null), {
      onInputs: (cb: (fromSlot: number, payload: Uint8Array) => void) => {
        inputListeners.push(cb);
        return () => {};
      },
      onControl: (cb: (fromSlot: number, msg: ControlMessage) => void) => {
        controlListeners.push(cb);
        return () => {};
      },
      sendControl(msg: ControlMessage) {
        sentControls.push(msg);
      },
      sendInputs() {},
    }),
    roomId: 'R',
    soloRequested: false,
    onStatus: () => {},
  });
  try {
    handle.applyRoomView(lobby);
    assert.equal(
      `${probe.refreshes}|${probe.loaderOpts?.isHost?.()}|${probe.loaderOpts?.isSpectator?.()}|${probe.loaderOpts?.getHostHash?.()}`,
      `1|true|false|${'a'.repeat(64)}`,
    );
    assert.equal(hostControls.hidden, false, 'host-controls is revealed when the host receives RoomView');
    assert.equal(delaySelect.disabled, true, 'delay-select stays disabled while delay-auto is checked');
    probe.onRom?.({ sha256: 'a'.repeat(64), name: 'ssb64.z64', sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array(4) });
    assert.equal(startBtn.disabled, false, 'Start is enabled as soon as a ROM is loaded');
    await settle();
    assert.equal(
      overlay.hidden,
      false,
      'selecting/using a ROM in lobby must keep #overlay visible without auto-booting',
    );
    assert.equal(probe.bootParams.length, 0, 'selecting/using a ROM in lobby spawns zero Workers');
    probe.onRom?.({
      sha256: 'b'.repeat(64),
      name: 'smash-remix.z64',
      sizeBytes: 4,
      savedAtMs: 0,
      bytes: new Uint8Array([9, 8, 7, 6]),
    });
    await settle();
    assert.equal(overlay.hidden, false, 'switching ROM via Use keeps overlay open');
    assert.equal(probe.bootParams.length, 0, 'switching ROM via Use spawns zero Workers');
    probe.onRom?.({ sha256: 'a'.repeat(64), name: 'ssb64.z64', sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array(4) });
    await settle();

    startBtn.click();
    assert.equal(started.length, 1, 'Start Game sends start-attempt for the host');
    assert.equal(started[0]?.mode, 'rollback', 'default mode-select sends rollback');
    assert.equal(started[0]?.delay, 1, 'checked delay-auto overrides select value with Auto (1)');
    delayAuto.checked = false;
    for (const fn of delayAuto.handlers) fn();
    assert.equal(delaySelect.disabled, false, 'unchecking delay-auto enables manual delay-select');
    modeSelect.value = 'classic';
    startBtn.click();
    assert.equal(started[1]?.mode, 'lockstep', 'classic mode-select maps to lockstep on start-attempt');
    assert.equal(started[1]?.delay, 5, 'manual delay-select value is sent when delay-auto is unchecked');
    modeSelect.value = 'streaming';
    startBtn.click();
    assert.equal(started[2]?.mode, 'streaming', 'streaming mode-select sends streaming on start-attempt');

    handle.applyRoomView(roomView('playing', 1));
    assert.equal(probe.refreshes, 1, 'unchanged role and romSha256 must not re-refresh ROM library');
    await settle();
    assert.equal(probe.bootParams.length, 1, 'entering playing boots the selected ROM');
    const onInputsCb = inputListeners[0];
    assert.ok(onInputsCb);
    const forged = new Uint8Array(
      encodeInputPacket({
        version: INPUT_WIRE_VERSION,
        attemptId: 1,
        slot: 2,
        startFrame: 0,
        ackFrame: 0,
        frames: [NEUTRAL_INPUT],
      }),
    );
    onInputsCb(1, forged);
    assert.deepEqual([probe.remoteInputs.length, probe.remoteAcks.length], [0, 0]);
    const matched = new Uint8Array(
      encodeInputPacket({
        version: INPUT_WIRE_VERSION,
        attemptId: 1,
        slot: 1,
        startFrame: 0,
        ackFrame: 0,
        frames: [NEUTRAL_INPUT],
      }),
    );
    onInputsCb(1, matched);
    assert.deepEqual(probe.remoteInputs, [{ slot: 1, frame: 0 }]);
    assert.deepEqual(probe.remoteAcks, [{ slot: 1, ackFrame: 0 }]);
    probe.onWorkerMessage?.({ kind: 'confirmed-hash', generation: 1, attemptId: 1, frame: 30, hash: 0x12345678 });
    assert.deepEqual(sentControls, [
      { type: 'confirmed-hash', attemptId: 1, slot: 0, frame: 30, rdramHash: 0x12345678, cpuHash: 0 },
    ]);
    controlListeners[0]?.(1, {
      type: 'confirmed-hash',
      attemptId: 1,
      slot: 1,
      frame: 30,
      rdramHash: 0xdeadbeef,
      cpuHash: 0,
    });
    assert.deepEqual(desyncNotices, [], 'single confirmed-hash mismatch waits for K=3 confirmation');
    for (const [frame, localHash, remoteHash] of [
      [60, 0x12345679, 0xdeadbef0],
      [90, 0x1234567a, 0xdeadbef1],
    ] as const) {
      probe.onWorkerMessage?.({ kind: 'confirmed-hash', generation: 1, attemptId: 1, frame, hash: localHash });
      controlListeners[0]?.(1, {
        type: 'confirmed-hash',
        attemptId: 1,
        slot: 1,
        frame,
        rdramHash: remoteHash,
        cpuHash: 0,
      });
    }
    assert.deepEqual(desyncNotices, [
      { attemptId: 1, frame: 90, localRdramHash: 0x1234567a, remoteRdramHash: 0xdeadbef1, remoteSlot: 1 },
    ]);
    roomBtn.click();
    assert.equal(overlay.hidden, true, 'during a real attempt the Room button does not cover the match');
    localSlot = 1;
    currentView = { ...lobby, romSha256: 'b'.repeat(64) };
    handle.applyRoomView(currentView);
    const guestState = `${probe.refreshes}|${probe.loaderOpts?.isHost?.()}|${probe.loaderOpts?.isSpectator?.()}|${probe.loaderOpts?.getHostHash?.()}`;
    assert.equal(guestState, `2|false|false|${'b'.repeat(64)}`);
    localSlot = null;
    handle.applyRoomView(currentView);
    assert.equal(
      `${probe.refreshes}|${probe.loaderOpts?.isHost?.()}|${probe.loaderOpts?.isSpectator?.()}`,
      '3|false|true',
    );
  } finally {
    handle.dispose();
  }
});

test('Slice B2 wires auto delay RTT selection, neural toggle/weights, gap-ask relay, and stall-timeout retry/lobby recovery', async () => {
  const probe: Probe = {
    focus: 0,
    onRom: null,
    remoteInputs: [],
    remoteAcks: [],
    gapAsks: [],
    neuralToggles: [],
    neuralWeights: [],
    bootParams: [],
  };
  Reflect.set(globalThis, 'knRoomProbe', probe);

  const stage = new FakeEl();
  const startBtn = new FakeButton();
  const modeSelect = new FakeSelect();
  modeSelect.value = 'rollback';
  const delaySelect = new FakeSelect();
  delaySelect.value = '5';
  const delayAuto = new FakeInput();
  delayAuto.checked = true;
  const delayEffective = new FakeEl();
  const predictorSetting = new FakeEl();
  const optNeural = new FakeInput();
  optNeural.checked = true;
  const stallBanner = new FakeEl();
  stallBanner.hidden = true;
  const stallDetail = new FakeEl();
  const stallRetryBtn = new FakeButton();
  const stallLobbyBtn = new FakeButton();
  const overlay = new FakeEl();
  const gameScreen = new FakeEl();
  const toolbar = new FakeEl();
  const els = new Map<string, FakeEl>([
    [PLAY_IDS.startBtn, startBtn],
    [PLAY_IDS.modeSelect, modeSelect],
    [PLAY_IDS.delaySelect, delaySelect],
    [PLAY_IDS.delayAuto, delayAuto],
    [PLAY_IDS.delayEffective, delayEffective],
    [PLAY_IDS.inputPredictorSetting, predictorSetting],
    [PLAY_IDS.optNeuralPrediction, optNeural],
    [PLAY_IDS.stallBanner, stallBanner],
    [PLAY_IDS.stallDetail, stallDetail],
    [PLAY_IDS.stallRetryBtn, stallRetryBtn],
    [PLAY_IDS.stallLobbyBtn, stallLobbyBtn],
    [PLAY_IDS.overlay, overlay],
    [PLAY_IDS.game, gameScreen],
    [PLAY_IDS.toolbar, toolbar],
  ]);

  let rttConnected = true;
  let rttMs = 134; // round(134 / 33.34) === 4f
  let currentView = roomView('lobby', 0);
  const started: Array<{ mode: string; delay: number }> = [];
  const sentControls: ControlMessage[] = [];
  const sentControlTargets: Array<number | undefined> = [];
  const controlListeners: Array<(fromSlot: number, message: ControlMessage) => void> = [];
  const statusLog: string[] = [];
  let lobbyReturns = 0;

  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };
  const validB64 = Buffer.alloc(692 * 4, 7).toString('base64');
  const fetchImpl: typeof fetch = Object.assign(
    async () => ({
      ok: true,
      text: async () => JSON.stringify({ weights_count: 692, model_b64: validB64 }),
    }),
    Object.create(null),
  );

  const controller = Object.assign(Object.create(null), {
    getLocalSlot: () => 0,
    getLatestView: () => currentView,
    startAttempt: (p: { mode: string; delay: number }) => started.push(p),
    handleDesyncNotice() {},
  });

  const transport = Object.assign(Object.create(null), {
    localSlot: 0,
    isConnected: () => rttConnected,
    getRttMs: () => rttMs,
    onInputs: () => () => {},
    onControl: (fn: (fromSlot: number, message: ControlMessage) => void) => {
      controlListeners.push(fn);
      return () => {};
    },
    sendControl: (m: ControlMessage, targetSlot?: number) => {
      sentControls.push(m);
      sentControlTargets.push(targetSlot);
    },
    sendInputs() {},
  });

  const handle = mountLiveEmulator!({
    doc: Object.assign(Object.create(null), {
      activeElement: null,
      getElementById: (id: string) => els.get(id) ?? null,
      addEventListener() {},
      removeEventListener() {},
    }),
    stage: Object.assign(Object.create(null), stage),
    inputSab: new SharedArrayBuffer(64),
    audioSab: new SharedArrayBuffer(128),
    controller,
    transport,
    roomId: 'r-b2',
    soloRequested: false,
    storage,
    fetchImpl,
    onReturnToLobby: () => {
      lobbyReturns += 1;
    },
    onStatus: (m) => statusLog.push(m),
  });

  try {
    await new Promise((r) => setTimeout(r, 15));
    probe.onRom?.({ sha256: 'a'.repeat(64), name: 'Smash 64', bytes: new Uint8Array([1]), sizeBytes: 1, savedAtMs: 0 });
    await new Promise((r) => setTimeout(r, 15));

    // Disconnected RTT is ignored -> falls back to 1f; connected 134ms RTT -> 1f; 267ms RTT -> Auto (4).
    rttConnected = false;
    handle.applyRoomView(currentView);
    assert.equal(handle.getAutoDelayFrames(), 1);
    assert.equal(delayEffective.textContent, 'Auto (1)');

    rttConnected = true;
    rttMs = 134;
    handle.applyRoomView(currentView);
    assert.equal(handle.getAutoDelayFrames(), 1);
    assert.equal(delayEffective.textContent, 'Auto (1)');

    rttMs = 267;
    handle.applyRoomView(currentView);
    assert.equal(handle.getAutoDelayFrames(), 4);
    assert.equal(delayEffective.textContent, 'Auto (4)');
    assert.equal(predictorSetting.hidden, false);

    // Auto delay computes 4f on Start Game; entering playing boots worker with neural weights and replays on ready.
    startBtn.click();
    assert.equal(started[0]?.delay, 4);

    // Enter playing state and verify neural weights + bidirectional gap-ask relay.
    currentView = roomView('playing', 1);
    handle.applyRoomView(currentView);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(probe.bootParams[0]?.neuralModelB64, validB64);
    assert.equal(probe.neuralWeights.includes(validB64), true);

    // Toggling neural prediction persists preference and posts worker command.
    optNeural.checked = false;
    for (const fn of optNeural.handlers) fn();
    assert.deepEqual(probe.neuralToggles, [false]);
    assert.equal(store.get('kn-neural-prediction'), '0');

    controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 1, targetSlot: 0, fromFrame: 12, toFrame: 18 });
    assert.deepEqual(probe.gapAsks, [{ fromSlot: 1, targetSlot: 0, fromFrame: 12, toFrame: 18 }]);
    probe.onWorkerMessage?.({
      kind: 'gap-ask',
      generation: 1,
      attemptId: 1,
      targetSlot: 1,
      fromFrame: 20,
      toFrame: 25,
    });
    assert.deepEqual(sentControls, [{ type: 'gap-ask', attemptId: 1, targetSlot: 1, fromFrame: 20, toFrame: 25 }]);
    assert.deepEqual(sentControlTargets, [1]);

    // Stall-timeout surfaces banner (#570), Retry restarts/reboots without reload, Return-to-Lobby clears banner cleanly.
    currentView = roomView('lobby', 0);
    probe.onWorkerMessage?.({
      kind: 'error',
      generation: 1,
      code: 'stall-timeout',
      message: 'Peer P2 timed out for 5s',
    });
    assert.equal(stallBanner.hidden, false);
    assert.equal(stallDetail.textContent, 'Peer P2 timed out for 5s');

    stallRetryBtn.click();
    assert.equal(stallBanner.hidden, true);
    assert.equal(started.length, 2);

    probe.onWorkerMessage?.({
      kind: 'error',
      generation: 1,
      code: 'stall-timeout',
      message: 'Peer P2 timed out again',
    });
    assert.equal(stallBanner.hidden, false);
    stallLobbyBtn.click();
    assert.equal(stallBanner.hidden, true);
    assert.equal(lobbyReturns, 1);
    assert.equal(overlay.hidden, false);
  } finally {
    handle.dispose();
  }
});

test('Slice B2 playing-state stall recovery (#570): retry syncs ShellBinder back to playing, abort blocks phantom reboot, onTornDown clears banner, guest hides predictor', async () => {
  const probe: Probe = {
    focus: 0,
    onRom: null,
    remoteInputs: [],
    remoteAcks: [],
    gapAsks: [],
    neuralToggles: [],
    neuralWeights: [],
    bootParams: [],
  };
  Reflect.set(globalThis, 'knRoomProbe', probe);

  const byId = new Map<string, FakeEl>();
  for (const id of Object.values(PLAY_IDS)) byId.set(id, new FakeEl());
  const startBtn = new FakeButton();
  const modeSelect = new FakeSelect();
  modeSelect.value = 'rollback';
  const delaySelect = new FakeSelect();
  delaySelect.value = '3';
  const delayAuto = new FakeInput();
  delayAuto.checked = true;
  const delayEffective = new FakeEl();
  const predictorSetting = new FakeEl();
  const stallBanner = new FakeEl();
  stallBanner.hidden = true;
  const stallDetail = new FakeEl();
  const stallRetryBtn = new FakeButton();
  const stallLobbyBtn = new FakeButton();
  const overlay = new FakeEl();
  const gameScreen = new FakeEl();
  const toolbar = new FakeEl();
  const hostControls = new FakeEl();
  byId.set(PLAY_IDS.startBtn, startBtn);
  byId.set(PLAY_IDS.modeSelect, modeSelect);
  byId.set(PLAY_IDS.delaySelect, delaySelect);
  byId.set(PLAY_IDS.delayAuto, delayAuto);
  byId.set(PLAY_IDS.delayEffective, delayEffective);
  byId.set(PLAY_IDS.inputPredictorSetting, predictorSetting);
  byId.set(PLAY_IDS.stallBanner, stallBanner);
  byId.set(PLAY_IDS.stallDetail, stallDetail);
  byId.set(PLAY_IDS.stallRetryBtn, stallRetryBtn);
  byId.set(PLAY_IDS.stallLobbyBtn, stallLobbyBtn);
  byId.set(PLAY_IDS.overlay, overlay);
  byId.set(PLAY_IDS.game, gameScreen);
  byId.set(PLAY_IDS.toolbar, toolbar);
  byId.set(PLAY_IDS.hostControls, hostControls);

  const doc = Object.assign(Object.create(null), {
    activeElement: null,
    getElementById: (id: string) => byId.get(id) ?? null,
    addEventListener() {},
    removeEventListener() {},
  });

  const shellBinder = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
  });

  let localSlot = 0;
  let currentView = roomView('lobby', 0);
  const startedAttempts: Array<{ mode: string; delay: number }> = [];
  const controller = Object.assign(Object.create(null), {
    getLocalSlot: () => localSlot,
    getLatestView: () => currentView,
    startAttempt: (p: { mode: string; delay: number }) => startedAttempts.push(p),
    handleDesyncNotice() {},
  });

  // Transport exposes only getMeasuredRttMs returning null initially (simulating connected SFU without RTT probe yet).
  let measuredRtt: number | null = null;
  const inFns: Array<(from: number, payload: Uint8Array) => void> = [];
  const ctrlFns: Array<(from: number, msg: ControlMessage) => void> = [];
  const transport = Object.assign(Object.create(null), {
    localSlot: 0,
    isConnected: () => true,
    getRttMs: () => 40,
    getMeasuredRttMs: () => measuredRtt,
    onInputs: (fn: (from: number, payload: Uint8Array) => void) => [inFns.push(fn), () => {}][1],
    onControl: (fn: (from: number, msg: ControlMessage) => void) => [ctrlFns.push(fn), () => {}][1],
    sendControl() {},
    sendInputs() {},
  });

  const handle = mountLiveEmulator!({
    doc,
    stage: Object.assign(Object.create(null), new FakeEl()),
    inputSab: new SharedArrayBuffer(64),
    audioSab: new SharedArrayBuffer(128),
    controller,
    transport,
    roomId: 'r-playing-retry',
    soloRequested: false,
    onShellEvent: (ev) => shellBinder.dispatch(ev),
    onBootRejected: (attemptId) => shellBinder.noteBootRejected(attemptId),
    onBootRetry: () => shellBinder.noteBootRetry?.(controller.getLatestView()),
    onReturnToLobby: () => shellBinder.noteBootRejected(controller.getLatestView()?.attemptId ?? null),
    onStatus() {},
  });

  try {
    await new Promise((r) => setTimeout(r, 15));
    probe.onRom?.({ sha256: 'a'.repeat(64), name: 'Smash 64', bytes: new Uint8Array([1]), sizeBytes: 1, savedAtMs: 0 });
    await new Promise((r) => setTimeout(r, 15));
    shellBinder.noteOwnRom(true, currentView);

    // Unmeasured SFU RTT lands on fallback 1f; rollback subtracts 4f budget (134ms -> 1f, 200ms -> 2f).
    handle.applyRoomView(currentView);
    assert.equal(handle.getAutoDelayFrames(), 1);
    assert.equal(delayEffective.textContent, 'Auto (1)');
    measuredRtt = 134;
    handle.applyRoomView(currentView);
    assert.equal(handle.getAutoDelayFrames(), 1);
    measuredRtt = 200;
    handle.applyRoomView(currentView);
    assert.equal(handle.getAutoDelayFrames(), 2);
    measuredRtt = 134;

    // Host switching modeSelect hides #input-predictor-setting in classic/streaming and restores in rollback.
    modeSelect.value = 'classic';
    for (const fn of modeSelect.handlers) fn();
    assert.equal(predictorSetting.hidden, true);
    modeSelect.value = 'rollback';
    for (const fn of modeSelect.handlers) fn();
    assert.equal(predictorSetting.hidden, false);

    // Guest in a Classic room does NOT see #input-predictor-setting even when local #mode-select defaults to rollback.
    localSlot = 1;
    const guestClassicView: RoomView = { ...roomView('lobby', 0), mode: 'lockstep' };
    currentView = guestClassicView;
    handle.applyRoomView(guestClassicView);
    assert.equal(predictorSetting.hidden, true);

    // Move back to host slot 0 and boot playing attempt #1.
    localSlot = 0;
    currentView = roomView('playing', 1);
    shellBinder.syncFromRoomView(currentView, true);
    handle.applyRoomView(currentView);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(shellBinder.getState().screen, 'playing');
    const bootsBeforeStall = probe.bootParams.length;

    // Stall-timeout in multiplayer playing -> host Retry calls startAttempt (new attemptId), NOT solo retryBoot!
    probe.onWorkerMessage?.({ kind: 'error', generation: 1, code: 'stall-timeout', message: 'Peer P2 unresponsive' });
    assert.equal(shellBinder.getState().screen, 'lobby');
    assert.equal(stallBanner.hidden, false);
    stallRetryBtn.click();
    assert.equal(stallBanner.hidden, true);
    assert.equal(startedAttempts.length, 1);
    assert.equal(probe.bootParams.length, bootsBeforeStall, 'multiplayer retry must not cold-boot frame 0 alone');

    // Solo / 1-player playing -> rapid double-click Retry calls retryBoot once and restores playing screen.
    currentView = {
      ...currentView,
      seats: currentView.seats.map((s) => (s.slot === 1 ? { ...s, pid: null, connected: false } : s)),
    };
    probe.onWorkerMessage?.({ kind: 'error', generation: 1, code: 'stall-timeout', message: 'Solo stall' });
    stallRetryBtn.click();
    stallRetryBtn.click();
    assert.equal(shellBinder.getState().screen, 'loading');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(probe.bootParams.length, bootsBeforeStall + 1);
    assert.equal(shellBinder.getState().screen, 'playing');

    // Return to Lobby aborts attempt #1, keeps hostControls visible across RoomView updates, and blocks phantom reboot.
    currentView = roomView('playing', 1);
    probe.onWorkerMessage?.({ kind: 'error', generation: 1, code: 'stall-timeout', message: 'Peer P2 timed out' });
    assert.equal(stallBanner.hidden, false);
    stallLobbyBtn.click();
    assert.equal(stallBanner.hidden, true);
    assert.equal(shellBinder.getState().screen, 'lobby');
    assert.equal(hostControls.hidden, false, 'hostControls must stay visible for host after Return to Lobby');
    await new Promise((r) => setTimeout(r, 15));
    const bootsAfterAbort = probe.bootParams.length;
    handle.applyRoomView(roomView('playing', 1));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(probe.bootParams.length, bootsAfterAbort, 'aborted attempt must not auto-reboot on next RoomView');
    assert.equal(hostControls.hidden, false, 'aborted playing view must keep hostControls visible');

    // A newer attempt (#2) resumes normally, and onTornDown clears any stale stall banner when RoomDO ends match.
    currentView = roomView('playing', 2);
    handle.applyRoomView(currentView);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(probe.bootParams.length, bootsAfterAbort + 1);
    probe.onWorkerMessage?.({
      kind: 'error',
      generation: 2,
      code: 'stall-timeout',
      message: 'Stale banner check',
    });
    assert.equal(stallBanner.hidden, false);
    currentView = roomView('lobby', 2);
    handle.applyRoomView(currentView);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(stallBanner.hidden, true, 'onTornDown must clear stale stall banner');
    localSlot = transport.localSlot = 1;
    handle.applyRoomView((currentView = roomView('playing', 3)));
    const [sha, s0] = ['6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d', probe.stops ?? 0];
    const emit = (s: string) => ctrlFns.forEach((f) => f(0, JSON.parse(s)));
    for (const j of [
      `{"type":"resync-offer","attemptId":3,"resyncId":"r3","hostSlot":0,"targetSlot":1,"targetFrame":1,"transferId":"t3","totalBytes":1,"sha256":"${sha}"}`,
      `{"type":"transfer-chunk","transferId":"t3","attemptId":3,"recipient":1,"offset":0,"sha256":"${sha}","dataB64":"AA=="}`,
    ]) {
      emit(j);
    }
    await new Promise((r) => setTimeout(r, 15));
    emit(`{"type":"resync-resume","attemptId":3,"resyncId":"r3","targetFrame":1,"ok":true,"resyncGen":1}`);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual([probe.stops, shellBinder.getState().screen, stallBanner.hidden], [s0 + 1, 'lobby', false]);
    assert.ok(stallDetail.textContent.includes('Retry or Return to Lobby'));

    const mkTrack = (): FakeAudioTrack => ({
      kind: 'audio',
      readyState: 'live',
      stop() {
        this.readyState = 'ended';
      },
      clone: () => mkTrack(),
    });
    probe.audioTrack = mkTrack();
    const [c1, c1b] = [handle.getAudioTrack(), handle.getAudioTrack()];
    assert.ok(c1 && c1 === c1b && c1 !== probe.audioTrack);
    c1!.stop();
    const c2 = handle.getAudioTrack();
    assert.ok(c2 && c2 !== c1 && c2.readyState === 'live' && probe.audioTrack.readyState === 'live');
    localSlot = transport.localSlot = 0;
    handle.applyRoomView((currentView = { ...roomView('playing', 4), mode: 'streaming', matchHostSlot: 0 }));
    await new Promise((r) => setTimeout(r, 15));
    for (const buttons of [0x8000, 0]) {
      const f = [{ ...NEUTRAL_INPUT, buttons }];
      const p = encodeInputPacket({
        version: INPUT_WIRE_VERSION,
        attemptId: 4,
        slot: 1,
        startFrame: 0,
        ackFrame: -1,
        frames: f,
      });
      inFns.forEach((fn) => fn(1, p));
    }
    assert.deepEqual(
      probe.streamingInputs?.map((x) => `${x.slot}:${x.input.buttons}`),
      ['1:32768', '1:0'],
    );
  } finally {
    shellBinder.dispose();
    handle.dispose();
  }
});

test('deferStartMatch recomputes occupancy delay inside launch() and installSharedRom loads P2P ROM (#719)', async () => {
  if (!mountLiveEmulator) throw new Error('live-emulator bundle was not built');
  const startBtn = Object.assign(new FakeButton(), { disabled: true });
  const delayAuto = Object.assign(new FakeInput(), { checked: true });
  const modeSelect = Object.assign(new FakeSelect(), { value: 'rollback' });
  const byId = new Map<string, FakeEl>([
    [PLAY_IDS.startBtn, startBtn],
    [PLAY_IDS.delayAuto, delayAuto],
    [PLAY_IDS.modeSelect, modeSelect],
  ]);
  const doc = Object.assign(Object.create(null), {
    activeElement: null,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: () => new FakeEl(),
    addEventListener() {},
    removeEventListener() {},
  });
  const baseView = roomView('lobby', 0);
  let currentView: RoomView = {
    ...baseView,
    seats: baseView.seats.map((s) => (s.slot === 1 ? { ...s, pid: null, connected: false } : s)),
  };
  const resumeCalls: Array<() => void> = [];
  const started: Array<Parameters<PlaySessionController['startAttempt']>[0]> = [];
  const handle = mountLiveEmulator({
    doc,
    stage: Object.create(null),
    inputSab: Object.create(null),
    audioSab: Object.create(null),
    controller: Object.assign(Object.create(null), {
      getLocalSlot: () => 0,
      getLatestView: () => currentView,
      handleDesyncNotice() {},
      startAttempt: (o: Parameters<PlaySessionController['startAttempt']>[0]) => (started.push(o), true),
    }),
    transport: Object.assign(Object.create(null), {
      onInputs: () => () => {},
      onControl: () => () => {},
      sendControl() {},
      sendInputs() {},
      getMeasuredRttMs: () => 40,
    }),
    roomId: 'R',
    soloRequested: false,
    deferStartMatch: (resume) => {
      resumeCalls.push(resume);
    },
    onStatus: () => {},
  });
  try {
    handle.applyRoomView(currentView);
    assert.equal(handle.hasMatchingRom?.('a'.repeat(64)), false);
    await handle.installSharedRom({ sha256: 'a'.repeat(64), name: 'shared.z64', bytes: new Uint8Array(64) });
    assert.equal(handle.hasRom(), true);
    assert.equal(handle.hasMatchingRom?.('a'.repeat(64)), true);
    assert.equal(handle.hasMatchingRom?.('b'.repeat(64)), false);
    assert.equal(handle.hasMatchingRom?.(null), true);
    assert.equal(startBtn.disabled, false);
    startBtn.click();
    assert.equal(resumeCalls.length, 1);
    assert.equal(started.length, 0);
    // Player 2 joins while training consent dialog is open -> delay must recompute from 0 -> >= 1.
    handle.applyRoomView((currentView = baseView));
    resumeCalls[0]!();
    assert.equal(started.length, 1);
    assert.ok(started[0]!.delay >= 1, `expected recomputed multiplayer delay >= 1, got ${started[0]!.delay}`);
  } finally {
    handle.dispose();
  }
});

test('live-emulator skips network send for localOnly inputs and forwards seal-tail recovered controls to onRecoveredRemoteInput', async () => {
  if (!mountLiveEmulator) throw new Error('live-emulator bundle was not built');
  const probe: Probe = {
    focus: 0,
    onRom: null,
    remoteInputs: [],
    remoteAcks: [],
    gapAsks: [],
    neuralToggles: [],
    neuralWeights: [],
    bootParams: [],
  };
  Reflect.set(globalThis, 'knRoomProbe', probe);
  const sentNet: Uint8Array[] = [];
  const localRecorded: Array<{ attemptId: number; slot: number; startFrame: number; count: number }> = [];
  const recovered: Array<{ attemptId: number; slot: number; frame: number; buttons: number }> = [];
  const controlHandlers: Array<(fromSlot: number, msg: ControlMessage) => void> = [];
  const doc = Object.assign(Object.create(null), {
    activeElement: null,
    getElementById: () => null,
    createElement: () => new FakeEl(),
    addEventListener() {},
    removeEventListener() {},
  });
  const basePlaying = roomView('playing', 1);
  const playingView: RoomView = {
    ...basePlaying,
    seats: basePlaying.seats.map((seat) => {
      if (seat.slot === 1) return { ...seat, pid: 'p1', connected: false, sealedAtFrame: 8 };
      if (seat.slot === 2) return { ...seat, pid: 'p2', connected: true, sealedAtFrame: null };
      return seat;
    }),
  };
  const handle = mountLiveEmulator({
    doc,
    stage: Object.create(null),
    inputSab: Object.create(null),
    audioSab: Object.create(null),
    controller: Object.assign(Object.create(null), {
      getLocalSlot: () => 0,
      getLatestView: () => playingView,
      handleDesyncNotice() {},
      startAttempt: () => true,
    }),
    transport: Object.assign(Object.create(null), {
      onInputs: () => () => {},
      onControl: (cb: (fromSlot: number, msg: ControlMessage) => void) => (controlHandlers.push(cb), () => {}),
      sendControl() {},
      sendInputs: (p: Uint8Array) => void sentNet.push(p),
    }),
    roomId: 'R',
    soloRequested: false,
    onStatus: () => {},
    onLocalInput: (attemptId, slot, startFrame, frames) =>
      void localRecorded.push({ attemptId, slot, startFrame, count: frames.length }),
    onRecoveredRemoteInput: (attemptId, slot, frame, input) =>
      void recovered.push({ attemptId, slot, frame, buttons: input.buttons }),
  });
  try {
    handle.applyRoomView(playingView);
    probe.onRom?.({ sha256: 'a'.repeat(64), name: 'ssb64.z64', sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array(4) });
    await settle();
    await settle();
    const onWorkerMsg = probe.onWorkerMessage;
    assert.ok(onWorkerMsg);
    onWorkerMsg({
      kind: 'local-input',
      generation: 1,
      attemptId: 1,
      slot: 0,
      startFrame: 5,
      ackFrame: 0,
      frames: [{ buttons: 0x1000, lx: 0, ly: 0, cx: 0, cy: 0 }],
      localOnly: true,
    });
    assert.equal(sentNet.length, 0);
    assert.deepEqual(localRecorded, [{ attemptId: 1, slot: 0, startFrame: 5, count: 1 }]);

    assert.equal(controlHandlers.length >= 1, true);
    for (const cb of controlHandlers) {
      cb(2, {
        type: 'seal-tail',
        attemptId: 1,
        departedSlot: 1,
        sealFrame: 8,
        inputs: [[6, [0x2000, 1, 2, 0, 0]]],
      });
    }
    assert.deepEqual(recovered, [{ attemptId: 1, slot: 1, frame: 6, buttons: 0x2000 }]);
  } finally {
    handle.dispose();
  }
});
