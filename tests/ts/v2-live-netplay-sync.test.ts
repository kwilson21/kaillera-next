import assert from 'node:assert/strict';
import test from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import type { DesyncNotice } from '../../web/netcode/rollback-types.ts';
import type { TransportAdapter } from '../../web/netcode/transport-iface.ts';
import {
  ConfirmedHashComparator,
  DEFAULT_DESYNC_CONFIRM_STREAK,
  DESYNC_HYSTERESIS_FRAMES,
  LiveNetplaySync,
} from '../../web/play/live-netplay-sync.ts';
import { resolveSealFrontier } from '../../web/play/seal-sync.ts';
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

test('ConfirmedHashComparator: requires K=3 consecutive mismatches, applies 600f hysteresis, resets on match/resync, and guards stale/zero/negative', () => {
  assert.equal(DEFAULT_DESYNC_CONFIRM_STREAK, 3);
  assert.equal(DESYNC_HYSTERESIS_FRAMES, 600);
  const cmp = new ConfirmedHashComparator(1);

  // Matching frame keeps streak 0
  assert.equal(cmp.recordLocal(1, 30, 0x11223344), null);
  assert.equal(cmp.recordRemote(1, 1, 30, 0x11223344), null);

  // 1st and 2nd mismatches do NOT trigger a false-positive notice
  assert.equal(cmp.recordLocal(1, 60, 0xaabbccdd), null);
  assert.equal(cmp.recordRemote(1, 1, 60, 0x99887766), null, '1st mismatch does not confirm');
  assert.equal(cmp.recordRemote(1, 1, 60, 0x55555555), null, 'duplicate mismatch on frame 60 does not advance streak');
  assert.equal(cmp.recordRemote(1, 1, 90, 0x12345678), null);
  assert.equal(cmp.recordLocal(1, 90, 0x87654321), null, '2nd mismatch does not confirm');

  // Matching frame resets streak back to 0
  assert.equal(cmp.recordLocal(1, 120, 0xabcdef01), null);
  assert.equal(cmp.recordRemote(1, 1, 120, 0xabcdef01), null);

  // Now 3 consecutive mismatches (150, 180, 210) confirm desync on the 3rd (in both local-first and remote-first order)
  assert.equal(cmp.recordLocal(1, 150, 0x01010101), null);
  assert.equal(cmp.recordRemote(1, 1, 150, 0x02020202), null);
  assert.equal(cmp.recordRemote(1, 1, 180, 0x03030303), null);
  assert.equal(cmp.recordLocal(1, 180, 0x04040404), null);
  assert.equal(cmp.recordLocal(1, 210, 0xaabbccdd), null);
  assert.deepEqual(cmp.recordRemote(1, 1, 210, 0x99887766), {
    attemptId: 1,
    frame: 210,
    localRdramHash: 0xaabbccdd,
    remoteRdramHash: 0x99887766,
    remoteSlot: 1,
  });

  // Episode hysteresis suppresses repeated notices within 600 frames, then allows re-alert at +600f
  assert.equal(cmp.recordLocal(1, 240, 0x11111111), null);
  assert.equal(cmp.recordRemote(1, 1, 240, 0x22222222), null, 'suppressed within 600f hysteresis');
  assert.equal(cmp.recordRemote(1, 1, 810, 0x33333333), null);
  assert.deepEqual(cmp.recordLocal(1, 810, 0x44444444), {
    attemptId: 1,
    frame: 810,
    localRdramHash: 0x44444444,
    remoteRdramHash: 0x33333333,
    remoteSlot: 1,
  });

  // clearFromFrame resets confirmation state and prevents stale pre-resync frames from re-firing
  cmp.clearFromFrame(810);
  assert.equal(cmp.recordLocal(1, 810, 0x55555555), null);
  assert.equal(cmp.recordRemote(1, 1, 810, 0x66666666), null, '1st mismatch after resync needs fresh K=3');

  assert.equal(cmp.recordLocal(1, -1, 0x1234), null, 'negative frame rejected');
  assert.equal(cmp.recordLocal(1, 840, 0), null, 'zero hash rejected');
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
  assert.equal(banners.length, 0, 'single mismatch does not confirm desync');
  sync.handleWorkerConfirmedHash(1, 0, 60, 0x11112223);
  deliver(1, { type: 'confirmed-hash', attemptId: 1, slot: 1, frame: 60, rdramHash: 0x99998887, cpuHash: 0 });
  assert.equal(banners.length, 0, 'two consecutive mismatches do not confirm desync');
  sync.handleWorkerConfirmedHash(1, 0, 90, 0x11112224);
  deliver(1, { type: 'confirmed-hash', attemptId: 1, slot: 1, frame: 90, rdramHash: 0x99998886, cpuHash: 0 });
  assert.equal(banners.length, 1);
  assert.deepEqual(controller.getActiveDesyncNotice(), {
    attemptId: 1,
    frame: 90,
    localRdramHash: 0x11112224,
    remoteRdramHash: 0x99998886,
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
  assert.equal(sentControls.length, 3, 'solo or disconnected remote suppresses send');

  const view4 = makeRoomView(4);
  controller.handleRoomView(view4);
  sync.syncRoomView(view4);
  sync.handleWorkerConfirmedHash(4, 0, 30, 0x55556666);
  assert.equal(sentControls.length, 4, 'new attempt resets sentAttemptId/sentFrame');

  sync.dispose();
  sync.handleWorkerConfirmedHash(4, 0, 60, 0x77778888);
  assert.equal(sentControls.length, 4, 'disposed sync stops sending');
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

test('#620 + #619: 3P/4P multi-slot pending hashes, seal-tail auth + WS/DC race, chunking, frontier', async () => {
  const cmp = new ConfirmedHashComparator(1);
  // Independent per-slot K=3 streaks: slot 2 mismatches on frames 30, 60, 90 while slots 1 & 3 match
  for (const [f, h] of [
    [30, 0xaaaa0001],
    [60, 0xaaaa0002],
  ] as const) {
    assert.equal(cmp.recordRemote(1, 1, f, h), null);
    assert.equal(cmp.recordRemote(1, 2, f, h ^ 0xff), null);
    assert.equal(cmp.recordRemote(1, 3, f, h), null);
    assert.equal(cmp.recordLocal(1, f, h), null);
  }
  assert.equal(cmp.recordRemote(1, 1, 90, 0xaaaa0003), null);
  assert.equal(cmp.recordRemote(1, 2, 90, 0xbad00002), null);
  assert.equal(cmp.recordRemote(1, 3, 90, 0xbad00003), null);
  assert.deepEqual(cmp.recordLocal(1, 90, 0xaaaa0003), {
    attemptId: 1,
    frame: 90,
    localRdramHash: 0xaaaa0003,
    remoteRdramHash: 0xbad00002,
    remoteSlot: 2,
  });
  assert.equal(cmp.recordRemote(1, 2, 90, 0xdeadbeef), null);
  // Slot 3 already got streak=1 on frame 90 (proving recordLocal updated all slots!); 2 more mismatches confirm slot 3
  assert.equal(cmp.recordLocal(1, 120, 0x11112222), null);
  assert.equal(cmp.recordRemote(1, 1, 120, 0x11112222), null);
  assert.equal(cmp.recordRemote(1, 3, 120, 0x33334444), null);
  assert.equal(cmp.recordLocal(1, 150, 0x11112223), null);
  assert.equal(cmp.recordRemote(1, 3, 150, 0x33334445)?.remoteSlot, 3);
  // Slot wrap check: older frame 31 must not overwrite newer pending remote slot 95 at same ring index
  const cmpSingle = new ConfirmedHashComparator(1, { confirmStreak: 1 });
  assert.equal(cmpSingle.recordRemote(1, 1, 95, 0x12340001), null);
  assert.equal(cmpSingle.recordRemote(1, 2, 95, 0xbad95002), null);
  assert.equal(cmpSingle.recordRemote(1, 1, 31, 0xdead0031), null);
  assert.equal(cmpSingle.recordLocal(1, 95, 0x12340001)?.remoteSlot, 2);

  const { transport, sentControls, deliver } = makeHarness(0);
  const received: Array<{ attemptId: number; slot: number; frame: number; input: N64Input }> = [];
  const sync = new LiveNetplaySync({
    transport,
    getLocalSlot: () => 0,
    onDesyncNotice: () => {},
    onSealTailInput: (attemptId, slot, frame, input) => received.push({ attemptId, slot, frame, input }),
  });
  const make3p = (attemptId: number, sealed2: number | null, p1Conn = true): RoomView => {
    const v = makeRoomView(attemptId);
    v.seats[1] = { ...v.seats[1]!, connected: p1Conn };
    v.seats[2] = { ...v.seats[2]!, pid: 'p2', sealedAtFrame: sealed2 };
    return v;
  };
  const tail = (attemptId: number, sealFrame: number, frames: number[]): ControlMessage => ({
    type: 'seal-tail',
    attemptId,
    departedSlot: 2,
    sealFrame,
    inputs: frames.map((f) => [f, [0x8000, 10, -20, 0, 0]]),
  });

  sync.syncRoomView(make3p(1, null));
  deliver(1, tail(1, 50, [48]));
  assert.equal(received.length, 0);
  sync.syncRoomView(make3p(1, 50));
  assert.deepEqual(received, [
    { attemptId: 1, slot: 2, frame: 48, input: { buttons: 0x8000, lx: 10, ly: -20, cx: 0, cy: 0 } },
  ]);

  deliver(1, tail(1, 51, [49]));
  deliver(2, tail(1, 50, [49]));
  deliver(3, tail(1, 50, [49]));
  deliver(0, tail(1, 50, [49]));
  deliver(1, tail(1, 50, [49, 50]));
  sync.syncRoomView(make3p(1, 50, false));
  deliver(1, tail(1, 50, [49]));
  assert.equal(received.length, 1);

  sync.syncRoomView(make3p(2, null));
  for (let a = 3; a <= 10; a += 1) deliver(3, tail(a, 10, [9]));
  deliver(1, tail(2, 80, [79]));
  sync.syncRoomView(make3p(2, 80));
  assert.equal(received.length, 2);
  sync.syncRoomView(make3p(3, null));
  deliver(1, tail(3, 80, [79]));
  sync.syncRoomView(make3p(3, 81));
  assert.equal(received.length, 2);

  sync.sendSealTail(
    3,
    2,
    600,
    Array.from({ length: 600 }, (_, f): readonly [number, N64Input] => [f, NEUTRAL_INPUT]),
  );
  assert.deepEqual(
    sentControls.map((m) => (m.type === 'seal-tail' ? m.inputs.length : 0)),
    [512, 88],
  );
  sync.dispose();

  const reports: number[] = [];
  const run = (live: number | null) =>
    resolveSealFrontier({
      req: { attemptId: 3, departedSlot: 1, deadlineMs: 5000 },
      queryLiveFrontier: async () => live,
      getFallbackFrontier: () => 99,
      getSnapshotFrame: () => 5,
      reportSeal: (_a, _s, f) => reports.push(f),
    });
  assert.equal(await run(142), 142);
  assert.equal(await run(null), 99);
  assert.deepEqual(reports, [142, 99]);
});

test('LiveNetplaySync authorizes gap-ask messages and forwards sendGapAsk', () => {
  const sent: ControlMessage[] = [];
  const sentTargets: Array<number | undefined> = [];
  const gapAsks: Array<{
    attemptId: number;
    fromSlot: number;
    targetSlot: number;
    fromFrame: number;
    toFrame: number;
  }> = [];
  const controlListeners: Array<(fromSlot: number, message: ControlMessage) => void> = [];
  const transport = {
    localSlot: 0,
    getActivePath: () => 'sfu' as const,
    getRttMs: () => 40,
    sendInputs: () => {},
    sendControl: (m: ControlMessage, targetSlot?: number) => {
      sent.push(m);
      sentTargets.push(targetSlot);
    },
    onInputs: () => () => {},
    onControl: (cb: (fromSlot: number, message: ControlMessage) => void) => {
      controlListeners.push(cb);
      return () => {};
    },
    switchPath: () => {},
    close: () => {},
  };
  let now = 1000;
  const sync = new LiveNetplaySync({
    transport,
    getLocalSlot: () => 0,
    nowMs: () => now,
    onDesyncNotice: () => {},
    onGapAsk: (attemptId, fromSlot, targetSlot, fromFrame, toFrame) => {
      gapAsks.push({ attemptId, fromSlot, targetSlot, fromFrame, toFrame });
    },
  });
  const view = makeRoomView(5);
  sync.syncRoomView(view);

  // Authorized connected peer targeting our slot delivers.
  controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 5, targetSlot: 0, fromFrame: 10, toFrame: 15 });
  // Rapid duplicate within cooldown window is rate-limited.
  now += 10;
  controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 5, targetSlot: 0, fromFrame: 10, toFrame: 15 });
  // Wrong target slot, forged fromSlot (local/self), wrong attempt, or inverted range ignored.
  now += 100;
  controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 5, targetSlot: 2, fromFrame: 10, toFrame: 15 });
  controlListeners[0]?.(0, { type: 'gap-ask', attemptId: 5, targetSlot: 0, fromFrame: 10, toFrame: 15 });
  controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 99, targetSlot: 0, fromFrame: 10, toFrame: 15 });
  controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 5, targetSlot: 0, fromFrame: 18, toFrame: 15 });

  // Disconnected peer seat gap-ask is rejected; once cooldown passes & peer connected, valid ask succeeds again.
  const disconnView: RoomView = {
    ...view,
    seats: view.seats.map((s) => (s.slot === 1 ? { ...s, connected: false } : s)),
  };
  sync.syncRoomView(disconnView);
  controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 5, targetSlot: 0, fromFrame: 10, toFrame: 15 });

  sync.syncRoomView(view);
  controlListeners[0]?.(1, { type: 'gap-ask', attemptId: 5, targetSlot: 0, fromFrame: 16, toFrame: 18 });

  assert.deepEqual(gapAsks, [
    { attemptId: 5, fromSlot: 1, targetSlot: 0, fromFrame: 10, toFrame: 15 },
    { attemptId: 5, fromSlot: 1, targetSlot: 0, fromFrame: 16, toFrame: 18 },
  ]);

  sync.sendGapAsk(5, 1, 20, 27);
  assert.deepEqual(sent, [{ type: 'gap-ask', attemptId: 5, targetSlot: 1, fromFrame: 20, toFrame: 27 }]);
  assert.deepEqual(sentTargets, [1]);
  sync.dispose();
});
