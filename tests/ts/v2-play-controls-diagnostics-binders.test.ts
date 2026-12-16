import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createGamepadManager, type GamepadStorageLike } from '../../web/input/gamepad-manager.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { IDLE } from '../../web/play/rom-transfer.ts';
import { mountSlice7Binders, TRAINING_NOTICE_VERSION } from '../../web/play/controls-diagnostics-binders.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';
import type { ShellEvent, ShellState } from '../../web/play/shell-machine.ts';
import { TRAINING_CONSENT_PATH } from '../../web/play/training-consent.ts';

const F = false;
const N = null;
const noop = () => {};
const ctx2d = {
  drawImage: noop,
  getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(42) }),
};

class FakeNode extends EventTarget {
  disabled = F;
  checked = F;
  hidden = F;
  textContent: string | null = '';
  width = 640;
  height = 480;
  private cls = new Set<string>();
  classList = {
    add: (c: string) => void this.cls.add(c),
    remove: (c: string) => void this.cls.delete(c),
    toggle: (c: string, force?: boolean) => (
      (force ?? !this.cls.has(c)) ? this.cls.add(c) : this.cls.delete(c),
      this.cls.has(c)
    ),
    contains: (c: string) => this.cls.has(c),
  };
  setAttribute = noop;
  appendChild = (c: FakeNode): FakeNode => c;
  append = noop;
  replaceChildren = (): void => void (this.textContent = N);
  remove = noop;
  getContext(kind: string) {
    if (kind === 'webgl2') throw new DOMException('transferred', 'InvalidStateError');
    return kind === '2d' ? ctx2d : N;
  }
  toDataURL = (): string => `data:image/jpeg;base64,${Buffer.from('fake-og-jpeg').toString('base64')}`;
}

const savedDescs = new Map<string, PropertyDescriptor | undefined>();
const domKeys = ['HTMLInputElement', 'HTMLButtonElement', 'HTMLDialogElement', 'HTMLCanvasElement'] as const;
afterEach(() => {
  for (const [name, desc] of savedDescs) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
  savedDescs.clear();
});

const makeView = (overrides: Partial<RoomView> = {}): RoomView => ({
  roomId: 'RM07',
  roomVersion: 1,
  engineVersion: 'v2',
  mode: 'rollback',
  listed: true,
  hasPassword: false,
  captureAllowed: true,
  roomOwnerId: 'p0',
  matchHostSlot: 0,
  attemptId: 1,
  delay: 2,
  gameId: 'ssb64',
  romSha256: 'a'.repeat(64),
  sessionSaveHash: null,
  seats: [0, 1, 2, 3].map((slot) => ({
    slot,
    pid: slot < 2 ? `p${slot}` : N,
    name: slot < 2 ? `P${slot + 1}` : N,
    seatGeneration: slot < 2 ? 1 : 0,
    connected: slot < 2,
    disconnectedAtMs: N,
    sfuOnlyPreferred: F,
    romReady: true,
    sealedAtFrame: N,
  })),
  spectatorCount: 0,
  state: 'lobby',
  ...overrides,
});

function makeHarness() {
  if (savedDescs.size === 0) {
    for (const n of domKeys) {
      savedDescs.set(n, Object.getOwnPropertyDescriptor(globalThis, n));
      Object.defineProperty(globalThis, n, { value: FakeNode, configurable: true, writable: true });
    }
  }
  const map = new Map<string, FakeNode>();
  for (const id of Object.values(PLAY_IDS)) map.set(id, new FakeNode());
  const docTarget = new EventTarget();
  // SAFETY: test double Document provides only DOM APIs exercised by controls-diagnostics-binders and panel.ts.
  const doc = Object.assign(Object.create(null), {
    body: new FakeNode(),
    visibilityState: 'visible',
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    getElementById: (id: string) => map.get(id) ?? null,
    createElement: () => new FakeNode(),
    createElementNS: () => new FakeNode(),
    createTextNode: (text: string) => Object.assign(new FakeNode(), { textContent: text }),
  }) satisfies object as Document;

  let shellState: ShellState = {
    screen: 'lobby',
    role: 'host',
    mode: 'rollback',
    playerCount: 2,
    readyCount: 2,
    ownRomHashed: true,
    romSharing: F,
    activeDialog: 'none',
    activeOverlay: PLAY_IDS.moreDropdown,
    banners: { reconnecting: F, matchRecovery: F, hostWait: F, desyncNotice: F, matchSavePrompt: F, unmutePrompt: F },
  };
  const shellEvents: ShellEvent[] = [];
  const shellBinder = {
    getState: () => shellState,
    dispatch: (ev: ShellEvent) => {
      shellEvents.push(ev);
      if (ev.type === 'OPEN_DIALOG') shellState = { ...shellState, activeDialog: ev.dialog };
      else if (ev.type === 'CLOSE_OVERLAY') shellState = { ...shellState, activeOverlay: 'none' };
      return shellState;
    },
  };
  const data = new Map<string, string>();
  const storage: GamepadStorageLike = {
    getItem: (k) => data.get(k) ?? N,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
  const gamepadManager = createGamepadManager({
    getGamepads: () => [],
    storage,
    getRomHash: () => 'a'.repeat(64),
    now: () => 0,
    listen: noop,
    unlisten: noop,
    every: () => noop,
    warn: noop,
  });
  return { doc, map, shellBinder, shellEvents, storage, gamepadManager };
}

describe('controls-diagnostics-binders unified controller', () => {
  it('wires training consent defer/choice, lazy controller settings & remap, diagnostics/#702/OG, ROM sharing, and dispose', async () => {
    const h = makeHarness();
    const fetchCalls: Array<{ url: string; method: string }> = [];
    const actions: string[] = [];
    const logs: string[] = [];
    const shots: string[] = [];
    let remapStarted = 0;
    let slot = 0;
    let playing = false;
    let localBtns = 1;
    const remapStates: boolean[] = [];
    const f = () => F;
    const nl = () => N;
    const p = {
      transferId: '',
      recipientSlot: 0,
      totalBytes: 0,
      bytesSent: 0,
      pausedForBackpressure: F,
      cancelled: F,
      complete: F,
    };
    const transfers = {
      startSend: async () => p,
      expectReceive: noop,
      resumeTransfer: nl,
      confirmDelivery: f,
      cancelAllSends: noop,
      cancelReceive: f,
      getNextExpectedOffset: nl,
      syncRoomView: noop,
    };

    const handle = mountSlice7Binders({
      doc: h.doc,
      shellBinder: h.shellBinder,
      location: { hostname: 'localhost', search: '' },
      localStorage: h.storage,
      sessionStorage: h.storage,
      storageEventTarget: null,
      storage: h.storage,
      gamepadManager: h.gamepadManager,
      transfers,
      randomUuid: () => 'op-s7',
      randomBytes: (n) => new Uint8Array(n).fill(0xab),
      getSlot: () => slot,
      isPlaying: () => playing,
      getReconnectToken: () => 'reconn-s7',
      getRoomConsentState: (v) => ({ allPlayersConsented: v.captureAllowed, anyContributorWithdrawn: false }),
      sampleRenderHash: () => 0xfeedface,
      getLocalInput: () => ({ buttons: localBtns, lx: 0, ly: 0, cx: 0, cy: 0 }),
      onRemapActiveChange: (a) => remapStates.push(a),
      onStartRemap: () => void (remapStarted += 1),
      onSharingToggle: (en) => actions.push(`share:${en}`),
      onRomAccept: () => actions.push('rom-accept'),
      onLog: (l) => logs.push(l),
      onScreenshot: (s) => shots.push(s.reason),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: noop,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        fetchCalls.push({ url, method });
        if (url === TRAINING_CONSENT_PATH && method === 'GET') {
          return Response.json({ enabled: true, noticeVersion: TRAINING_NOTICE_VERSION, revision: 0 });
        }
        return new Response(null, { status: 204 });
      },
    });

    // 1. Input-training consent dialogHost + defer + D15 room sync
    let launched = 0;
    const wasDeferred = handle.deferUntilConsented('start', () => void (launched += 1));
    assert.equal(wasDeferred, true);
    assert.equal(h.shellBinder.getState().activeDialog, PLAY_IDS.trainingConsentDialog);
    handle.onTrainingConsentChoice('share');
    assert.equal(launched, 1);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(handle.consent.authorization());
    handle.syncRoomView(makeView({ captureAllowed: true }));
    assert.equal(handle.consent.isTrainingAuthorized(), true);
    handle.syncRoomView(makeView({ captureAllowed: false }));
    assert.equal(handle.consent.isTrainingAuthorized(), false);

    // 2. Controller settings panel lazily mounts and opens/remaps on clicks
    assert.equal(handle.getSettingsPanel(), null);
    h.map.get(PLAY_IDS.overlaySettingsBtn)?.dispatchEvent(new Event('click'));
    assert.equal(handle.getSettingsPanel()?.isOpen(), true);
    h.map.get(PLAY_IDS.toolbarSettings)?.dispatchEvent(new Event('click'));
    assert.equal(handle.getSettingsPanel()?.isOpen(), false);
    assert.ok(h.shellEvents.some((e) => e.type === 'CLOSE_OVERLAY'));
    h.map.get(PLAY_IDS.toolbarRemap)?.dispatchEvent(new Event('click'));
    assert.equal(handle.getSettingsPanel()?.isOpen(), false);
    assert.equal(handle.remapWizard.isActive(), true);
    assert.equal(h.map.get(PLAY_IDS.remapWizard)?.hidden, false);
    handle.remapWizard.cancel();
    assert.equal(remapStarted, 1);
    assert.deepEqual(remapStates.slice(-2), [true, false]);

    // 3. Diagnostics (#702 + lobby matchId=null #719 + live getLocalInput #719 + RENDER-STALL + OG gate)
    const optDiag = h.map.get(PLAY_IDS.optDiagnosticImages)!;
    optDiag.checked = false;
    optDiag.dispatchEvent(new Event('change'));
    optDiag.checked = true;
    optDiag.dispatchEvent(new Event('change'));
    assert.equal(handle.diagnostics.captureCanvasHash(), 0xfeedface);
    playing = true;
    handle.syncRoomView(makeView({ state: 'playing' }));
    assert.equal(handle.capturePolicy.allowed(), true);
    handle.getSettingsPanel()?.startQuickSetup();
    assert.equal(h.map.get(PLAY_IDS.ingameRemap)?.hidden, false);
    handle.remapWizard.cancel();
    handle.syncStats({ frame: 360, fps: 60, rollbacks: 0 });
    localBtns = 2;
    handle.syncStats({ frame: 540, fps: 60, rollbacks: 0 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      logs.some((l) => l.startsWith('INPUT-DEAD')),
      false,
    );
    assert.ok(logs.some((l) => l.startsWith('RENDER-STALL')));
    assert.equal(shots.filter((s) => s === 'og').length, 1);
    assert.ok(fetchCalls.some((c) => c.url === '/api/v2/rooms/RM07/frame' && c.method === 'PUT'));
    // Ineligible room (unlisted) must not capture OG screenshot at all
    handle.syncRoomView(makeView({ state: 'playing', listed: false }));
    assert.equal(await handle.uploadOgPreviewFrame(), null);
    assert.equal(shots.filter((s) => s === 'og').length, 1);

    // 4. Spectator slot (-1) cannot upload OG or toggle ROM sharing; empty-seat null===null guard
    slot = -1;
    handle.syncRoomView(makeView({ state: 'playing', listed: true }));
    assert.equal(await handle.uploadOgPreviewFrame(), null);
    assert.equal(h.map.get(PLAY_IDS.optRomSharing)?.disabled, true);
    slot = 2;
    handle.syncRoomView(makeView({ roomOwnerId: null, matchHostSlot: null }));
    assert.equal(h.map.get(PLAY_IDS.optRomSharing)?.disabled, true);
    slot = 0;
    handle.onTransportConnected();
    const optShare = h.map.get(PLAY_IDS.optRomSharing)!;
    optShare.checked = true;
    optShare.dispatchEvent(new Event('change'));
    assert.equal(handle.romCoordinator?.isSharingEnabled(), true);
    handle.renderRomSharing({
      isHost: false,
      isSpectator: false,
      hasMatchingRom: false,
      hostHasRom: true,
      sharingEnabled: true,
      receiver: IDLE,
    });
    assert.equal(h.map.get(PLAY_IDS.romSharingPrompt)?.hidden, false);
    h.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
    assert.deepEqual(actions, ['share:true', 'rom-accept']);

    // 5. Dispose detaches everything and ignores subsequent actions
    const logCount = logs.length;
    handle.dispose();
    assert.equal(handle.openControllerSettings(), N);
    assert.equal(handle.deferUntilConsented('after', noop), F);
    h.map.get(PLAY_IDS.romAcceptBtn)?.dispatchEvent(new Event('click'));
    assert.equal(actions.length, 2);
    assert.equal(logs.length, logCount);
  });

  it('preserves gamepadManager.start onUpdate, uses real romSha256, and syncs #ingame-remap <-> ShellBinder', () => {
    const h = makeHarness();
    let updates = 0;
    h.gamepadManager.start({ playerSlot: 0, onUpdate: () => void (updates += 1) });
    h.gamepadManager.start({ playerSlot: 0 });
    h.gamepadManager.saveGamepadProfile('PadX', { name: 'Custom', buttons: {}, axes: {}, axisButtons: {} });
    const rv = makeView({ state: 'playing', romSha256: 'ab'.repeat(32) });
    const sbO = { doc: h.doc, localPid: 'p0', soloRequested: false, debugUi: false };
    const sb = createShellBinder({ ...sbO, onRemapOverlayClosed: () => handle.remapWizard.cancel() });
    sb.syncFromRoomView(rv, true);
    sb.dispatch({ type: 'CORE_READY' });
    const hO = { doc: h.doc, shellBinder: sb, gamepadManager: h.gamepadManager, storage: h.storage };
    const handle = mountSlice7Binders({ ...hO, getGameName: () => 'Wrong', isPlaying: () => sb.isGameplayVisible() });
    const seen: string[] = [];
    h.storage.getItem = (k) => (seen.push(k), null);
    handle.syncRoomView(rv);
    handle.openControllerSettings('settings');
    handle.openControllerSettings('remapping');
    const a1 = handle.remapWizard.isActive() && sb.getActiveOverlay() === PLAY_IDS.ingameRemap;
    handle.openControllerSettings('remapping');
    const a2 = sb.getActiveOverlay() === PLAY_IDS.ingameRemap;
    sb.dispatch({ type: 'CLOSE_OVERLAY' });
    const a3 = !handle.remapWizard.isActive();
    handle.openControllerSettings('remapping');
    handle.remapWizard.cancel();
    assert.ok(updates >= 1 && seen.includes(`kn-gamepad:${rv.romSha256}:kn-analog-range`));
    assert.ok(!seen.some((k) => k.includes('Wrong')) && a1 && a2 && a3 && sb.getActiveOverlay() === 'none');
    handle.dispose();
    sb.dispose();
  });

  it('enforces #737 OG upload gate on both og and non-og screenshots and retries when captureWorkerFrame returns null', async () => {
    const h = makeHarness();
    let [slot, workerCall, useSlow] = [0, 0, false];
    const [puts, shots, jpeg] = [Array.of<string>(), Array.of<string>(), new Uint8Array([255, 216, 255, 217])];
    let next: { readonly frame: number; readonly bytes: Uint8Array } | null = { frame: 10, bytes: jpeg };
    const slow: Array<(v: typeof next) => void> = [];
    const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
    const a = { doc: h.doc, shellBinder: h.shellBinder, getReconnectToken: () => 't' };
    const b = { localStorage: h.storage, sessionStorage: h.storage, storageEventTarget: null, storage: h.storage };
    const d = { gamepadManager: h.gamepadManager, getSlot: () => slot, isPlaying: () => true };
    const f1: typeof fetch = async (u, i) => ((i?.method ?? 'G') === 'PUT' && puts.push(String(u)), new Response(null));
    const cwf = () => (++workerCall, useSlow ? new Promise<typeof next>((r) => slow.push(r)) : Promise.resolve(next));
    const e1 = { location: { hostname: 'localhost', search: '' }, fetchImpl: f1, captureWorkerFrame: cwf };
    const e2 = { onScreenshot: (s: { reason: string }) => shots.push(s.reason) };
    const handle = mountSlice7Binders({ ...a, ...b, ...d, ...e1, ...e2 });
    const pl = (o: Partial<RoomView>): Partial<RoomView> => ({ state: 'playing', ...o });
    const go = (o: Partial<RoomView>) => handle.syncRoomView(makeView(o));
    const goPlay = (o: Partial<RoomView>) => void [go({ state: 'lobby' }), go(pl(o))];
    const b0 = [pl({ captureAllowed: false }), pl({ listed: false }), pl({ hasPassword: true })];
    const blk = [...b0, pl({ matchHostSlot: 0, roomOwnerId: 'p0' }), { state: 'lobby' as const }];
    for (let i = 0; i < blk.length; i += 1) {
      const before = ((slot = i === 3 ? 1 : 0), go(blk[i]!), workerCall);
      assert.ok((await handle.uploadOgPreviewFrame()) === null && workerCall === before);
      handle.diagnostics.captureDesyncScreenshot(10);
      await wait(5);
    }
    const tick = async (f?: number) => (f !== undefined && handle.syncStats({ frame: f }), await wait());
    assert.equal(puts.length, 0);
    [slot, workerCall, next] = [0, 0, null];
    go(pl({}));
    await tick();
    assert.ok(workerCall === 1 && puts.length === 0);
    next = { frame: 20, bytes: jpeg };
    handle.diagnostics.captureDesyncScreenshot(20);
    await tick();
    assert.equal(puts.length, 1);
    await tick(30);
    assert.deepEqual([workerCall, puts.length], [3, 2]);
    await tick(60);
    assert.equal(workerCall, 3);
    useSlow = true;
    goPlay({ attemptId: 2 });
    assert.ok(workerCall === 4 && (await handle.uploadOgPreviewFrame()) === null && workerCall === 4);
    slow.shift()?.({ frame: 90, bytes: jpeg });
    await tick();
    assert.equal(puts.length, 3);
    [useSlow, slot] = [false, 1];
    goPlay({ attemptId: 3, matchHostSlot: null, roomOwnerId: 'p1' });
    await tick();
    assert.ok(puts.length === 4 && shots.includes('desync'));
    handle.dispose();
  });
});
