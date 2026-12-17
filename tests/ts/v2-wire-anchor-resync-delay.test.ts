import assert from 'node:assert/strict';
import test from 'node:test';
import { INPUT_WIRE_VERSION } from '../../shared/constants.ts';
import { decodeControlEnvelope, encodeControlEnvelope } from '../../shared/protocol/control-codec.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import {
  createInputDecodeContext,
  decodeInputPacket,
  encodeInputPacket,
  NEUTRAL_INPUT,
} from '../../shared/protocol/wire-codec.ts';
import { ConfirmedTracker } from '../../web/netcode/confirmed-tracker.ts';
import { RollbackSession } from '../../web/netcode/rollback-session.ts';
import type { CoreSnapshot, SimulationCore } from '../../web/netcode/rollback-types.ts';
import type { TransportAdapter } from '../../web/netcode/transport-iface.ts';
import { buildDriverInputPayload, ExtAnchorBurst } from '../../web/workers/driver-send-policy.ts';
import { EngineDriver, type CoreBridge, type DriverHost } from '../../web/workers/engine-driver.ts';

const HASH_A = 'a'.repeat(64);

function makeSimCore(): SimulationCore {
  let frame = 0;
  let state = 0;
  return {
    coreBuildId: HASH_A,
    getFrame: () => frame,
    stepFrame(inputs) {
      for (const [slot, inp] of inputs) {
        state = (Math.imul(state ^ (slot + 1), 16777619) ^ inp.buttons ^ (inp.lx << 8) ^ (inp.ly << 16)) >>> 0;
      }
      frame += 1;
    },
    saveSnapshot: (): CoreSnapshot => {
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setUint32(0, state, true);
      return { frame, bytes, rdramHash: state || 1, cpuHash: (state ^ 0x5555) >>> 0 };
    },
    loadSnapshot(bytes, targetFrame) {
      state = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
      frame = targetFrame;
    },
    getConfirmedHashes: () => ({ rdramHash: state || 1, cpuHash: (state ^ 0x5555) >>> 0 }),
  };
}

type QueuedPacket =
  | { readonly fromSlot: number; readonly kind: 'in'; readonly data: Uint8Array }
  | { readonly fromSlot: number; readonly kind: 'ctl'; readonly data: ControlMessage };

interface PeerHandlers {
  in: ((slot: number, payload: Uint8Array) => void) | undefined;
  ctl: ((slot: number, msg: ControlMessage) => void) | undefined;
}

function makeMemoryPairTransports(): [TransportAdapter, TransportAdapter, () => void] {
  const queue: QueuedPacket[] = [];
  const handlers: [PeerHandlers, PeerHandlers] = [
    { in: undefined, ctl: undefined },
    { in: undefined, ctl: undefined },
  ];

  const makeTransport = (slot: 0 | 1): TransportAdapter => ({
    localSlot: slot,
    getActivePath: () => 'sfu',
    getRttMs: () => 20,
    sendInputs(payload) {
      queue.push({ fromSlot: slot, kind: 'in', data: payload.slice() });
    },
    sendControl(msg) {
      queue.push({ fromSlot: slot, kind: 'ctl', data: msg });
    },
    onInputs(cb) {
      handlers[slot].in = cb;
      return () => {
        handlers[slot].in = undefined;
      };
    },
    onControl(cb) {
      handlers[slot].ctl = cb;
      return () => {
        handlers[slot].ctl = undefined;
      };
    },
    switchPath: () => {},
    close: () => {},
  });

  const flush = (): void => {
    while (queue.length > 0) {
      const item = queue.shift()!;
      const target = item.fromSlot === 0 ? 1 : 0;
      const targetHandlers = handlers[target];
      if (!targetHandlers) continue;
      if (item.kind === 'in') {
        targetHandlers.in?.(item.fromSlot, item.data);
      } else {
        targetHandlers.ctl?.(item.fromSlot, item.data);
      }
    }
  };

  return [makeTransport(0), makeTransport(1), flush];
}

test('RollbackSession with attemptId >= 16 and delay >= 8 establishes Wire v3 anchor without rejecting initial packets', () => {
  const [t0, t1, flush] = makeMemoryPairTransports();
  const c0 = makeSimCore();
  const c1 = makeSimCore();
  const s0 = new RollbackSession(c0, t0, { attemptId: 17, localSlot: 0, activeSlots: [0, 1], delay: 8 });
  const s1 = new RollbackSession(c1, t1, { attemptId: 17, localSlot: 1, activeSlots: [0, 1], delay: 8 });

  try {
    for (let tick = 0; tick < 20; tick += 1) {
      s0.tick({ buttons: 1, lx: 10, ly: 0, cx: 0, cy: 0 }, tick * 16);
      s1.tick({ buttons: 2, lx: -10, ly: 0, cx: 0, cy: 0 }, tick * 16);
      flush();
    }
    assert.equal(s0.stats.packetsRejected, 0, 'valid peer packets must not be rejected due to missing ext anchor');
    assert.equal(s1.stats.packetsRejected, 0);
    assert.equal(c0.getFrame(), 20);
    assert.equal(c1.getFrame(), 20);
  } finally {
    s0.destroy();
    s1.destroy();
  }
});

test('RollbackSession installAdmission re-anchors Wire v3 decode context for attemptId >= 16 and post-65536 frames', () => {
  for (const [attemptId, snapshotFrame] of [
    [17, 500],
    [1, 66_000],
  ] as const) {
    const [t0, t1, flush] = makeMemoryPairTransports();
    const c0 = makeSimCore();
    const c1 = makeSimCore();
    const s0 = new RollbackSession(c0, t0, { attemptId, localSlot: 0, activeSlots: [0, 1], delay: 2 });
    const s1 = new RollbackSession(c1, t1, { attemptId, localSlot: 1, activeSlots: [0, 1], delay: 2 });

    try {
      const appliedTagFrames: ReadonlyArray<readonly [number, number]> = [[snapshotFrame - 1, snapshotFrame - 3]];
      const bundle = {
        attemptId,
        coreBuildId: HASH_A,
        snapshotFrame,
        admissionFrame: snapshotFrame,
        delay: 2,
        activeSlots: [0, 1],
        snapshotBytes: new Uint8Array(4),
        appliedTagFrames,
        inputTail: [],
      };
      assert.equal(s0.installAdmission(bundle), true);
      assert.equal(s1.installAdmission(bundle), true);

      for (let tick = 0; tick < 10; tick += 1) {
        s0.tick(NEUTRAL_INPUT, tick * 16);
        s1.tick({ buttons: 0x8000, lx: 40, ly: 0, cx: 0, cy: 0 }, tick * 16);
        flush();
      }
      assert.equal(s0.stats.packetsRejected, 0, `attemptId=${attemptId} snapshot=${snapshotFrame} rejected packets`);
      assert.equal(s0.stats.hardThrottles, 0, `attemptId=${attemptId} snapshot=${snapshotFrame} hard-throttled`);
      assert.equal(c0.getFrame(), snapshotFrame + 10);
      assert.equal(c1.getFrame(), snapshotFrame + 10);
    } finally {
      s0.destroy();
      s1.destroy();
    }
  }
});

test('EngineDriver + Wire v3 after manual resync decode-context reset avoids deadlock in rollback and lockstep', () => {
  for (const [attemptId, mode] of [
    [17, 'rollback'],
    [1, 'lockstep'],
  ] as const) {
    let now = 0;
    const decodeCtxs = [createInputDecodeContext(), createInputDecodeContext()];
    const drivers: EngineDriver[] = [];
    const rejected: number[] = [];

    for (const slot of [0, 1]) {
      const bridge: CoreBridge = {
        feed: () => 0,
        step: () => 0,
        rollbacks: () => 0,
        sampleConfirmedHash: (frame) => (frame + 1) >>> 0,
      };
      const host: DriverHost = {
        nowMs: () => now,
        readLocalInput: () => NEUTRAL_INPUT,
        sendLocalInput: (pkt) => {
          const wire = encodeInputPacket(
            {
              version: INPUT_WIRE_VERSION,
              attemptId: pkt.attemptId,
              slot: pkt.slot,
              startFrame: pkt.startFrame,
              ackFrame: pkt.ackFrame,
              frames: pkt.frames,
              resyncGen: 1,
            },
            { ext: pkt.ext },
          );
          const other = slot === 0 ? 1 : 0;
          const decoded = decodeInputPacket(wire, decodeCtxs[other]!, {
            expectedAttemptId: attemptId,
            expectedResyncGen: 1,
          });
          if (!decoded.ok || decoded.packet.attemptId !== attemptId) {
            rejected.push(decoded.ok ? decoded.packet.attemptId : -1);
            return;
          }
          drivers[other]!.feedRemoteBatch(
            decoded.packet.slot,
            decoded.packet.startFrame,
            decoded.packet.frames,
            decoded.packet.ackFrame,
          );
        },
        onStepped: () => {},
        emitStats: () => {},
        emitConfirmedHash: () => {},
        emitGapAsk: (ask) => drivers[ask.targetSlot]!.handleGapAsk(slot, ask.targetSlot, ask.fromFrame, ask.toFrame),
        emitStalled: () => {},
        emitStallCleared: () => {},
        fail: (code, msg) => {
          throw new Error(`Driver ${slot} failed: ${code} ${msg}`);
        },
      };
      drivers.push(
        new EngineDriver(bridge, host, {
          attemptId,
          localSlot: slot,
          activeSlotMask: 0b11,
          delayFrames: 1,
          mode,
        }),
      );
    }

    for (const slot of [0, 1]) {
      for (const map of decodeCtxs[slot]!.anchors) map.clear();
      drivers[slot]!.resetResyncBaseline(300);
    }

    for (let i = 0; i < 15; i += 1) {
      now += 17;
      drivers[0]!.tick();
      drivers[1]!.tick();
    }

    assert.equal(rejected.length, 0, `${mode} attemptId=${attemptId} rejected packets: ${rejected.join(',')}`);
    assert.ok(
      drivers[0]!.getSimFrame() >= 315,
      `${mode} attemptId=${attemptId} stalled at ${drivers[0]!.getSimFrame()}`,
    );
    assert.ok(
      drivers[1]!.getSimFrame() >= 315,
      `${mode} attemptId=${attemptId} stalled at ${drivers[1]!.getSimFrame()}`,
    );
  }
});

test('DecodeInputFilter prevents stale colliding attemptTag4 and mismatched resyncGen from poisoning decode anchors', () => {
  const ctx = createInputDecodeContext();
  const filter = { expectedAttemptId: 17, expectedResyncGen: 2 };

  // Seed genuine attempt 17 at frame 300, resyncGen 2.
  const anchorPkt = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId: 17,
      slot: 0,
      startFrame: 300,
      ackFrame: 299,
      frames: [NEUTRAL_INPUT],
      resyncGen: 2,
    },
    { ext: true },
  );
  const decAnchor = decodeInputPacket(anchorPkt, ctx, filter);
  assert.equal(decAnchor.ok, true);

  // Stale ext packet from colliding attemptTag4 (attemptId=1, frame=50) must NOT overwrite tag4=1 anchor.
  const staleExt = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: 0,
      startFrame: 50,
      ackFrame: 49,
      frames: [NEUTRAL_INPUT],
      resyncGen: 2,
    },
    { ext: true },
  );
  const decStale = decodeInputPacket(staleExt, ctx, filter);
  assert.equal(decStale.ok && decStale.packet.attemptId === 1, true);

  // Mismatched resyncGen ext packet for attemptId=17 at jumped frame 900 must NOT advance anchor either.
  const wrongGenExt = encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId: 17,
      slot: 0,
      startFrame: 900,
      ackFrame: 899,
      frames: [NEUTRAL_INPUT],
      resyncGen: 1,
    },
    { ext: true },
  );
  const decWrongGen = decodeInputPacket(wrongGenExt, ctx, filter);
  assert.equal(decWrongGen.ok && decWrongGen.packet.resyncGen === 1, true);

  // Next compact packet for genuine attempt 17, resyncGen 2 at frame 302 still reconstructs 17 / 302 cleanly.
  const nextCompact = encodeInputPacket({
    version: INPUT_WIRE_VERSION,
    attemptId: 17,
    slot: 0,
    startFrame: 302,
    ackFrame: 300,
    frames: [NEUTRAL_INPUT],
    resyncGen: 2,
  });
  const decNext = decodeInputPacket(nextCompact, ctx, filter);
  assert.equal(decNext.ok, true);
  if (decNext.ok) {
    assert.equal(decNext.packet.attemptId, 17);
    assert.equal(decNext.packet.startFrame, 302);
  }
});

test('control-codec safely handles __proto__ key in telemetry-snapshot and rejects truncated admission-header', () => {
  const fields = { normal: 1 };
  Object.defineProperty(fields, '__proto__', { value: 42, enumerable: true, writable: true, configurable: true });
  const tel: ControlMessage = {
    type: 'telemetry-snapshot',
    attemptId: 5,
    confirmedFrame: 1000,
    romSha256: HASH_A,
    sceneCurr: 0,
    fields,
  };
  const decodedBin = decodeControlEnvelope(encodeControlEnvelope(0, tel));
  const decodedJson = decodeControlEnvelope(JSON.stringify({ fromSlot: 0, message: tel }));
  assert.notEqual(decodedBin, null);
  assert.deepEqual(decodedBin, decodedJson);
  if (decodedBin && decodedBin.message.type === 'telemetry-snapshot') {
    assert.equal(Object.getPrototypeOf(decodedBin.message.fields), Object.prototype);
    assert.equal(decodedBin.message.fields['normal'], 1);
  }

  const adm = encodeControlEnvelope(0, {
    type: 'admission-header',
    transferId: 'adm-1',
    attemptId: 1,
    coreBuildId: HASH_A,
    snapshotFrame: 10,
    admissionFrame: 12,
    delay: 2,
    totalBytes: 1024,
    sha256: HASH_A,
    appliedTagFrames: [],
    inputTail: [],
  });
  for (let cut = 0; cut < adm.byteLength; cut += 1) {
    assert.equal(decodeControlEnvelope(adm.slice(0, cut)), null);
  }
});

test('attemptId >= 16 recovers anchor on stall retransmit and gap-ask reply even after ExtAnchorBurst expires', () => {
  const attemptId = 42;
  const sender = new ConfirmedTracker(attemptId, 0, [0, 1], 0);
  const burst = new ExtAnchorBurst();
  for (let f = 1; f <= 12; f += 1) {
    sender.recordInput(0, f, { buttons: f & 0x0f, lx: 0, ly: 0, cx: 0, cy: 0 });
    burst.next(f);
  }
  assert.equal(burst.isActive(), false, 'initial 8-frame ext burst is exhausted');

  const coldRetransmit = buildDriverInputPayload({
    tracker: sender,
    mode: 'rollback',
    attemptId,
    localSlot: 0,
    remoteSlots: [1],
    simFrame: 11,
    newest: 12,
    recent: [{ buttons: 12, lx: 0, ly: 0, cx: 0, cy: 0 }],
    retransmit: true,
    stallElapsedMs: 20,
    recentActivityOrLoss: true,
    skipGapResend: false,
    extBurst: burst,
  });
  assert.equal(coldRetransmit.ext, true, 'cold-start un-acked stall retransmit forces ext=true');

  const retransmit = buildDriverInputPayload({
    tracker: sender,
    mode: 'rollback',
    attemptId,
    localSlot: 0,
    remoteSlots: [1],
    simFrame: 11,
    newest: 12,
    recent: [{ buttons: 12, lx: 0, ly: 0, cx: 0, cy: 0 }],
    retransmit: true,
    stallElapsedMs: 120,
    recentActivityOrLoss: true,
    skipGapResend: false,
    extBurst: burst,
  });
  assert.equal(retransmit.ext, true, 'long stall retransmit forces ext=true after burst expiry');

  const rxCtx = createInputDecodeContext();
  const decoded = decodeInputPacket(
    encodeInputPacket({ version: INPUT_WIRE_VERSION, ...retransmit }, { ext: retransmit.ext === true }),
    rxCtx,
    { expectedAttemptId: attemptId },
  );
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.equal(decoded.packet.attemptId, attemptId);

  // Once peer has acknowledged past initial REDUNDANCY_K, transient <100ms stalls stay compact while >=100ms stalls force ext=true.
  sender.recordPeerAck(1, 10);
  const steadyTransient = buildDriverInputPayload({
    tracker: sender,
    mode: 'rollback',
    attemptId,
    localSlot: 0,
    remoteSlots: [1],
    simFrame: 11,
    newest: 12,
    recent: [{ buttons: 12, lx: 0, ly: 0, cx: 0, cy: 0 }],
    retransmit: true,
    stallElapsedMs: 20,
    recentActivityOrLoss: true,
    skipGapResend: false,
    extBurst: burst,
  });
  assert.equal(steadyTransient.ext, undefined);
});
