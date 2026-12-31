import assert from 'node:assert/strict';
import test from 'node:test';
import { EDGE_STALL_DEPTH, INPUT_WIRE_VERSION } from '../../shared/constants.ts';
import {
  createInputDecodeContext,
  decodeInputPacket,
  encodeInputPacket,
  NEUTRAL_INPUT,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';
import { ConfirmedTracker } from '../../web/netcode/confirmed-tracker.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { RollbackSession } from '../../web/netcode/rollback-session.ts';
import {
  MAX_FUTURE_REMOTE_WINDOW,
  nackMaskToRange,
  SubFramePhaseTracker,
  SymmetricGgpoTracker,
} from '../../web/netcode/symmetric-ggpo.ts';
import { GapAskReplyDeduper } from '../../web/workers/gap-repair.ts';
import { EngineDriver, KN_RB_STALLED_EDGE, type CoreBridge } from '../../web/workers/engine-driver.ts';

function btn(b: number): N64Input {
  return { buttons: b, lx: 0, ly: 0, cx: 0, cy: 0 };
}

class ToyBridge implements CoreBridge {
  readonly numPlayers = 2;
  readonly delay: number;
  simFrame = 0;
  rollbackCount = 0;
  maxRollbackDepth = 0;
  stalledEdgeHits = 0;
  private readonly highest = new Int32Array(2).fill(-1);
  private readonly tags = [new Int32Array(512).fill(-1), new Int32Array(512).fill(-1)];
  private readonly btns = [new Int32Array(512), new Int32Array(512)];

  constructor(delay: number) {
    this.delay = delay;
    for (let f = 0; f < delay; f += 1) {
      this.tags[0]![f] = f;
      this.tags[1]![f] = f;
    }
    this.advance(0);
    this.advance(1);
  }

  private advance(slot: number): void {
    const t = this.tags[slot]!;
    for (;;) {
      const next = (this.highest[slot] ?? -1) + 1;
      if (t[next & 511] !== next) return;
      this.highest[slot] = next;
    }
  }

  getHighestContiguous(slot: number): number {
    return this.highest[slot] ?? -1;
  }

  feed(slot: number, frame: number, input: N64Input): number {
    const t = this.tags[slot];
    if (!t || frame < 0 || t[frame & 511] === frame) return 0;
    const prevContigBtn = this.btns[slot]![(this.highest[slot] ?? 0) & 511] ?? 0;
    t[frame & 511] = frame;
    this.btns[slot]![frame & 511] = input.buttons;
    this.advance(slot);
    if (frame < this.simFrame && input.buttons !== prevContigBtn) {
      this.rollbackCount += 1;
      this.maxRollbackDepth = Math.max(this.maxRollbackDepth, this.simFrame - frame);
    }
    return 0;
  }

  step(): number {
    const f = this.simFrame + this.delay;
    this.tags[0]![f & 511] = f;
    this.advance(0);
    const confirmed = Math.min(this.highest[0] ?? -1, this.highest[1] ?? -1);
    if (this.simFrame - confirmed > EDGE_STALL_DEPTH) {
      this.stalledEdgeHits += 1;
      return KN_RB_STALLED_EDGE;
    }
    this.simFrame += 1;
    return this.simFrame;
  }

  rollbacks = (): number => this.rollbackCount;
  sampleConfirmedHash = (f: number): number => (f + 1) | 0;
}

test('SymmetricGgpoTracker: silent peer preserves cold-start delay+1 soft and delay+2 hard throttle', () => {
  const tracker = new ConfirmedTracker(1, 0, [0, 1], 1);
  const ggpo = new SymmetricGgpoTracker();

  assert.deepEqual(ggpo.evaluate(tracker, [1], 3, 2), { waitingSlots: null, softThrottled: false });
  assert.deepEqual(ggpo.evaluate(tracker, [1], 4, 2), { waitingSlots: null, softThrottled: true });
  assert.deepEqual(ggpo.evaluate(tracker, [1], 5, 2), { waitingSlots: [1], softThrottled: false });
});

test('SymmetricGgpoTracker: 120 ms symmetric WAN at delay=1 yields zero false stalls and flags high RTT', () => {
  const tracker = new ConfirmedTracker(1, 0, [0, 1], 0);
  const ggpo = new SymmetricGgpoTracker();
  const delay = 1;
  const rttFrames = 8; // ~133 ms RTT -> 4 frames one-way

  for (let sim = 1; sim <= 120; sim += 1) {
    const localInput = sim + delay;
    tracker.recordInput(0, localInput, NEUTRAL_INPUT);
    // Remote is at same wall clock, so its latest packet arriving now is from frame (sim - 4 + delay)
    // and its reported ack reflects packets we sent 4 frames ago -> peerAck = sim - 8 + delay.
    const arrivedRemoteStart = sim - rttFrames / 2 + delay;
    const arrivedPeerAck = sim - rttFrames;
    if (arrivedRemoteStart >= 1) {
      tracker.recordInput(1, arrivedRemoteStart, NEUTRAL_INPUT);
      if (arrivedPeerAck >= 0) tracker.recordPeerAck(1, arrivedPeerAck);
      ggpo.noteRemotePacket(1, arrivedRemoteStart, arrivedPeerAck >= 0 ? arrivedPeerAck : undefined);
    }
    const decision = ggpo.evaluate(tracker, [1], sim, delay);
    if (sim >= rttFrames) {
      assert.equal(decision.waitingSlots, null, `sim=${sim}: symmetric 120ms RTT must not hard-stall`);
      assert.equal(decision.softThrottled, false, `sim=${sim}: symmetric 120ms RTT must not soft-throttle`);
    }
  }
  assert.equal(ggpo.isHighRtt(tracker, [1]), true, '120 ms RTT crosses HIGH_RTT_FRAMES_THRESHOLD');
});

function runClockDriftAndFreezeOracle(mutantSkipEdgeCeiling: boolean) {
  const delay = 1;
  const bridge = new ToyBridge(delay);
  let now = 0;
  let maxFrameAdv = 0;
  const driver = new EngineDriver(
    bridge,
    {
      nowMs: () => now,
      readLocalInput: () => NEUTRAL_INPUT,
      sendLocalInput: () => {},
      onStepped: () => {
        maxFrameAdv = Math.max(maxFrameAdv, driver.getSimFrame() - driver.getConfirmedFrame());
      },
      emitStats: () => {},
      emitStalled: () => {},
      emitStallCleared: () => {},
      fail: () => {},
    },
    {
      attemptId: 1,
      localSlot: 0,
      activeSlotMask: 0b11,
      delayFrames: delay,
      mode: 'rollback',
      stallTimeoutMs: 5000,
      mutantSkipGgpoThrottle: mutantSkipEdgeCeiling,
    },
  );

  // Establish bidirectional 120 ms RTT packets for first 30 frames (local runs faster than peer).
  for (let i = 1; i <= 30; i += 1) {
    now = i * 16;
    if (i >= 4) driver.feedRemoteBatch(1, i - 3, [btn(i)], Math.max(0, i - 8));
    driver.tick();
  }
  // Freeze remote peer for 500 ms while local ticks at 63 Hz (~15.8 ms) -> must stay <= EDGE_STALL_DEPTH.
  for (let step = 0; step < 35; step += 1) {
    now += 15.87;
    driver.tick();
  }
  // Remote unfreezes and delivers buffered frames up to simFrame - 1.
  const catchUpEnd = driver.getSimFrame() - 1;
  for (let f = driver.getHighestContiguous(1) + 1; f <= catchUpEnd; f += 1) {
    now += 2;
    driver.feedRemoteBatch(1, f, [btn(f + 1)], Math.max(0, f - 4));
    driver.tick();
  }
  driver.stop();
  return { maxFrameAdv, maxRollback: bridge.maxRollbackDepth };
}

test('K4 symmetric GGPO safety ceiling: holds maxFrameAdv <= 7 and maxRollback <= 6 during 63Hz/500ms freeze; mutant fails RED', () => {
  const real = runClockDriftAndFreezeOracle(false);
  assert.ok(real.maxFrameAdv <= EDGE_STALL_DEPTH, `expected maxFrameAdv <= 7, got ${real.maxFrameAdv}`);
  assert.ok(real.maxRollback <= EDGE_STALL_DEPTH - 1, `expected maxRollback <= 6, got ${real.maxRollback}`);

  const mutant = runClockDriftAndFreezeOracle(true);
  assert.ok(
    mutant.maxFrameAdv > EDGE_STALL_DEPTH,
    `K4 mutant must prove unguarded step overruns EDGE_STALL_DEPTH (got ${mutant.maxFrameAdv})`,
  );
});

test('SubFramePhaseTracker: smoothly nudges phase within +-0.35 ms and freezes during soft-throttle/stall', () => {
  const phase = new SubFramePhaseTracker();
  phase.observeArrival(12.0, 0.0, 1, false); // lead = 16.667 - 12 = 4.667, err = 2.5 - 4.667 = -2.167
  const nudge = phase.consumeNudge(false);
  assert.ok(nudge < 0 && nudge >= -0.35, `expected negative bounded nudge, got ${nudge}`);
  assert.equal(phase.consumeNudge(false), 0, 'nudge is single-shot consumed');

  phase.observeArrival(12.0, 0.0, 1, false);
  assert.equal(phase.consumeNudge(true), 0, 'soft-throttled step ignores phase nudge');

  phase.observeArrival(12.0, 0.0, 1, true);
  assert.equal(phase.consumeNudge(false), 0, 'stalled observation never queues a nudge');
});

test('Wire v3 piggybacked nackMask: Form 1 omits zero mask, Form 2 encodes/decodes non-zero mask cleanly', () => {
  const plain = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 42,
    slot: 1,
    startFrame: 120,
    ackFrame: 118,
    frames: [NEUTRAL_INPUT],
    nackMask: 0,
  });
  assert.equal(plain.byteLength, 3, 'nackMask=0 keeps 3B Form 1 encoding');

  const withNack = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 42,
    slot: 1,
    startFrame: 120,
    ackFrame: 118,
    frames: [NEUTRAL_INPUT, NEUTRAL_INPUT],
    nackMask: 0b0000_0101,
  });
  const ctx = createInputDecodeContext();
  const decoded = decodeInputPacket(withNack, ctx, { expectedAttemptId: 42 });
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.packet.nackMask, 0b0000_0101);
    assert.equal(decoded.packet.ackFrame, 118);
    assert.deepEqual(nackMaskToRange(decoded.packet.ackFrame, decoded.packet.nackMask ?? 0), {
      fromFrame: 119,
      toFrame: 121,
    });
  }

  // Seeded truncation in the Form 2 optional nackMask byte fails closed.
  const truncated = decodeInputPacket(withNack.slice(0, 6));
  assert.equal(truncated.ok, false);
});

test('High-RTT loss-adaptive K=3 activates on 120 ms loss and stays K=1/2 at 60 ms RTT', () => {
  const makeHarness = (rttFrames: number) => {
    const sent: Array<{ startFrame: number; frames: readonly N64Input[]; nackMask?: number | undefined }> = [];
    let now = 0;
    const bridge = new ToyBridge(1);
    const driver = new EngineDriver(
      bridge,
      {
        nowMs: () => now,
        readLocalInput: () => btn(0x0001),
        sendLocalInput: (p) => sent.push({ startFrame: p.startFrame, frames: p.frames, nackMask: p.nackMask }),
        onStepped: () => {},
        emitStats: () => {},
        emitStalled: () => {},
        emitStallCleared: () => {},
        fail: () => {},
      },
      { attemptId: 1, localSlot: 0, activeSlotMask: 0b11, delayFrames: 1, mode: 'rollback', stallTimeoutMs: 5000 },
    );

    const half = Math.floor(rttFrames / 2);
    for (let f = 1; f <= 25; f += 1) {
      now = f * 17;
      if (f >= half) driver.feedRemoteBatch(1, f - half + 1, [btn(0x0002)], Math.max(0, f - rttFrames));
      driver.tick();
    }
    sent.length = 0;
    // Drop remote frame at highestContiguous + 1 (arrive out-of-order +2 ahead) -> triggers OOO loss + piggyback NACK.
    now += 17;
    const holeStart = driver.getHighestContiguous(1) + 2;
    driver.feedRemoteBatch(1, holeStart, [btn(0x0009)], Math.max(0, driver.getSimFrame() - rttFrames));
    driver.tick();
    const afterLoss = sent.at(-1);

    // Close the single gap, then advance > LOSS_HEAL_FRAMES (120) with matching repeat-last inputs -> must drop to K=2.
    now += 17;
    driver.feedRemoteBatch(1, holeStart - 1, [btn(0x0009)], Math.max(0, driver.getSimFrame() - rttFrames));
    driver.tick();
    for (let k = 0; k < 125; k += 1) {
      now += 17;
      const contiguousNext = driver.getHighestContiguous(1) + 1;
      driver.feedRemoteBatch(1, contiguousNext, [btn(0x0009)], Math.max(0, driver.getSimFrame() - rttFrames));
      driver.tick();
    }
    const afterHeal = sent.at(-1);
    driver.stop();
    return { afterLoss, afterHeal };
  };

  const typical60ms = makeHarness(4);
  assert.equal(typical60ms.afterLoss?.frames.length, 2, '60 ms RTT stays on R4 K=2 even after loss');
  assert.ok((typical60ms.afterLoss?.nackMask ?? 0) !== 0, '2P hole emits piggybacked nackMask');

  const degraded120ms = makeHarness(8);
  assert.equal(degraded120ms.afterLoss?.frames.length, 3, '120 ms RTT escalates to K=3 after loss');
  assert.equal(degraded120ms.afterHeal?.frames.length, 2, 'returns to K=2 after loss-heal window expires');
});

test('SymmetricGgpoTracker + codec harden against spoofed ackFrame, out-of-window startFrame, and NACK floods', () => {
  const tracker = new ConfirmedTracker(1, 0, [0, 1], 1);
  const ggpo = new SymmetricGgpoTracker();
  for (let f = 0; f <= 12; f += 1) {
    tracker.recordInput(0, f, btn(1));
    tracker.recordInput(1, f, btn(2));
  }
  ggpo.noteRemotePacket(1, 12, 11);
  // Spoofed ackFrame = 0x7fffffff must NOT inflate remoteBehind negatively or stall the victim.
  ggpo.noteRemotePacket(1, 12, 0x7fffffff);
  const dAckSpoof = ggpo.evaluate(tracker, [1], 12, 1);
  assert.equal(dAckSpoof.waitingSlots, null);
  assert.equal(ggpo.isHardBlocked(tracker, [1], 12, 1), false);

  // Spoofed startFrame >= 0x80000000 in wire ext header is rejected, while valid gap-ask reply ack > start succeeds.
  const badExt = encodeInputPacket(
    { version: INPUT_WIRE_VERSION, attemptId: 42, slot: 1, startFrame: 500, ackFrame: 499, frames: [btn(1)] },
    { ext: true },
  );
  badExt[9] = 0x80;
  assert.equal(decodeInputPacket(badExt, createInputDecodeContext()).ok, false);

  const validGapReply = encodeInputPacket(
    { version: INPUT_WIRE_VERSION, attemptId: 42, slot: 1, startFrame: 100, ackFrame: 150, frames: [btn(1)] },
    { ext: true },
  );
  const decodedReply = decodeInputPacket(validGapReply, createInputDecodeContext(), { expectedAttemptId: 42 });
  assert.equal(decodedReply.ok, true);
  if (decodedReply.ok) assert.equal(decodedReply.packet.ackFrame, 150);

  // Out-of-window frames > contig + MAX_FUTURE_REMOTE_WINDOW (64) are rejected and do not alias C's 256-slot ring.
  const sent: Array<{ targetSlot?: number | undefined }> = [];
  const bridge = new ToyBridge(1);
  const driver = new EngineDriver(
    bridge,
    {
      nowMs: () => 1000,
      readLocalInput: () => btn(1),
      sendLocalInput: (p) => sent.push({ targetSlot: p.targetSlot }),
      onStepped: () => {},
      emitStats: () => {},
      emitStalled: () => {},
      emitStallCleared: () => {},
      fail: () => {},
    },
    { attemptId: 1, localSlot: 0, activeSlotMask: 0b11, delayFrames: 1, mode: 'rollback', stallTimeoutMs: 5000 },
  );
  driver.feedRemoteBatch(1, 0, [btn(2)], 0);
  driver.feedRemoteBatch(1, 200, [btn(9)], 0);
  assert.equal(driver.getHighestContiguous(1), 0);
  assert.equal(MAX_FUTURE_REMOTE_WINDOW, 64);

  // Alternating fromFrame NACK flood is unconditionally rate-limited within 90 ms.
  const dedup = new GapAskReplyDeduper();
  assert.equal(dedup.shouldReplyNack(1, 10, 12, 1000), true);
  assert.equal(dedup.shouldReplyNack(1, 11, 13, 1010), false);
  assert.equal(dedup.shouldReplyNack(1, 12, 14, 1095), true);
  driver.stop();
});

test('RollbackSession.tick transitions throttled-hard to stalled-timeout after edgeStallDeadlineMs (I1)', () => {
  const net = new LocalFakeNetwork(3, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  let frame = 0;
  const core = {
    coreBuildId: 'test-core',
    getFrame: () => frame,
    stepFrame: () => void (frame += 1),
    saveSnapshot: () => ({ frame, bytes: new Uint8Array([frame & 0xff]), rdramHash: frame, cpuHash: frame }),
    loadSnapshot: (_bytes: Uint8Array, f: number) => void (frame = f),
    getConfirmedHashes: () => ({ rdramHash: frame, cpuHash: frame }),
  };
  const session = new RollbackSession(core, net.createPeer(0), {
    attemptId: 1,
    localSlot: 0,
    activeSlots: [0, 1],
    delay: 2,
    edgeStallDeadlineMs: 1000,
  });
  try {
    // Advance until silent remote hits GGPO hard-throttle (delay+2 = 4) well before MAX_VISIBLE_RB (7).
    const actions: string[] = [];
    for (let i = 0; i < 6; i += 1) actions.push(session.tick(NEUTRAL_INPUT, 100 + i * 16));
    assert.equal(actions.at(-1), 'throttled-hard');
    assert.equal(session.tick(NEUTRAL_INPUT, 1179), 'throttled-hard');
    assert.equal(session.tick(NEUTRAL_INPUT, 1180), 'stalled-timeout');
  } finally {
    session.destroy();
  }
});
