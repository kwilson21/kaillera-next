import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { encodeInputPacket, NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import type { DesyncNotice } from '../../web/netcode/rollback-types.ts';
import type { LiveEmulatorHandle, LiveEmulatorOptions } from '../../web/play/live-emulator.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { LoadedRomRecord } from '../../web/play/rom-library.ts';
import type { PlaySessionController } from '../../web/play/session-controller.ts';
import type { WasmWorkerOutMessage } from '../../web/workers/worker-protocol.ts';

/**
 * The real `live-emulator.ts`, `EngineSession` and `attempt-plan.ts` run as shipped. Only the browser-bound modules
 * (CoreHost/Worker, AudioContext, key/gamepad binding, ROM picker) are replaced, bundle-time, by stubs that report
 * `ready` for every boot. Pins the host flow: a ROM loaded in the lobby boots the attempt-0 preview, whose `ready`
 * hides the overlay that holds Start Game, so a toolbar control must bring the overlay (and Start) back.
 */
const STUBS = {
  'core-host': `
export class CoreHost {
  constructor(o) { this.o = o; this.canvas = { tabIndex: -1, focus() { globalThis.knRoomProbe.focus += 1; } }; }
  getCanvas() { return this.canvas; }
  async boot(p) {
    globalThis.knRoomProbe.onWorkerMessage = this.o.onMessage;
    queueMicrotask(() => this.o.onMessage({ kind: 'ready', generation: 1, frame: 0, numPlayers: 1, activeSlotMask: p.activeSlotMask }));
  }
  async stop() {}
  postRemoteInput(slot, frame) { globalThis.knRoomProbe.remoteInputs.push({ slot, frame }); }
  postRemoteAck(slot, ackFrame) { globalThis.knRoomProbe.remoteAcks.push({ slot, ackFrame }); }
}`,
  'audio-graph': `
export function createAudioGraph() {
  return { ensureStarted: async () => 48000, resumeOnGesture() {}, setVolume() {}, setMuted() {}, dispose() {} };
}`,
  controls: `
export const N64_BTN_A = 1, N64_BTN_B = 2, N64_BTN_START = 4, N64_BTN_Z = 8;
export function bindLiveInputControls() { return { setTouchButton() {}, setTouchStick() {}, dispose() {} }; }`,
  'rom-loader': `
export function bindRomLoader(o) {
  globalThis.knRoomProbe.onRom = o.onRom;
  globalThis.knRoomProbe.loaderOpts = o;
  return { refreshLibrary() { globalThis.knRoomProbe.refreshes = (globalThis.knRoomProbe.refreshes ?? 0) + 1; }, dispose() {} };
}`,
} satisfies Record<string, string>;

interface Probe {
  focus: number;
  refreshes?: number;
  loaderOpts?: { isHost?: () => boolean; isSpectator?: () => boolean; getHostHash?: () => string | null };
  onRom: ((record: LoadedRomRecord) => void) | null;
  remoteInputs: Array<{ slot: number; frame: number }>;
  remoteAcks: Array<{ slot: number; ackFrame: number }>;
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

test('host flow: the lobby preview hides the overlay, the toolbar Room button brings Start Game back, a real attempt owns the screen', async () => {
  if (!mountLiveEmulator) throw new Error('live-emulator bundle was not built');
  const probe: Probe = { focus: 0, onRom: null, remoteInputs: [], remoteAcks: [] };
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
    assert.equal(overlay.hidden, true, 'the attempt-0 preview is running: its ready hid the overlay (intended)');
    assert.equal(gameScreen.hidden, false, 'game stage is revealed when ready fires');
    assert.equal(toolbar.hidden, false, 'toolbar is revealed when ready fires');

    roomBtn.click();
    assert.equal(overlay.hidden, false, 'the Room button brings the overlay, and Start Game inside it, back');
    startBtn.click();
    assert.equal(started.length, 1, 'Start Game sends start-attempt for the host');
    assert.equal(started[0]?.mode, 'rollback', 'default mode-select sends rollback');
    assert.equal(started[0]?.delay, 2, 'checked delay-auto overrides select value with Auto (2f)');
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

    roomBtn.click();
    assert.equal(overlay.hidden, true, 'the same button puts the preview back');
    assert.equal(
      probe.focus >= 2,
      true,
      'the canvas is re-focused, so the unmapped Space key cannot re-toggle the still-focused Room button',
    );

    handle.applyRoomView(roomView('playing', 1));
    assert.equal(probe.refreshes, 1, 'unchanged role and romSha256 must not re-refresh ROM library');
    await settle();
    const onInputsCb = inputListeners[0];
    assert.ok(onInputsCb);
    const forged = new Uint8Array(
      encodeInputPacket({
        version: WIRE_VERSION,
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
        version: WIRE_VERSION,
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
    assert.deepEqual(desyncNotices, [
      { attemptId: 1, frame: 30, localRdramHash: 0x12345678, remoteRdramHash: 0xdeadbeef, remoteSlot: 1 },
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
