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
import { ResyncCoordinator, type ResyncCoordinatorOptions } from '../../web/play/resync-coordinator.ts';

const SHA = 'a'.repeat(64);
const SNAP = new Uint8Array([0x53, 0x53, 0x4e, 0x4b, 1, 0, 0, 0, 120, 0, 0, 0, 0xab, 0xcd]);
const mkRoom = (aid: number, pl: number, seal?: number, off = false): RoomView => {
  const seat = (i: number) =>
    `{"slot":${i},"pid":${i < pl ? `"p${i}"` : null},"name":${i < pl ? `"P${i + 1}"` : null},"seatGeneration":1,"connected":${i < pl && i !== seal && !(off && i === 0)},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":${i < pl},"sealedAtFrame":${i === seal ? 42 : null}}`;
  // SAFETY: Static room fixture matching RoomView schema shapes.
  return JSON.parse(
    `{"roomId":"r1","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":false,"hasPassword":false,"captureAllowed":true,"roomOwnerId":"p0","matchHostSlot":0,"delay":3,"gameId":"smash64","romSha256":"${SHA}","sessionSaveHash":null,"spectatorCount":0,"state":"playing","attemptId":${aid},"seats":[${[0, 1, 2, 3].map(seat).join(',')}]}`,
  ) as RoomView;
};
const mkCore = () => {
  const log: string[] = [];
  const c = {
    exportOk: true,
    installOk: true,
    onExport: () => {},
    installs: 0,
    log,
    get paused() {
      return log.lastIndexOf('pause') > log.lastIndexOf('resume');
    },
    pause: () => void log.push('pause'),
    resume: () => void log.push('resume'),
    exportResyncSnapshot: async (h = -1) => {
      log.push(`export:${h}`);
      c.onExport();
      return c.exportOk ? { frame: 120, bytes: SNAP } : null;
    },
    installResyncSnapshot: async (f: number) => log.push(`install:${f}`) > 0 && c.installOk && Boolean(++c.installs),
  };
  return c;
};
const pump = async (net: LocalFakeNetwork, n = 16): Promise<void> => {
  while (n-- > 0) {
    net.stepNetwork();
    await new Promise((r) => setTimeout(r, 2));
  }
};
type Peer = ReturnType<LocalFakeNetwork['createPeer']>;
const sendPause = (tp: Peer, attemptId: number, resyncId: string, hostSlot: number): void =>
  tp.sendControl({ type: 'resync-pause', attemptId, resyncId, hostSlot, targetFrame: 10, reason: 'manual' });

function mkHarness(seed: number, view: RoomView, mode: HostResyncMode = 'manual') {
  const net = new LocalFakeNetwork(seed, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  const coords: ResyncCoordinator[] = [];
  const done: Array<readonly [number, number]> = [];
  const [bar, cbs]: [boolean[], Array<() => void>] = [[], []];
  const state = { view, mode, done, bar, cbs };
  const startWait = (cb: () => void): FrontierWaitHandle => {
    const rm = () => void state.cbs.splice(state.cbs.indexOf(cb) >>> 0, 1);
    state.cbs.push(cb);
    return { cancel: rm, done: rm };
  };
  const setView = (v: RoomView) => coords.forEach((c) => c.syncRoomView((state.view = v)));
  const disposeAll = () => coords.splice(0).forEach((c) => c.dispose());
  return {
    net,
    state,
    setView,
    disposeAll,
    peer(slot: number, extra?: Partial<ResyncCoordinatorOptions>) {
      const [tp, core] = [net.createPeer(slot), mkCore()];
      const orig = tp.sendControl.bind(tp);
      tp.sendControl = (msg, target) => orig(ControlMessageSchema.parse(msg), target);
      const coord = new ResyncCoordinator({
        transport: tp,
        core,
        getView: () => state.view,
        getLocalSlot: () => slot,
        getResyncMode: () => state.mode,
        startWait,
        onPauseStateChange: (p) => void state.bar.push(p),
        onResyncCompleted: (f, g) => void state.done.push([f, g]),
        ...extra,
      });
      coord.syncRoomView(state.view);
      coords.push(coord);
      return { coord, core, tp };
    },
  };
}

test('resync coordinator manual/auto-nonblocking/off, gen barrier, targetSlot, failures, K4 & tracker', async () => {
  const h = mkHarness(1, mkRoom(5, 3, 2));
  const [p0, p1, p2] = [h.peer(0), h.peer(1), h.peer(2)];
  const g = () => [p0.coord.getResyncGen(), p1.coord.getResyncGen()];
  h.net.disconnectPeer(2);
  const req = () => p0.coord.requestManualResync().finally(() => pump(h.net));
  p1.tp.sendControl({ type: 'manual-resync-request', attemptId: 5, requesterSlot: 1, reason: 'user-opt-in' });
  await pump(h.net);
  assert.deepEqual(
    [p0.core.paused || p1.core.paused, h.state.bar.slice(-2), h.state.done.flat()],
    [false, [false, false], [120, 1, 120, 1]],
  );
  assert.deepEqual([p0.core.installs, p1.core.installs, p2.core.installs, ...g()], [1, 1, 0, 1, 1]);
  assert.deepEqual(p1.core.log, ['pause', 'pause', 'install:120', 'resume']);
  h.state.done.length = 0;
  p0.core.exportOk = false;
  assert.equal(await req(), false);
  [p0.core.exportOk, p1.core.installOk] = [true, false];
  await req();
  assert.deepEqual([p0.core.paused || p1.core.paused, h.state.done, ...g()], [false, [], 1, 1]);
  p1.core.installOk = true;
  p0.core.onExport = () => [h.net.disconnectPeer(1), h.setView(mkRoom(5, 2, 1))];
  assert.deepEqual([await req(), h.state.done], [true, [[120, 2]]]);
  h.net.reconnectPeer(1);
  h.setView(mkRoom(6, 2));
  assert.deepEqual(g(), [0, 0]);
  p0.core.onExport = () => [h.setView(mkRoom(7, 2)), p0.core.pause()];
  assert.deepEqual([await p0.coord.requestManualResync(), p0.core.paused], [false, true]);
  p0.core.onExport = () => {};
  p0.core.resume();
  sendPause(p0.tp, 7, 'r-drop', 0);
  await pump(h.net, 4);
  assert.equal(p1.core.paused, true);
  h.setView(mkRoom(7, 2, undefined, true));
  assert.equal(p1.core.paused, false);
  h.setView(mkRoom(8, 2));
  h.state.mode = 'auto';
  const n = { attemptId: 8, frame: 60, localRdramHash: 1, remoteRdramHash: 2, remoteSlot: 1 };
  assert.deepEqual([p0.coord.onDesyncNotice(n), p0.core.paused, p1.core.paused], [false, false, false]);
  assert.deepEqual([await req(), p0.core.log.includes('export:60'), ...g()], [true, true, 1, 1]);
  const off = { type: 'resync-offer' as const, attemptId: 8, resyncId: 'w', hostSlot: 0, targetSlot: 2 };
  p0.tp.sendControl({ ...off, targetFrame: 60, transferId: 'w-s2', totalBytes: SNAP.byteLength, sha256: SHA });
  await pump(h.net, 4);
  assert.equal(p1.core.paused, false);
  h.setView(mkRoom(9, 2));
  h.state.mode = 'off';
  assert.equal(p0.coord.onDesyncNotice({ ...n, attemptId: 9 }) || (await req()), false);
  p1.tp.sendControl({ type: 'manual-resync-request', attemptId: 9, requesterSlot: 1, reason: 'user-opt-in' });
  sendPause(p2.tp, 9, 'spoof', 2);
  sendPause(p0.tp, 99, 'stale', 0);
  await pump(h.net);
  assert.deepEqual([p1.core.installs, p1.core.paused], [2, false]);
  h.setView(mkRoom(9, 3));
  h.state.mode = 'manual';
  await req();
  for (const cb of h.state.cbs.splice(0)) cb();
  await pump(h.net, 4);
  assert.equal(p0.core.paused || p1.core.paused, false);
  const desyncs: number[] = [];
  const sync = new LiveNetplaySync({ transport: p0.tp, onDesyncNotice: (n) => desyncs.push(n.frame) });
  sync.syncRoomView(mkRoom(9, 2));
  sync.handleWorkerConfirmedHash(9, 0, 120, 1);
  sync.resetResyncBaseline(120);
  sync.handleWorkerConfirmedHash(9, 0, 120, 2);
  p1.tp.sendControl({ type: 'confirmed-hash', attemptId: 9, slot: 1, frame: 120, rdramHash: 3, cpuHash: 0 });
  await pump(h.net, 4);
  sync.dispose();
  h.disposeAll();
  h.setView(mkRoom(11, 3));
  h.net.reconnectPeer(2);
  const k4Seen: string[] = [];
  const [m0, m1] = [h.peer(0, { mutantSkipResyncPause: true }), h.peer(1, { mutantSkipHostAuthCheck: true })];
  m1.tp.onControl((_f, m) => k4Seen.push(m.type));
  await m0.coord.requestManualResync();
  await pump(h.net);
  assert.equal(k4Seen.includes('resync-pause'), false);
  sendPause(p2.tp, 11, 'spoof2', 2);
  await pump(h.net, 4);
  h.disposeAll();
  const ct = new ConfirmedTracker(1, 0, [0, 1], 2);
  ct.resetResyncBaseline(120, 3);
  assert.deepEqual([desyncs, m1.core.paused], [[120], true]);
  assert.deepEqual([ct.recordInput(1, 122, NEUTRAL_INPUT), ct.recordInput(1, 123, NEUTRAL_INPUT)], [false, true]);
});
