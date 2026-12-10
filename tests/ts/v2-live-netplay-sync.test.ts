import assert from 'node:assert/strict';
import test from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import type { DesyncNotice } from '../../web/netcode/rollback-types.ts';
import type { TransportAdapter } from '../../web/netcode/transport-iface.ts';
import { ConfirmedHashComparator, LiveNetplaySync } from '../../web/play/live-netplay-sync.ts';
import { PlaySessionController } from '../../web/play/session-controller.ts';
import { RoomWsClient, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';
import { EngineDriver, type CoreBridge, type DriverHost } from '../../web/workers/engine-driver.ts';

function makeRoomView(attemptId: number, p1: 'connected' | 'disconnected' | 'vacant' = 'connected'): RoomView {
  const seats = [0, 1, 2, 3].map((slot) => ({
    slot,
    pid: slot === 0 || (slot === 1 && p1 !== 'vacant') ? `p${slot}` : null,
    name: null,
    seatGeneration: 1,
    connected: slot === 0 || (slot === 1 && p1 === 'connected'),
    disconnectedAtMs: null,
    sfuOnlyPreferred: false,
    romReady: true,
    sealedAtFrame: null,
  }));
  return {
    roomId: 'ROOM1',
    roomVersion: attemptId + 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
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
    state: 'playing',
  };
}

function makeHarness(localSlot: number) {
  const sentControls: ControlMessage[] = [];
  const handlers = new Set<(fromSlot: number, msg: ControlMessage) => void>();
  const noop = () => {};
  const transport: TransportAdapter = {
    localSlot,
    getActivePath: () => 'sfu',
    getRttMs: () => 20,
    sendInputs: noop,
    sendControl: (msg) => sentControls.push(msg),
    onInputs: () => noop,
    onControl: (h) => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    switchPath: noop,
    close: noop,
  };
  const wsClient = new RoomWsClient({
    url: 'wss://example.test/api/v2/rooms/ROOM1/ws',
    pid: 'p0',
    name: 'P0',
    role: 'player',
    sfuOnlyPreferred: false,
    capabilities: ['rollback-v2'],
    createWebSocket: (): MinimalWebSocket => ({
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: noop,
      close: noop,
    }),
    scheduleReconnect: noop,
    onRoomView: noop,
  });
  return {
    transport,
    wsClient,
    sentControls,
    deliver: (fromSlot: number, msg: ControlMessage) => {
      for (const h of handlers) h(fromSlot, msg);
    },
  };
}

test('ConfirmedHashComparator: detects mismatches in both orders, dedupes per frame, and guards stale/zero/negative', () => {
  const cmp = new ConfirmedHashComparator(1);
  assert.equal(cmp.recordLocal(1, 30, 0x11223344), null);
  assert.equal(cmp.recordRemote(1, 1, 30, 0x11223344), null);
  assert.equal(cmp.recordLocal(1, 60, 0xaabbccdd), null);
  assert.deepEqual(cmp.recordRemote(1, 1, 60, 0x99887766), {
    attemptId: 1,
    frame: 60,
    localRdramHash: 0xaabbccdd,
    remoteRdramHash: 0x99887766,
    remoteSlot: 1,
  });
  assert.equal(cmp.recordRemote(1, 1, 60, 0x55555555), null, 'duplicate mismatch on frame 60 is suppressed');

  assert.equal(cmp.recordRemote(1, 1, 90, 0x12345678), null);
  assert.deepEqual(cmp.recordLocal(1, 90, 0x87654321), {
    attemptId: 1,
    frame: 90,
    localRdramHash: 0x87654321,
    remoteRdramHash: 0x12345678,
    remoteSlot: 1,
  });
  assert.equal(cmp.recordLocal(1, -1, 0x1234), null, 'negative frame rejected');
  assert.equal(cmp.recordLocal(1, 120, 0), null, 'zero hash rejected');
  cmp.reset(2);
  assert.equal(cmp.recordLocal(1, 60, 0xdeadbeef), null, 'stale attempt rejected after reset');
  assert.equal(cmp.recordRemote(2, 1, 60, 0xcafebabe), null);
  assert.equal(cmp.recordLocal(2, 60, 0xcafebabe), null);
  assert.equal(cmp.recordRemote(3, 1, 60, 0x11111111), null, 'newer attempt advances comparator');
  assert.equal(cmp.recordLocal(2, 60, 0x22222222), null, 'previous attempt becomes stale');
});

test('LiveNetplaySync: binds to PlaySessionController without auto-resync, rejects forged attempts/slots, and dedupes sends', () => {
  const { transport, wsClient, sentControls, deliver } = makeHarness(0);
  const banners: DesyncNotice[] = [];
  const controller = new PlaySessionController({
    localPid: 'p0',
    wsClient,
    transport,
    inputSab: createInputSab(),
    audioSab: createAudioRingSab(),
    callbacks: { onDesyncBanner: (n) => banners.push(n) },
  });
  const sync = new LiveNetplaySync({
    transport,
    getLocalSlot: () => controller.getLocalSlot(),
    onDesyncNotice: (n) => controller.handleDesyncNotice(n),
  });

  const view1 = makeRoomView(1);
  controller.handleRoomView(view1);
  sync.syncRoomView(view1);

  // Forged future attemptId, wrong sender slot, and local echo must all be ignored BEFORE touching comparator.
  deliver(1, { type: 'confirmed-hash', attemptId: 99, slot: 1, frame: 30, rdramHash: 0xbad00001, cpuHash: 0 });
  deliver(2, { type: 'confirmed-hash', attemptId: 1, slot: 1, frame: 30, rdramHash: 0xbad00002, cpuHash: 0 });
  deliver(0, { type: 'confirmed-hash', attemptId: 1, slot: 0, frame: 30, rdramHash: 0xbad00003, cpuHash: 0 });

  sync.handleWorkerConfirmedHash(1, 0, 30, 0x11112222);
  sync.handleWorkerConfirmedHash(1, 0, 30, 0x11112222); // duplicate (attemptId, frame)
  sync.handleWorkerConfirmedHash(1, 0, 60, 0); // zero hash ignored
  sync.handleWorkerConfirmedHash(2, 0, 60, 0x33334444); // non-active attempt ignored
  assert.deepEqual(sentControls, [
    { type: 'confirmed-hash', attemptId: 1, slot: 0, frame: 30, rdramHash: 0x11112222, cpuHash: 0 },
  ]);
  assert.equal(controller.getActiveDesyncNotice(), null, 'forged messages must not poison frame 30');

  deliver(1, { type: 'confirmed-hash', attemptId: 1, slot: 1, frame: 30, rdramHash: 0x99998888, cpuHash: 0 });
  assert.equal(banners.length, 1);
  assert.deepEqual(controller.getActiveDesyncNotice(), {
    attemptId: 1,
    frame: 30,
    localRdramHash: 0x11112222,
    remoteRdramHash: 0x99998888,
    remoteSlot: 1,
  });
  assert.equal(controller.getManualResyncRequestsSent(), 0);
  assert.equal(
    sentControls.some((m) => m.type === 'manual-resync-request'),
    false,
  );

  for (const [attemptId, mode] of [
    [2, 'vacant'],
    [3, 'disconnected'],
  ] as const) {
    const v = makeRoomView(attemptId, mode);
    controller.handleRoomView(v);
    sync.syncRoomView(v);
    sync.handleWorkerConfirmedHash(attemptId, 0, 30, 0x55556666);
  }
  assert.equal(sentControls.length, 1, 'solo or disconnected remote suppresses send');

  const view4 = makeRoomView(4);
  controller.handleRoomView(view4);
  sync.syncRoomView(view4);
  sync.handleWorkerConfirmedHash(4, 0, 30, 0x55556666);
  assert.equal(sentControls.length, 2, 'new attempt resets sentAttemptId/sentFrame');

  sync.dispose();
  sync.handleWorkerConfirmedHash(4, 0, 60, 0x77778888);
  assert.equal(sentControls.length, 2, 'disposed sync stops sending');
});

test('EngineDriver: emits identical 30f confirmed-hash checkpoints across 2P peers under asymmetric remote arrival', () => {
  const makeSim = (localSlot: number) => {
    let nowMs = 0;
    let simFrame = 0;
    const inputsBySlotFrame = new Map<string, N64Input>();
    const checkpoints: Array<{ attemptId: number; frame: number; hash: number }> = [];
    const outPackets: Array<{ frame: number; input: N64Input }> = [];
    const bridge: CoreBridge = {
      step: (input) => {
        inputsBySlotFrame.set(`${localSlot}:${simFrame + 2}`, input);
        simFrame += 1;
        return 0;
      },
      feed: (slot, frame, input) => {
        inputsBySlotFrame.set(`${slot}:${frame}`, input);
        return 0;
      },
      rollbacks: () => 0,
      sampleConfirmedHash(frame) {
        if (simFrame - frame > 24) return 0; // fails if emitted after 24-frame ring eviction
        let acc = 0x811c9dc5;
        for (let f = 0; f <= frame; f += 1) {
          const i0 = inputsBySlotFrame.get(`0:${f}`) ?? NEUTRAL_INPUT;
          const i1 = inputsBySlotFrame.get(`1:${f}`) ?? NEUTRAL_INPUT;
          acc = Math.imul(acc ^ (i0.buttons + i0.lx + (i1.buttons << 16) + f), 0x01000193) >>> 0 || 1;
        }
        return acc >>> 0;
      },
    };
    const host: DriverHost = {
      nowMs: () => nowMs,
      readLocalInput: () => ({
        buttons: localSlot === 0 ? 0x4000 : 0x8000,
        lx: localSlot === 0 ? 12 : -8,
        ly: 0,
        cx: 0,
        cy: 0,
      }),
      sendLocalInput(p) {
        for (let i = 0; i < p.frames.length; i += 1) {
          const f = p.startFrame - i;
          const inp = p.frames[i];
          if (f >= 0 && inp) outPackets.push({ frame: f, input: inp });
        }
      },
      onStepped() {},
      emitStats() {},
      emitStalled() {},
      emitStallCleared() {},
      emitConfirmedHash: (attemptId, frame, hash) => checkpoints.push({ attemptId, frame, hash }),
      fail: (code, msg) => {
        throw new Error(`${code}: ${msg}`);
      },
    };
    const driver = new EngineDriver(bridge, host, {
      attemptId: 7,
      localSlot,
      activeSlotMask: 0b11,
      delayFrames: 2,
      mode: 'rollback',
    });
    return { driver, checkpoints, outPackets, advanceMs: (ms: number) => ((nowMs += ms), driver.tick()) };
  };

  const p0 = makeSim(0);
  const p1 = makeSim(1);
  for (let i = 0; i < 70; i += 1) {
    p0.advanceMs(17);
    p1.advanceMs(17);
    for (const pkt of p0.outPackets.splice(0)) p1.driver.feedRemote(0, pkt.frame, pkt.input);
    if (i >= 6) for (const pkt of p1.outPackets.splice(0)) p0.driver.feedRemote(1, pkt.frame, pkt.input);
  }
  for (const pkt of p1.outPackets.splice(0)) p0.driver.feedRemote(1, pkt.frame, pkt.input);
  p0.advanceMs(17);

  assert.deepEqual(p0.checkpoints, p1.checkpoints);
  assert.deepEqual(
    p0.checkpoints.map((c) => `${c.attemptId}:${c.frame}`),
    ['7:30', '7:60'],
  );
  assert.ok(p0.checkpoints.every((c) => c.hash !== 0));
});
