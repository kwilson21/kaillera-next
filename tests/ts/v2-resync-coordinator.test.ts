import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfirmedTracker } from '../../web/netcode/confirmed-tracker.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import type { FrontierWaitHandle } from '../../web/play/core-host.ts';
import type { HostResyncMode } from '../../web/play/host-settings.ts';
import { LiveNetplaySync } from '../../web/play/live-netplay-sync.ts';
import { ResyncCoordinator, type ResyncCoordinatorOptions } from '../../web/play/resync-coordinator.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';

const SNAP = new Uint8Array([0x53, 0x53, 0x4e, 0x4b, 1, 0, 0, 0, 120, 0, 0, 0, 0xab, 0xcd]);
const mkRoom = (attemptId: number, players: number, sealed?: number, hostOff = false): RoomView => ({
  roomId: 'room1',
  roomVersion: 1,
  engineVersion: 'v2',
  mode: 'rollback',
  listed: false,
  hasPassword: false,
  captureAllowed: true,
  roomOwnerId: 'p0',
  matchHostSlot: 0,
  delay: 3,
  gameId: 'smash64',
  romSha256: 'a'.repeat(64),
  sessionSaveHash: null,
  spectatorCount: 0,
  state: 'playing',
  attemptId,
  seats: [0, 1, 2, 3].map((slot) => ({
    slot,
    pid: slot < players ? `p${slot}` : null,
    name: slot < players ? `P${slot + 1}` : null,
    seatGeneration: 1,
    connected: slot < players && slot !== sealed && !(hostOff && slot === 0),
    disconnectedAtMs: null,
    sfuOnlyPreferred: false,
    romReady: slot < players,
    sealedAtFrame: slot === sealed ? 42 : null,
  })),
});

class FakeCore {
  installOk = true;
  onExport?: (() => Promise<Uint8Array | null>) | undefined;
  installs = 0;
  readonly log: string[] = [];
  get paused() {
    return this.log.lastIndexOf('pause') > this.log.lastIndexOf('resume');
  }
  pause = () => void this.log.push('pause');
  resume = () => void this.log.push('resume');
  exportResyncSnapshot = async () => {
    const b = this.onExport ? await this.onExport() : SNAP;
    return b ? { frame: 120, bytes: b } : null;
  };
  installResyncSnapshot = async (f: number) => {
    this.log.push(`install:${f}`);
    if (!this.installOk) return false;
    this.installs += 1;
    return true;
  };
}

const pump = async (net: LocalFakeNetwork, n = 16): Promise<void> => {
  while (n-- > 0) {
    net.stepNetwork();
    await new Promise((r) => setTimeout(r, 2));
  }
};
type Peer = ReturnType<LocalFakeNetwork['createPeer']>;
const sendPause = (tp: Peer, attemptId: number, resyncId: string, hostSlot: number): void =>
  tp.sendControl({ type: 'resync-pause', attemptId, resyncId, hostSlot, targetFrame: 10, reason: 'manual' });
const sendReq = (tp: Peer, attemptId: number, requesterSlot: number): void =>
  tp.sendControl({ type: 'manual-resync-request', attemptId, requesterSlot, reason: 'user-opt-in' });

function mkHarness(seed: number, view: RoomView, mode: HostResyncMode = 'manual') {
  const net = new LocalFakeNetwork(seed, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  const coords: ResyncCoordinator[] = [];
  const done: number[] = [];
  const state = { view, mode, done };
  return {
    net,
    state,
    setView: (v: RoomView) => {
      state.view = v;
      coords.forEach((c) => c.syncRoomView(v));
    },
    disposeAll: () => coords.splice(0).forEach((c) => c.dispose()),
    peer(slot: number, extra?: Partial<ResyncCoordinatorOptions>) {
      const [tp, core] = [net.createPeer(slot), new FakeCore()];
      const coord = new ResyncCoordinator({
        transport: tp,
        core,
        getView: () => state.view,
        getLocalSlot: () => slot,
        getResyncMode: () => state.mode,
        onResyncCompleted: (f) => done.push(f),
        ...extra,
      });
      coord.syncRoomView(state.view);
      coords.push(coord);
      return { coord, core, tp };
    },
  };
}

test('resync coordinator manual/auto/off, failures, mid-await changes, disconnect, security, timeout, K4, tracker & sync', async () => {
  let now = 10_000;
  const cbs: Array<() => void> = [];
  const startWait = (cb: () => void): FrontierWaitHandle => {
    cbs.push(cb);
    const rm = () => cbs.splice(cbs.indexOf(cb) >>> 0, 1);
    return { cancel: rm, done: rm };
  };
  const h = mkHarness(1, mkRoom(5, 3, 2));
  const [p0, p1, p2] = [h.peer(0, { nowMs: () => now, startWait }), h.peer(1, { startWait }), h.peer(2)];
  h.net.disconnectPeer(2);
  const seen1: string[] = [];
  p1.tp.onControl((_f, m) => seen1.push(m.type));
  const req = () => p0.coord.requestManualResync().finally(() => pump(h.net));
  sendReq(p1.tp, 5, 1);
  await pump(h.net);
  assert.equal(p0.core.paused || p1.core.paused, false);
  assert.deepEqual([h.state.done, p0.core.installs, p1.core.installs, p2.core.installs], [[120, 120], 1, 1, 0]);
  const rMsgs = seen1.filter((t) => t.startsWith('resync-'));
  assert.deepEqual(rMsgs, ['resync-pause', 'resync-offer', 'resync-resume']);
  assert.deepEqual(p1.core.log, ['pause', 'pause', 'install:120', 'resume']);
  h.state.done.length = 0;
  p0.core.onExport = async () => null;
  assert.equal(await req(), false);
  p0.core.onExport = undefined;
  p1.core.installOk = false;
  await req();
  assert.deepEqual([p0.core.paused || p1.core.paused, h.state.done], [false, []]);
  p1.core.installOk = true;
  p0.core.onExport = async () => {
    h.net.disconnectPeer(1);
    h.setView(mkRoom(5, 2, 1));
    return SNAP;
  };
  assert.deepEqual([await req(), h.state.done], [true, [120]]);
  h.net.reconnectPeer(1);
  h.setView(mkRoom(6, 2));
  p0.core.onExport = async () => {
    h.setView(mkRoom(7, 2));
    p0.core.pause();
    return SNAP;
  };
  assert.deepEqual([await p0.coord.requestManualResync(), p0.core.paused], [false, true]);
  p0.core.onExport = undefined;
  p0.core.resume();
  sendPause(p0.tp, 7, 'r-drop', 0);
  await pump(h.net, 4);
  assert.equal(p1.core.paused, true);
  h.setView(mkRoom(7, 2, undefined, true));
  assert.equal(p1.core.paused, false);
  h.setView(mkRoom(8, 2));
  h.state.mode = 'auto';
  const trig = (attemptId: number, ms: number) => {
    now = ms;
    const n = { attemptId, frame: 60, localRdramHash: 1, remoteRdramHash: 2, remoteSlot: 1 };
    return p0.coord.onDesyncNotice(n).finally(() => pump(h.net));
  };
  const auto: boolean[] = [];
  for (const ms of [10_000, 12_000, 16_000, 22_000, 30_000]) auto.push(await trig(8, ms));
  assert.deepEqual(auto, [true, false, true, true, false]);
  h.setView(mkRoom(9, 2));
  h.state.mode = 'off';
  assert.deepEqual([await trig(9, 31_000), await req()], [false, false]);
  sendReq(p1.tp, 9, 1);
  await pump(h.net);
  assert.equal(p1.core.installs, 4);
  sendPause(p2.tp, 9, 'spoof', 2);
  sendPause(p0.tp, 99, 'stale', 0);
  await pump(h.net, 4);
  assert.equal(p1.core.paused, false);
  h.setView(mkRoom(9, 3));
  h.state.mode = 'manual';
  await req();
  for (const cb of cbs.splice(0)) cb();
  await pump(h.net, 4);
  assert.equal(p0.core.paused || p1.core.paused, false);
  const desyncs: number[] = [];
  const sync = new LiveNetplaySync({ transport: p0.tp, onDesyncNotice: (n) => desyncs.push(n.frame) });
  sync.syncRoomView(mkRoom(9, 2));
  sync.handleWorkerConfirmedHash(9, 0, 120, 0x1111);
  sync.resetResyncBaseline(120);
  sync.handleWorkerConfirmedHash(9, 0, 120, 0x2222);
  p1.tp.sendControl({ type: 'confirmed-hash', attemptId: 9, slot: 1, frame: 120, rdramHash: 0x3333, cpuHash: 0 });
  await pump(h.net, 4);
  assert.deepEqual(desyncs, [120]);
  sync.dispose();
  h.disposeAll();
  h.setView(mkRoom(11, 3));
  h.net.reconnectPeer(2);
  const k4Seen: string[] = [];
  const m0 = h.peer(0, { mutantSkipResyncPause: true });
  const m1 = h.peer(1, { mutantSkipHostAuthCheck: true });
  m1.tp.onControl((_f, m) => k4Seen.push(m.type));
  await m0.coord.requestManualResync();
  await pump(h.net);
  assert.equal(k4Seen.includes('resync-pause'), false);
  sendPause(p2.tp, 11, 'spoof2', 2);
  await pump(h.net, 4);
  assert.equal(m1.core.paused, true);
  h.disposeAll();
  const ct = new ConfirmedTracker(1, 0, [0, 1], 2);
  ct.resetResyncBaseline(120, 3);
  assert.deepEqual([ct.recordInput(1, 122, NEUTRAL_INPUT), ct.recordInput(1, 123, NEUTRAL_INPUT)], [false, true]);
});
