import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { LiveEmulatorHandle, LiveEmulatorOptions } from '../../web/play/live-emulator.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { LoadedRomRecord } from '../../web/play/rom-library.ts';
import type { PlaySessionController } from '../../web/play/session-controller.ts';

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
    queueMicrotask(() => this.o.onMessage({ kind: 'ready', generation: 1, frame: 0, numPlayers: 1, activeSlotMask: p.activeSlotMask }));
  }
  async stop() {}
  postRemoteInput() {}
  postRemoteAck() {}
}`,
  'audio-graph': `
export function createAudioGraph() {
  return { ensureStarted: async () => 48000, resumeOnGesture() {}, setVolume() {}, setMuted() {}, dispose() {} };
}`,
  controls: `
export const N64_BTN_A = 1, N64_BTN_B = 2, N64_BTN_START = 4, N64_BTN_Z = 8;
export function bindLiveInputControls() { return { setTouchButton() {}, setTouchStick() {}, dispose() {} }; }`,
  'rom-loader': `
export function bindRomLoader(o) { globalThis.knRoomProbe.onRom = o.onRom; return { dispose() {} }; }`,
} satisfies Record<string, string>;

interface Probe {
  focus: number;
  onRom: ((record: LoadedRomRecord) => void) | null;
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
  Reflect.set(globalThis, 'HTMLInputElement', class {});
  Reflect.set(globalThis, 'HTMLSelectElement', class {});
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
  const probe: Probe = { focus: 0, onRom: null };
  Reflect.set(globalThis, 'knRoomProbe', probe);
  const overlay = new FakeEl();
  const startBtn = new FakeButton();
  startBtn.disabled = true;
  const roomBtn = new FakeEl();
  const byId = new Map<string, FakeEl>([
    [PLAY_IDS.romOverlay, overlay],
    [PLAY_IDS.startMatchBtn, startBtn],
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
  const started: Array<Parameters<PlaySessionController['startAttempt']>[0]> = [];
  const handle = mountLiveEmulator({
    doc,
    stage: Object.create(null),
    inputSab: Object.create(null),
    audioSab: Object.create(null),
    controller: Object.assign(Object.create(null), {
      getLocalSlot: () => 0,
      getLatestView: () => lobby,
      startAttempt: (o: Parameters<PlaySessionController['startAttempt']>[0]) => {
        started.push(o);
        return true;
      },
    }),
    transport: Object.assign(Object.create(null), { onInputs: () => () => {}, sendInputs() {} }),
    roomId: 'R',
    soloRequested: false,
    onStatus: () => {},
  });
  try {
    handle.applyRoomView(lobby);
    probe.onRom?.({ sha256: 'a'.repeat(64), name: 'ssb64.z64', sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array(4) });
    assert.equal(startBtn.disabled, false, 'Start is enabled as soon as a ROM is loaded');
    await settle();
    assert.equal(overlay.hidden, true, 'the attempt-0 preview is running: its ready hid the overlay (intended)');

    roomBtn.click();
    assert.equal(overlay.hidden, false, 'the Room button brings the overlay, and Start Game inside it, back');
    startBtn.click();
    assert.equal(started.length, 1, 'Start Game sends start-attempt for the host');

    roomBtn.click();
    assert.equal(overlay.hidden, true, 'the same button puts the preview back');
    assert.equal(
      probe.focus >= 2,
      true,
      'the canvas is re-focused, so the unmapped Space key cannot re-toggle the still-focused Room button',
    );

    handle.applyRoomView(roomView('playing', 1));
    await settle();
    roomBtn.click();
    assert.equal(overlay.hidden, true, 'during a real attempt the Room button does not cover the match');
  } finally {
    handle.dispose();
  }
});
