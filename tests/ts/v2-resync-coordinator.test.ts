import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import type { FrontierWaitHandle } from '../../web/play/core-host.ts';
import type { HostResyncMode } from '../../web/play/host-settings.ts';
import {
  ResyncCoordinator,
  type ResyncCorePort,
  type ResyncCoordinatorOptions,
} from '../../web/play/resync-coordinator.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';

const SNAP = new Uint8Array([0x53, 0x53, 0x4e, 0x4b, 1, 0, 0, 0, 120, 0, 0, 0, 0xab, 0xcd]);
function mkRoom(attemptId: number, players: number, sealed?: number): RoomView {
  return {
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
      connected: slot < players && slot !== sealed,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: slot < players,
      sealedAtFrame: slot === sealed ? 42 : null,
    })),
  };
}

class FakeCore implements ResyncCorePort {
  paused = false;
  readonly log: string[] = [];
  readonly installed: number[] = [];
  pause = (): void => void ((this.paused = true), this.log.push('pause'));
  resume = (): void => void ((this.paused = false), this.log.push('resume'));
  exportResyncSnapshot = async (): Promise<{ frame: number; bytes: Uint8Array }> => ({ frame: 120, bytes: SNAP });
  installResyncSnapshot = async (frame: number): Promise<boolean> => {
    this.log.push(`install:${frame}`);
    this.installed.push(frame);
    return true;
  };
}

const pump = async (net: LocalFakeNetwork, rounds = 16): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    net.stepNetwork();
    await new Promise((r) => setTimeout(r, 2));
  }
};

function mkHarness(seed: number, view: RoomView, mode: HostResyncMode = 'manual') {
  const net = new LocalFakeNetwork(seed, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  const coords: ResyncCoordinator[] = [];
  const state = { view, mode };
  const getView = (): RoomView => state.view;
  const getResyncMode = (): HostResyncMode => state.mode;
  return {
    net,
    state,
    peer(slot: number, extra?: Partial<ResyncCoordinatorOptions>) {
      const [transport, core] = [net.createPeer(slot), new FakeCore()];
      const coord = new ResyncCoordinator({
        transport,
        core,
        getView,
        getLocalSlot: () => slot,
        getResyncMode,
        ...extra,
      });
      coord.syncRoomView(state.view);
      coords.push(coord);
      return { coord, core, tp: transport };
    },
    setView: (v: RoomView): void => void ((state.view = v), coords.forEach((c) => c.syncRoomView(v))),
    disposeAll: (): void => coords.forEach((c) => c.dispose()),
  };
}

test('3P manual resync skips sealed seat and enforces two-phase order', async () => {
  const h = mkHarness(1, mkRoom(5, 3, 2));
  const done: number[] = [];
  const seen1: string[] = [];
  const p0 = h.peer(0, { onResyncCompleted: (f) => done.push(f) });
  const p1 = h.peer(1, { onResyncCompleted: (f) => done.push(f) });
  const p2 = h.peer(2);
  p1.tp.onControl((_f, m) => seen1.push(m.type));
  p1.tp.sendControl({ type: 'manual-resync-request', attemptId: 5, requesterSlot: 1, reason: 'user-opt-in' });
  await pump(h.net);
  assert.equal(p0.core.paused || p1.core.paused, false);
  assert.deepEqual(done, [120, 120]);
  assert.deepEqual([p0.core.installed, p1.core.installed, p2.core.installed], [[120], [120], []]);
  assert.ok(
    seen1.indexOf('resync-pause') >= 0 &&
      seen1.indexOf('resync-offer') > seen1.indexOf('resync-pause') &&
      seen1.indexOf('resync-resume') > seen1.indexOf('resync-offer'),
  );
  assert.deepEqual(p1.core.log, ['pause', 'pause', 'install:120', 'resume']);
  h.disposeAll();
});

test('auto cooldown/max-3 cap and off rejection', async () => {
  let now = 10_000;
  const h = mkHarness(2, mkRoom(1, 2), 'auto');
  const [p0, p1] = [h.peer(0, { nowMs: () => now }), h.peer(1)];
  const trig = async (attemptId: number, ms: number): Promise<boolean> => {
    now = ms;
    const ok = await p0.coord.onDesyncNotice({
      attemptId,
      frame: 60,
      localRdramHash: 1,
      remoteRdramHash: 2,
      remoteSlot: 1,
    });
    await pump(h.net);
    return ok;
  };
  const res = [
    await trig(1, 10_000),
    await trig(1, 12_000),
    await trig(1, 16_000),
    await trig(1, 22_000),
    await trig(1, 30_000),
  ];
  assert.deepEqual(res, [true, false, true, true, false]);
  assert.equal(p1.core.installed.length, 3);

  h.setView(mkRoom(2, 2));
  h.state.mode = 'off';
  assert.equal(await trig(2, 31_000), false);
  assert.equal(await p0.coord.requestManualResync(), false);
  p1.tp.sendControl({ type: 'manual-resync-request', attemptId: 2, requesterSlot: 1, reason: 'user-opt-in' });
  await pump(h.net);
  assert.equal(p1.core.installed.length, 3);
  h.disposeAll();
});

test('security, timeout recovery, and K4 mutants', async () => {
  const cbs: Array<() => void> = [];
  const startWait = (cb: () => void): FrontierWaitHandle => {
    cbs.push(cb);
    const rm = (): void => {
      const i = cbs.indexOf(cb);
      if (i >= 0) cbs.splice(i, 1);
    };
    return { cancel: rm, done: rm };
  };
  const h = mkHarness(3, mkRoom(7, 3));
  const p0 = h.peer(0, { startWait });
  const p1 = h.peer(1, { startWait });
  const p2 = h.net.createPeer(2);
  const sendPause = (tp: typeof p2, aid: number, resyncId: string, hostSlot: number): void =>
    tp.sendControl({ type: 'resync-pause', attemptId: aid, resyncId, hostSlot, targetFrame: 10, reason: 'manual' });

  sendPause(p2, 7, 'spoof', 2);
  sendPause(p0.tp, 99, 'stale', 0);
  await pump(h.net, 4);
  assert.equal(p1.core.paused, false);

  h.net.disconnectPeer(2);
  await p0.coord.requestManualResync();
  await pump(h.net, 4);
  for (const cb of cbs.splice(0)) cb();
  await pump(h.net, 4);
  assert.equal(p0.core.paused || p1.core.paused, false);

  const k4 = mkHarness(4, mkRoom(7, 3));
  const k4Seen: string[] = [];
  const m0 = k4.peer(0, { mutantSkipResyncPause: true });
  const m1 = k4.peer(1, { mutantSkipHostAuthCheck: true });
  const m2 = k4.net.createPeer(2);
  m1.tp.onControl((_f, m) => k4Seen.push(m.type));
  await m0.coord.requestManualResync();
  await pump(k4.net);
  assert.equal(k4Seen.includes('resync-pause'), false);
  sendPause(m2, 7, 'spoof2', 2);
  await pump(k4.net, 4);
  assert.equal(m1.core.paused, true);
  h.disposeAll();
  k4.disposeAll();
});
