import assert from 'node:assert/strict';
import test from 'node:test';
import { EDGE_STALL_DEPTH, MAX_DELAY, MIN_DELAY } from '../../shared/constants.ts';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';
import {
  EngineDriver,
  KN_RB_STALLED_EDGE,
  KN_RB_STALLED_TIMEOUT,
  normalizeAttempt,
  type CoreBridge,
  type DriverConfig,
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
  readonly feedLog: Array<{ slot: number; frame: number }> = [];
  private readonly nowMs: () => number;
  private readonly edgeStallMaxTicks: number;
  private pendingRollback = -1;
  private edgeStallTicks = 0;
  private state = 0x811c9dc5 | 0;
  private readonly tag: Int32Array[] = [];
  private readonly inputs: N64Input[][] = [];
  private readonly applied: N64Input[][] = [];
  private readonly appliedTag = new Int32Array(C_INPUT_RING).fill(-1);
  private readonly highest = new Int32Array(C_MAX_PLAYERS).fill(-1);
  private readonly lastRealFrame = new Int32Array(C_MAX_PLAYERS).fill(-1);
  private readonly lastRealInput: N64Input[] = [NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT, NEUTRAL_INPUT];
  private readonly snaps: Array<{ frame: number; state: number }> = [];

  constructor(attempt: NormalizedAttempt, nowMs: () => number, edgeStallMaxTicks = C_EDGE_STALL_MAX_TICKS) {
    const { numPlayers, localSlot, delayFrames } = attempt;
    // kn_rb_init argument validation: the worker must hand over NORMALIZED values.
    assert.ok(numPlayers >= 1 && numPlayers <= C_MAX_PLAYERS, 'kn_rb_init: num_players');
    assert.ok(localSlot >= 0 && localSlot < numPlayers, 'kn_rb_init: local_slot');
    assert.ok(numPlayers > 1 || delayFrames === 0, 'kn_rb_init: solo delay must be 0');
    assert.ok(numPlayers === 1 || (delayFrames >= MIN_DELAY && delayFrames <= MAX_DELAY), 'kn_rb_init: delay range');
    this.numPlayers = numPlayers;
    this.localSlot = localSlot;
    this.delay = delayFrames;
    this.nowMs = nowMs;
    this.edgeStallMaxTicks = edgeStallMaxTicks;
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

  /** compute_confirmed_frame: min over ALL slots < num_players (vacant slots included). */
  confirmedFrame(): number {
    let c = this.contiguous(0);
    for (let p = 1; p < this.numPlayers; p += 1) c = Math.min(c, this.contiguous(p));
    return c;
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
      const real = at(this.tag, p)[idx] === frame;
      const inp = real ? at(at(this.inputs, p), idx) : at(this.lastRealInput, p);
      at(this.applied, p)[idx] = inp;
      this.state = mix(this.state, frame, p, inp);
    }
    this.save(frame + 1);
  }

  feed(slot: number, frame: number, input: N64Input): number {
    this.feedLog.push({ slot, frame });
    if (slot < 0 || slot >= this.numPlayers || frame < 0) return 0;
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
    if (this.numPlayers > 1 && this.currentFrame - this.confirmedFrame() > EDGE_STALL_DEPTH) {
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
type Mutants = Pick<DriverConfig, 'mutantSkipLockstepGate' | 'mutantSkipVacantFeed' | 'mutantSkipBootstrapSeed'>;
type Packet = { attemptId: number; slot: number; startFrame: number; ackFrame: number; frames: readonly N64Input[] };
type StatsMsg = { frame: number; rollbacks: number; fps: number; confirmedFrame: number; confirmedHash: number };

interface RigOptions {
  mode: AttemptMode;
  mask: number;
  localSlot?: number;
  delay?: number;
  stallTimeoutMs?: number;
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
  const attempt = normalizeAttempt(opts.mask, localSlot, delay);
  const engine = new FakeCEngine(attempt, () => clock.now, opts.edgeStallMaxTicks);
  const rec: Pick<Rig, 'sent' | 'stats' | 'notices' | 'cleared' | 'fails' | 'stepped' | 'reads' | 'hooks' | 'fed'> = {
    sent: [],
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
  const delay = 2;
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
