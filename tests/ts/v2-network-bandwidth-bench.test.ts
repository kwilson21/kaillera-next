import assert from 'node:assert/strict';
import test from 'node:test';
import { EDGE_STALL_DEPTH, INPUT_WIRE_VERSION, MAX_DELAY, MIN_DELAY } from '../../shared/constants.ts';
import { decodeControlEnvelope, encodeControlEnvelope } from '../../shared/protocol/control-codec.ts';
import {
  ControlConfirmedHashSchema,
  ControlGapAskSchema,
  ControlMessageSchema,
  type ControlMessage,
} from '../../shared/protocol/control-schemas.ts';
import {
  createInputDecodeContext,
  decodeInputPacket,
  encodeInputPacket,
  NEUTRAL_INPUT,
  type InputDecodeContext,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';
import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import {
  EngineDriver,
  KN_RB_STALLED_EDGE,
  KN_RB_STALLED_TIMEOUT,
  normalizeAttempt,
  type CoreBridge,
  type NormalizedAttempt,
} from '../../web/workers/engine-driver.ts';

const TARGET_FRAMES = 3600;
const DURATION_SEC = TARGET_FRAMES / 60;
const C_INPUT_RING = 256;
const C_SNAPSHOT_SLOTS = 12;
const C_MAX_PLAYERS = 4;
const SFU_SLOT_PREFIX_BYTES = 1;

function at<T>(items: readonly T[], index: number): T {
  const v = items[index];
  if (v === undefined) throw new RangeError(`index ${index} out of range (${items.length})`);
  return v;
}

function toC(i: N64Input): N64Input {
  return {
    buttons: i.buttons & 0xffff,
    lx: (i.lx << 24) >> 24,
    ly: (i.ly << 24) >> 24,
    cx: (i.cx << 24) >> 24,
    cy: (i.cy << 24) >> 24,
  };
}

function sameInput(a: N64Input, b: N64Input): boolean {
  return a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;
}

function mixState(state: number, frame: number, slot: number, i: N64Input): number {
  let h = state ^ Math.imul(frame + 1, 0x9e3779b1) ^ Math.imul(slot + 1, 0x85ebca6b);
  for (const v of [i.buttons, i.lx, i.ly, i.cx, i.cy]) {
    h = Math.imul(h ^ (v & 0xffff), 0x01000193);
    h ^= h >>> 15;
  }
  return h | 0;
}

class DeterministicRollbackCore implements CoreBridge {
  readonly numPlayers: number;
  readonly localSlot: number;
  readonly delay: number;
  currentFrame = 0;
  rollbackCount = 0;
  private pendingRollback = -1;
  private edgeStallTicks = 0;
  private state = 0x811c9dc5 | 0;
  private readonly tag: Int32Array[] = [];
  private readonly inputs: N64Input[][] = [];
  private readonly applied: N64Input[][] = [];
  private readonly appliedTag = new Int32Array(C_INPUT_RING).fill(-1);
  private readonly highest = new Int32Array(C_MAX_PLAYERS).fill(-1);
  private readonly lastRealInput: N64Input[] = [NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT];
  private readonly snaps: Array<{ frame: number; state: number }> = [];

  constructor(attempt: NormalizedAttempt) {
    this.numPlayers = attempt.numPlayers;
    this.localSlot = attempt.localSlot;
    this.delay = attempt.delayFrames;
    for (let p = 0; p < C_MAX_PLAYERS; p += 1) {
      this.tag.push(new Int32Array(C_INPUT_RING).fill(-1));
      this.inputs.push(Array.from({ length: C_INPUT_RING }, () => NEUTRAL_INPUT));
      this.applied.push(Array.from({ length: C_INPUT_RING }, () => NEUTRAL_INPUT));
    }
    for (let f = 0; f < this.delay; f += 1) {
      for (let p = 0; p < this.numPlayers; p += 1) at(this.tag, p)[f % C_INPUT_RING] = f;
    }
    for (let p = 0; p < this.numPlayers; p += 1) this.advance(p);
    for (let i = 0; i < C_SNAPSHOT_SLOTS; i += 1) this.snaps.push({ frame: -1, state: 0 });
    this.save(0);
  }

  getHighestContiguous(slot: number): number {
    return this.highest[slot] ?? -1;
  }

  private confirmedFrame(): number {
    let c = Number.MAX_SAFE_INTEGER;
    for (let p = 0; p < this.numPlayers; p += 1) {
      c = Math.min(c, this.getHighestContiguous(p));
    }
    return c;
  }

  private advance(slot: number): void {
    for (;;) {
      const next = this.getHighestContiguous(slot) + 1;
      if (at(this.tag, slot)[next % C_INPUT_RING] !== next) return;
      this.highest[slot] = next;
    }
  }

  private save(frame: number): void {
    this.snaps[frame % C_SNAPSHOT_SLOTS] = { frame, state: this.state };
  }

  private stepOne(frame: number): void {
    const idx = frame % C_INPUT_RING;
    this.appliedTag[idx] = frame;
    for (let p = 0; p < this.numPlayers; p += 1) {
      const real = at(this.tag, p)[idx] === frame;
      const inp = real ? at(at(this.inputs, p), idx) : at(this.lastRealInput, p);
      at(this.applied, p)[idx] = inp;
      this.state = mixState(this.state, frame, p, inp);
    }
    this.save(frame + 1);
  }

  feed(slot: number, frame: number, input: N64Input): number {
    if (slot < 0 || slot >= this.numPlayers || frame < 0) return 0;
    const idx = frame % C_INPUT_RING;
    if (at(this.tag, slot)[idx] === frame) return 0;
    const inp = toC(input);
    at(this.tag, slot)[idx] = frame;
    at(this.inputs, slot)[idx] = inp;
    this.lastRealInput[slot] = inp;
    this.advance(slot);
    if (
      frame < this.currentFrame &&
      this.appliedTag[idx] === frame &&
      !sameInput(at(at(this.applied, slot), idx), inp)
    ) {
      if (this.pendingRollback < 0 || frame < this.pendingRollback) this.pendingRollback = frame;
      return 1;
    }
    return 0;
  }

  step(input: N64Input): number {
    const local = toC(input);
    const inputFrame = this.currentFrame + this.delay;
    const inIdx = inputFrame % C_INPUT_RING;
    if (at(this.tag, this.localSlot)[inIdx] !== inputFrame) {
      at(this.tag, this.localSlot)[inIdx] = inputFrame;
      at(this.inputs, this.localSlot)[inIdx] = local;
      this.lastRealInput[this.localSlot] = local;
      this.advance(this.localSlot);
    }
    if (this.pendingRollback >= 0 && this.pendingRollback < this.currentFrame) {
      const start = this.pendingRollback;
      this.pendingRollback = -1;
      const snap = at(this.snaps, start % C_SNAPSHOT_SLOTS);
      if (snap.frame !== start) return -2;
      this.state = snap.state;
      this.rollbackCount += 1;
      for (let f = start; f < this.currentFrame; f += 1) this.stepOne(f);
    }
    if (this.numPlayers > 1 && this.currentFrame - this.confirmedFrame() > EDGE_STALL_DEPTH) {
      this.edgeStallTicks += 1;
      return this.edgeStallTicks >= 600 ? KN_RB_STALLED_TIMEOUT : KN_RB_STALLED_EDGE;
    }
    this.edgeStallTicks = 0;
    this.stepOne(this.currentFrame);
    this.currentFrame += 1;
    return this.currentFrame;
  }

  rollbacks(): number {
    return this.rollbackCount;
  }

  sampleConfirmedHash(frame: number): number {
    const snap = this.snaps[frame % C_SNAPSHOT_SLOTS];
    return snap !== undefined && snap.frame === frame ? snap.state | 0 : 0;
  }
}

type InputGenerator = (slot: number, frame: number) => N64Input;

interface WorkloadSpec {
  readonly id: string;
  readonly label: string;
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly lossRate: number;
  readonly burstLen?: number;
  readonly delayFrames: number;
  readonly baselineM0TotalBps: number;
  readonly generateInput: InputGenerator;
}

interface QueuedPacket {
  readonly deliverAtMs: number;
  readonly seq: number;
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly kind: 'inputs' | 'control';
  readonly inputPayload?: Uint8Array;
  readonly controlPayload?: Uint8Array;
}

interface PeerBandwidthCounters {
  inputsBytes: number;
  inputsPackets: number;
  controlBytes: number;
  controlPackets: number;
  confirmedHashBytes: number;
  confirmedHashPackets: number;
  gapAskBytes: number;
  gapAskPackets: number;
}

export interface BandwidthWorkloadMetrics {
  readonly id: string;
  readonly label: string;
  readonly wireVersion: number;
  readonly frames: number;
  readonly simulatedSeconds: number;
  readonly delayFrames: number;
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly lossRate: number;
  readonly inputsBytesSent: number;
  readonly controlBytesSent: number;
  readonly totalBytesSent: number;
  readonly inputsBps: number;
  readonly controlBps: number;
  readonly totalBps: number;
  readonly baselineM0TotalBps: number;
  readonly reductionPct: number;
  readonly packetsPerSec: number;
  readonly bytesPerFrame: number;
  readonly inputsPacketsSent: number;
  readonly controlPacketsSent: number;
  readonly confirmedHashBytesSent: number;
  readonly confirmedHashPacketsSent: number;
  readonly gapAskBytesSent: number;
  readonly gapAskPacketsSent: number;
  readonly rollbacksP0: number;
}

function makeIdleInput(_slot: number, _frame: number): N64Input {
  return NEUTRAL_INPUT;
}

/**
 * Deterministic Smash 64 competitive gameplay mix:
 * - ~35% neutral frames (shield drop / landing / brief pauses)
 * - ~45% held directional / button-hold / single-edge presses (short-hop, dash, aerial holds)
 * - ~20% rapid stick/C-stick sweeps & button transitions
 */
function makeTypicalGameplayInput(slot: number, frame: number): N64Input {
  const f = frame + slot * 17;
  const phase = f % 20;
  if (phase < 7) return NEUTRAL_INPUT; // 35% neutral
  if (phase < 16) {
    // 45% held / periodic edges (8-frame dash or shield hold)
    const block = Math.floor(f / 8);
    const btn = block % 3 === 0 ? 0x0001 : block % 3 === 1 ? 0x1000 : 0x0002;
    const lx = block % 2 === 0 ? 80 : -80;
    return { buttons: btn, lx, ly: 0, cx: 0, cy: 0 };
  }
  // 20% multi-axis analog sweep + C-stick / button edges
  return {
    buttons: ((f * 7) & 0x0f) | ((f & 1) !== 0 ? 0x0800 : 0),
    lx: (((f * 29 + slot * 13) % 161) - 80) | 0,
    ly: (((f * 19 + slot * 7) % 161) - 80) | 0,
    cx: f % 4 === 0 ? 64 : 0,
    cy: f % 4 === 2 ? -64 : 0,
  };
}

/** Worst-case analog churn: unique stick + buttons on every single frame (forces all 8 RLE runs). */
function makeAnalogChurnInput(slot: number, frame: number): N64Input {
  const f = frame + slot * 31;
  return {
    buttons: ((f * 17 + 1) & 0x1fff) | 0x0001,
    lx: (((f * 37) % 255) - 128) | 0,
    ly: (((f * 53) % 255) - 128) | 0,
    cx: (((f * 11) % 255) - 128) | 0,
    cy: (((f * 23) % 255) - 128) | 0,
  };
}

function measureWorkload(spec: WorkloadSpec): BandwidthWorkloadMetrics {
  const rng = new SeededRng(0x5234_2026 ^ spec.id.length);
  const attemptId = 1;
  const mask = 0b11;
  const delay = Math.max(MIN_DELAY, Math.min(MAX_DELAY, spec.delayFrames));
  const oneWayMs = spec.rttMs / 2;

  let nowMs = 0;
  let seq = 0;
  const burstRemaining = [0, 0];
  const burstLen = Math.max(1, spec.burstLen ?? 1);
  const burstTriggerRate = burstLen > 1 ? spec.lossRate / burstLen : spec.lossRate;
  const queue: QueuedPacket[] = [];
  const nextTickAt = [0, 0];
  const readCount = [0, 0];
  const fails: string[] = [];
  const lastHashBySlot = new Map<number, number>();
  const hashFrames = [new Map<number, number>(), new Map<number, number>()];
  const txVerifyCtx: [InputDecodeContext, InputDecodeContext] = [
    createInputDecodeContext(),
    createInputDecodeContext(),
  ];
  const rxDecodeCtx: [InputDecodeContext, InputDecodeContext] = [
    createInputDecodeContext(),
    createInputDecodeContext(),
  ];

  const counters: [PeerBandwidthCounters, PeerBandwidthCounters] = [
    {
      inputsBytes: 0,
      inputsPackets: 0,
      controlBytes: 0,
      controlPackets: 0,
      confirmedHashBytes: 0,
      confirmedHashPackets: 0,
      gapAskBytes: 0,
      gapAskPackets: 0,
    },
    {
      inputsBytes: 0,
      inputsPackets: 0,
      controlBytes: 0,
      controlPackets: 0,
      confirmedHashBytes: 0,
      confirmedHashPackets: 0,
      gapAskBytes: 0,
      gapAskPackets: 0,
    },
  ];

  const cores = [
    new DeterministicRollbackCore(normalizeAttempt(mask, 0, delay, false)),
    new DeterministicRollbackCore(normalizeAttempt(mask, 1, delay, false)),
  ];

  const sendControlWire = (fromSlot: number, toSlot: number, msg: ControlMessage): void => {
    const validated = ControlMessageSchema.parse(msg);
    const controlBytes = encodeControlEnvelope(fromSlot, validated);
    const decodedCtrl = decodeControlEnvelope(controlBytes);
    assert.ok(decodedCtrl !== null && decodedCtrl.fromSlot === fromSlot, 'control envelope round-trip failed');
    const c = counters[fromSlot]!;
    c.controlBytes += controlBytes.byteLength;
    c.controlPackets += 1;
    if (validated.type === 'confirmed-hash') {
      c.confirmedHashBytes += controlBytes.byteLength;
      c.confirmedHashPackets += 1;
    } else if (validated.type === 'gap-ask') {
      c.gapAskBytes += controlBytes.byteLength;
      c.gapAskPackets += 1;
    }
    const deliverAtMs = nowMs + Math.max(0.5, oneWayMs);
    queue.push({ deliverAtMs, seq: ++seq, fromSlot, toSlot, kind: 'control', controlPayload: controlBytes });
  };

  const drivers: EngineDriver[] = [];
  for (let slot = 0; slot < 2; slot += 1) {
    const otherSlot = slot === 0 ? 1 : 0;
    const driver = new EngineDriver(
      cores[slot]!,
      {
        nowMs: () => nowMs,
        readLocalInput: () => {
          const n = readCount[slot]!;
          readCount[slot] = n + 1;
          return spec.generateInput(slot, n);
        },
        sendLocalInput: (pkt) => {
          const pktWire = pkt.nackMask
            ? {
                version: INPUT_WIRE_VERSION,
                attemptId: pkt.attemptId,
                slot: pkt.slot,
                startFrame: pkt.startFrame,
                ackFrame: pkt.ackFrame,
                frames: pkt.frames,
                nackMask: pkt.nackMask,
              }
            : {
                version: INPUT_WIRE_VERSION,
                attemptId: pkt.attemptId,
                slot: pkt.slot,
                startFrame: pkt.startFrame,
                ackFrame: pkt.ackFrame,
                frames: pkt.frames,
              };
          const payload = encodeInputPacket(pktWire, pkt.ext ? { ext: true } : undefined);
          // Verify lossless round-trip on every produced packet with dedicated sender context.
          const decoded = decodeInputPacket(payload, txVerifyCtx[slot]);
          assert.equal(decoded.ok, true);
          const wireBytes = SFU_SLOT_PREFIX_BYTES + payload.byteLength;
          const c = counters[slot]!;
          c.inputsBytes += wireBytes;
          c.inputsPackets += 1;

          if (burstRemaining[slot]! > 0) {
            burstRemaining[slot] = burstRemaining[slot]! - 1;
            return;
          }
          if (burstTriggerRate > 0 && rng.nextFloat() < burstTriggerRate) {
            if (burstLen > 1) burstRemaining[slot] = burstLen - 1;
            return;
          }
          const jitter = spec.jitterMs > 0 ? rng.nextInt(spec.jitterMs + 1) : 0;
          const deliverAtMs = nowMs + oneWayMs + jitter;
          const target = pkt.targetSlot ?? otherSlot;
          queue.push({
            deliverAtMs,
            seq: ++seq,
            fromSlot: slot,
            toSlot: target,
            kind: 'inputs',
            inputPayload: payload.slice(),
          });
        },
        onStepped: () => {},
        emitStats: (s) => {
          lastHashBySlot.set(slot, s.confirmedHash);
        },
        emitConfirmedHash: (id, frame, hash) => {
          hashFrames[slot]!.set(frame, hash >>> 0);
          const msg = ControlConfirmedHashSchema.parse({
            type: 'confirmed-hash',
            attemptId: id,
            slot,
            frame,
            rdramHash: hash >>> 0,
            cpuHash: 0,
          });
          sendControlWire(slot, otherSlot, msg);
        },
        emitGapAsk: (ask) => {
          const msg = ControlGapAskSchema.parse({
            type: 'gap-ask',
            attemptId: ask.attemptId,
            targetSlot: ask.targetSlot,
            fromFrame: ask.fromFrame,
            toFrame: ask.toFrame,
          });
          sendControlWire(slot, ask.targetSlot, msg);
        },
        emitStalled: () => {},
        emitStallCleared: () => {},
        fail: (code, message) => {
          fails.push(`P${slot}: ${code}: ${message}`);
        },
      },
      {
        attemptId,
        localSlot: slot,
        activeSlotMask: mask,
        delayFrames: delay,
        mode: 'rollback',
        stallTimeoutMs: 10_000,
      },
    );
    drivers.push(driver);
  }

  // Event-driven simulation at 0.5ms resolution until both peers finish TARGET_FRAMES.
  const maxSimMs = TARGET_FRAMES * (1000 / 60) + 15_000;
  while (
    (drivers[0]!.getSimFrame() < TARGET_FRAMES || drivers[1]!.getSimFrame() < TARGET_FRAMES) &&
    nowMs < maxSimMs &&
    fails.length === 0
  ) {
    // Deliver all due packets (ordered by deliverAtMs, then seq)
    queue.sort((a, b) => (a.deliverAtMs !== b.deliverAtMs ? a.deliverAtMs - b.deliverAtMs : a.seq - b.seq));
    while (queue.length > 0 && queue[0]!.deliverAtMs <= nowMs) {
      const item = queue.shift()!;
      const targetDriver = drivers[item.toSlot]!;
      if (item.kind === 'inputs' && item.inputPayload) {
        const decoded = decodeInputPacket(item.inputPayload, rxDecodeCtx[item.toSlot]);
        if (decoded.ok) {
          const p = decoded.packet;
          targetDriver.feedRemoteBatch(p.slot, p.startFrame, p.frames, p.ackFrame, p.nackMask);
        }
      } else if (item.kind === 'control' && item.controlPayload) {
        const decoded = decodeControlEnvelope(item.controlPayload);
        if (decoded && decoded.message.type === 'gap-ask') {
          targetDriver.handleGapAsk(
            decoded.fromSlot,
            decoded.message.targetSlot,
            decoded.message.fromFrame,
            decoded.message.toFrame,
          );
        }
      }
    }

    // Tick any due drivers
    for (let slot = 0; slot < 2; slot += 1) {
      if (nowMs >= nextTickAt[slot]! && drivers[slot]!.getSimFrame() < TARGET_FRAMES) {
        const wake = drivers[slot]!.tick();
        nextTickAt[slot] = nowMs + Math.max(1, wake);
      }
    }

    // Advance clock to next scheduled event (packet arrival or driver wake)
    let nextEventMs = Math.min(nextTickAt[0]!, nextTickAt[1]!);
    if (queue.length > 0) nextEventMs = Math.min(nextEventMs, queue[0]!.deliverAtMs);
    nowMs = Math.max(nowMs + 0.5, nextEventMs);
  }

  assert.equal(fails.length, 0, `${spec.id} failed: ${fails.join('; ')}`);
  assert.ok(
    drivers[0]!.getSimFrame() >= TARGET_FRAMES && drivers[1]!.getSimFrame() >= TARGET_FRAMES,
    `${spec.id} did not reach ${TARGET_FRAMES} frames (P0=${drivers[0]!.getSimFrame()}, P1=${drivers[1]!.getSimFrame()})`,
  );

  // Verify 100% deterministic hash equivalence on every shared confirmed-hash checkpoint.
  let compared = 0;
  for (const [frame, h0] of hashFrames[0]!) {
    const h1 = hashFrames[1]!.get(frame);
    if (h1 !== undefined) {
      assert.equal(h0, h1, `${spec.id} desync at frame ${frame}: P0=${h0} P1=${h1}`);
      compared += 1;
    }
  }
  assert.ok(compared >= 100, `${spec.id} expected >=100 confirmed hash checkpoints, got ${compared}`);

  const p0 = counters[0];
  const simSec = DURATION_SEC;
  const totalBytesSent = p0.inputsBytes + p0.controlBytes;
  const totalBps = Number((totalBytesSent / simSec).toFixed(2));
  const reductionPct = Number(((1 - totalBps / spec.baselineM0TotalBps) * 100).toFixed(2));
  return {
    id: spec.id,
    label: spec.label,
    wireVersion: INPUT_WIRE_VERSION,
    frames: TARGET_FRAMES,
    simulatedSeconds: Number(simSec.toFixed(2)),
    delayFrames: delay,
    rttMs: spec.rttMs,
    jitterMs: spec.jitterMs,
    lossRate: spec.lossRate,
    inputsBytesSent: p0.inputsBytes,
    controlBytesSent: p0.controlBytes,
    totalBytesSent,
    inputsBps: Number((p0.inputsBytes / simSec).toFixed(2)),
    controlBps: Number((p0.controlBytes / simSec).toFixed(2)),
    totalBps,
    baselineM0TotalBps: spec.baselineM0TotalBps,
    reductionPct,
    packetsPerSec: Number(((p0.inputsPackets + p0.controlPackets) / simSec).toFixed(2)),
    bytesPerFrame: Number((totalBytesSent / TARGET_FRAMES).toFixed(3)),
    inputsPacketsSent: p0.inputsPackets,
    controlPacketsSent: p0.controlPackets,
    confirmedHashBytesSent: p0.confirmedHashBytes,
    confirmedHashPacketsSent: p0.confirmedHashPackets,
    gapAskBytesSent: p0.gapAskBytes,
    gapAskPacketsSent: p0.gapAskPackets,
    rollbacksP0: cores[0]!.rollbackCount,
  };
}

const WORKLOADS: readonly WorkloadSpec[] = [
  {
    id: 'idle_0ms',
    label: 'Idle / Held Neutral (0 ms RTT)',
    rttMs: 0,
    jitterMs: 0,
    lossRate: 0,
    delayFrames: 1,
    baselineM0TotalBps: 1678.72,
    generateInput: makeIdleInput,
  },
  {
    id: 'idle_60ms',
    label: 'Idle / Held Neutral (60 ms RTT)',
    rttMs: 60,
    jitterMs: 0,
    lossRate: 0,
    delayFrames: 1,
    baselineM0TotalBps: 1678.72,
    generateInput: makeIdleInput,
  },
  {
    id: 'typical_gameplay',
    label: 'Typical Competitive Gameplay (60 ms RTT, 10 ms jitter, 0% loss)',
    rttMs: 60,
    jitterMs: 10,
    lossRate: 0,
    delayFrames: 1,
    baselineM0TotalBps: 2705.0,
    generateInput: makeTypicalGameplayInput,
  },
  {
    id: 'analog_churn',
    label: 'Worst-Case Analog Churn (60 ms RTT, 0% loss)',
    rttMs: 60,
    jitterMs: 0,
    lossRate: 0,
    delayFrames: 1,
    baselineM0TotalBps: 4615.85,
    generateInput: makeAnalogChurnInput,
  },
  {
    id: 'lossy_gameplay',
    label: 'Lossy Gameplay (Typical @ 60 ms RTT, 10 ms jitter, 3% uniform loss)',
    rttMs: 60,
    jitterMs: 10,
    lossRate: 0.03,
    delayFrames: 1,
    baselineM0TotalBps: 2705.0,
    generateInput: makeTypicalGameplayInput,
  },
  {
    id: 'lossy_burst_gameplay',
    label: 'Lossy Burst Gameplay (Typical @ 60 ms RTT, 10 ms jitter, 3% burst loss)',
    rttMs: 60,
    jitterMs: 10,
    lossRate: 0.03,
    burstLen: 3,
    delayFrames: 1,
    baselineM0TotalBps: 2740.08,
    generateInput: makeTypicalGameplayInput,
  },
];

test('R4 network bandwidth benchmark: >=80% total byte reduction across all workloads vs M0 baseline', () => {
  const results: BandwidthWorkloadMetrics[] = [];
  for (const spec of WORKLOADS) {
    const metrics = measureWorkload(spec);
    assert.ok(metrics.inputsBytesSent > 0, `${spec.id}: expected positive inputsBytesSent`);
    assert.ok(metrics.controlBytesSent > 0, `${spec.id}: expected positive controlBytesSent`);
    assert.equal(metrics.totalBytesSent, metrics.inputsBytesSent + metrics.controlBytesSent);
    results.push(metrics);
  }

  console.log(JSON.stringify({ benchmark: 'r4_network_bandwidth', results }, null, 2));

  for (const metrics of results) {
    assert.ok(
      metrics.reductionPct >= 80,
      `${metrics.id}: expected >=80% reduction vs M0 (${metrics.baselineM0TotalBps} B/s), got ${metrics.totalBps} B/s (${metrics.reductionPct}%)`,
    );
  }

  const lossyUniform = results.find((r) => r.id === 'lossy_gameplay');
  assert.ok(lossyUniform && lossyUniform.gapAskPacketsSent > 0, 'lossy_gameplay must exercise gap-ask recovery');
  const lossyBurst = results.find((r) => r.id === 'lossy_burst_gameplay');
  assert.ok(lossyBurst && lossyBurst.gapAskPacketsSent > 0, 'lossy_burst_gameplay must exercise gap-ask recovery');
});
