import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { RoomView, SeatView } from '../../shared/protocol/room-schemas.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createGamepadManager } from '../../web/input/gamepad-manager.ts';
import { createGamepadSettingsCache, RANGE_CACHE_MS } from '../../web/input/gamepad-settings-cache.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import {
  CoreHost,
  type CoreBootParams,
  type CoreCanvas,
  type CoreDocument,
  type CoreStage,
  type CoreWorkerLike,
} from '../../web/play/core-host.ts';
import { EngineSession, type EngineHostPort } from '../../web/play/engine-session.ts';
import {
  clampHostDelayFrames,
  DEFAULT_HOST_SETTINGS,
  deriveHostControlsView,
  gameModeToHostMode,
  HOST_SETTINGS_STORAGE_KEY,
  hostModeToGameMode,
  loadHostSettings,
  normalizeHostSettings,
  resolveHostSettingsStorage,
  saveHostSettings,
  type HostSettings,
  type StorageLike,
} from '../../web/play/host-settings.ts';
import { bindHostSettingsDom } from '../../web/play/host-settings-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { LiveEmulatorHandle, LiveEmulatorOptions } from '../../web/play/live-emulator.ts';
import { initShellState, type ShellEvent, type ShellState } from '../../web/play/shell-machine.ts';
import type { LoadedCore, WasmCoreModule } from '../../web/workers/core-bindings.ts';
import type {
  WasmWorkerBootMessage,
  WasmWorkerInMessage,
  WasmWorkerOutMessage,
} from '../../web/workers/worker-protocol.ts';

class FakeEl {
  hidden = false;
  textContent = '';
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Set<() => void>>();
  readonly classList = { toggle: () => false };
  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  emitChange(): void {
    for (const fn of this.listeners.get('change') ?? []) fn();
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
}
class FakeInput extends FakeEl {
  checked = false;
}
class FakeSelect extends FakeEl {
  value = '';
  disabled = false;
}

function createMemoryStorage(initial?: string): StorageLike {
  const store = new Map<string, string>(initial === undefined ? [] : [[HOST_SETTINGS_STORAGE_KEY, initial]]);
  return { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) };
}

test('host-settings model validates defaults, clamps 1..12 delays, handles storage errors, and derives views', () => {
  assert.deepEqual(loadHostSettings(null), DEFAULT_HOST_SETTINGS);
  assert.deepEqual(loadHostSettings(createMemoryStorage('{not-json')), DEFAULT_HOST_SETTINGS);
  assert.deepEqual(normalizeHostSettings(['bad']), DEFAULT_HOST_SETTINGS);
  assert.equal(DEFAULT_HOST_SETTINGS.earlyVideo, true);
  assert.equal(DEFAULT_HOST_SETTINGS.delayFrames, 1);
  assert.deepEqual(
    [0, 99, '7.9', 'nope', Number.NaN].map((v) => clampHostDelayFrames(v)),
    [1, 12, 7, 1, 1],
  );
  assert.deepEqual(
    [
      hostModeToGameMode('classic'),
      hostModeToGameMode('streaming'),
      hostModeToGameMode('nope', 'lockstep'),
      gameModeToHostMode('lockstep'),
    ],
    ['lockstep', 'streaming', 'lockstep', 'classic'],
  );
  assert.deepEqual(
    normalizeHostSettings({ mode: 'bogus', resync: 'unknown', earlyVideo: false, delayAuto: false, delayFrames: 42 }),
    { ...DEFAULT_HOST_SETTINGS, earlyVideo: false, delayAuto: false, delayFrames: 12 },
  );

  const throwingStorage: StorageLike = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.deepEqual(loadHostSettings(throwingStorage), DEFAULT_HOST_SETTINGS);
  assert.equal(saveHostSettings(throwingStorage, DEFAULT_HOST_SETTINGS), false);

  assert.deepEqual(deriveHostControlsView(DEFAULT_HOST_SETTINGS), {
    delaySelectDisabled: true,
    showClassicHint: false,
    showRollbackOptions: true,
    showDelayPicker: true,
    effectiveDelayText: 'Auto (1)',
  });
  assert.deepEqual(
    deriveHostControlsView({ ...DEFAULT_HOST_SETTINGS, mode: 'classic', delayAuto: false, delayFrames: 6 }),
    {
      delaySelectDisabled: false,
      showClassicHint: true,
      showRollbackOptions: false,
      showDelayPicker: true,
      effectiveDelayText: 'Fixed (6)',
    },
  );
  assert.deepEqual(deriveHostControlsView({ ...DEFAULT_HOST_SETTINGS, mode: 'streaming' }), {
    delaySelectDisabled: true,
    showClassicHint: false,
    showRollbackOptions: false,
    showDelayPicker: false,
    effectiveDelayText: '',
  });
});

test('bindHostSettingsDom syncs storage, setShown visibility, SET_MODE dispatch, and cleans up on dispose', () => {
  const prevInput = globalThis.HTMLInputElement;
  const prevSelect = globalThis.HTMLSelectElement;
  Reflect.set(globalThis, 'HTMLInputElement', FakeInput);
  Reflect.set(globalThis, 'HTMLSelectElement', FakeSelect);

  const byId = new Map<string, FakeEl>();
  const reg = <T extends FakeEl>(id: string, el: T): T => (byId.set(id, el), el);
  reg(PLAY_IDS.hostControls, new FakeEl());
  const modeSelect = reg(PLAY_IDS.modeSelect, new FakeSelect());
  const optListed = reg(PLAY_IDS.optListed, new FakeInput());
  const optResync = reg(PLAY_IDS.optResync, new FakeSelect());
  const optEarlyVideo = reg(PLAY_IDS.optEarlyVideo, new FakeInput());
  const delayAuto = reg(PLAY_IDS.delayAuto, new FakeInput());
  const delaySelect = reg(PLAY_IDS.delaySelect, new FakeSelect());
  const delayEffective = reg(PLAY_IDS.delayEffective, new FakeEl());
  reg(PLAY_IDS.optSfuOnly, new FakeInput());
  const classicHint = reg(PLAY_IDS.classicModeHint, new FakeEl());
  const rollbackOpts = reg(PLAY_IDS.rollbackOptions, new FakeEl());
  const delayPicker = reg(PLAY_IDS.delayPicker, new FakeEl());
  // SAFETY: bare Document stub supplying getElementById for host-settings-binder unit tests.
  const doc = Object.assign(Object.create(null) satisfies object as Document, {
    getElementById: (id: string) => byId.get(id) ?? null,
  });
  const storage = createMemoryStorage(
    JSON.stringify({ mode: 'classic', listed: true, resync: 'manual', delayAuto: false, delayFrames: 6 }),
  );
  const dispatches: ShellEvent[] = [];
  const changes: HostSettings[] = [];
  const earlyVideoChanges: boolean[] = [];
  let shellState: ShellState = { ...initShellState(), role: 'host' };

  const binder = bindHostSettingsDom({
    doc,
    storage,
    shellBinder: { getState: () => shellState, dispatch: (ev) => (dispatches.push(ev), shellState) },
    onChange: (next) => changes.push(next),
    onEarlyVideoChange: (enabled) => earlyVideoChanges.push(enabled),
  });

  const vis = () => [classicHint.hidden, rollbackOpts.hidden, delayPicker.hidden];
  try {
    assert.deepEqual(dispatches, [{ type: 'SET_MODE', mode: 'classic' }]);
    assert.deepEqual(
      [modeSelect.value, optListed.checked, optResync.value, delaySelect.value, delaySelect.disabled],
      ['classic', true, 'manual', '6', false],
    );
    assert.deepEqual(vis(), [false, true, false]);
    assert.equal(delayEffective.textContent, 'Fixed (6)');
    assert.equal(modeSelect.attrs.get('aria-describedby'), PLAY_IDS.classicModeHint);

    modeSelect.value = 'streaming';
    modeSelect.emitChange();
    assert.deepEqual(vis(), [true, true, true]);
    assert.deepEqual([delayEffective.textContent, changes.at(-1)?.mode], ['', 'streaming']);
    assert.deepEqual(earlyVideoChanges, []);

    modeSelect.value = 'rollback';
    modeSelect.emitChange();
    delayAuto.checked = true;
    delayAuto.emitChange();
    optEarlyVideo.checked = true;
    optEarlyVideo.emitChange();
    assert.deepEqual(vis(), [true, false, false]);
    assert.deepEqual([delaySelect.disabled, delayEffective.textContent], [true, 'Auto (1)']);
    assert.deepEqual([loadHostSettings(storage).mode, loadHostSettings(storage).earlyVideo], ['rollback', true]);
    assert.deepEqual(earlyVideoChanges, [true]);

    optEarlyVideo.checked = false;
    optEarlyVideo.emitChange();
    assert.deepEqual(earlyVideoChanges, [true, false]);

    shellState = { ...shellState, role: 'guest' };
    binder.syncVisibility(false);
    assert.deepEqual(vis(), [true, true, true]);

    binder.syncVisibility(true, 'streaming', true);
    assert.equal(modeSelect.value, 'streaming');
    assert.equal(binder.getSettings().mode, 'streaming');
    assert.equal(delayPicker.hidden, true);
  } finally {
    binder.dispose();
    if (prevInput === undefined) Reflect.deleteProperty(globalThis, 'HTMLInputElement');
    else globalThis.HTMLInputElement = prevInput;
    if (prevSelect === undefined) Reflect.deleteProperty(globalThis, 'HTMLSelectElement');
    else globalThis.HTMLSelectElement = prevSelect;
    for (const el of byId.values()) assert.equal(el.listeners.get('change')?.size ?? 0, 0);
  }
});

function makeRoomView(attemptId: number, matchHostSlot = 0): RoomView {
  const seats: SeatView[] = [0, 1, 2, 3].map((slot) => ({
    slot,
    pid: slot < 2 ? `p${slot}` : null,
    name: slot < 2 ? `Player ${slot}` : null,
    seatGeneration: 1,
    connected: slot < 2,
    disconnectedAtMs: null,
    sfuOnlyPreferred: false,
    romReady: slot < 2,
    sealedAtFrame: null,
  }));
  return {
    roomId: 'EV01',
    roomVersion: attemptId + 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot,
    attemptId,
    delay: 2,
    gameId: 'ssb64',
    romSha256: 'a'.repeat(64),
    sessionSaveHash: null,
    seats,
    spectatorCount: 0,
    state: 'playing',
  };
}

test('resolveHostSettingsStorage, WasmCoreModule earlyVideo contract, CoreHost and EngineSession earlyVideo plumbing', async () => {
  const mem = createMemoryStorage();
  assert.equal(resolveHostSettingsStorage(null), null);
  assert.equal(resolveHostSettingsStorage(mem), mem);

  const calls: Array<{ fn: string; arg?: number }> = [];
  // SAFETY: minimal WasmCoreModule stub exercising early-video symbols and return types.
  const mod = Object.assign(Object.create(null), {
    _kn_host_set_early_video: (enabled: number) => void calls.push({ fn: 'set', arg: enabled }),
    _kn_host_get_early_video_frames: () => 42,
  }) satisfies object as WasmCoreModule;
  const loadedPort: Pick<LoadedCore, 'setEarlyVideo' | 'getEarlyVideoFrames'> = {
    setEarlyVideo: (enabled) => mod._kn_host_set_early_video?.(enabled ? 1 : 0),
    getEarlyVideoFrames: () => (mod._kn_host_get_early_video_frames?.() ?? 0) >>> 0,
  };
  loadedPort.setEarlyVideo?.(true);
  assert.equal(loadedPort.getEarlyVideoFrames(), 42);
  loadedPort.setEarlyVideo?.(false);
  assert.deepEqual(calls, [
    { fn: 'set', arg: 1 },
    { fn: 'set', arg: 0 },
  ]);

  const posted: WasmWorkerInMessage[] = [];
  class FakeCanvas implements CoreCanvas {
    id = PLAY_IDS.playCanvas;
    className = 'v2-canvas';
    width = 640;
    height = 480;
    tabIndex = 0;
    getAttributeNames = () => [];
    getAttribute = () => null;
    setAttribute() {}
    // SAFETY: OffscreenCanvas token for CoreHost.boot unit test.
    transferControlToOffscreen = () => Object.create(null) satisfies object as OffscreenCanvas;
  }
  const initialCanvas = new FakeCanvas();
  const stageChildren: FakeCanvas[] = [initialCanvas];
  const stage: CoreStage<FakeCanvas> = {
    querySelector: () => stageChildren[0] ?? null,
    contains: (n) => stageChildren.includes(n),
    appendChild: (n) => void stageChildren.push(n),
    replaceChild: (n, p) => {
      const i = stageChildren.indexOf(p);
      if (i >= 0) stageChildren[i] = n;
    },
  };
  const doc: CoreDocument<FakeCanvas> = { createElement: () => new FakeCanvas() };
  const fakeWorker: CoreWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(msg) {
      posted.push(msg);
      if (msg.kind === 'stop') {
        const gen = msg.generation;
        queueMicrotask(() => fakeWorker.onmessage?.({ data: { kind: 'stopped', generation: gen, contextLost: true } }));
      }
    },
    terminate() {},
  };
  const coreHost = new CoreHost<FakeCanvas>({
    doc,
    stage,
    workerUrl: '/workers/v2-core-worker.js',
    onMessage() {},
    onCanvasReplaced() {},
    onWorkerError() {},
    createWorker: () => fakeWorker,
  });
  await coreHost.boot({
    inputSab: new SharedArrayBuffer(36),
    audioSab: new SharedArrayBuffer(64),
    audioSampleRate: 48000,
    romBuffer: new ArrayBuffer(8),
    attemptId: 1,
    localSlot: 0,
    activeSlotMask: 0b11,
    delayFrames: 2,
    mode: 'rollback',
    earlyVideo: true,
  });
  coreHost.setEarlyVideo(false);
  coreHost.setEarlyVideo(true);
  assert.equal(posted[0]?.kind, 'boot');
  if (posted[0]?.kind === 'boot') assert.equal(posted[0].earlyVideo, true);
  assert.deepEqual(posted.slice(1), [
    { kind: 'set-early-video', generation: 1, enabled: false },
    { kind: 'set-early-video', generation: 1, enabled: true },
  ]);
  await coreHost.stop();

  const boots: CoreBootParams[] = [];
  const earlyToggles: boolean[] = [];
  const releaseBoots: Array<() => void> = [];
  const hostPort: EngineHostPort = {
    boot: (p) => {
      boots.push(p);
      return new Promise<void>((r) => {
        releaseBoots.push(r);
      });
    },
    stop: async () => {},
    postRemoteInput() {},
    postRemoteAck() {},
    setEarlyVideo: (enabled) => void earlyToggles.push(enabled),
  };
  const settingsStorage = createMemoryStorage(JSON.stringify({ earlyVideo: true }));
  let localSlot = 0;
  const session = new EngineSession({
    host: hostPort,
    inputSab: new SharedArrayBuffer(36),
    audioSab: new SharedArrayBuffer(64),
    soloRequested: false,
    getLocalSlot: () => localSlot,
    getEarlyVideo: (isHost) =>
      isHost ? loadHostSettings(settingsStorage).earlyVideo : DEFAULT_HOST_SETTINGS.earlyVideo,
    ensureAudioStarted: () => Promise.resolve(48000),
    onSpectating() {},
    onBootFailed: (m) => assert.fail(m),
    onTornDown() {},
  });
  const rom = { name: 'ssb64.z64', sha256: 'a'.repeat(64), bytes: new Uint8Array(8), sizeBytes: 8, savedAtMs: 0 };
  session.applyRoomView(makeRoomView(1, 0));
  const bootPromise = session.setRom(rom);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(boots[0]?.earlyVideo, true, 'host boots with persisted HostSettings.earlyVideo');
  session.setEarlyVideo(false);
  assert.deepEqual(earlyToggles, [false]);
  const r0 = releaseBoots.shift();
  assert.ok(r0);
  r0();
  await bootPromise;
  assert.deepEqual(earlyToggles, [false, false], 'mid-boot toggle flushes after boot resolves');

  localSlot = 1;
  session.applyRoomView(makeRoomView(2, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(boots[1]?.earlyVideo, true, 'non-host guest uses default earlyVideo=true');
  releaseBoots.shift()?.();
  session.dispose();
});

test('wasm-core-worker handles boot.earlyVideo and live/in-flight set-early-video messages', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kn-early-video-worker-'));
  const stubPath = join(tmp, 'stub-core-bindings.mjs');
  writeFileSync(
    stubPath,
    `
export async function loadCore(_canvas, _romBuffer, _resFactor, earlyVideo) {
  globalThis.knEvProbe.bootEarlyVideo.push(Boolean(earlyVideo));
  await new Promise((r) => setTimeout(r, 20));
  return {
    mod: { HEAP16: new Int16Array(16), _kn_host_audio_get_ptr: () => 0, _kn_host_audio_get_frames: () => 0, _kn_host_audio_clear() {}, _kn_host_audio_get_rate: () => 48000 },
    glExt: null,
    rbInit() {},
    setEarlyVideo(enabled) { globalThis.knEvProbe.setEarlyVideoCalls.push(enabled); },
    getEarlyVideoFrames: () => 0,
    bridge: { step: () => 0, feed: () => 0, sealSlot: () => 0, rollbacks: () => 0, sampleConfirmedHash: () => 0 },
    dispose: () => ({ contextLost: true }),
  };
}
`,
  );
  const outfile = join(tmp, 'worker.mjs');
  try {
    await build({
      entryPoints: [resolve('web/workers/wasm-core-worker.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      logLevel: 'silent',
      plugins: [
        {
          name: 'stub-core-bindings',
          setup(b) {
            b.onResolve({ filter: /core-bindings\.ts$/ }, () => ({ path: stubPath }));
          },
        },
      ],
    });

    interface EarlyVideoWorkerProbe {
      readonly bootEarlyVideo: boolean[];
      readonly setEarlyVideoCalls: boolean[];
    }
    const probe: EarlyVideoWorkerProbe = {
      bootEarlyVideo: [],
      setEarlyVideoCalls: [],
    };
    const out: WasmWorkerOutMessage[] = [];
    let listener: ((ev: { data: WasmWorkerInMessage }) => void) | null = null;
    Reflect.set(globalThis, 'knEvProbe', probe);
    Reflect.set(globalThis, 'addEventListener', (_t: string, l: (ev: { data: WasmWorkerInMessage }) => void) => {
      listener = l;
    });
    Reflect.set(globalThis, 'postMessage', (m: WasmWorkerOutMessage) => out.push(m));

    await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
    const dispatch = (msg: WasmWorkerInMessage): void => {
      if (!listener) throw new Error('worker did not register message listener');
      listener({ data: msg });
    };

    const bootMsg: WasmWorkerBootMessage = {
      kind: 'boot',
      generation: 3,
      // SAFETY: OffscreenCanvas placeholder for worker glue test (stub loadCore ignores it).
      canvas: Object.create(null) satisfies object as OffscreenCanvas,
      inputSab: createInputSab(),
      audioSab: createAudioRingSab(1024),
      audioSampleRate: 48000,
      romBuffer: new ArrayBuffer(8),
      attemptId: 1,
      localSlot: 0,
      activeSlotMask: 1,
      delayFrames: 0,
      mode: 'rollback',
      earlyVideo: true,
    };
    dispatch(bootMsg);
    // Toggle while loadCore is still awaiting: must override initial boot value once ready.
    dispatch({ kind: 'set-early-video', generation: 3, enabled: false });

    const deadline = performance.now() + 5000;
    while (!out.some((m) => m.kind === 'ready')) {
      if (performance.now() > deadline) throw new Error('Timed out waiting for worker ready');
      await new Promise((r) => setTimeout(r, 5));
    }
    dispatch({ kind: 'set-early-video', generation: 3, enabled: true });
    dispatch({ kind: 'set-early-video', generation: 2, enabled: false }); // stale generation ignored
    dispatch({ kind: 'stop', generation: 3 });
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(probe.bootEarlyVideo, [true]);
    assert.deepEqual(probe.setEarlyVideoCalls, [false, true]);
  } finally {
    Reflect.deleteProperty(globalThis, 'knEvProbe');
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('mountLiveEmulator reads HostSettings.earlyVideo for host, defaults true for guest, and forwards #opt-early-video toggles', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kn-live-emu-ev-'));
  const stubs = {
    'core-host': `
export const DEFAULT_BOOT_READY_TIMEOUT_MS = 10000;
export const DEFAULT_TEARDOWN_TIMEOUT_MS = 2000;
export class CoreHost {
  constructor(o) { this.o = o; this.canvas = { tabIndex: -1, focus() {} }; }
  getCanvas() { return this.canvas; }
  async boot(p) {
    globalThis.knLiveEvProbe.boots.push(p);
    queueMicrotask(() => this.o.onMessage({ kind: 'ready', generation: 1, frame: 0, numPlayers: 2, activeSlotMask: p.activeSlotMask }));
  }
  async stop() {}
  pause() {} resume() {} async installResyncSnapshot() { return false; }
  postRemoteInput() {} postStreamingInput() {} postRemoteAck() {} postGapAsk() {}
  postSetNeuralEnabled() {} postLoadNeuralWeights() {}
  setEarlyVideo(enabled) { globalThis.knLiveEvProbe.toggles.push(enabled); }
}`,
    'audio-graph': `
export function createAudioGraph() {
  return { ensureStarted: async () => 48000, getStreamTrack: () => null, resumeOnGesture() {}, setVolume() {}, setMuted() {}, dispose() {} };
}`,
    controls: `
export const N64_BTN_A = 1, N64_BTN_B = 2, N64_BTN_START = 4, N64_BTN_Z = 8;
export function bindLiveInputControls() { return { pulseButtons() {}, setResetComboHeld() {}, clearTouchLatches() {}, reloadBindings() {}, setRemapPaused() {}, dispose() {} }; }`,
    'rom-loader': `
export const DEFAULT_ROM_LOAD_TIMEOUT_MS = 10000;
export function bindRomLoader(o) {
  globalThis.knLiveEvProbe.onRom = o.onRom;
  return { refreshLibrary() {}, dispose() {} };
}`,
  };
  const stubMap = new Map<string, string>();
  for (const [k, src] of Object.entries(stubs)) {
    const p = join(tmp, `stub-${k}.mjs`);
    writeFileSync(p, src);
    stubMap.set(k, p);
  }
  const outfile = join(tmp, 'live-emu.mjs');
  const prevInput = globalThis.HTMLInputElement;
  const prevEl = globalThis.HTMLElement;
  const prevBtn = globalThis.HTMLButtonElement;
  const prevSel = globalThis.HTMLSelectElement;
  Reflect.set(globalThis, 'HTMLInputElement', FakeInput);
  Reflect.set(globalThis, 'HTMLElement', FakeEl);
  Reflect.set(globalThis, 'HTMLButtonElement', FakeEl);
  Reflect.set(globalThis, 'HTMLSelectElement', FakeSelect);
  try {
    await build({
      entryPoints: [resolve('web/play/live-emulator.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      logLevel: 'silent',
      plugins: [
        {
          name: 'stub-browser',
          setup(b) {
            for (const [k, p] of stubMap) b.onResolve({ filter: new RegExp(`/${k}\\.ts$`) }, () => ({ path: p }));
          },
        },
      ],
    });
    interface LiveEmulatorEarlyVideoProbe {
      readonly boots: CoreBootParams[];
      readonly toggles: boolean[];
      onRom:
        | ((r: { sha256: string; name: string; sizeBytes: number; savedAtMs: number; bytes: Uint8Array }) => void)
        | null;
    }
    const probe: LiveEmulatorEarlyVideoProbe = {
      boots: [],
      toggles: [],
      onRom: null,
    };
    Reflect.set(globalThis, 'knLiveEvProbe', probe);
    // SAFETY: bundled web/play/live-emulator.ts exports mountLiveEmulator with this exact signature.
    const mod = (await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)) as {
      mountLiveEmulator: (opts: LiveEmulatorOptions) => LiveEmulatorHandle;
    };
    const optEarlyVideo = new FakeInput();
    optEarlyVideo.checked = true;
    const byId = new Map<string, FakeEl>([[PLAY_IDS.optEarlyVideo, optEarlyVideo]]);
    // SAFETY: bare Document stub providing getElementById for mountLiveEmulator test.
    const doc = Object.assign(Object.create(null) satisfies object as Document, {
      activeElement: null,
      getElementById: (id: string) => byId.get(id) ?? null,
      addEventListener() {},
      removeEventListener() {},
    });
    const storage = createMemoryStorage(JSON.stringify({ earlyVideo: true }));
    let localSlot = 0;
    let latestView = makeRoomView(1, 0);
    // SAFETY: test double stubs only the LiveEmulatorOptions fields exercised by mountLiveEmulator.
    const liveOpts = Object.assign(Object.create(null), {
      doc,
      stage: Object.create(null),
      inputSab: new SharedArrayBuffer(64),
      audioSab: new SharedArrayBuffer(128),
      controller: Object.assign(Object.create(null), {
        getLocalSlot: () => localSlot,
        getLatestView: () => latestView,
        handleDesyncNotice() {},
        startAttempt() {},
      }),
      transport: Object.assign(Object.create(null), {
        onInputs: () => () => {},
        onControl: () => () => {},
        sendControl() {},
        sendInputs() {},
      }),
      roomId: 'EV01',
      soloRequested: false,
      storage,
      onStatus() {},
    }) satisfies object as LiveEmulatorOptions;
    const handle = mod.mountLiveEmulator(liveOpts);
    try {
      handle.applyRoomView(latestView);
      probe.onRom?.({
        sha256: 'a'.repeat(64),
        name: 'ssb64.z64',
        sizeBytes: 4,
        savedAtMs: 0,
        bytes: new Uint8Array(4),
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(probe.boots[0]?.earlyVideo, true);

      optEarlyVideo.checked = false;
      optEarlyVideo.emitChange();
      assert.deepEqual(probe.toggles, [false]);

      localSlot = 1;
      latestView = makeRoomView(2, 0);
      handle.applyRoomView(latestView);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(probe.boots[1]?.earlyVideo, true);

      // Non-host guest DOM toggle must not forward setEarlyVideo.
      optEarlyVideo.checked = true;
      optEarlyVideo.emitChange();
      assert.deepEqual(probe.toggles, [false]);
    } finally {
      handle.dispose();
    }
  } finally {
    Reflect.deleteProperty(globalThis, 'knLiveEvProbe');
    if (prevInput === undefined) Reflect.deleteProperty(globalThis, 'HTMLInputElement');
    else globalThis.HTMLInputElement = prevInput;
    if (prevEl === undefined) Reflect.deleteProperty(globalThis, 'HTMLElement');
    else globalThis.HTMLElement = prevEl;
    if (prevBtn === undefined) Reflect.deleteProperty(globalThis, 'HTMLButtonElement');
    else globalThis.HTMLButtonElement = prevBtn;
    if (prevSel === undefined) Reflect.deleteProperty(globalThis, 'HTMLSelectElement');
    else globalThis.HTMLSelectElement = prevSel;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('gamepad-settings-cache caches getRange, getDeadzone, and getSensitivity across 1000ms and refreshes on TTL/invalidation', () => {
  const store = new Map<string, string>([
    ['kn-analog-range', '80'],
    ['kn-analog-sensitivity', '1.5'],
    ['kn-deadzone-lx', '0.25'],
    ['kn-deadzone-ly', '0.2'],
  ]);
  let reads = 0;
  let nowMs = 0;
  let romHash: string | null = null;
  const storage = {
    getItem(key: string): string | null {
      reads += 1;
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      store.set(key, value);
    },
    removeItem(key: string): void {
      store.delete(key);
    },
  };

  const cache = createGamepadSettingsCache({
    storage,
    getRomHash: () => romHash,
    now: () => nowMs,
  });

  assert.equal(RANGE_CACHE_MS, 1000);
  assert.equal(cache.getRange(), 80);
  assert.equal(cache.getSensitivity(), 1.5);
  assert.equal(cache.getDeadzone('kn-deadzone-lx'), 0.25);
  assert.equal(cache.getDeadzone('kn-deadzone-ly'), 0.2);
  const initialReads = reads;
  assert.equal(initialReads, 4);

  // Repeated calls within 1000 ms must hit cache with zero storage reads.
  nowMs = 999;
  store.set('kn-analog-range', '90');
  store.set('kn-analog-sensitivity', '2.0');
  store.set('kn-deadzone-lx', '0.4');
  assert.equal(cache.getRange(), 80);
  assert.equal(cache.getSensitivity(), 1.5);
  assert.equal(cache.getDeadzone('kn-deadzone-lx'), 0.25);
  assert.equal(cache.getDeadzone('kn-deadzone-ly'), 0.2);
  assert.equal(reads, initialReads);

  // Reaching TTL (>= 1000 ms) refreshes values from storage.
  nowMs = 1000;
  assert.equal(cache.getRange(), 90);
  assert.equal(cache.getSensitivity(), 2.0);
  assert.equal(cache.getDeadzone('kn-deadzone-lx'), 0.4);
  assert.equal(reads, initialReads + 3);

  // clearCache invalidates immediately even within TTL.
  nowMs = 1200;
  store.set('kn-deadzone-lx', '0.1');
  assert.equal(cache.getDeadzone('kn-deadzone-lx'), 0.4);
  cache.clearCache();
  assert.equal(cache.getDeadzone('kn-deadzone-lx'), 0.1);

  // Per-ROM hash switch bypasses stale global cache and reads game-scoped override even if equal to fallback.
  romHash = 'rom-hash-1';
  store.set('kn-gamepad:rom-hash-1:kn-analog-range', '66');
  assert.equal(cache.getRange(), 66);

  // End-to-end GamepadManager.readGamepad() performs zero storage reads on hot frames and invalidates on setSetting().
  reads = 0;
  nowMs = 0;
  romHash = null;
  const pad = {
    id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
    mapping: 'standard',
    connected: true,
    buttons: Array.from({ length: 18 }, () => ({ pressed: false })),
    axes: [0.5, -0.5, 0, 0],
  };
  const manager = createGamepadManager({
    getGamepads: () => [pad],
    storage,
    getRomHash: () => romHash,
    now: () => nowMs,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  manager.start({ playerSlot: 0 });
  manager.stop();
  const readsAfterStart = reads;
  assert.ok(manager.readGamepad(0) !== null);
  const readsAfterFirstRead = reads;
  assert.ok(readsAfterFirstRead > readsAfterStart);

  for (let frame = 1; frame < 60; frame += 1) {
    nowMs = frame * 16;
    assert.ok(manager.readGamepad(0) !== null);
  }
  assert.equal(reads, readsAfterFirstRead, 'readGamepad() within 1000ms performs zero storage.getItem calls');

  manager.setSetting('kn-deadzone-lx', 0.9);
  assert.equal(manager.readGamepad(0)?.lx, 0, 'setSetting() invalidates cached deadzone immediately');
});
