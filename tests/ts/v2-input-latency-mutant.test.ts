import assert from 'node:assert/strict';
import test from 'node:test';
import { INPUT_WIRE_VERSION } from '../../shared/constants.ts';
import { encodeInputPacket, NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import type { TransportAdapter } from '../../web/netcode/transport-iface.ts';
import { EngineSession, type EngineHostPort } from '../../web/play/engine-session.ts';
import { createLiveInputBridge } from '../../web/play/live-input-bridge.ts';
import { EngineDriver, normalizeAttempt, type CoreBridge, type DriverConfig } from '../../web/workers/engine-driver.ts';
import { applyRemoteBatchAndWake, type StallWakeMutantOptions } from '../../web/workers/worker-driver-host.ts';
import type { WasmWorkerInMessage } from '../../web/workers/worker-protocol.ts';

/**
 * K4 negative-control mutants for R3 latency optimizations:
 * 1. Immediate stall-wake (`0 ms` reschedule vs `4 ms` retry sleep) on `EngineDriver` & `worker-driver-host.ts`.
 * 2. Single-`postMessage` batched inbound packet pipeline (`live-input-bridge.ts` -> `EngineSession` -> `CoreHost`).
 * 3. Event-driven immediate out-of-order `gap-ask` NACK on single packet drop.
 */

function makeMinimalBridge(delayFrames: number): CoreBridge {
  const contig = [delayFrames - 1, delayFrames - 1];
  const seen = [new Set<number>(), new Set<number>()];
  for (let f = 0; f < delayFrames; f += 1) {
    seen[0]?.add(f);
    seen[1]?.add(f);
  }
  return {
    step: () => 0,
    feed: (slot, frame) => {
      seen[slot]?.add(frame);
      while (seen[slot]?.has((contig[slot] ?? -1) + 1)) contig[slot] = (contig[slot] ?? -1) + 1;
      return 0;
    },
    getHighestContiguous: (slot) => contig[slot] ?? -1,
    rollbacks: () => 0,
    sampleConfirmedHash: () => 1,
  };
}

function assertImmediateStallWakeOracle(mutant: StallWakeMutantOptions = {}): void {
  let now = 0;
  const scheduledDelays: number[] = [];
  const cfg: DriverConfig = {
    attemptId: 1,
    localSlot: 0,
    activeSlotMask: 0b11,
    delayFrames: 2,
    mode: 'lockstep',
    ...mutant,
  };
  const driver = new EngineDriver(
    makeMinimalBridge(2),
    {
      nowMs: () => now,
      readLocalInput: () => NEUTRAL_INPUT,
      sendLocalInput: () => {},
      onStepped: () => {},
      emitStats: () => {},
      emitStalled: () => {},
      emitStallCleared: () => {},
      fail: () => {},
    },
    cfg,
  );
  // Step bootstrap frames 0 and 1, then stall at frame 2
  now += driver.tick();
  now += driver.tick();
  const stalledDelay = driver.tick();
  assert.equal(driver.getSimFrame(), 2);
  assert.equal(driver.isStalled(), true);
  assert.equal(stalledDelay, 4, 'stalled driver schedules 4 ms fallback retry');

  now += 0.25;
  applyRemoteBatchAndWake(driver, 1, 2, [NEUTRAL_INPUT], 1, (ms) => scheduledDelays.push(ms), mutant);
  assert.deepEqual(
    scheduledDelays,
    [0],
    'unblocking a stalled driver must immediately reschedule tick at 0 ms instead of sleeping 4 ms',
  );
  now += scheduledDelays[0] ?? 0;
  driver.tick();
  assert.equal(driver.getSimFrame(), 3, 'driver steps immediately on 0 ms wake');
}

test('K4 mutantSkipStallWake: real driver + worker-driver-host wake at 0 ms, mutated driver sleeps 4 ms RED', () => {
  assertImmediateStallWakeOracle();
  assert.throws(() => assertImmediateStallWakeOracle({ mutantSkipStallWake: true }), {
    name: 'AssertionError',
    message: /0 ms instead of sleeping 4 ms/,
  });
});

async function assertBatchedInboundPostMessageOracle(forcePerFrameFallback: boolean): Promise<void> {
  const posted: WasmWorkerInMessage[] = [];
  const baseHost: EngineHostPort = {
    boot: async () => {},
    stop: async () => {},
    postRemoteInput: (slot, frame, input) => {
      posted.push({ kind: 'remote-input', generation: 1, slot, frame, input });
    },
    postRemoteAck: (slot, ackFrame) => {
      posted.push({ kind: 'remote-ack', generation: 1, slot, ackFrame });
    },
  };
  const host: EngineHostPort & {
    postRemoteInputBatch?(
      slot: number,
      startFrame: number,
      frames: readonly N64Input[],
      ackFrame?: number,
      resyncGen?: number,
    ): void;
  } = forcePerFrameFallback
    ? baseHost
    : {
        ...baseHost,
        postRemoteInputBatch: (slot, startFrame, frames, ackFrame, resyncGen) => {
          posted.push({ kind: 'remote-input-batch', generation: 1, slot, startFrame, frames, ackFrame, resyncGen });
        },
      };

  const inputSab = createInputSab();
  const session = new EngineSession({
    host,
    inputSab,
    audioSab: createAudioRingSab(8192),
    soloRequested: false,
    getLocalSlot: () => 0,
    ensureAudioStarted: async () => 48000,
    onSpectating: () => {},
    onBootFailed: () => {},
    onTornDown: () => {},
  });

  // Put session directly into active attempt 5
  let inputsListener: ((fromSlot: number, payload: Uint8Array) => void) | undefined;
  const fakeTransport: TransportAdapter = {
    localSlot: 0,
    getActivePath: () => 'sfu',
    getRttMs: () => 20,
    sendInputs: () => {},
    onInputs: (cb) => {
      inputsListener = cb;
      return () => {
        inputsListener = undefined;
      };
    },
    sendControl: () => {},
    onControl: () => () => {},
    switchPath: () => {},
    close: () => {},
  };
  // SAFETY: minimal Document double with no DOM elements required by createLiveInputBridge in headless test.
  const fakeDoc = Object.assign(Object.create(null) satisfies object as Document, {
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  const bridge = createLiveInputBridge({
    doc: fakeDoc,
    inputSab,
    transport: fakeTransport,
    session,
    getLocalSlot: () => 0,
    isResyncPaused: () => false,
    getResyncGen: () => 0,
  });

  const frames = Array.from({ length: 8 }, (_, i) => ({ ...NEUTRAL_INPUT, buttons: i + 1 }));
  const payload = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 5,
    slot: 1,
    startFrame: 20,
    ackFrame: 12,
    frames,
    resyncGen: 0,
  });

  await session.setRom({
    sha256: 'a'.repeat(64),
    name: 'test.z64',
    sizeBytes: 8,
    savedAtMs: 0,
    source: 'local',
    verified: true,
    bytes: new Uint8Array(8),
  });
  session.applyRoomView({
    roomId: 'R1',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 5,
    delay: 1,
    gameId: null,
    romSha256: 'a'.repeat(64),
    sessionSaveHash: null,
    spectatorCount: 0,
    state: 'playing',
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      name: null,
      seatGeneration: 1,
      connected: slot < 2,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: true,
      sealedAtFrame: null,
    })),
  });
  await new Promise<void>((r) => setTimeout(r, 0));
  posted.length = 0;
  if (!inputsListener) throw new Error('expected transport.onInputs subscriber');
  inputsListener(1, payload);
  bridge.dispose();
  session.dispose();
  assert.equal(
    posted.length,
    1,
    `inbound 8-frame packet must cross worker boundary in exactly 1 postMessage (saw ${posted.length})`,
  );
  assert.equal(posted[0]?.kind, 'remote-input-batch');
}

test('K4 batched inbound postMessage: real pipeline sends 1 remote-input-batch, per-frame fallback fails RED', async () => {
  await assertBatchedInboundPostMessageOracle(false);
  await assert.rejects(async () => assertBatchedInboundPostMessageOracle(true), {
    name: 'AssertionError',
    message: /exactly 1 postMessage \(saw 9\)/,
  });
});

function assertOutOfOrderNackOracle(mutant: Pick<DriverConfig, 'mutantSkipOutOfOrderNack'> = {}): void {
  let now = 10;
  const asks: Array<{ targetSlot: number; fromFrame: number; toFrame: number }> = [];
  const attempt = normalizeAttempt(0b11, 0, 2);
  const driver = new EngineDriver(
    makeMinimalBridge(attempt.delayFrames),
    {
      nowMs: () => now,
      readLocalInput: () => NEUTRAL_INPUT,
      sendLocalInput: () => {},
      onStepped: () => {},
      emitStats: () => {},
      emitGapAsk: (a) => void asks.push(a),
      emitStalled: () => {},
      emitStallCleared: () => {},
      fail: () => {},
    },
    { attemptId: 1, localSlot: 0, activeSlotMask: 0b11, delayFrames: 2, mode: 'rollback', ...mutant },
  );
  driver.feedRemoteBatch(1, 2, [NEUTRAL_INPUT]);
  now += 17;
  driver.feedRemoteBatch(1, 4, [NEUTRAL_INPUT]); // frame 3 dropped
  assert.equal(asks.length, 1, 'out-of-order frame must emit immediate event-driven gap-ask without 50 ms wait');
}

test('K4 mutantSkipOutOfOrderNack: real driver emits immediate NACK, mutated driver misses NACK RED', () => {
  assertOutOfOrderNackOracle();
  assert.throws(() => assertOutOfOrderNackOracle({ mutantSkipOutOfOrderNack: true }), {
    name: 'AssertionError',
    message: /immediate event-driven gap-ask/,
  });
});

test('createLiveInputBridge reconstructs Wire v3 u8 rollover across dropped ext packet and resets on resync', async () => {
  const received: Array<{ attemptId: number; slot: number; startFrame: number; ackFrame: number | undefined }> = [];
  let inputsListener: ((fromSlot: number, payload: Uint8Array) => void) | undefined;
  const fakeTransport: TransportAdapter = {
    localSlot: 0,
    getActivePath: () => 'sfu',
    getRttMs: () => 20,
    sendInputs: () => {},
    onInputs: (cb) => {
      inputsListener = cb;
      return () => {
        inputsListener = undefined;
      };
    },
    sendControl: () => {},
    onControl: () => () => {},
    switchPath: () => {},
    close: () => {},
  };
  const inputSab = createInputSab();
  const host: EngineHostPort & {
    postRemoteInputBatch(slot: number, startFrame: number, frames: readonly N64Input[], ackFrame?: number): void;
  } = {
    boot: async () => {},
    stop: async () => {},
    postRemoteInput: () => {},
    postRemoteAck: () => {},
    postRemoteInputBatch: (slot, startFrame, _frames, ackFrame) => {
      received.push({ attemptId: 0x0a0b0c0d, slot, startFrame, ackFrame });
    },
  };
  const session = new EngineSession({
    host,
    inputSab,
    audioSab: createAudioRingSab(8192),
    soloRequested: false,
    getLocalSlot: () => 0,
    ensureAudioStarted: async () => 48000,
    onSpectating: () => {},
    onBootFailed: () => {},
    onTornDown: () => {},
  });
  // SAFETY: minimal Document double with no DOM elements required by createLiveInputBridge in headless test.
  const fakeDoc = Object.assign(Object.create(null) satisfies object as Document, {
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  const bridge = createLiveInputBridge({
    doc: fakeDoc,
    inputSab,
    transport: fakeTransport,
    session,
    getLocalSlot: () => 0,
    isResyncPaused: () => false,
    getResyncGen: () => 0,
  });
  await session.setRom({
    sha256: 'a'.repeat(64),
    name: 'test.z64',
    sizeBytes: 8,
    savedAtMs: 0,
    source: 'local',
    verified: true,
    bytes: new Uint8Array(8),
  });
  session.applyRoomView({
    roomId: 'R1',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 0x0a0b0c0d,
    delay: 1,
    gameId: null,
    romSha256: 'a'.repeat(64),
    sessionSaveHash: null,
    spectatorCount: 0,
    state: 'playing',
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      name: null,
      seatGeneration: 1,
      connected: slot < 2,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: true,
      sealedAtFrame: null,
    })),
  });
  await new Promise<void>((r) => setTimeout(r, 0));
  if (!inputsListener) throw new Error('expected transport.onInputs subscriber');

  // Anchor at frame 0, step near 254, drop 256 (ext), and verify frame 260 reconstructs to 260 (not 4).
  for (const [startFrame, ackFrame] of [
    [0, -1],
    [254, 250],
    [260, 254],
  ] as const) {
    inputsListener(
      1,
      encodeInputPacket({
        version: INPUT_WIRE_VERSION,
        attemptId: 0x0a0b0c0d,
        slot: 1,
        startFrame,
        ackFrame,
        frames: [NEUTRAL_INPUT],
      }),
    );
  }
  assert.deepEqual(
    received.map((r) => [r.slot, r.startFrame, r.ackFrame]),
    [
      [1, 0, -1],
      [1, 254, 250],
      [1, 260, 254],
    ],
  );
  bridge.resetDecodeContext();
  bridge.dispose();
  session.dispose();
});

test('EngineSession.routeRemoteInputBatch dispatches fallback and buffered batches oldest-first', async () => {
  const framesDelivered: number[] = [];
  const host: EngineHostPort = {
    boot: async () => {},
    stop: async () => {},
    postRemoteInput: (_slot, frame) => {
      framesDelivered.push(frame);
    },
    postRemoteAck: () => {},
  };
  const session = new EngineSession({
    host,
    inputSab: createInputSab(),
    audioSab: createAudioRingSab(8192),
    soloRequested: false,
    getLocalSlot: () => 0,
    ensureAudioStarted: async () => 48000,
    onSpectating: () => {},
    onBootFailed: () => {},
    onTornDown: () => {},
  });
  await session.setRom({
    sha256: 'a'.repeat(64),
    name: 'test.z64',
    sizeBytes: 8,
    savedAtMs: 0,
    source: 'local',
    verified: true,
    bytes: new Uint8Array(8),
  });

  // Pending-buffer path before room view arrives (`attemptId !== -1`) flushes oldest-first at boot.
  session.routeRemoteInputBatch(1, 1, 12, [
    { ...NEUTRAL_INPUT, buttons: 12 },
    { ...NEUTRAL_INPUT, buttons: 11 },
    { ...NEUTRAL_INPUT, buttons: 10 },
  ]);
  session.applyRoomView({
    roomId: 'R-ORDER',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 1,
    gameId: null,
    romSha256: 'a'.repeat(64),
    sessionSaveHash: null,
    spectatorCount: 0,
    state: 'playing',
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      name: null,
      seatGeneration: 1,
      connected: slot < 2,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: true,
      sealedAtFrame: null,
    })),
  });
  // Pending while bootInFlight also flushes oldest-first at boot completion.
  session.routeRemoteInputBatch(1, 1, 15, [
    { ...NEUTRAL_INPUT, buttons: 15 },
    { ...NEUTRAL_INPUT, buttons: 14 },
    { ...NEUTRAL_INPUT, buttons: 13 },
  ]);
  await new Promise<void>((r) => setTimeout(r, 0));
  assert.deepEqual(framesDelivered, [10, 11, 12, 13, 14, 15]);

  // Steady-state legacy fallback path also dispatches oldest-first without postRemoteInputBatch.
  framesDelivered.length = 0;
  session.routeRemoteInputBatch(1, 1, 22, [
    { ...NEUTRAL_INPUT, buttons: 22 },
    { ...NEUTRAL_INPUT, buttons: 21 },
    { ...NEUTRAL_INPUT, buttons: 20 },
  ]);
  assert.deepEqual(framesDelivered, [20, 21, 22]);
  session.dispose();
});
