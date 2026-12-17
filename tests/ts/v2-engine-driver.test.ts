import assert from 'node:assert/strict';
import test from 'node:test';
import { EDGE_STALL_DEPTH, MAX_DELAY, MIN_DELAY, REDUNDANCY_K } from '../../shared/constants.ts';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import { ConfirmedTracker } from '../../web/netcode/confirmed-tracker.ts';
import {
  EngineDriver,
  KN_RB_STALLED_EDGE,
  KN_RB_STALLED_TIMEOUT,
  normalizeAttempt,
  type CoreBridge,
  type DriverConfig,
  type DriverHost,
  type NormalizedAttempt,
} from '../../web/workers/engine-driver.ts';
import type { AttemptMode } from '../../web/workers/worker-protocol.ts';

// ---------------------------------------------------------------------------------------------------------------------
// Fake C engine: mirrors core/kn_rollback.c + core/kn_wasm_bridge.c semantics (kn_rb_init neutral seed of [0, delay) for
// every slot < num_players, 256-entry frame-tagged input ring, advance_contiguous, compute_confirmed_frame over ALL
// slots < num_players, 7-frame edge stall returning -5 then -6 after the C tick budget, pending rollback when a real
// input differs from the applied one, 12-slot snapshot ring). The "emulated state" is a hash chained over every applied
// input, so two engines that applied identical inputs have identical states.
// ---------------------------------------------------------------------------------------------------------------------
const C_INPUT_RING = 256;
const C_SNAPSHOT_SLOTS = 12;
const C_MAX_PLAYERS = 4;
const C_EDGE_STALL_MAX_TICKS = 600;

function at<T>(items: readonly T[], index: number): T {
  const v = items[index];
  if (v === undefined) throw new RangeError(`index ${index} out of range (${items.length})`);
  return v;
}

/** The scalar bridge marshals buttons as (uint16) and axes as (int8). */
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

function mix(state: number, frame: number, slot: number, i: N64Input): number {
  let h = state ^ Math.imul(frame + 1, 0x9e3779b1) ^ Math.imul(slot + 1, 0x85ebca6b);
  for (const v of [i.buttons, i.lx, i.ly, i.cx, i.cy]) {
    h = Math.imul(h ^ (v & 0xffff), 0x01000193);
    h ^= h >>> 15;
  }
  return h | 0;
}

class FakeCEngine implements CoreBridge {
  readonly numPlayers: number;
  readonly localSlot: number;
  readonly delay: number;
  currentFrame = 0;
  rollbackCount = 0;
  stepCalls = 0;
  stalledEdgeReturns = 0;
  stalledTimeoutReturns = 0;
  firstStallAtMs: number | null = null;
  forcedStepResult: number | null = null;
  readonly feedLog: Array<{ slot: number; frame: number; input: N64Input }> = [];
  private readonly nowMs: () => number;
  private readonly edgeStallMaxTicks: number;
  private readonly streamingHost: boolean;
  private pendingRollback = -1;
  private edgeStallTicks = 0;
  private state = 0x811c9dc5 | 0;
  private readonly tag: Int32Array[] = [];
  private readonly inputs: N64Input[][] = [];
  private readonly applied: N64Input[][] = [];
  private readonly appliedTag = new Int32Array(C_INPUT_RING).fill(-1);
  private readonly highest = new Int32Array(C_MAX_PLAYERS).fill(-1);
  private readonly lastRealFrame = new Int32Array(C_MAX_PLAYERS).fill(-1);
  private readonly sealedAt = new Int32Array(C_MAX_PLAYERS).fill(-1);
  private readonly lastRealInput: N64Input[] = [NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT];
  private readonly snaps: Array<{ frame: number; state: number }> = [];

  constructor(
    attempt: NormalizedAttempt,
    nowMs: () => number,
    edgeStallMaxTicks = C_EDGE_STALL_MAX_TICKS,
    streamingHost = false,
  ) {
    const { numPlayers, localSlot, delayFrames } = attempt;
    // kn_rb_init argument validation: the worker must hand over NORMALIZED values.
    assert.ok(numPlayers >= 1 && numPlayers <= C_MAX_PLAYERS, 'kn_rb_init: num_players');
    assert.ok(localSlot >= 0 && localSlot < numPlayers, 'kn_rb_init: local_slot');
    assert.ok(numPlayers > 1 || delayFrames === 0, 'kn_rb_init: solo delay must be 0');
    assert.ok(
      numPlayers === 1 ||
        (streamingHost && delayFrames === 0) ||
        (delayFrames >= MIN_DELAY && delayFrames <= MAX_DELAY),
      'kn_rb_init: delay range',
    );
    this.numPlayers = numPlayers;
    this.localSlot = localSlot;
    this.delay = delayFrames;
    this.nowMs = nowMs;
    this.edgeStallMaxTicks = edgeStallMaxTicks;
    this.streamingHost = streamingHost;
    for (let p = 0; p < C_MAX_PLAYERS; p += 1) {
      this.tag.push(new Int32Array(C_INPUT_RING).fill(-1));
      this.inputs.push(Array.from({ length: C_INPUT_RING }, () => NEUTRAL_INPUT));
      this.applied.push(Array.from({ length: C_INPUT_RING }, () => NEUTRAL_INPUT));
    }
    for (let f = 0; f < delayFrames; f += 1) {
      for (let p = 0; p < numPlayers; p += 1) at(this.tag, p)[f % C_INPUT_RING] = f;
    }
    for (let p = 0; p < numPlayers; p += 1) this.advance(p);
    for (let i = 0; i < C_SNAPSHOT_SLOTS; i += 1) this.snaps.push({ frame: -1, state: 0 });
    this.save(0);
  }

  contiguous(slot: number): number {
    return this.highest[slot] ?? -1;
  }

  getHighestContiguous(slot: number): number {
    return this.contiguous(slot);
  }

  sealSlot(slot: number, sealFrame: number): number {
    if (slot < 0 || slot >= this.numPlayers || sealFrame < 0) return -2;
    if ((this.sealedAt[slot] ?? -1) >= 0) return this.sealedAt[slot] === sealFrame ? 0 : -2;
    this.sealedAt[slot] = sealFrame;
    for (let i = 0; i < C_INPUT_RING; i += 1) {
      if ((at(this.tag, slot)[i] ?? -1) >= sealFrame) at(this.tag, slot)[i] = -1;
    }
    if ((this.highest[slot] ?? -1) >= sealFrame) this.highest[slot] = sealFrame - 1;
    return 0;
  }

  /** compute_confirmed_frame: min over ALL unsealed/incomplete slots < num_players. */
  confirmedFrame(): number {
    let c = Number.MAX_SAFE_INTEGER;
    for (let p = 0; p < this.numPlayers; p += 1) {
      const seal = this.sealedAt[p] ?? -1;
      const contig = this.contiguous(p);
      if (seal >= 0 && contig >= seal - 1) continue;
      c = Math.min(c, contig);
    }
    return c === Number.MAX_SAFE_INTEGER ? this.contiguous(this.localSlot) : c;
  }

  private advance(slot: number): void {
    for (;;) {
      const next = this.contiguous(slot) + 1;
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
      const seal = this.sealedAt[p] ?? -1;
      const real = at(this.tag, p)[idx] === frame;
      const inp =
        seal >= 0 && frame >= seal ? NEUTRAL_INPUT : real ? at(at(this.inputs, p), idx) : at(this.lastRealInput, p);
      at(this.applied, p)[idx] = inp;
      this.state = mix(this.state, frame, p, inp);
    }
    this.save(frame + 1);
  }

  feed(slot: number, frame: number, input: N64Input): number {
    this.feedLog.push({ slot, frame, input });
    if (slot < 0 || slot >= this.numPlayers || frame < 0) return 0;
    if ((this.sealedAt[slot] ?? -1) >= 0 && frame >= (this.sealedAt[slot] ?? -1)) return 0;
    const idx = frame % C_INPUT_RING;
    if (at(this.tag, slot)[idx] === frame) return 0;
    const inp = toC(input);
    at(this.tag, slot)[idx] = frame;
    at(this.inputs, slot)[idx] = inp;
    if (frame > (this.lastRealFrame[slot] ?? -1)) {
      this.lastRealFrame[slot] = frame;
      this.lastRealInput[slot] = inp;
    }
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
    this.stepCalls += 1;
    if (this.forcedStepResult !== null) return this.forcedStepResult;
    const local = toC(input);
    const inputFrame = this.currentFrame + this.delay;
    const inIdx = inputFrame % C_INPUT_RING;
    if (at(this.tag, this.localSlot)[inIdx] !== inputFrame) {
      at(this.tag, this.localSlot)[inIdx] = inputFrame;
      at(this.inputs, this.localSlot)[inIdx] = local;
      if (inputFrame > (this.lastRealFrame[this.localSlot] ?? -1)) {
        this.lastRealFrame[this.localSlot] = inputFrame;
        this.lastRealInput[this.localSlot] = local;
      }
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
    if (this.numPlayers > 1 && !this.streamingHost && this.currentFrame - this.confirmedFrame() > EDGE_STALL_DEPTH) {
      this.firstStallAtMs ??= this.nowMs();
      this.edgeStallTicks += 1;
      if (this.edgeStallTicks >= this.edgeStallMaxTicks) {
        this.stalledTimeoutReturns += 1;
        return KN_RB_STALLED_TIMEOUT;
      }
      this.stalledEdgeReturns += 1;
      return KN_RB_STALLED_EDGE;
    }
    this.edgeStallTicks = 0;
    this.stepOne(this.currentFrame);
    this.currentFrame += 1;
    return this.currentFrame;
  }

  rollbacks(): number {
    return this.rollbackCount;
  }

  /** The real export returns an int32 (uint32 reinterpreted), which is why the driver must `>>> 0` it. */
  sampleConfirmedHash(frame: number): number {
    const snap = this.snaps[frame % C_SNAPSHOT_SLOTS];
    return snap !== undefined && snap.frame === frame ? snap.state | 0 : 0;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Rig: fake clock + fake engine + EngineDriver wired through a recording DriverHost.
// ---------------------------------------------------------------------------------------------------------------------
type Mutants = Pick<
  DriverConfig,
  'mutantSkipLockstepGate' | 'mutantSkipVacantFeed' | 'mutantSkipBootstrapSeed' | 'mutantSkipGgpoThrottle'
>;
type Packet = {
  attemptId: number;
  slot: number;
  startFrame: number;
  ackFrame: number;
  frames: readonly N64Input[];
  targetSlot?: number;
};
type GapAskMsg = { attemptId: number; targetSlot: number; fromFrame: number; toFrame: number; atMs: number };
type StatsMsg = Parameters<DriverHost['emitStats']>[0];

interface RigOptions {
  mode: AttemptMode;
  mask: number;
  localSlot?: number;
  delay?: number;
  streamingHost?: boolean;
  stallTimeoutMs?: number;
  tailWaitTimeoutMs?: number;
  edgeStallMaxTicks?: number;
  mutant?: Mutants;
  wrapBridge?: (engine: FakeCEngine) => CoreBridge;
  localInput?: (n: number) => N64Input;
}

interface Rig {
  clock: { now: number };
  engine: FakeCEngine;
  driver: EngineDriver;
  attempt: NormalizedAttempt;
  delay: number;
  sent: Array<Packet & { atMs: number }>;
  gapAsks: GapAskMsg[];
  stats: Array<StatsMsg & { expectedHash: number; expectedRollbacks: number }>;
  notices: Array<{ slots: readonly number[]; elapsedMs: number; atMs: number }>;
  cleared: number[];
  fails: Array<{ code: string; message: string; atMs: number }>;
  stepped: number[];
  reads: { count: number };
  hooks: { onStepped?: (simFrame: number) => void };
  fed: Map<number, number>;
}

function peerInput(slot: number, frame: number): N64Input {
  return {
    buttons: ((frame * 13 + slot * 5) % 61) * 3 + 1,
    lx: ((frame * 7 + slot) % 90) - 45,
    ly: (frame * 3) % 40,
    cx: (frame % 5) * 10,
    cy: -slot * 3,
  };
}

function defaultLocalInput(n: number): N64Input {
  return { buttons: n + 1, lx: ((n * 3) % 100) - 50, ly: 0, cx: 0, cy: 0 };
}

function makeRig(opts: RigOptions): Rig {
  const clock = { now: 0 };
  const localSlot = opts.localSlot ?? 0;
  const delay = opts.delay ?? 2;
  const streamingHost = opts.streamingHost === true;
  const attempt = normalizeAttempt(opts.mask, localSlot, delay, streamingHost);
  const engine = new FakeCEngine(attempt, () => clock.now, opts.edgeStallMaxTicks, streamingHost);
  const rec: Pick<
    Rig,
    'sent' | 'gapAsks' | 'stats' | 'notices' | 'cleared' | 'fails' | 'stepped' | 'reads' | 'hooks' | 'fed'
  > = {
    sent: [],
    gapAsks: [],
    stats: [],
    notices: [],
    cleared: [],
    fails: [],
    stepped: [],
    reads: { count: 0 },
    hooks: {},
    fed: new Map(),
  };
  const localInput = opts.localInput ?? defaultLocalInput;
  const cfg: DriverConfig = {
    attemptId: 7,
    localSlot,
    activeSlotMask: opts.mask,
    delayFrames: delay,
    mode: opts.mode,
    ...opts.mutant,
  };
  if (opts.stallTimeoutMs !== undefined) cfg.stallTimeoutMs = opts.stallTimeoutMs;
  if (opts.tailWaitTimeoutMs !== undefined) cfg.tailWaitTimeoutMs = opts.tailWaitTimeoutMs;
  if (streamingHost) cfg.streamingHost = true;
  const bridge: CoreBridge = opts.wrapBridge ? opts.wrapBridge(engine) : engine;
  const driver = new EngineDriver(
    bridge,
    {
      nowMs: () => clock.now,
      readLocalInput: () => localInput(rec.reads.count++),
      sendLocalInput: (p) => rec.sent.push({ ...p, atMs: clock.now }),
      onStepped: (simFrame) => {
        rec.stepped.push(simFrame);
        rec.hooks.onStepped?.(simFrame);
      },
      emitStats: (s) =>
        rec.stats.push({
          ...s,
          expectedHash: engine.sampleConfirmedHash(s.confirmedFrame) >>> 0,
          expectedRollbacks: engine.rollbackCount,
        }),
      emitGapAsk: (p) => rec.gapAsks.push({ ...p, atMs: clock.now }),
      emitStalled: (slots, elapsedMs) => rec.notices.push({ slots, elapsedMs, atMs: clock.now }),
      emitStallCleared: () => rec.cleared.push(clock.now),
      fail: (code, message) => rec.fails.push({ code, message, atMs: clock.now }),
    },
    cfg,
  );
  return { clock, engine, driver, attempt, delay: attempt.delayFrames, ...rec };
}

/** Emulates the worker's setTimeout scheduler: wake exactly when the driver asks (min 1 ms). */
function runFor(rig: Rig, ms: number, beforeTick?: (rig: Rig) => void): void {
  const end = rig.clock.now + ms;
  while (rig.clock.now < end && !rig.driver.isStopped()) {
    beforeTick?.(rig);
    rig.clock.now += Math.max(1, rig.driver.tick());
  }
}

/** Delivers `slot`'s real inputs for frames [next, upTo] (a peer's first authored frame is `delay`). */
function deliver(rig: Rig, slot: number, upTo: number): void {
  for (let f = rig.fed.get(slot) ?? rig.delay; f <= upTo; f += 1) {
    rig.driver.feedRemote(slot, f, peerInput(slot, f));
    rig.fed.set(slot, f + 1);
  }
}

/** A perfectly synced peer whose inputs arrive `lag` frames late. */
function autoPeers(lag: number): (rig: Rig) => void {
  return (rig) => {
    for (const slot of rig.attempt.activeSlots) {
      if (slot !== rig.attempt.localSlot) deliver(rig, slot, rig.driver.getSimFrame() + rig.delay - lag);
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// normalizeAttempt
// ---------------------------------------------------------------------------------------------------------------------
test('normalizeAttempt: a single participant is SOLO (slot remapped to 0, delay 0, no vacants)', () => {
  assert.deepEqual(normalizeAttempt(0b0100, 2, 7), {
    numPlayers: 1,
    localSlot: 0,
    delayFrames: 0,
    activeSlots: [0],
    vacantSlots: [],
  });
  assert.deepEqual(normalizeAttempt(0b0001, 0, 1).delayFrames, 0);
});

test('normalizeAttempt: gaps below the highest set bit are vacant slots; numPlayers = highest bit + 1', () => {
  assert.deepEqual(normalizeAttempt(0b0101, 0, 3), {
    numPlayers: 3,
    localSlot: 0,
    delayFrames: 3,
    activeSlots: [0, 2],
    vacantSlots: [1],
  });
  assert.deepEqual(normalizeAttempt(0b1011, 1, 2), {
    numPlayers: 4,
    localSlot: 1,
    delayFrames: 2,
    activeSlots: [0, 1, 3],
    vacantSlots: [2],
  });
  assert.deepEqual(normalizeAttempt(0b1001, 3, 2).vacantSlots, [1, 2]);
  assert.deepEqual(normalizeAttempt(0b1111, 2, 2).vacantSlots, []);
  assert.equal(normalizeAttempt(0b0110, 2, 2).numPlayers, 3);
});

test('normalizeAttempt: delay is clamped to [MIN_DELAY, MAX_DELAY] for multiplayer', () => {
  assert.equal(normalizeAttempt(0b11, 0, 0).delayFrames, MIN_DELAY);
  assert.equal(normalizeAttempt(0b11, 0, -5).delayFrames, MIN_DELAY);
  assert.equal(normalizeAttempt(0b11, 0, 99).delayFrames, MAX_DELAY);
  assert.equal(normalizeAttempt(0b11, 0, Number.POSITIVE_INFINITY).delayFrames, MAX_DELAY);
  assert.equal(normalizeAttempt(0b11, 0, 5).delayFrames, 5);
  assert.equal(normalizeAttempt(0b11, 0, 5.9).delayFrames, 5);
  assert.throws(() => normalizeAttempt(0b11, 0, Number.NaN), RangeError);
});

test('normalizeAttempt: local slot outside the mask, or a bad mask, is a RangeError', () => {
  assert.throws(() => normalizeAttempt(0b0110, 0, 2), RangeError);
  assert.throws(() => normalizeAttempt(0b0010, 0, 2), RangeError, 'solo local slot must also be in the mask');
  assert.throws(() => normalizeAttempt(0b0011, 4, 2), RangeError);
  assert.throws(() => normalizeAttempt(0b0011, -1, 2), RangeError);
  assert.throws(() => normalizeAttempt(0, 0, 2), RangeError);
  assert.throws(() => normalizeAttempt(0b10000, 0, 2), RangeError);
  assert.throws(() => normalizeAttempt(1.5, 0, 2), RangeError);
});

// ---------------------------------------------------------------------------------------------------------------------
// K4 oracles. Each oracle runs against the real driver (must pass) and against a mutated driver (must fail RED with an
// AssertionError, not some incidental crash).
// ---------------------------------------------------------------------------------------------------------------------

/** Bootstrap: the C engine seeds [0, delay) neutral; the driver must agree, in tracker and in observable behaviour. */
function assertBootstrapSeedOracle(mutant: Mutants = {}): void {
  const delay = 3;
  const classic = makeRig({ mode: 'lockstep', mask: 0b11, delay, mutant });
  runFor(classic, 500);
  assert.equal(
    classic.driver.getSimFrame(),
    delay,
    'Classic with no remote input must step exactly `delay` bootstrap frames, then stall',
  );
  assert.equal(classic.driver.isStalled(), true, 'Classic must be stalled after the bootstrap frames');
  assert.equal(classic.driver.getBootstrapSeedFrame(), delay - 1, 'tracker seed must be delay - 1');
  assert.equal(classic.engine.contiguous(1), delay - 1, 'fake C model seeds [0, delay) too');
  deliver(classic, 1, delay); // the remote peer's first authored frame is tagged `delay`
  runFor(classic, 100);
  assert.equal(classic.driver.getSimFrame(), delay + 1, 'the first real remote frame buys exactly one more step');

  const rollback = makeRig({ mode: 'rollback', mask: 0b11, delay, mutant });
  runFor(rollback, 40);
  assert.equal(
    rollback.sent[0]?.ackFrame,
    delay - 1,
    'the ack of a peer that has sent nothing yet is the bootstrap seed (delay - 1)',
  );
}

/** Classic gate: never step ahead of a missing remote input, and therefore never roll back. */
function assertLockstepGateOracle(mutant: Mutants = {}): void {
  const delay = 2;
  const rig = makeRig({ mode: 'lockstep', mask: 0b11, delay, mutant });
  const delivered = new Set<number>();
  rig.hooks.onStepped = (simFrame) => {
    const f = simFrame - 1;
    assert.ok(f < delay || delivered.has(f), `Classic stepped frame ${f} without its remote input`);
  };
  const give = (f: number): void => {
    delivered.add(f);
    rig.driver.feedRemote(1, f, peerInput(1, f));
  };

  runFor(rig, 300); // nothing delivered
  assert.equal(rig.driver.getSimFrame(), delay, 'only the bootstrap frames may run with no remote input');

  for (let k = 0; k < 20; k += 1) {
    give(delay + k);
    runFor(rig, 50);
    assert.equal(rig.driver.getSimFrame(), delay + k + 1, `each delivered frame buys exactly one step (k=${k})`);
  }
  for (let f = delay + 20; f < delay + 80; f += 1) give(f);
  runFor(rig, 2000);
  assert.equal(rig.driver.getSimFrame(), delay + 80, 'a burst of inputs is consumed, never overrun');
  assert.equal(rig.engine.rollbackCount, 0, 'Classic must never roll back');
  assert.equal(rig.fails.length, 0, 'Classic must not trip its own invariant');
}

/** Vacant slot (mask bit clear below numPlayers) must be fed neutral input or the C confirmed frame never advances. */
function assertVacantSlotOracle(mutant: Mutants = {}): void {
  for (const mode of ['rollback', 'lockstep'] as const) {
    const rig = makeRig({ mode, mask: 0b101, localSlot: 0, delay: 2, mutant });
    assert.deepEqual(rig.attempt.vacantSlots, [1]);
    assert.equal(rig.attempt.numPlayers, 3);
    const peers = autoPeers(1);
    while (rig.driver.getSimFrame() < 600 && !rig.driver.isStopped() && rig.clock.now < 30_000) {
      runFor(rig, 20, peers);
    }
    assert.equal(rig.fails.length, 0, `${mode}: 3-player room with slot 1 vacant must never deadlock/fail`);
    assert.equal(rig.driver.getSimFrame(), 600, `${mode}: must run 600 frames`);
    assert.ok(rig.engine.contiguous(1) >= 600, `${mode}: vacant slot must have been fed neutral input all the way`);
  }
}

test('K4 mutantSkipBootstrapSeed: real driver passes the oracle, mutated driver fails RED', () => {
  assertBootstrapSeedOracle();
  assert.throws(() => assertBootstrapSeedOracle({ mutantSkipBootstrapSeed: true }), assert.AssertionError);
});

test('K4 mutantSkipLockstepGate: real driver passes the oracle, mutated driver fails RED', () => {
  assertLockstepGateOracle();
  assert.throws(() => assertLockstepGateOracle({ mutantSkipLockstepGate: true }), assert.AssertionError);
});

test('K4 mutantSkipVacantFeed: real driver passes the oracle, mutated driver fails RED', () => {
  assertVacantSlotOracle();
  assert.throws(() => assertVacantSlotOracle({ mutantSkipVacantFeed: true }), assert.AssertionError);
});

// ---------------------------------------------------------------------------------------------------------------------
// Bootstrap, Classic gate, rollback edge
// ---------------------------------------------------------------------------------------------------------------------
test('bootstrap seed: tracker seed is delay - 1 for every delay (solo is -1) and agrees with the fake C engine', () => {
  for (const delay of [MIN_DELAY, 2, 5, MAX_DELAY]) {
    const rig = makeRig({ mode: 'rollback', mask: 0b111, delay });
    assert.equal(rig.driver.getBootstrapSeedFrame(), delay - 1);
    for (const slot of [0, 1, 2]) assert.equal(rig.engine.contiguous(slot), delay - 1, `C seeds slot ${slot}`);
  }
  const solo = makeRig({ mode: 'rollback', mask: 0b1, delay: 6 });
  assert.equal(solo.driver.getBootstrapSeedFrame(), -1);
  assert.equal(solo.engine.contiguous(0), -1);
});

test('Classic with no remote input: exactly `delay` frames step, then it stalls (C never reaches its edge stall)', () => {
  for (const delay of [1, 4, 9]) {
    const rig = makeRig({ mode: 'lockstep', mask: 0b11, delay });
    runFor(rig, 600);
    assert.equal(rig.driver.getSimFrame(), delay);
    assert.equal(rig.driver.isStalled(), true);
    assert.equal(rig.engine.stalledEdgeReturns, 0, 'the gate stalls before the C engine is asked to step');
    assert.equal(rig.engine.stepCalls, delay);
  }
});

test('Classic gate: rollbacks stay 0 even when the real remote input differs from any prediction', () => {
  const rig = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  runFor(rig, 3000, autoPeers(1));
  assert.ok(rig.driver.getSimFrame() > 150);
  assert.equal(rig.engine.rollbackCount, 0);
  assert.equal(rig.fails.length, 0);
});

test('Classic invariant: a bridge that reports a rollback fails with classic-rollback-invariant and stops the loop', () => {
  const wrap = (engine: FakeCEngine): CoreBridge => ({
    step: (i) => engine.step(i),
    feed: (s, f, i) => engine.feed(s, f, i),
    rollbacks: () => 1,
    sampleConfirmedHash: (f) => engine.sampleConfirmedHash(f),
  });
  const classic = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2, wrapBridge: wrap });
  runFor(classic, 500, autoPeers(1));
  assert.equal(classic.fails.length, 1);
  assert.equal(classic.fails[0]?.code, 'classic-rollback-invariant');
  assert.equal(classic.driver.isStopped(), true);
  const calls = classic.engine.stepCalls;
  runFor(classic, 500);
  assert.equal(classic.engine.stepCalls, calls, 'a failed driver never steps again');

  const rollback = makeRig({ mode: 'rollback', mask: 0b11, delay: 2, wrapBridge: wrap });
  runFor(rollback, 500, autoPeers(1));
  assert.equal(rollback.fails.length, 0, 'rollbacks are normal in rollback mode');
});

test('rollback mode: steps through the C edge-stall boundary (7 + delay frames), then each remote frame buys one step', () => {
  const delay = 6; // delay + 2 = 8 > EDGE_STALL_DEPTH (7), so C edge stall triggers before GGPO hard throttle
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay });
  runFor(rig, 400);
  assert.equal(rig.driver.getSimFrame(), EDGE_STALL_DEPTH + delay, 'frames 0..6+delay step, frame 7+delay stalls');
  assert.equal(rig.driver.isStalled(), true);
  assert.ok(rig.engine.stalledEdgeReturns > 0);
  assert.equal(rig.engine.rollbackCount, 0);

  // Real inputs that differ from the predicted (neutral / repeat-last) input schedule a rollback each.
  for (let k = 0; k < 4; k += 1) {
    deliver(rig, 1, delay + k);
    runFor(rig, 100);
    assert.equal(rig.driver.getSimFrame(), EDGE_STALL_DEPTH + delay + k + 1, `remote frame ${delay + k} buys one step`);
    assert.equal(rig.engine.rollbackCount, k + 1, 'each mispredicted frame rolls back once');
  }
  // An input identical to the prediction (repeat of the previous real input) needs no rollback.
  rig.driver.feedRemote(1, delay + 4, peerInput(1, delay + 3));
  runFor(rig, 100);
  assert.equal(rig.driver.getSimFrame(), EDGE_STALL_DEPTH + delay + 5);
  assert.equal(rig.engine.rollbackCount, 4);
  assert.equal(rig.fails.length, 0);
  assert.equal(rig.stepped.at(-1), rig.driver.getSimFrame());
});

test('vacant slot: the driver feeds every frame in (lastFed, simFrame + delay] exactly once, as neutral input', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b101, localSlot: 0, delay: 3 });
  runFor(rig, 200, autoPeers(1));
  const frames = rig.engine.feedLog.filter((e) => e.slot === 1).map((e) => e.frame);
  assert.ok(frames.length > 5);
  frames.forEach((f, i) => assert.equal(f, 3 + i, 'contiguous from `delay` (C seeded [0, delay)), no duplicates'));
  const fedTo = Math.max(...frames);
  const sim = rig.driver.getSimFrame();
  assert.ok(fedTo === sim + 3 - 1 || fedTo === sim + 3, `fed up to simFrame + delay (fed to ${fedTo}, sim ${sim})`);
});

test('feedRemote ignores slots that are not active remotes and de-duplicates frames', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b101, localSlot: 0, delay: 2 });
  const before = rig.engine.feedLog.length;
  rig.driver.feedRemote(0, 5, peerInput(0, 5)); // own slot
  rig.driver.feedRemote(1, 5, peerInput(1, 5)); // vacant slot
  rig.driver.feedRemote(3, 5, peerInput(3, 5)); // beyond numPlayers
  rig.driver.feedRemote(-1, 5, peerInput(0, 5));
  assert.equal(rig.engine.feedLog.length, before, 'ignored slots never reach the bridge');
  rig.driver.feedRemote(2, 5, peerInput(2, 5));
  rig.driver.feedRemote(2, 5, peerInput(2, 5));
  assert.equal(rig.engine.feedLog.length, before + 1, 'duplicate remote frame is not fed twice');
  assert.equal(rig.engine.feedLog.at(-1)?.slot, 2);
});

test('fatal engine codes fail with step-failed and stop the loop', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  runFor(rig, 100, autoPeers(1));
  const sim = rig.driver.getSimFrame();
  rig.engine.forcedStepResult = -4;
  runFor(rig, 100, autoPeers(1));
  assert.equal(rig.fails.length, 1);
  assert.equal(rig.fails[0]?.code, 'step-failed');
  assert.match(rig.fails[0]?.message ?? '', /code -4/);
  assert.equal(rig.driver.getSimFrame(), sim);
  assert.equal(rig.driver.isStopped(), true);
  assert.equal(rig.cleared.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// Wall-clock stall deadline
// ---------------------------------------------------------------------------------------------------------------------
test('stall deadline is wall-clock: -5 and -6 both mean stalled; notices every 1000 ms; fail at 5000 ms, not at 600 ticks', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 6 });
  runFor(rig, 9000);
  const t0 = rig.engine.firstStallAtMs;
  assert.notEqual(t0, null);
  const start = t0 ?? 0;

  assert.ok(rig.engine.stalledEdgeReturns > 0);
  assert.ok(
    rig.engine.stalledTimeoutReturns > 0,
    'the C -6 tick budget (600 ticks = ~2.4 s) was exceeded without failing',
  );
  assert.ok(
    rig.engine.stepCalls > 1000,
    `driver kept retrying through the C tick budget (${rig.engine.stepCalls} step calls)`,
  );

  assert.deepEqual(
    rig.notices.map((n) => Math.round((n.atMs - start) / 10) * 10),
    [1000, 2000, 3000, 4000],
    'first notice at 1000 ms, then every 1000 ms, never after the deadline',
  );
  rig.notices.forEach((n, i) => {
    assert.deepEqual(n.slots, [1]);
    assert.ok(n.elapsedMs >= (i + 1) * 1000 && n.elapsedMs < (i + 1) * 1000 + 8, `elapsedMs ${n.elapsedMs}`);
  });

  assert.equal(rig.fails.length, 1);
  const fail = rig.fails[0];
  assert.equal(fail?.code, 'stall-timeout');
  const failAfter = (fail?.atMs ?? 0) - start;
  assert.ok(failAfter >= 5000 && failAfter < 5008, `fail after ${failAfter} ms of wall-clock stall`);
  assert.equal(rig.cleared.length, 0);
  assert.equal(rig.driver.isStopped(), true);
});

test('a custom stallTimeoutMs is honoured by both modes (wall-clock)', () => {
  for (const mode of ['rollback', 'lockstep'] as const) {
    const rig = makeRig({ mode, mask: 0b11, delay: 6, stallTimeoutMs: 2000 });
    runFor(rig, 6000);
    assert.equal(rig.fails.length, 1, mode);
    // Rollback: the C engine reports the first stall. Classic: the stalled attempt sends the packet for frame 6 + delay.
    const start =
      mode === 'rollback' ? (rig.engine.firstStallAtMs ?? -1) : (rig.sent.find((p) => p.startFrame === 12)?.atMs ?? -1);
    assert.ok(start >= 0);
    const failAfter = (rig.fails[0]?.atMs ?? 0) - start;
    assert.ok(failAfter >= 2000 && failAfter < 2008, `${mode}: failed after ${failAfter} ms`);
  }
});

test('Classic stall (gate, no C call) also emits notices naming the missing slots and fails at the deadline', () => {
  const rig = makeRig({ mode: 'lockstep', mask: 0b111, delay: 2 });
  deliver(rig, 1, 80); // slot 1 delivers plenty; slot 2 never does
  runFor(rig, 6000);
  assert.ok(rig.notices.length >= 4);
  assert.deepEqual(rig.notices[0]?.slots, [2]);
  assert.equal(rig.engine.stalledEdgeReturns, 0);
  assert.equal(rig.fails[0]?.code, 'stall-timeout');
});

test('a fast retry loop (5000 ticks inside 100 ms of fake time) must NOT fail the stall deadline', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 6, edgeStallMaxTicks: 20 });
  runFor(rig, 400);
  assert.equal(rig.driver.isStalled(), true);
  assert.ok(rig.engine.stalledTimeoutReturns > 0, 'the C -6 code is being returned');
  const t0 = rig.clock.now;
  for (let i = 0; i < 5000; i += 1) {
    rig.clock.now = t0 + i * 0.02;
    rig.driver.tick();
  }
  assert.ok(rig.clock.now - t0 < 100);
  assert.equal(rig.fails.length, 0, 'tick count and -6 codes are not a deadline');
  assert.equal(rig.driver.isStopped(), false);
  assert.equal(rig.notices.length, 0, 'under 1000 ms of stall: no notice');
});

test('-6 is not terminal: delivering input after the C tick budget resumes stepping and resets the stall', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 6, edgeStallMaxTicks: 10 });
  runFor(rig, 300);
  assert.ok(rig.engine.stalledTimeoutReturns > 0);
  const sim = rig.driver.getSimFrame();
  deliver(rig, 1, 6 + 5);
  runFor(rig, 200);
  assert.equal(rig.driver.getSimFrame(), sim + 6);
  assert.equal(rig.fails.length, 0);
});

test('stalled retries run on a 4 ms cadence: earlier tick() calls do not call the engine', () => {
  const rig = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  runFor(rig, 300);
  assert.equal(rig.driver.isStalled(), true);
  assert.equal(rig.driver.tick(), 4, 'next wake is the 4 ms retry cadence');
  const reads = rig.reads.count;
  rig.clock.now += 1;
  assert.equal(rig.driver.tick(), 3);
  rig.clock.now += 1;
  assert.equal(rig.driver.tick(), 2);
  assert.equal(rig.reads.count, reads, 'no new sampling before the retry is due');

  const eng = makeRig({ mode: 'rollback', mask: 0b11, delay: 6 });
  runFor(eng, 300);
  eng.driver.tick(); // the retry that is due right now
  const calls = eng.engine.stepCalls;
  eng.clock.now += 3;
  eng.driver.tick();
  assert.equal(eng.engine.stepCalls, calls, 'no C step within the 4 ms retry window');
  eng.clock.now += 1;
  eng.driver.tick();
  assert.equal(eng.engine.stepCalls, calls + 1);
});

test('stall-cleared is emitted once stepping resumes after a `stalled` notice; micro-stalls stay silent; timing restarts', () => {
  const rig = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  runFor(rig, 300); // micro stall (< 1000 ms)
  deliver(rig, 1, 2);
  runFor(rig, 50);
  assert.equal(rig.notices.length, 0);
  assert.equal(rig.cleared.length, 0, 'no `stalled` notice was sent, so nothing to clear');

  runFor(rig, 1500);
  assert.equal(rig.notices.length, 1);
  assert.equal(rig.cleared.length, 0);
  assert.equal(rig.driver.isStalled(), true);
  const sim = rig.driver.getSimFrame();
  deliver(rig, 1, 300); // plenty: stepping resumes and does not stall again
  runFor(rig, 100);
  assert.equal(rig.cleared.length, 1, 'exactly one stall-cleared, when stepping resumed');
  assert.equal(rig.driver.isStalled(), false);
  assert.ok(rig.driver.getSimFrame() > sim);
  runFor(rig, 500);
  assert.equal(rig.cleared.length, 1, 'no repeat while running');

  // A second stall measures its deadline from ITS OWN start, not from the first stall.
  const rig2 = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  runFor(rig2, 1500);
  assert.equal(rig2.notices.length, 1);
  deliver(rig2, 1, rig2.driver.getSimFrame() + 2);
  runFor(rig2, 1200);
  assert.equal(rig2.cleared.length, 1);
  assert.equal(rig2.notices.length, 2, 'the second stall raised its own first notice');
  assert.ok((rig2.notices[1]?.elapsedMs ?? 0) < 1010, `second stall elapsed ${rig2.notices[1]?.elapsedMs}`);
  assert.equal(rig2.fails.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// Local input, redundancy, ack, retransmit
// ---------------------------------------------------------------------------------------------------------------------
test('steady-state packet: startFrame = simFrame + delay, adaptive 1f/2f frames, ackFrame = min over remotes', () => {
  const delay = 2;
  const rig = makeRig({ mode: 'rollback', mask: 0b111, localSlot: 0, delay });
  for (let f = 2; f <= 10; f += 1) rig.driver.feedRemote(1, f, peerInput(1, f));
  for (const f of [2, 3, 4, 5, 8, 9]) rig.driver.feedRemote(2, f, peerInput(2, f)); // gap at 6, 7
  runFor(rig, 150);
  assert.ok(rig.stepped.length >= 6);

  const firsts = new Map<number, Packet>();
  for (const p of rig.sent) if (!firsts.has(p.startFrame)) firsts.set(p.startFrame, p);
  for (const [startFrame, p] of firsts) {
    const k = startFrame - delay; // sim frame this input belongs to; also the read index of the sampled input
    assert.equal(p.attemptId, 7);
    assert.equal(p.slot, 0);
    // defaultLocalInput changes 2 fields per frame (<= 3): frame 0 sends [f0], later frames send adaptive 2f [f0, f1]
    assert.equal(p.frames.length, k === 0 ? 1 : 2, `steady-state packet at sim frame ${k}`);
    assert.deepEqual(p.frames[0], defaultLocalInput(k), `frames[0] is the input of frame ${k}`);
    if (k > 0) assert.deepEqual(p.frames[1], defaultLocalInput(k - 1), `frames[1] repeats frame ${k - 1}`);
    assert.equal(p.ackFrame, 5, 'min(slot1 contiguous 10, slot2 contiguous 5): the gap at 6/7 holds slot 2 back');
  }
  assert.deepEqual(
    [...firsts.keys()].slice(0, 3),
    [2, 3, 4],
    'first packet is for frame `delay`, then one per sim frame',
  );

  rig.driver.feedRemote(2, 6, peerInput(2, 6));
  rig.driver.feedRemote(2, 7, peerInput(2, 7));
  runFor(rig, 200);
  assert.equal(rig.sent.at(-1)?.ackFrame, 9, 'filling the gap lifts slot 2 to 9, ack = min(10, 9)');
});

test('local input is sampled once per sim frame (cached while stalled) and retransmits are throttled to one per 50 ms', () => {
  const rig = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  runFor(rig, 1000); // frames 0,1 step; frame 2 stalls for the rest
  assert.equal(rig.driver.getSimFrame(), 2);
  assert.equal(rig.reads.count, 3, 'one sample per sim frame (0, 1, and the stalled 2); retries never re-sample');

  const stalledPackets = rig.sent.filter((p) => p.startFrame === 4);
  const originalAt = stalledPackets[0]?.atMs ?? 0;
  const resends = stalledPackets.slice(1);
  assert.equal(stalledPackets[0]?.frames.length, 1, 'initial steady-state send carries only 1 frame');
  assert.ok(resends.length >= 10 && resends.length <= 1000 / 50, `${resends.length} retransmits in ~1000 ms`);
  for (let i = 1; i < stalledPackets.length; i += 1) {
    const gap = (stalledPackets[i]?.atMs ?? 0) - (stalledPackets[i - 1]?.atMs ?? 0);
    assert.ok(gap >= 50, `retransmit gap ${gap} ms must be >= 50`);
    assert.deepEqual(
      stalledPackets[i]?.frames[0],
      stalledPackets[0]?.frames[0],
      'retransmit keeps the same cached newest input',
    );
    assert.deepEqual(
      stalledPackets[i]?.frames,
      resends[0]?.frames,
      'stall retransmits carry the same bounded recovery window',
    );
  }
  assert.ok(originalAt <= 40, 'the original packet is sent immediately, not throttled');
  assert.ok(rig.sent.length < 3 + 1000 / 50 + 2, 'total packets are bounded by the throttle, not the 4 ms retry rate');
});

test('retransmit ackFrame tracks newly received remote frames while stalled', () => {
  const rig = makeRig({ mode: 'lockstep', mask: 0b11, delay: 4 });
  runFor(rig, 200);
  assert.equal(rig.sent.at(-1)?.ackFrame, 3, 'only the bootstrap seed is acked');
  rig.driver.feedRemote(1, 4, peerInput(1, 4));
  rig.driver.feedRemote(1, 5, peerInput(1, 5));
  runFor(rig, 400);
  assert.equal(rig.driver.getSimFrame() >= 6, true);
  assert.ok(rig.sent.some((p) => p.ackFrame === 5));
});

test('solo: no packets are sent, the local slot is remapped to 0 and the engine runs at delay 0', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b0100, localSlot: 2, delay: 7 });
  assert.equal(rig.engine.numPlayers, 1);
  assert.equal(rig.engine.localSlot, 0);
  assert.equal(rig.engine.delay, 0);
  runFor(rig, 2000);
  assert.ok(rig.driver.getSimFrame() > 100);
  assert.equal(rig.sent.length, 0);
  assert.equal(rig.engine.rollbackCount, 0);
  assert.equal(rig.driver.isStalled(), false);
  assert.ok(rig.stats.length >= 3);
});

// ---------------------------------------------------------------------------------------------------------------------
// Pacing, pause/resume, stats
// ---------------------------------------------------------------------------------------------------------------------
test('pacing: 60 Hz accumulator, max 2 catch-up steps per tick, resync when more than 250 ms behind', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b1 });
  runFor(rig, 1000);
  assert.ok(
    rig.driver.getSimFrame() >= 59 && rig.driver.getSimFrame() <= 61,
    `${rig.driver.getSimFrame()} frames in 1 s`,
  );

  const catchUp = makeRig({ mode: 'rollback', mask: 0b1 });
  catchUp.clock.now = 100; // ~6 frames behind
  catchUp.driver.tick();
  assert.equal(catchUp.driver.getSimFrame(), 2, 'at most 2 catch-up steps per tick');
  catchUp.driver.tick();
  assert.equal(catchUp.driver.getSimFrame(), 4);

  const frozen = makeRig({ mode: 'rollback', mask: 0b1 });
  frozen.clock.now = 5000; // > 250 ms behind
  frozen.driver.tick();
  assert.equal(frozen.driver.getSimFrame(), 2);
  const wake = frozen.driver.tick();
  assert.equal(frozen.driver.getSimFrame(), 2, 'resynced: no burst of catch-up after a long freeze');
  assert.ok(wake >= 15 && wake <= 17, `next wake ~16.7 ms, got ${wake}`);
});

test('pause stops stepping with a long wake; resume resets the accumulator (no burst, no stall-deadline carry-over)', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b1 });
  runFor(rig, 200);
  const sim = rig.driver.getSimFrame();
  rig.driver.pause();
  rig.clock.now += 5000;
  assert.ok(rig.driver.tick() >= 100);
  assert.equal(rig.driver.getSimFrame(), sim);
  rig.driver.resume();
  rig.driver.tick();
  assert.equal(rig.driver.getSimFrame(), sim + 1, 'exactly one step right after resume');

  const stalled = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  runFor(stalled, 900);
  stalled.driver.pause();
  stalled.clock.now += 60_000;
  stalled.driver.resume();
  runFor(stalled, 500);
  assert.equal(stalled.fails.length, 0, 'time spent paused does not count against the stall deadline');
});

test('stats: every 30 sim frames with confirmedFrame clamp, unsigned hash, rollbacks and fps', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  runFor(rig, 6000, autoPeers(5));
  assert.deepEqual(
    rig.stats.map((s) => s.frame),
    rig.stats.map((_, i) => (i + 1) * 30),
    'one stats message per 30 sim frames, no gaps',
  );
  assert.ok(rig.stats.length >= 10);
  for (const s of rig.stats) {
    assert.ok(
      s.confirmedFrame >= 0 && s.confirmedFrame <= s.frame - 1,
      `confirmedFrame ${s.confirmedFrame} clamped to [0, ${s.frame - 1}]`,
    );
    assert.ok(s.confirmedHash >= 0 && Number.isInteger(s.confirmedHash), 'hash is unsigned');
    assert.equal(s.confirmedHash, s.expectedHash, 'hash is the bridge sample at confirmedFrame, as uint32');
    assert.notEqual(s.confirmedHash, 0, 'a real snapshot was sampled');
    assert.equal(s.rollbacks, s.expectedRollbacks);
    assert.ok(s.fps >= 55 && s.fps <= 66, `fps ${s.fps}`);
  }
  assert.ok(
    rig.stats.some((s) => s.rollbacks > 0),
    'late inputs cause rollbacks that stats report',
  );
});

test('stats: confirmedFrame is clamped to simFrame - 1 even when the tracker is ahead of the sim', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 3 });
  runFor(rig, 2000, autoPeers(0)); // remote inputs arrive `delay` frames ahead: contiguous frame > simFrame - 1
  assert.ok(rig.stats.length >= 3);
  for (const s of rig.stats) assert.equal(s.confirmedFrame, s.frame - 1);
});

test('stats: the unsigned conversion is exercised by a signed negative bridge hash', () => {
  const rig = makeRig({
    mode: 'rollback',
    mask: 0b1,
    wrapBridge: (e) => ({
      step: (i) => e.step(i),
      feed: (s, f, i) => e.feed(s, f, i),
      rollbacks: () => e.rollbacks(),
      sampleConfirmedHash: () => -2,
    }),
  });
  runFor(rig, 700);
  assert.ok(rig.stats.length >= 1);
  for (const s of rig.stats) assert.equal(s.confirmedHash, 0xfffffffe);
});

// ---------------------------------------------------------------------------------------------------------------------
// Two drivers over two fake engines: the fake C model + driver converge to identical confirmed state.
// ---------------------------------------------------------------------------------------------------------------------
interface PeerSim {
  engine: FakeCEngine;
  driver: EngineDriver;
  hashes: Map<number, number>;
  wake: number;
  lastSim: number;
  fails: string[];
}

/** True = the datagram is lost in flight. `sendIndex` counts every packet `slot` has put on the wire (retransmits too). */
type DropRule = (slot: number, sendIndex: number, atMs: number) => boolean;

interface LinkOptions {
  drop?: DropRule;
  mutant?: Mutants & Pick<DriverConfig, 'mutantSkipGapResend'>;
}

function runTwoPeers(
  mode: AttemptMode,
  latencyMs: number,
  durationMs: number,
  delay: number,
  link: LinkOptions = {},
): PeerSim[] {
  let now = 0;
  const flights: Array<{ at: number; to: number; packet: Packet }> = [];
  const peers: PeerSim[] = [];
  const sendCounts = [0, 0];
  for (const slot of [0, 1]) {
    const attempt = normalizeAttempt(0b11, slot, delay);
    const engine = new FakeCEngine(attempt, () => now);
    let reads = 0;
    const fails: string[] = [];
    const driver = new EngineDriver(
      engine,
      {
        nowMs: () => now,
        readLocalInput: () => peerInput(slot, reads++),
        sendLocalInput: (p) => {
          const sendIndex = sendCounts[slot] ?? 0;
          sendCounts[slot] = sendIndex + 1;
          if (link.drop?.(slot, sendIndex, now) !== true)
            flights.push({ at: now + latencyMs, to: 1 - slot, packet: p });
        },
        onStepped: () => {},
        emitStats: () => {},
        emitStalled: () => {},
        emitStallCleared: () => {},
        fail: (code) => fails.push(code),
      },
      { attemptId: 1, localSlot: slot, activeSlotMask: 0b11, delayFrames: delay, mode, ...link.mutant },
    );
    peers.push({ engine, driver, hashes: new Map(), wake: 0, lastSim: 0, fails });
  }
  for (now = 0; now < durationMs; now += 1) {
    for (let i = flights.length - 1; i >= 0; i -= 1) {
      const fl = at(flights, i);
      if (fl.at > now) continue;
      flights.splice(i, 1);
      const target = at(peers, fl.to);
      fl.packet.frames.forEach((inp, k) => target.driver.feedRemote(fl.packet.slot, fl.packet.startFrame - k, inp));
      target.driver.noteRemoteAck(fl.packet.slot, fl.packet.ackFrame); // what live-emulator's onInputs forwards
    }
    for (const p of peers) {
      if (now < p.wake) continue;
      p.wake = now + p.driver.tick();
      if (p.driver.getSimFrame() === p.lastSim) continue; // sample only right after a step (pending rollbacks are applied)
      p.lastSim = p.driver.getSimFrame();
      const c = p.engine.confirmedFrame();
      const h = c >= 0 ? p.engine.sampleConfirmedHash(c) : 0;
      if (h !== 0) p.hashes.set(c, h);
    }
  }
  return peers;
}

function assertConverged(a: PeerSim, b: PeerSim): void {
  let common = 0;
  for (const [frame, hash] of a.hashes) {
    const other = b.hashes.get(frame);
    if (other === undefined) continue;
    common += 1;
    assert.equal(other, hash, `confirmed state at frame ${frame} must be identical on both peers`);
  }
  assert.ok(common >= 20, `only ${common} common confirmed frames compared`);
}

test('two peers, Classic over a 40 ms link: identical confirmed state, zero rollbacks, no stall failures', () => {
  const [a, b] = runTwoPeers('lockstep', 40, 4000, 4);
  assert.ok(a && b);
  assert.equal(a.fails.length + b.fails.length, 0);
  assert.equal(a.engine.rollbackCount + b.engine.rollbackCount, 0);
  assert.ok(a.driver.getSimFrame() > 200 && b.driver.getSimFrame() > 200);
  assertConverged(a, b);
});

test('two peers, Classic over a 150 ms link (longer than the delay): still lockstep-correct, just slower', () => {
  const [a, b] = runTwoPeers('lockstep', 150, 4000, 2);
  assert.ok(a && b);
  assert.equal(a.fails.length + b.fails.length, 0);
  assert.equal(a.engine.rollbackCount + b.engine.rollbackCount, 0);
  assert.ok(a.driver.getSimFrame() > 40);
  assertConverged(a, b);
});

test('two peers, rollback over a 90 ms link: mispredictions roll back and both peers converge to identical confirmed state', () => {
  const [a, b] = runTwoPeers('rollback', 90, 4000, 2);
  assert.ok(a && b);
  assert.equal(a.fails.length + b.fails.length, 0);
  assert.ok(a.engine.rollbackCount > 0 && b.engine.rollbackCount > 0, 'the late inputs must have caused rollbacks');
  assert.ok(a.driver.getSimFrame() > 200 && b.driver.getSimFrame() > 200);
  assertConverged(a, b);
});

// ---------------------------------------------------------------------------------------------------------------------
// Lost-datagram repair: input datagrams are unordered with maxRetransmits 0 (ADR D7), so a burst longer than the
// K-frame redundancy window used to leave a hole nobody would ever resend, and both peers stalled until the timeout.
// ---------------------------------------------------------------------------------------------------------------------

/** Peer 1's datagrams `[from, from + count)` never arrive (a blackout longer than the redundancy window). */
function dropBurst(from: number, count: number): DropRule {
  return (slot, sendIndex) => slot === 1 && sendIndex >= from && sendIndex < from + count;
}

function assertGapRepairOracle(mutant: LinkOptions['mutant'] = {}): void {
  // Hash convergence is only comparable where the confirmed frame has a live snapshot (rollback, small delay);
  // Classic is proven by zero rollbacks instead.
  const cases: Array<[AttemptMode, number, number]> = [
    ['lockstep', 8, 6],
    ['lockstep', 12, 6],
    ['lockstep', 40, 6],
    ['rollback', 8, 2],
    ['rollback', 12, 2],
    ['rollback', 40, 2],
  ];
  for (const [mode, burst, delay] of cases) {
    const [a, b] = runTwoPeers(mode, 30, 9000, delay, { drop: dropBurst(100, burst), mutant });
    assert.ok(a && b);
    const label = `${mode} burst ${burst} delay ${delay}`;
    assert.deepEqual([...a.fails, ...b.fails], [], `${label}: a lost-datagram burst must not end the match`);
    assert.ok(a.driver.getSimFrame() > 400 && b.driver.getSimFrame() > 400, `${label}: both peers keep playing`);
    if (mode === 'lockstep') assert.equal(a.engine.rollbackCount + b.engine.rollbackCount, 0, label);
    else assertConverged(a, b);
  }
}

test('lost-datagram bursts longer than the redundancy window are repaired from the peer ack (no stall-timeout)', () => {
  assertGapRepairOracle();
});

test('K4 mutantSkipGapResend: real driver passes the gap-repair oracle, mutated driver fails RED (stall-timeout)', () => {
  assert.throws(() => assertGapRepairOracle({ mutantSkipGapResend: true }), assert.AssertionError);
  const [a, b] = runTwoPeers('lockstep', 30, 9000, 6, {
    drop: dropBurst(100, 12),
    mutant: { mutantSkipGapResend: true },
  });
  assert.deepEqual(a?.fails, ['stall-timeout'], 'without the repair both peers deadlock until the 5 s deadline');
  assert.deepEqual(b?.fails, ['stall-timeout']);
});

test('short bursts (inside the redundancy window) never needed the repair path and still recover', () => {
  for (const mode of ['lockstep', 'rollback'] as const) {
    const [a, b] = runTwoPeers(mode, 30, 4000, 6, { drop: dropBurst(100, 4), mutant: { mutantSkipGapResend: true } });
    assert.deepEqual([...(a?.fails ?? []), ...(b?.fails ?? [])], [], mode);
  }
});

test('stalled retransmit restarts at the oldest unacked local frame and slides forward as acks arrive', () => {
  const delay = 8;
  const K = REDUNDANCY_K;
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay });
  runFor(rig, 600); // rollback runs 7 + delay frames, then the C edge stall holds it (newest local frame = sim + delay)
  assert.equal(rig.driver.getSimFrame(), EDGE_STALL_DEPTH + delay);
  const newest = rig.driver.getSimFrame() + delay;

  const lastPacket = (): Packet => {
    const p = rig.sent.at(-1);
    assert.ok(p);
    return p;
  };
  const sendFresh = (): Packet => {
    rig.sent.length = 0;
    runFor(rig, 120);
    return lastPacket();
  };

  const first = sendFresh();
  assert.equal(first.startFrame, delay + K - 1, 'no ack yet: repair starts at the oldest authored frame');
  assert.equal(first.frames.length, K);
  first.frames.forEach((inp, i) =>
    assert.deepEqual(inp, defaultLocalInput(first.startFrame - i - delay), `frames[${i}] is the real input`),
  );

  rig.driver.noteRemoteAck(1, delay + 2); // the peer holds everything through frame delay + 2
  assert.equal(sendFresh().startFrame, delay + 3 + K - 1, 'window re-anchored at ack + 1');

  rig.driver.noteRemoteAck(1, delay + 1); // acks never move backwards
  assert.equal(sendFresh().startFrame, delay + 3 + K - 1);

  rig.driver.noteRemoteAck(1, newest - K + 1); // oldest hole is now inside the normal newest window
  const tail = sendFresh();
  assert.equal(tail.startFrame, newest, 'back to the plain newest-K redundancy window');
  assert.equal(tail.frames.length, K);
});

test('noteRemoteAck ignores slots that are not active remotes; non-stalled sends stay within steady-state <= 2 frames', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b101, localSlot: 0, delay: 6 });
  rig.driver.noteRemoteAck(0, 50); // own slot
  rig.driver.noteRemoteAck(1, 50); // vacant slot
  rig.driver.noteRemoteAck(3, 50); // beyond numPlayers
  runFor(rig, 180); // still stepping (< EDGE_STALL_DEPTH + 6), never stalled
  assert.equal(rig.driver.isStalled(), false);
  for (const p of rig.sent) {
    assert.equal(
      p.frames.length,
      p.startFrame === 6 ? 1 : 2,
      'steady-state non-stalled send carries adaptive 1f/2f steady-state, never an 8-frame repair window',
    );
  }
  rig.sent.length = 0;
  runFor(rig, 400);
  assert.equal(rig.driver.isStalled(), true);
  const stalled = rig.sent.at(-1);
  assert.ok(stalled);
  assert.ok(
    stalled.startFrame <= 6 + REDUNDANCY_K - 1,
    'the ignored acks did not lift the repair anchor for the real remote (slot 2)',
  );
});

test('departed-slot seal: extends stall deadline for pre-seal holes, bounds tail-wait, and unblocks lockstep', () => {
  for (const deliverTail of [true, false]) {
    const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2, stallTimeoutMs: 5000, tailWaitTimeoutMs: 3000 });
    deliver(rig, 1, 5);
    runFor(rig, 4800);
    assert.equal(rig.driver.isStalled(), true);
    assert.equal(rig.driver.getHighestContiguous(1), 5);
    assert.equal(rig.driver.applySealFrame(1, 8).length, 4);
    runFor(rig, 600); // crosses 5000ms initial deadline (now = 5400ms)
    assert.equal(rig.driver.isStopped(), false, 'post-seal tail-wait keeps attempt alive past initial 5s timer');
    if (deliverTail) {
      deliver(rig, 1, 7);
      runFor(rig, 200);
      assert.ok(
        !rig.driver.isStalled() && rig.cleared.length >= 1 && rig.driver.getSimFrame() > 15 && rig.fails.length === 0,
      );
    } else {
      runFor(rig, 2500); // crosses 4800 + 3000 = 7800ms
      assert.equal(rig.driver.isStopped(), true);
      assert.deepEqual(
        rig.fails.map((f) => f.code),
        ['stall-timeout'],
      );
    }
  }
  const lockstep = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  deliver(lockstep, 1, 3);
  lockstep.driver.applySealFrame(1, 4);
  runFor(lockstep, 400);
  assert.ok(lockstep.driver.getSimFrame() > 10, 'lockstep advances past sealed slot once pre-seal frames are complete');
});

// ---------------------------------------------------------------------------------------------------------------------
// GGPO drift pacing & gap-ask repair
// ---------------------------------------------------------------------------------------------------------------------
function assertGgpoHardThrottleOracle(mutant: Mutants = {}): void {
  const delay = 2; // hard throttle holds at frameAdv = delay + 2 = 4 (simFrame = 5, before EDGE_STALL_DEPTH)
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay, mutant });
  runFor(rig, 300);
  assert.equal(rig.driver.getSimFrame(), 5, 'hard throttle must hold at simFrame = confirmed + delay + 2');
  assert.equal(rig.engine.stalledEdgeReturns, 0, 'hard throttle holds before C engine edge stall');
  assert.ok(rig.gapAsks.length >= 1, 'hard throttle emits bounded gap-ask requests');
}

test('K4 mutantSkipGgpoThrottle: real driver passes hard-throttle oracle, mutated driver overruns RED', () => {
  assertGgpoHardThrottleOracle();
  assert.throws(() => assertGgpoHardThrottleOracle({ mutantSkipGgpoThrottle: true }), assert.AssertionError);
});

test('GGPO soft throttle extends wake by 1 ms without holding forward step', () => {
  const normal = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  const throttled = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  for (let f = 2; f <= 5; f += 1) deliver(normal, 1, f);
  for (let i = 0; i < 4; i += 1) {
    normal.clock.now = i * 17;
    throttled.clock.now = i * 17;
    normal.driver.tick();
    throttled.driver.tick();
  }
  assert.equal(throttled.driver.getSimFrame(), 4);
  normal.clock.now = 4 * 17;
  throttled.clock.now = 4 * 17;
  const wakeNormal = normal.driver.tick();
  const wakeThrottled = throttled.driver.tick(); // steps frame 4 (frameAdv = 3 -> soft throttle!)
  assert.equal(throttled.driver.getSimFrame(), 5);
  assert.equal(wakeThrottled - wakeNormal, 1, 'soft throttle adds 1 ms pacing wake');
});

test('GGPO hard throttle holds until remote advances, refreshes stall deadline on active progress, and repairs gap-ask', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2, stallTimeoutMs: 500 });
  runFor(rig, 400);
  assert.equal(rig.driver.getSimFrame(), 5);
  assert.equal(rig.fails.length, 0);

  // Actively progressing remote: delivering 1 frame every 200 ms keeps clearing/advancing past 500 ms without stall-timeout.
  for (let f = 2; f <= 8; f += 1) {
    deliver(rig, 1, f);
    runFor(rig, 200);
  }
  assert.equal(rig.fails.length, 0, 'actively progressing remote must not trip stall-timeout');
  assert.ok(rig.driver.getSimFrame() >= 10);

  // Dead remote: trips stall-timeout after 500 ms.
  runFor(rig, 1000);
  assert.deepEqual(
    rig.fails.map((f) => f.code),
    ['stall-timeout'],
  );

  // handleGapAsk replies with cached local inputs targeted to requester slot.
  const responder = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  deliver(responder, 1, 10);
  runFor(responder, 200);
  responder.sent.length = 0;
  responder.driver.handleGapAsk(1, 0, 2, 5);
  assert.equal(responder.sent.length, 1);
  assert.equal(responder.sent[0]?.targetSlot, 1);
  assert.equal(responder.sent[0]?.startFrame, 5);
  assert.equal(responder.sent[0]?.frames.length, 4);

  // Forged requester / non-local target / out-of-range are ignored.
  responder.driver.handleGapAsk(0, 0, 2, 5);
  responder.driver.handleGapAsk(2, 0, 2, 5);
  responder.driver.handleGapAsk(1, 1, 2, 5);
  assert.equal(responder.sent.length, 1);
});

test('3P mixed-peer stall: P1 active and P2 silent causes stall-timeout naming waiting slot 2 only', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b111, delay: 2, stallTimeoutMs: 1500 });
  // P1 advances continuously while P2 never sends a single remote input after bootstrap.
  for (let f = 2; f <= 30; f += 1) deliver(rig, 1, f);
  runFor(rig, 1700);
  assert.deepEqual(
    rig.fails.map((f) => f.code),
    ['stall-timeout'],
  );
  assert.match(rig.fails[0]?.message ?? '', /slot\(s\) 2\b/);
  assert.ok(rig.notices.length >= 1);
  for (const n of rig.notices) {
    assert.deepEqual(n.slots, [2]);
  }
});

test('paused EngineDriver drops feedRemote and resetResyncBaseline preserves sealed pre-seal tail', () => {
  const r = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  void [r.driver.pause(), r.driver.feedRemote(1, 2, peerInput(1, 2))];
  assert.equal(r.driver.getHighestContiguous(1), 1);
  r.driver.resume();
  for (const f of [2, 3, 4]) r.driver.feedRemote(1, f, peerInput(1, f));
  void [r.driver.applySealFrame(1, 6), (r.engine.feedLog.length = 0), r.driver.resetResyncBaseline(1)];
  const logs = r.engine.feedLog.filter((x) => x.slot === 1).map((x) => x.frame);
  assert.deepEqual([logs, r.engine.sealSlot(1, 7)], [[3, 4], -2]);
});

test('#704: exportPreSealTail handles 0x7fffffff seal in O(512) and paused feedRemote keeps sealed pre-seal tail', () => {
  const ct = new ConfirmedTracker(1, 0, [0, 1], 2);
  ct.recordInput(1, 3, peerInput(1, 3));
  ct.recordInput(1, 5, peerInput(1, 5));
  ct.applySealFrame(1, 0x7fffffff);
  assert.deepEqual(
    ct.exportPreSealTail(1, 0).map(([f]) => f),
    [3, 5],
  );
  ct.resetResyncBaseline(1, 2);
  assert.deepEqual(
    ct.exportPreSealTail(1, 0).map(([f]) => f),
    [3, 5],
  );

  const r = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  r.driver.feedRemote(1, 2, peerInput(1, 2));
  r.driver.applySealFrame(1, 6);
  r.driver.pause();
  r.engine.feedLog.length = 0;
  r.driver.feedRemote(1, 3, peerInput(1, 3));
  r.driver.feedRemote(1, 6, peerInput(1, 6));
  assert.equal(r.engine.feedLog.length, 0);
  r.driver.resume();
  assert.deepEqual(
    r.engine.feedLog.map((e) => e.frame),
    [3],
  );
});

test('streamingHost permits 2P delay=0 without GGPO throttle while normal 2P rollback clamps to MIN_DELAY', () => {
  assert.equal(normalizeAttempt(0b11, 0, 0, false).delayFrames, MIN_DELAY);
  assert.equal(normalizeAttempt(0b11, 0, 0, true).delayFrames, 0);
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 0, streamingHost: true });
  assert.equal(rig.attempt.delayFrames, 0);
  const pressA = { ...NEUTRAL_INPUT, buttons: 0x8000 };
  rig.driver.feedStreamingInput(1, pressA);
  runFor(rig, 35);
  assert.ok(rig.driver.getSimFrame() >= 2);
  rig.driver.feedStreamingInput(1, NEUTRAL_INPUT);
  runFor(rig, 350);
  const slot1Feeds = rig.engine.feedLog.filter((f) => f.slot === 1);
  assert.ok(slot1Feeds.some((f) => f.frame === 0 && f.input.buttons === 0x8000));
  assert.ok(slot1Feeds.some((f) => f.frame >= 3 && f.input.buttons === 0));
  assert.equal(rig.fails.length, 0);
  assert.equal(rig.notices.length, 0);
});

test('setDisconnectedSlots extends stall deadline through 30s grace + seal window while preserving 5s connected stall and bounded disconnected cap', () => {
  // 1) Connected peer still fails at 5s stallTimeoutMs when disconnectedMask === 0.
  const connectedRig = makeRig({ mode: 'rollback', mask: 0b111, localSlot: 0, delay: 2 });
  runFor(connectedRig, 5100);
  assert.equal(connectedRig.fails.length, 1);
  assert.equal(connectedRig.fails[0]?.code, 'stall-timeout');

  // 2) Disconnected peer (slot 2) rides out >30s stall and recovers cleanly on sealFrame arrival.
  const sealRig = makeRig({ mode: 'rollback', mask: 0b111, localSlot: 0, delay: 2 });
  sealRig.driver.feedRemote(1, 2, peerInput(1, 2));
  sealRig.driver.feedRemote(2, 2, peerInput(2, 2));
  sealRig.driver.setDisconnectedSlots(1 << 2);
  for (let ms = 0; ms < 30_500; ms += 500) {
    for (let s = 0; s < 30; s += 1) {
      sealRig.driver.feedRemote(1, 3 + Math.floor(ms / 16) + s, peerInput(1, 0));
    }
    runFor(sealRig, 500);
    assert.equal(sealRig.fails.length, 0, `unexpected stall fail at ${ms}ms`);
  }
  assert.ok(sealRig.notices.length > 0);
  const sealFrame = sealRig.driver.getHighestContiguous(2) + 1;
  sealRig.driver.applySealFrame(2, sealFrame);
  sealRig.driver.setDisconnectedSlots(0);
  for (let f = 3; f <= 30; f += 1) sealRig.driver.feedRemote(1, f, peerInput(1, f));
  const frameBeforeResume = sealRig.driver.getSimFrame();
  runFor(sealRig, 250);
  assert.ok(sealRig.driver.getSimFrame() > frameBeforeResume);
  assert.equal(sealRig.fails.length, 0);

  // 3) If seal never arrives, disconnected peer still fails cleanly at DISCONNECTED_SEAL_STALL_MS (35s).
  const capRig = makeRig({ mode: 'rollback', mask: 0b111, localSlot: 0, delay: 2 });
  capRig.driver.setDisconnectedSlots(1 << 2);
  runFor(capRig, 36_000);
  assert.equal(capRig.fails.length, 1);
  assert.equal(capRig.fails[0]?.code, 'stall-timeout');
});

test('PR 5A-2a: EngineDriver increments predictions on predicted rollback steps and starts at 0 per driver', () => {
  const rb = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  runFor(rb, 550, autoPeers(3));
  assert.ok((rb.stats.at(-1)?.predictions ?? 0) > 0);
  const fresh = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  runFor(fresh, 550, autoPeers(0));
  assert.equal(fresh.stats.at(-1)?.predictions, 0);
});

test('solo EngineDriver emits emitLocalInputRecord for local recording without calling sendLocalInput', () => {
  let now = 0;
  const attempt = normalizeAttempt(0b1, 0, 0, false);
  const engine = new FakeCEngine(attempt, () => now);
  const netSent: unknown[] = [];
  const recorded: Array<{ attemptId: number; slot: number; frame: number; input: N64Input }> = [];
  const driver = new EngineDriver(
    engine,
    {
      nowMs: () => now,
      readLocalInput: () => ({ buttons: 0x8000, lx: 10, ly: -5, cx: 0, cy: 0 }),
      sendLocalInput: (p) => void netSent.push(p),
      emitLocalInputRecord: (p) => void recorded.push(p),
      onStepped() {},
      emitStats() {},
      emitStalled() {},
      emitStallCleared() {},
      fail() {},
    },
    { attemptId: 3, localSlot: 0, activeSlotMask: 0b1, delayFrames: 0, mode: 'rollback' },
  );
  for (let i = 0; i < 5; i += 1) {
    now += 17;
    driver.tick();
  }
  assert.equal(netSent.length, 0);
  assert.equal(recorded.length >= 4, true);
  assert.equal(recorded[0]?.attemptId, 3);
  assert.equal(recorded[0]?.slot, 0);
  assert.equal(recorded[0]?.input.buttons, 0x8000);
});

// ---------------------------------------------------------------------------------------------------------------------
// R3 latency optimizations: feedRemoteBatch, immediate stall-wake, event-driven OOO gap-ask, fractional pacing
// ---------------------------------------------------------------------------------------------------------------------
test('feedRemoteBatch feeds packet frames oldest-to-newest, notes ack, and avoids false OOO NACK on contiguous batches', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  // Descending packet frames: startFrame=5 carries [f5, f4, f3, f2]
  const batch = [peerInput(1, 5), peerInput(1, 4), peerInput(1, 3), peerInput(1, 2)];
  rig.driver.feedRemoteBatch(1, 5, batch, 4);
  assert.equal(rig.driver.getHighestContiguous(1), 5);
  assert.deepEqual(
    rig.engine.feedLog.map((e) => e.frame),
    [2, 3, 4, 5],
    'batch frames are fed chronologically',
  );
  assert.equal(rig.gapAsks.length, 0, 'contiguous batch must not emit a spurious OOO gap-ask');
});

test('stall-wake marks wake-ready immediately when feedRemoteBatch unblocks lockstep or rollback hard-throttle', () => {
  const ls = makeRig({ mode: 'lockstep', mask: 0b11, delay: 2 });
  runFor(ls, 50);
  assert.equal(ls.driver.getSimFrame(), 2);
  assert.equal(ls.driver.isStalled(), true);
  assert.equal(ls.driver.isWakeReady(), false);

  ls.clock.now += 1; // inside the 4 ms stall retry window
  ls.driver.feedRemoteBatch(1, 2, [peerInput(1, 2)]);
  assert.equal(ls.driver.isWakeReady(), true, 'unblocking lockstep marks wakeReady immediately');
  assert.equal(ls.driver.consumeWakeReady(), true);
  assert.equal(ls.driver.consumeWakeReady(), false, 'consumeWakeReady resets the flag');
  ls.driver.tick();
  assert.equal(ls.driver.getSimFrame(), 3, 'tick steps immediately without waiting the remaining 3 ms');

  const rb = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  runFor(rb, 120);
  assert.equal(rb.driver.getSimFrame(), 5);
  assert.equal(rb.driver.isStalled(), true);
  rb.clock.now += 1;
  rb.driver.feedRemoteBatch(1, 3, [peerInput(1, 3), peerInput(1, 2)], 1);
  assert.equal(rb.driver.consumeWakeReady(), true, 'unblocking GGPO hard throttle marks wakeReady');
  rb.driver.tick();
  assert.equal(rb.driver.getSimFrame(), 6);
});

test('event-driven out-of-order gap-ask NACK fires immediately on packet hole and throttles duplicates per slot/hole', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  rig.driver.feedRemoteBatch(1, 3, [peerInput(1, 3), peerInput(1, 2)]);
  assert.equal(rig.gapAsks.length, 0);

  // Frame 4 is dropped; frame 5 arrives out-of-order -> immediate NACK for [4, 4]
  rig.clock.now = 20;
  rig.driver.feedRemoteBatch(1, 5, [peerInput(1, 5)]);
  assert.equal(rig.gapAsks.length, 1);
  assert.deepEqual(rig.gapAsks[0], { attemptId: 7, targetSlot: 1, fromFrame: 4, toFrame: 4, atMs: 20 });

  // Consecutive frame 6 arrives 17 ms later while frame 4 is still missing -> throttled (< 50 ms)
  rig.clock.now = 37;
  rig.driver.feedRemoteBatch(1, 6, [peerInput(1, 6)]);
  assert.equal(rig.gapAsks.length, 1, 'does not spam duplicate NACKs within 50 ms for the same missing frontier');

  // Once frame 4 is repaired, contig jumps to 6; a new hole at frame 7 immediately NACKs without waiting
  rig.clock.now = 45;
  rig.driver.feedRemoteBatch(1, 4, [peerInput(1, 4)]);
  assert.equal(rig.driver.getHighestContiguous(1), 6);
  rig.clock.now = 54;
  rig.driver.feedRemoteBatch(1, 8, [peerInput(1, 8)]);
  assert.equal(rig.gapAsks.length, 2);
  assert.deepEqual(rig.gapAsks[1], { attemptId: 7, targetSlot: 1, fromFrame: 7, toFrame: 7, atMs: 54 });
});

test('fractional 60 Hz pacing avoids cumulative drift and 1 ms early-wake spin across 1000 ms', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b1 });
  let zeroStepWakes = 0;
  const end = 1000;
  while (rig.clock.now < end) {
    const before = rig.driver.getSimFrame();
    const wake = rig.driver.tick();
    assert.ok(wake >= 1, `tick() must always return >= 1, got ${wake}`);
    if (rig.driver.getSimFrame() === before) zeroStepWakes += 1;
    rig.clock.now += wake;
  }
  assert.equal(rig.driver.getSimFrame(), 60, 'exact 60 frames over 1000 ms with zero drift');
  assert.equal(zeroStepWakes, 0, 'every scheduled timer wakeup executes a simulation step without 1 ms spin');
});

test('adaptive 2-frame rollback self-healing: 1f on idle neutral and 4+ changed fields, 2f on held/low-delta, 1f in lockstep', () => {
  const inputs: N64Input[] = [
    { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }, // f0: neutral
    { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }, // f1: neutral + neutral -> 1f
    { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }, // f2: 1 field changed -> 2f
    { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }, // f3: held -> 2f
    { buttons: 2, lx: 40, ly: -30, cx: 10, cy: 0 }, // f4: 4 fields changed -> 1f
  ];
  const rb = makeRig({
    mode: 'rollback',
    mask: 0b11,
    delay: 2,
    localInput: (n) => inputs[n] ?? inputs[inputs.length - 1]!,
  });
  deliver(rb, 1, 12);
  for (let i = 0; i < inputs.length; i += 1) {
    rb.clock.now += rb.driver.tick();
  }
  assert.deepEqual(
    rb.sent.map((p) => p.frames.length),
    [1, 1, 2, 2, 1],
    'rollback: neutral=1f, 1-3 fields or held=2f, 4+ fields=1f',
  );

  const ls = makeRig({
    mode: 'lockstep',
    mask: 0b11,
    delay: 2,
    localInput: (n) => inputs[n] ?? inputs[inputs.length - 1]!,
  });
  deliver(ls, 1, 12);
  for (let i = 0; i < inputs.length; i += 1) {
    ls.clock.now += ls.driver.tick();
  }
  assert.deepEqual(
    ls.sent.map((p) => p.frames.length),
    [1, 1, 1, 1, 1],
    'lockstep stays strictly 1 frame steady-state',
  );
});

test('shared 90ms OOO/stall gap-ask cooldown and 40ms gap-ask reply deduplication', () => {
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2 });
  rig.driver.feedRemoteBatch(1, 3, [peerInput(1, 3), peerInput(1, 2)]);
  rig.clock.now = 100;
  rig.driver.feedRemoteBatch(1, 5, [peerInput(1, 5)]);
  assert.equal(rig.gapAsks.length, 1, 'first OOO drop fires immediately');

  // 70 ms later (< 90 ms): both OOO NACK and stall gap-ask share cooldown so same-frontier ask is suppressed
  rig.clock.now = 170;
  rig.driver.feedRemoteBatch(1, 6, [peerInput(1, 6)]);
  assert.equal(rig.gapAsks.length, 1, 'same-slot OOO NACK suppressed inside 90 ms cooldown');

  // 95 ms after initial ask (>= 90 ms): OOO ask fires again for persistent hole
  rig.clock.now = 195;
  rig.driver.feedRemoteBatch(1, 7, [peerInput(1, 7)]);
  assert.equal(rig.gapAsks.length, 2, 'OOO NACK allowed again once 90 ms cooldown expires');

  // Reply dedup within 40 ms for identical (fromSlot, fromFrame, toFrame)
  rig.clock.now = 210;
  rig.driver.tick(); // author frame 2
  rig.sent.length = 0;
  rig.driver.handleGapAsk(1, 0, 2, 2);
  rig.driver.handleGapAsk(1, 0, 2, 2);
  assert.equal(rig.sent.length, 1, 'duplicate identical gap-ask suppressed within 40 ms');
  rig.clock.now = 251;
  rig.driver.handleGapAsk(1, 0, 2, 2);
  assert.equal(rig.sent.length, 2, 'identical gap-ask allowed again after 40 ms');
});

test('rollback enables 2-frame neutral redundancy during active window after loss and restores 1-frame idle after 180 frames', () => {
  const neutral: N64Input = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
  const rig = makeRig({ mode: 'rollback', mask: 0b11, delay: 2, localInput: () => neutral });
  deliver(rig, 1, 200);

  // Pure idle with zero prior activity/loss sends 1 frame [NEUTRAL]
  for (let i = 0; i < 3; i += 1) rig.clock.now += rig.driver.tick();
  assert.deepEqual(
    rig.sent.map((p) => p.frames.length),
    [1, 1, 1],
    'pure idle rollback stays 1 frame',
  );

  // Trigger loss via OOO packet hole -> activityOrLossFrames = 180 enables 2f [NEUTRAL, NEUTRAL]
  rig.driver.feedRemoteBatch(1, 205, [peerInput(1, 205)]);
  rig.sent.length = 0;
  rig.clock.now += rig.driver.tick();
  assert.equal(rig.sent[0]?.frames.length, 2, 'neutral rollback sends 2 frames after recent packet loss');

  // After 180 consecutive neutral frames with no loss, returns to 1 frame idle
  for (let i = 1; i < 180; i += 1) {
    deliver(rig, 1, 210 + i);
    rig.clock.now += rig.driver.tick();
  }
  rig.sent.length = 0;
  rig.clock.now += rig.driver.tick();
  assert.equal(rig.sent[0]?.frames.length, 1, 'returns to 1 frame once 180-frame activity/loss window expires');
});
