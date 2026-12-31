import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlMessageSchema } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import { ConfirmedTracker } from '../../web/netcode/confirmed-tracker.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import type { FrontierWaitHandle } from '../../web/play/core-host.ts';
import type { HostResyncMode } from '../../web/play/host-settings.ts';
import { LiveNetplaySync } from '../../web/play/live-netplay-sync.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { PlayUiViewModel } from '../../web/play/play-ui.ts';
import {
  mountResyncCoordinator,
  ResyncCoordinator,
  type ResyncCoordinatorOptions,
} from '../../web/play/resync-coordinator.ts';
import { PlaySessionController } from '../../web/play/session-controller.ts';
import { RoomWsClient } from '../../web/transport/room-ws-client.ts';

const SHA = 'a'.repeat(64);
const SNAP = new Uint8Array([0x53, 0x53, 0x4e, 0x4b, 1, 0, 0, 0, 120, 0, 0, 0, 0xab, 0xcd]);
const mkRoom = (aid: number, pl: number, seal?: number, disc?: number): RoomView => {
  const seat = (i: number) =>
    `{"slot":${i},"pid":${i < pl ? `"p${i}"` : null},"name":${i < pl ? `"P${i + 1}"` : null},"seatGeneration":1,"connected":${i < pl && i !== seal && i !== disc},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":${i < pl},"sealedAtFrame":${i === seal ? 42 : null}}`;
  // SAFETY: Static room fixture matching RoomView schema shapes.
  return JSON.parse(
    `{"roomId":"r1","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":false,"hasPassword":false,"captureAllowed":true,"roomOwnerId":"p0","matchHostSlot":0,"delay":3,"gameId":"smash64","romSha256":"${SHA}","sessionSaveHash":null,"spectatorCount":0,"state":"playing","attemptId":${aid},"seats":[${[0, 1, 2, 3].map(seat).join(',')}]}`,
  ) as RoomView;
};
const pump = async (net: LocalFakeNetwork, n = 28): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 2, net.stepNetwork()));
};
type Peer = ReturnType<LocalFakeNetwork['createPeer']>;
const txP = (p: Peer, a: number, r: string, h: number) =>
  p.sendControl({ type: 'resync-pause', attemptId: a, resyncId: r, hostSlot: h, targetFrame: 10, reason: 'manual' });
const txO = (p: Peer, s: number, id: string, a = 7, f = 10) =>
  p.sendControl(
    JSON.parse(
      `{"type":"resync-offer","attemptId":${a},"resyncId":"r-${a}","hostSlot":0,"targetSlot":${s},"targetFrame":${f},"transferId":"${id}","totalBytes":${SNAP.byteLength},"sha256":"${SHA}"}`,
    ),
  );

function mkHarness(seed: number, view: RoomView, mode: HostResyncMode = 'manual') {
  const net = new LocalFakeNetwork(seed, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  const coords: ResyncCoordinator[] = [];
  const [done, bar, cbs]: [Array<readonly [number, number, number]>, boolean[], Array<() => void>] = [[], [], []];
  const state = { view, mode, done, bar, cbs };
  const startWait = (cb: () => void): FrontierWaitHandle => {
    const rm = () => void cbs.splice(cbs.indexOf(cb) >>> 0, 1);
    cbs.push(cb);
    return { cancel: rm, done: rm };
  };
  return {
    net,
    state,
    setView: (v: RoomView) => [(state.view = v), ...coords.map((c) => c.syncRoomView(v))],
    disposeAll: () => coords.splice(0).forEach((c) => c.dispose()),
    peer(slot: number, extra?: Partial<ResyncCoordinatorOptions>) {
      const tp = extra?.transport ?? net.createPeer(slot);
      const log: string[] = [];
      const core = {
        exportOk: true,
        installOk: true,
        onExport: () => {},
        installs: 0,
        log,
        paused: () => log.lastIndexOf('pause') > log.lastIndexOf('resume'),
        pause: () => void log.push('pause'),
        resume: () => void log.push('resume'),
        exportResyncSnapshot: async (h = -1) =>
          [log.push(`export:${h}`), core.onExport()][0] && core.exportOk ? { frame: 120, bytes: SNAP } : null,
        installResyncSnapshot: async (f: number) =>
          log.push(`install:${f}`) > 0 && core.installOk && Boolean(++core.installs),
      };
      const orig = tp.sendControl.bind(tp);
      tp.sendControl = (msg, target) => orig(ControlMessageSchema.parse(msg), target);
      const coord = new ResyncCoordinator({
        transport: tp,
        core,
        getView: () => state.view,
        getLocalSlot: () => slot,
        getResyncMode: () => state.mode,
        startWait,
        onPauseStateChange: (p) => void bar.push(p),
        onResyncCompleted: (f, g) => void done.push([slot, f, g]),
        ...extra,
      });
      void [coord.syncRoomView(state.view), coords.push(coord)];
      return { coord, core, tp };
    },
  };
}

test('two-phase paused resync, P1 ready/unsealed guards, gen barrier, failures, K4 & sealed tail', async (t) => {
  const h = mkHarness(1, mkRoom(5, 3, 2));
  t.after(h.disposeAll);
  let timeouts = 0;
  const [p0, p1, p2] = [h.peer(0), h.peer(1, { onCommitTimeout: () => void (timeouts += 1) }), h.peer(2)];
  const g = () => [p0.coord.getResyncGen(), p1.coord.getResyncGen()];
  const s = () => [p0.core.installs, p1.core.installs, p0.core.paused() || p1.core.paused()];
  const pop = () => h.state.done.splice(0);
  const flush = () => h.state.cbs.splice(0).forEach((cb) => cb());
  const req = () => p0.coord.requestManualResync().finally(() => pump(h.net));
  h.net.disconnectPeer(2);
  p1.tp.sendControl({ type: 'manual-resync-request', attemptId: 5, requesterSlot: 1, reason: 'user-opt-in' });
  await pump(h.net);
  assert.deepEqual([...s(), ...g(), p2.core.installs, h.state.bar.slice(-2)], [1, 1, false, 1, 1, 0, [false, false]]);
  assert.deepEqual([pop().flat(), p1.core.log.join()], [[0, 120, 1, 1, 120, 1], 'pause,pause,install:120,resume']);
  p0.core.exportOk = false;
  assert.deepEqual([await req(), (p0.core.exportOk = true)], [false, true]);
  const o0 = p0.tp.sendControl;
  p0.tp.sendControl = (m, x) => o0('sha256' in m ? { ...m, sha256: 'b'.repeat(64) } : m, x);
  await req();
  assert.deepEqual([...s(), ...g(), pop().length, (p0.tp.sendControl = o0) === o0], [1, 1, false, 1, 1, 0, true]);
  p1.core.installOk = false;
  await req();
  assert.deepEqual([...s(), p0.core.paused(), ...g(), pop().flat()], [2, 1, true, false, 2, 1, [0, 120, 2]]);
  const inst1 = p1.core.installResyncSnapshot;
  await [(p1.core.installResyncSnapshot = () => new Promise(() => {})), await req(), flush(), pump(h.net, 1)][3];
  assert.deepEqual([p0.core.installs, p1.core.paused(), timeouts, ...g()], [3, true, 2, 3, 1]);
  void [(p1.core.installResyncSnapshot = inst1), (p1.core.installOk = true), p1.core.resume()];
  p0.core.onExport = () => [h.net.disconnectPeer(1), h.setView(mkRoom(5, 2, 1))];
  assert.deepEqual([await req(), pop().flat()], [true, [0, 120, 3, 0, 120, 0]]);
  assert.deepEqual([h.setView(mkRoom(5, 2, undefined, 1)).length, await req(), p0.core.installs], [4, false, 4]);
  void [h.net.reconnectPeer(1), h.setView(mkRoom(6, 2))];
  p0.core.onExport = () => [h.setView(mkRoom(7, 2)), (p0.core.onExport = () => {}), p0.core.pause()];
  const q = () => p0.coord.requestManualResync();
  assert.deepEqual([g(), await q(), p0.core.paused(), p0.core.resume()], [[0, 0], false, true, undefined]);
  const cancels: string[] = [];
  p0.tp.onControl((_f, m) => m.type === 'transfer-cancel' && cancels.push(m.transferId));
  await [txO(p0.tp, 1, 't1'), txO(p0.tp, 1, 't1'), pump(h.net, 4)][2];
  assert.deepEqual([p1.core.paused(), cancels], [true, []]);
  await [txO(p0.tp, 1, 't2'), pump(h.net, 4)][1];
  h.setView(mkRoom(7, 2, undefined, 0));
  assert.deepEqual([cancels, p1.core.paused()], [['t1'], false]);
  void [h.setView(mkRoom(8, 2)), (h.state.mode = 'auto')];
  const n = { attemptId: 8, frame: 60, localRdramHash: 1, remoteRdramHash: 2, remoteSlot: 1 };
  assert.equal(p0.coord.onDesyncNotice(n) || p0.core.paused() || p1.core.paused(), false);
  assert.deepEqual([await req(), p0.core.log.includes('export:60'), ...g(), pop().length], [true, true, 1, 1, 2]);
  assert.equal([(h.state.mode = 'off'), p0.coord.onDesyncNotice(n) || (await req())][1], false);
  p1.tp.sendControl({ type: 'manual-resync-request', attemptId: 8, requesterSlot: 1, reason: 'user-opt-in' });
  void [txO(p0.tp, 2, 'w-s2', 8, 60), txP(p2.tp, 8, 'spoof', 2), txP(p0.tp, 99, 'stale', 0)];
  await pump(h.net);
  assert.deepEqual([p1.core.installs, p1.core.paused()], [2, false]);
  void [h.setView(mkRoom(9, 2)), (h.state.mode = 'manual')];
  p0.tp.sendControl = (m, x) => (m.type === 'resync-offer' ? undefined : o0(m, x));
  await req().then(() => h.setView(mkRoom(9, 2, undefined, 1)));
  assert.deepEqual([p0.core.installs, p0.core.paused(), flush()], [5, true, undefined]);
  await pump(h.net, 4);
  assert.deepEqual([...s(), pop().length], [5, 2, false, 0]);
  h.setView(mkRoom(9, 2));
  p0.tp.sendControl = (m, x) => (m.type === 'resync-resume' ? undefined : o0(m, x));
  await req().then(() => h.setView(mkRoom(9, 2, undefined, 0)));
  assert.deepEqual([p1.core.paused(), flush(), p1.core.paused(), timeouts], [true, undefined, true, 3]);
  const desyncs: number[] = [];
  const sync = new LiveNetplaySync({ transport: p0.tp, onDesyncNotice: (dn) => desyncs.push(dn.frame) });
  sync.syncRoomView(mkRoom(9, 2));
  [1, 2].forEach((k) => [sync.handleWorkerConfirmedHash(9, 0, 120, k), k === 1 && sync.resetResyncBaseline(120)]);
  sync.handleWorkerConfirmedHash(9, 0, 150, 4);
  sync.handleWorkerConfirmedHash(9, 0, 180, 6);
  for (const [f, h] of [
    [120, 3],
    [150, 5],
    [180, 7],
  ] as const) {
    p1.tp.sendControl({ type: 'confirmed-hash', attemptId: 9, slot: 1, frame: f, rdramHash: h, cpuHash: 0 });
  }
  await pump(h.net, 4);
  void [sync.dispose(), h.disposeAll(), h.setView(mkRoom(11, 3)), h.net.reconnectPeer(2)];
  const k4Seen: string[] = [];
  const [m0, m1] = [h.peer(0, { mutantSkipResyncPause: true }), h.peer(1, { mutantSkipHostAuthCheck: true })];
  m1.tp.onControl((f, m) => f === 0 && k4Seen.push(m.type));
  await m0.coord.requestManualResync().finally(() => [txP(p2.tp, 11, 'spoof2', 2), pump(h.net)][1]);
  const ct = new ConfirmedTracker(1, 0, [0, 1], 2);
  for (let f = 3; f <= 149; f += 1) ct.recordInput(1, f, NEUTRAL_INPUT);
  void [ct.applySealFrame(1, 150), ct.resetResyncBaseline(120, 3)];
  assert.deepEqual([k4Seen.includes('resync-pause'), desyncs, m1.core.paused()], [false, [180], true]);
  const r = (f: number) => ct.recordInput(1, f, NEUTRAL_INPUT);
  assert.deepEqual([ct.getHighestContiguous(1), r(122), r(150)], [149, false, false]);
});

test('#704: attemptSlots scopes barrier/requests and transfer completion gates resync-ready & purges senders', async (t) => {
  const view12: RoomView = { ...mkRoom(12, 3, undefined, 2), attemptSlots: [0, 1] };
  const h = mkHarness(2, view12);
  t.after(h.disposeAll);
  let [buf, lowCb, lastRid] = [0, () => {}, ''];
  const tp0 = Object.assign(h.net.createPeer(0), {
    getControlBufferedAmount: () => buf,
    onControlBufferLow: (cb: () => void) => ((lowCb = cb), () => {}),
  });
  const [p0, p1, p2] = [h.peer(0, { transport: tp0 }), h.peer(1), h.peer(2)];
  p1.tp.onControl((_f, m) => {
    if (m.type === 'resync-pause') lastRid = m.resyncId;
  });
  p2.tp.sendControl({ type: 'manual-resync-request', attemptId: 12, requesterSlot: 2, reason: 'user-opt-in' });
  await pump(h.net, 4);
  assert.equal(p0.core.installs, 0);

  buf = 1e9;
  assert.equal(await p0.coord.requestManualResync(), true);
  await pump(h.net, 4);
  assert.equal(p0.coord.hasActiveTransfers(), true);
  p1.tp.sendControl({ type: 'resync-ready', attemptId: 12, resyncId: lastRid, slot: 1, ok: true });
  await pump(h.net, 4);
  assert.equal(p0.core.installs, 0, 'premature resync-ready before transfer sent must not commit');

  buf = 0;
  lowCb();
  await pump(h.net);
  assert.deepEqual([p0.core.installs, p1.core.installs, p2.core.installs], [1, 1, 0]);
  assert.equal(p0.coord.hasActiveTransfers(), false);
});

test('PR 4A: mountResyncCoordinator skips duplicate button click & direct banner write, firing onResyncCompleted', async (t) => {
  const [sSel, k] = [Object.getOwnPropertyDescriptor(globalThis, 'HTMLSelectElement'), 'HTMLSelectElement' as const];
  Object.defineProperty(globalThis, k, { value: function () {}, configurable: true });
  const off = () => (sSel ? Object.defineProperty(globalThis, k, sSel) : Reflect.deleteProperty(globalThis, k));
  const [p, w, done, view] = [() => {}, [0], new Array<readonly [number, number]>(), mkRoom(15, 1)];
  const btn = { clickAdds: 0, addEventListener: (e: string) => void (e === 'click' && (btn.clickAdds += 1)) };
  const banner = Object.defineProperty({}, 'hidden', { get: () => false, set: () => (w[0]! += 1) });
  const byId = new Map<string, object>([[PLAY_IDS.desyncBanner, banner]]);
  byId.set(PLAY_IDS.manualResyncBtn, btn);
  // SAFETY: minimal Document stub providing getElementById for mountResyncCoordinator.
  const doc = { getElementById: (id: string) => byId.get(id) ?? null } satisfies object as Document;
  const net = new LocalFakeNetwork(9, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  const mws = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: p, close: p };
  const bw = { url: 'wss://e.test/ws', pid: 'p0', name: 'P1', role: 'player' as const, sfuOnlyPreferred: false };
  const b2 = { capabilities: new Array<string>(), createWebSocket: () => mws, scheduleReconnect: p, onRoomView: p };
  const [wsClient, transport] = [new RoomWsClient({ ...bw, ...b2 }), net.createPeer(0)];
  let [coord, vm]: [ResyncCoordinator | null, PlayUiViewModel | null] = [null, null];
  const c0 = { localPid: 'p0', wsClient, transport, inputSab: createInputSab(), audioSab: createAudioRingSab(1024) };
  const ctrl = new PlaySessionController({ ...c0, callbacks: { onDesyncBanner: (n) => vm?.applyDesyncNotice(n) } });
  const c1 = { pause: p, resume: p, exportResyncSnapshot: async () => ({ frame: 200, bytes: SNAP }) };
  const core = { ...c1, installResyncSnapshot: async () => true };
  const m0 = { doc, transport, core, getView: () => view, getLocalSlot: () => 0, getAttemptId: () => 15 };
  const onDone = (f: number, g: number) => void [done.push([f, g]), vm?.dismissDesyncBanner()];
  coord = mountResyncCoordinator({ ...m0, onResyncCompleted: onDone });
  vm = new PlayUiViewModel({ controller: ctrl, onManualResyncClick: () => void coord?.requestManualResync() });
  t.after(() => [off(), coord?.dispose(), ctrl.close()]);
  void [wsClient.connect(), vm.applyRoomView(view)];
  vm.applyDesyncNotice({ attemptId: 15, frame: 200, localRdramHash: 1, remoteRdramHash: 2, remoteSlot: 1 });
  assert.deepEqual([btn.clickAdds, vm.getState().desyncBannerVisible, vm.clickManualResync()], [0, true, true]);
  assert.deepEqual([(await pump(net, 6), done), vm.getState().desyncBannerVisible, w[0]], [[[200, 1]], false, 0]);
});

test('PR 5A-2b: ResyncCoordinator.getCompletedResyncCount & pushHostSnapshot', async (t) => {
  const h = mkHarness(7, mkRoom(20, 2));
  t.after(h.disposeAll);
  const [p0, p1] = [h.peer(0), h.peer(1)];
  assert.equal(p0.coord.getCompletedResyncCount(), 0);
  assert.equal(await p0.coord.pushHostSnapshot(-1, SNAP), false);
  assert.equal(await p0.coord.pushHostSnapshot(10, new Uint8Array(0)), false);
  assert.equal(await p0.coord.pushHostSnapshot(222, SNAP), true);
  await pump(h.net);
  assert.deepEqual(
    [p0.core.log.some((e) => e.startsWith('export:')), p0.core.installs, p1.core.installs],
    [false, 1, 1],
  );
  assert.deepEqual([p0.coord.getCompletedResyncCount(), p1.coord.getCompletedResyncCount()], [1, 1]);
  h.setView(mkRoom(21, 2));
  assert.deepEqual([p0.coord.getCompletedResyncCount(), p1.coord.getCompletedResyncCount()], [0, 0]);
});

test('lobby return with same attemptId cancels preparing export and never emits resync-offer', async (t) => {
  const h = mkHarness(11, mkRoom(30, 2));
  t.after(h.disposeAll);
  let resolveExport!: (v: { frame: number; bytes: Uint8Array<ArrayBuffer> } | null) => void;
  const offers: string[] = [];
  const pauseStates: boolean[] = [];
  const [p0, p1] = [h.peer(0, { onPauseStateChange: (p) => void pauseStates.push(p) }), h.peer(1)];
  p1.tp.onControl((_f, m) => m.type === 'resync-offer' && offers.push(m.resyncId));
  p0.core.exportResyncSnapshot = () => new Promise((r) => (resolveExport = r));

  const pending = p0.coord.requestManualResync();
  assert.equal(pauseStates.at(-1), true);
  h.setView({ ...mkRoom(30, 2), state: 'lobby' });
  assert.equal(pauseStates.at(-1), false, 'lobby return must clear paused state immediately');

  h.setView(mkRoom(30, 2));
  resolveExport({ frame: 120, bytes: SNAP });
  assert.equal(await pending, false);
  await pump(h.net, 4);
  assert.deepEqual([offers, p0.core.installs, p1.core.installs], [[], 0, 0]);

  p0.core.exportResyncSnapshot = async () => ({ frame: 121, bytes: SNAP });
  assert.equal(await p0.coord.requestManualResync(), true);
  await pump(h.net);
  assert.deepEqual([p0.core.installs, p1.core.installs], [1, 1]);
});
