import assert from 'node:assert/strict';
import test from 'node:test';
import { EDGE_STALL_DEPTH, MAX_DELAY, MIN_DELAY, MAX_PLAYERS, REDUNDANCY_K } from '../../shared/constants.ts';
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

/**
 * Pins PR #549 thread "preserve occupied slot identities": a player whose room slot sits ABOVE a vacant gap
 * (local slot 2, activeSlotMask 0b101) must keep slot id 2 end to end.
 *   web/workers/engine-driver.ts normalizeAttempt  numPlayers = highest set bit + 1, room slot ids kept, gaps vacant
 *   web/workers/engine-driver.ts feedVacantSlots   neutral input for the vacant slot every tick
 *   web/workers/engine-driver.ts remoteSlots       derived from activeSlots, so a vacant slot is never waited on
 * tests/ts/v2-engine-driver.test.ts already covers gap masks, but only for local slot 0 (where "slot id" and "index
 * within the active slots" coincide). These tests use the same fake C engine semantics (copied: that file exports no
 * helpers) and a fake clock, so nothing here waits on a real timer.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Fake C engine (same semantics as tests/ts/v2-engine-driver.test.ts: neutral [0, delay) seed for every slot below
// numPlayers, frame-tagged 256-entry input ring, confirmed frame = min contiguity over ALL slots below numPlayers,
// 7-frame edge stall, pending rollback when a real input differs from the applied one). Additions: the feed log keeps
// the fed input, and `appliedInput` exposes what the simulation actually applied for (slot, frame).
// ---------------------------------------------------------------------------------------------------------------------
const C_INPUT_RING = 256;
const C_SNAPSHOT_SLOTS = 12;
const C_MAX_PLAYERS = 4;
const C_EDGE_STALL_MAX_TICKS = 600;
const ATTEMPT_ID = 7;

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

interface FeedEntry {
  readonly slot: number;
  readonly frame: number;
  readonly input: N64Input;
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
  readonly feedLog: FeedEntry[] = [];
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

  constructor(attempt: NormalizedAttempt, edgeStallMaxTicks = C_EDGE_STALL_MAX_TICKS) {
    const { numPlayers, localSlot, delayFrames } = attempt;
    // kn_rb_init argument validation: the worker must hand over NORMALIZED values.
    assert.ok(numPlayers >= 1 && numPlayers <= C_MAX_PLAYERS, 'kn_rb_init: num_players');
    assert.ok(localSlot >= 0 && localSlot < numPlayers, 'kn_rb_init: local_slot');
    assert.ok(numPlayers > 1 || delayFrames === 0, 'kn_rb_init: solo delay must be 0');
    assert.ok(numPlayers === 1 || (delayFrames >= MIN_DELAY && delayFrames <= MAX_DELAY), 'kn_rb_init: delay range');
    this.numPlayers = numPlayers;
    this.localSlot = localSlot;
    this.delay = delayFrames;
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

  /** What the simulation last applied for (slot, frame); null when that frame was not simulated (or left the ring). */
  appliedInput(slot: number, frame: number): N64Input | null {
    const idx = frame % C_INPUT_RING;
    return this.appliedTag[idx] === frame ? at(at(this.applied, slot), idx) : null;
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
    this.feedLog.push({ slot, frame, input });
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

  sampleConfirmedHash(frame: number): number {
    const snap = this.snaps[frame % C_SNAPSHOT_SLOTS];
    return snap !== undefined && snap.frame === frame ? snap.state | 0 : 0;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Rig: fake clock + fake engine + EngineDriver wired through a recording DriverHost.
// ---------------------------------------------------------------------------------------------------------------------
type Mutants = Pick<DriverConfig, 'mutantSkipVacantFeed'>;
type Packet = { attemptId: number; slot: number; startFrame: number; ackFrame: number; frames: readonly N64Input[] };

interface RigOptions {
  mode: AttemptMode;
  mask: number;
  localSlot: number;
  delay?: number;
  clock?: { now: number };
  mutant?: Mutants;
  localInput?: (n: number) => N64Input;
}

interface Rig {
  clock: { now: number };
  engine: FakeCEngine;
  driver: EngineDriver;
  attempt: NormalizedAttempt;
  delay: number;
  sent: Array<Packet & { atMs: number }>;
  notices: Array<{ slots: readonly number[]; elapsedMs: number; atMs: number }>;
  fails: Array<{ code: string; message: string; atMs: number }>;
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

/** The local player at `localSlot` authors, at sim frame n, the input that lands in frame n + delay. */
function localInputFor(localSlot: number, delay: number): (n: number) => N64Input {
  return (n) => peerInput(localSlot, n + delay);
}

function makeRig(opts: RigOptions): Rig {
  const clock = opts.clock ?? { now: 0 };
  const delay = opts.delay ?? 2;
  const attempt = normalizeAttempt(opts.mask, opts.localSlot, delay);
  const engine = new FakeCEngine(attempt);
  const sent: Rig['sent'] = [];
  const notices: Rig['notices'] = [];
  const fails: Rig['fails'] = [];
  const hooks: Rig['hooks'] = {};
  let reads = 0;
  const localInput = opts.localInput ?? localInputFor(opts.localSlot, attempt.delayFrames);
  const cfg: DriverConfig = {
    attemptId: ATTEMPT_ID,
    localSlot: opts.localSlot,
    activeSlotMask: opts.mask,
    delayFrames: delay,
    mode: opts.mode,
    ...opts.mutant,
  };
  const driver = new EngineDriver(
    engine,
    {
      nowMs: () => clock.now,
      readLocalInput: () => localInput(reads++),
      sendLocalInput: (p) => sent.push({ ...p, atMs: clock.now }),
      onStepped: (simFrame) => hooks.onStepped?.(simFrame),
      emitStats: () => {},
      emitStalled: (slots, elapsedMs) => notices.push({ slots, elapsedMs, atMs: clock.now }),
      emitStallCleared: () => {},
      fail: (code, message) => fails.push({ code, message, atMs: clock.now }),
    },
    cfg,
  );
  return { clock, engine, driver, attempt, delay: attempt.delayFrames, sent, notices, fails, hooks, fed: new Map() };
}

/** Emulates the worker's setTimeout scheduler: wake exactly when the driver asks (min 1 ms), on fake time only. */
function runFor(rig: Rig, ms: number, beforeTick?: (rig: Rig) => void): void {
  const end = rig.clock.now + ms;
  while (rig.clock.now < end && !rig.driver.isStopped()) {
    beforeTick?.(rig);
    rig.clock.now += Math.max(1, rig.driver.tick());
  }
}

/** Runs until `frames` are simulated, the driver stops, or `deadlineMs` of fake time has passed (bounded, never open-ended). */
function runUntilFrame(rig: Rig, frames: number, deadlineMs: number, beforeTick?: (rig: Rig) => void): void {
  const deadline = rig.clock.now + deadlineMs;
  while (rig.driver.getSimFrame() < frames && !rig.driver.isStopped() && rig.clock.now < deadline) {
    runFor(rig, 20, beforeTick);
  }
}

/** Delivers `slot`'s real inputs for frames [next, upTo] (a peer's first authored frame is `delay`). */
function deliver(rig: Rig, slot: number, upTo: number): void {
  for (let f = rig.fed.get(slot) ?? rig.delay; f <= upTo; f += 1) {
    rig.driver.feedRemote(slot, f, peerInput(slot, f));
    rig.fed.set(slot, f + 1);
  }
}

/** A perfectly synced peer at every active remote slot whose inputs arrive `lag` frames late. */
function autoPeers(lag: number): (rig: Rig) => void {
  return (rig) => {
    for (const slot of rig.attempt.activeSlots) {
      if (slot !== rig.attempt.localSlot) deliver(rig, slot, rig.driver.getSimFrame() + rig.delay - lag);
    }
  };
}

const MASK_SLOTS_0_AND_2 = 0b101;
const LOCAL_SLOT = 2;
const REMOTE_SLOT = 0;
const VACANT_SLOT = 1;

// ---------------------------------------------------------------------------------------------------------------------
// normalizeAttempt: slot identity
// ---------------------------------------------------------------------------------------------------------------------
test('normalizeAttempt: local slot 2 with mask 0b101 keeps slot id 2 (numPlayers 3, active [0, 2], vacant [1])', () => {
  assert.deepEqual(normalizeAttempt(MASK_SLOTS_0_AND_2, LOCAL_SLOT, 3), {
    numPlayers: 3,
    localSlot: 2,
    delayFrames: 3,
    activeSlots: [0, 2],
    vacantSlots: [1],
  });
});

test('normalizeAttempt: every non-solo participant keeps its own room slot id; numPlayers = highest slot + 1', () => {
  for (let mask = 1; mask < 1 << MAX_PLAYERS; mask += 1) {
    const active: number[] = [];
    for (let s = 0; s < MAX_PLAYERS; s += 1) if ((mask & (1 << s)) !== 0) active.push(s);
    if (active.length < 2) continue;
    const highest = at(active, active.length - 1);
    for (const local of active) {
      const n = normalizeAttempt(mask, local, 2);
      const label = `mask ${mask.toString(2)} local ${local}`;
      assert.equal(n.localSlot, local, `${label}: local slot id must not be re-indexed`);
      assert.deepEqual(n.activeSlots, active, `${label}: active slots are the room slot ids`);
      assert.equal(n.numPlayers, highest + 1, `${label}: numPlayers counts vacant gap slots`);
      assert.deepEqual(
        n.vacantSlots,
        Array.from({ length: highest + 1 }, (_, s) => s).filter((s) => !active.includes(s)),
        `${label}: vacant slots are exactly the clear bits below the highest set bit`,
      );
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// EngineDriver, rollback mode, local slot 2 / remote slot 0 / vacant slot 1
// ---------------------------------------------------------------------------------------------------------------------
test('rollback, local slot 2: the engine is built with numPlayers 3 / localSlot 2 and the driver authors packets as slot 2', () => {
  const rig = makeRig({ mode: 'rollback', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay: 2 });
  assert.equal(rig.engine.numPlayers, 3);
  assert.equal(rig.engine.localSlot, LOCAL_SLOT);
  assert.deepEqual(rig.attempt.vacantSlots, [VACANT_SLOT]);
  runFor(rig, 200, autoPeers(1));
  assert.ok(rig.sent.length > 5);
  for (const p of rig.sent) {
    assert.equal(p.slot, LOCAL_SLOT, 'local input is authored as room slot 2, not an index within the active slots');
    assert.equal(p.attemptId, ATTEMPT_ID);
  }
  assert.equal(rig.sent[0]?.startFrame, 2, 'the first authored frame is `delay`');
  assert.deepEqual(rig.sent[0]?.frames[0], localInputFor(LOCAL_SLOT, 2)(0));
});

/** `lag` frames late: 1 delivers slot 0's input before the frame is simulated (no rollback), delay + 2 after (rollbacks). */
function assertVacantGapRollbackRun(lag: number, expectRollbacks: boolean): void {
  const frames = 200; // below the 256-entry C input ring, so every frame stays inspectable
  const delay = 3;
  const rig = makeRig({ mode: 'rollback', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay });
  runUntilFrame(rig, frames, 30_000, autoPeers(lag));

  assert.equal(rig.fails.length, 0, `no failure expected, saw ${JSON.stringify(rig.fails)}`);
  assert.equal(rig.driver.getSimFrame(), frames, 'must reach N frames');
  assert.equal(rig.notices.length, 0, 'slot 1 (vacant) is never waited on, so there is never a stall notice');
  assert.equal(rig.driver.isStalled(), false);
  assert.equal(rig.engine.stalledEdgeReturns, 0, 'the C confirmed frame advances because slot 1 is fed');
  assert.ok(rig.engine.contiguous(VACANT_SLOT) >= frames, 'slot 1 contiguity must follow the simulated frames');

  // The vacant slot is fed every frame in (lastFed, simFrame + delay] exactly once, contiguous from `delay`, as neutral.
  const vacantFeeds = rig.engine.feedLog.filter((e) => e.slot === VACANT_SLOT);
  assert.ok(vacantFeeds.length >= frames);
  vacantFeeds.forEach((e, i) => {
    assert.equal(e.frame, delay + i, 'contiguous from `delay` (C seeded [0, delay)), no duplicates');
    assert.deepEqual(e.input, NEUTRAL_INPUT, `slot 1 frame ${e.frame} must be neutral input`);
  });
  const sim = rig.driver.getSimFrame();
  const fedTo = at(vacantFeeds, vacantFeeds.length - 1).frame;
  assert.ok(
    fedTo === sim + delay - 1 || fedTo === sim + delay,
    `fed up to simFrame + delay (fed ${fedTo}, sim ${sim})`,
  );

  // The local slot is authored by step(), never fed through the bridge; the remote slot carries the peer's real inputs.
  assert.equal(rig.engine.feedLog.filter((e) => e.slot === LOCAL_SLOT).length, 0, 'local slot 2 is never fed');
  const remoteFeeds = rig.engine.feedLog.filter((e) => e.slot === REMOTE_SLOT);
  assert.ok(remoteFeeds.length >= frames - 10, 'remote slot 0 input reaches the engine');
  for (const e of remoteFeeds) assert.deepEqual(e.input, peerInput(REMOTE_SLOT, e.frame), `remote frame ${e.frame}`);
  assert.equal(rig.engine.rollbackCount > 0, expectRollbacks, `lag ${lag}: rollbacks ${rig.engine.rollbackCount}`);

  // Only slots 0 and 2 are real in the simulated frames; slot 1 is neutral throughout.
  for (let f = 0; f < delay; f += 1) {
    for (const s of [0, 1, 2])
      assert.deepEqual(rig.engine.appliedInput(s, f), NEUTRAL_INPUT, `bootstrap frame ${f} slot ${s}`);
  }
  for (let f = delay; f < frames - 10; f += 1) {
    assert.deepEqual(rig.engine.appliedInput(VACANT_SLOT, f), NEUTRAL_INPUT, `frame ${f}: vacant slot 1 stays neutral`);
    assert.deepEqual(
      rig.engine.appliedInput(REMOTE_SLOT, f),
      toC(peerInput(REMOTE_SLOT, f)),
      `frame ${f}: slot 0 real`,
    );
    assert.deepEqual(
      rig.engine.appliedInput(LOCAL_SLOT, f),
      toC(localInputFor(LOCAL_SLOT, delay)(f - delay)),
      `frame ${f}: local slot 2 real`,
    );
  }
}

test('rollback, local slot 2: slot 1 is fed neutral every tick, never waited on; remote slot 0 steps the sim to N frames', () => {
  assertVacantGapRollbackRun(1, false); // slot 0's input arrives before each frame is simulated
  assertVacantGapRollbackRun(5, true); // slot 0's input arrives 2 frames after simulation: predicted, then rolled back
});

test('rollback, local slot 2: only active remote slot 0 is accepted by feedRemote (own slot 2, vacant slot 1, out of range are ignored)', () => {
  const rig = makeRig({ mode: 'rollback', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay: 2 });
  const before = rig.engine.feedLog.length;
  rig.driver.feedRemote(LOCAL_SLOT, 5, peerInput(LOCAL_SLOT, 5)); // own slot
  rig.driver.feedRemote(VACANT_SLOT, 5, peerInput(VACANT_SLOT, 5)); // vacant gap slot
  rig.driver.feedRemote(3, 5, peerInput(3, 5)); // beyond numPlayers
  rig.driver.noteRemoteAck(VACANT_SLOT, 99);
  rig.driver.noteRemoteAck(LOCAL_SLOT, 99);
  assert.equal(rig.engine.feedLog.length, before, 'ignored slots never reach the bridge');
  rig.driver.feedRemote(REMOTE_SLOT, 5, peerInput(REMOTE_SLOT, 5));
  rig.driver.feedRemote(REMOTE_SLOT, 5, peerInput(REMOTE_SLOT, 5));
  assert.equal(rig.engine.feedLog.length, before + 1, 'slot 0 is accepted once; the duplicate is dropped');
  assert.equal(rig.engine.feedLog.at(-1)?.slot, REMOTE_SLOT);
});

test('rollback, local slot 2: when remote slot 0 goes silent the stall names slot 0 only, never the vacant slot 1', () => {
  const rig = makeRig({ mode: 'rollback', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay: 6 });
  runFor(rig, 6500); // no remote input at all; default 5 s wall-clock stall deadline
  assert.equal(rig.driver.getSimFrame(), EDGE_STALL_DEPTH + 6, 'frames 0..6+delay step, then the C edge stall holds');
  assert.ok(rig.notices.length >= 3);
  for (const n of rig.notices) assert.deepEqual(n.slots, [REMOTE_SLOT], 'every stall notice names slot 0 only');
  assert.equal(rig.fails.length, 1);
  assert.equal(rig.fails[0]?.code, 'stall-timeout');
  assert.match(rig.fails[0]?.message ?? '', /slot\(s\) 0\.$/);
});

test('rollback, local slot 2: stalled on slot 0, gap repair retransmits slot 2 inputs by slot id (not active index)', () => {
  const delay = 6;
  const held = EDGE_STALL_DEPTH + delay; // 13: the sim holds here; the stalled frame's input is frame 19
  const rig = makeRig({ mode: 'rollback', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay });
  runUntilFrame(rig, held, 5_000); // slot 0 is withheld: the sim runs into the C edge stall
  runFor(rig, 99); // transient < 100 ms rollback stall keeps retransmits <= 2 frames
  const sentBefore = rig.sent.length;
  runFor(rig, 401); // fake time, ~8 retransmits once stallElapsedMs >= 100 ms
  assert.equal(rig.driver.getSimFrame(), held);
  assert.equal(rig.driver.isStalled(), true);
  // Slot 2 authored frame f as peerInput(2, f): distinct and non-neutral. Its index within the active slots would be 1.
  const win = (end: number): N64Input[] =>
    Array.from({ length: REDUNDANCY_K }, (_, i) => peerInput(LOCAL_SLOT, end - i));
  const newest = rig.sent.filter((p) => p.startFrame === held + delay);
  assert.equal(newest.length, 2, 'newest frame is sent once initially and once on the <100 ms transient retransmit');
  assert.ok(
    newest.every((p) => p.frames.length <= 2),
    'transient <100 ms retransmit stays <= 2 frames',
  );
  const repairs = rig.sent.slice(sentBefore);
  assert.ok(repairs.length >= 5, `retransmits while stalled (saw ${repairs.length})`);
  for (const p of repairs) {
    assert.equal(p.slot, LOCAL_SLOT);
    assert.equal(p.ackFrame, delay - 1, 'nothing received from slot 0 yet: the ack is the bootstrap seed');
    assert.equal(p.startFrame, held, 'oldest unacked local frame is `delay`: the window is [6, 13]');
    assert.deepEqual(p.frames, win(held), 'frames 13..6 carry the slot 2 inputs of exactly those frames');
  }
  rig.driver.noteRemoteAck(REMOTE_SLOT, delay); // slot 0 acks through frame 6: the window slides to [7, 14]
  const sentAfterAck = rig.sent.length;
  runFor(rig, 200);
  const slid = rig.sent.slice(sentAfterAck);
  assert.ok(slid.length >= 2, `retransmits after the ack (saw ${slid.length})`);
  for (const p of slid) {
    assert.equal(p.slot, LOCAL_SLOT);
    assert.equal(p.startFrame, held + 1);
    assert.deepEqual(p.frames, win(held + 1), 'frames 14..7');
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// EngineDriver, lockstep (Classic) mode, local slot 2
// ---------------------------------------------------------------------------------------------------------------------
test('lockstep, local slot 2: stalls on remote slot 0 only, never reports vacant slot 1 as waiting, fails naming slot 0', () => {
  const delay = 2;
  const rig = makeRig({ mode: 'lockstep', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay });
  runFor(rig, 6500); // slot 0 never delivers
  assert.equal(rig.driver.getSimFrame(), delay, 'only the bootstrap frames may run without slot 0 input');
  assert.equal(rig.engine.stalledEdgeReturns, 0, 'the lockstep gate stalls before the C engine is asked to step');
  assert.ok(rig.notices.length >= 4);
  for (const n of rig.notices) assert.deepEqual(n.slots, [REMOTE_SLOT], 'notices name slot 0 and never slot 1');
  assert.equal(rig.fails.length, 1);
  assert.equal(rig.fails[0]?.code, 'stall-timeout');
  assert.match(rig.fails[0]?.message ?? '', /slot\(s\) 0\.$/);
});

test('lockstep, local slot 2: each delivered slot 0 frame buys exactly one step; slot 1 never delivers and is never needed', () => {
  const delay = 2;
  const rig = makeRig({ mode: 'lockstep', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay });
  const delivered = new Set<number>();
  rig.hooks.onStepped = (simFrame) => {
    const f = simFrame - 1;
    assert.ok(f < delay || delivered.has(f), `Classic stepped frame ${f} without slot 0's input`);
  };
  runFor(rig, 300);
  assert.equal(rig.driver.getSimFrame(), delay);
  for (let k = 0; k < 20; k += 1) {
    delivered.add(delay + k);
    rig.driver.feedRemote(REMOTE_SLOT, delay + k, peerInput(REMOTE_SLOT, delay + k));
    runFor(rig, 50);
    assert.equal(rig.driver.getSimFrame(), delay + k + 1, `each slot 0 frame buys exactly one step (k=${k})`);
  }
  assert.equal(rig.engine.rollbackCount, 0, 'Classic never rolls back');
  assert.equal(rig.fails.length, 0);
  assert.equal(
    rig.sent.every((p) => p.slot === LOCAL_SLOT),
    true,
    'lockstep also authors as slot 2',
  );
});

test('lockstep, local slot 2: with slot 0 delivering, the sim runs N frames with no stall (the vacant slot never gates)', () => {
  const frames = 200;
  const rig = makeRig({ mode: 'lockstep', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay: 3 });
  runUntilFrame(rig, frames, 30_000, autoPeers(1));
  assert.equal(rig.fails.length, 0, `no failure expected, saw ${JSON.stringify(rig.fails)}`);
  assert.equal(rig.driver.getSimFrame(), frames);
  assert.equal(rig.notices.length, 0, 'no stall notice: nothing is awaited from slot 1');
  assert.equal(rig.engine.rollbackCount, 0);
  assert.equal(rig.engine.stalledEdgeReturns, 0);
  assert.ok(rig.engine.contiguous(VACANT_SLOT) >= frames, 'slot 1 neutral feed keeps the C confirmed frame moving');
});

// Two vacant slots (mask 0b1001): feedVacantSlots must feed EVERY vacant slot, not just the first one.
test('two vacant slots (mask 0b1001): slots 1 and 2 are both fed neutral every frame, never waited on, N frames reached', () => {
  const frames = 200;
  const delay = 3;
  for (const mode of ['rollback', 'lockstep'] as const) {
    for (const local of [0, 3]) {
      const remote = 3 - local; // the other end of the mask
      const label = `${mode}, local ${local}`;
      const rig = makeRig({ mode, mask: 0b1001, localSlot: local, delay });
      assert.deepEqual([rig.attempt.numPlayers, rig.attempt.vacantSlots], [4, [1, 2]], label);
      runUntilFrame(rig, frames, 30_000, autoPeers(1));
      assert.equal(rig.fails.length, 0, `${label}: no failure expected, saw ${JSON.stringify(rig.fails)}`);
      assert.equal(rig.driver.getSimFrame(), frames, `${label}: must reach N frames`);
      assert.equal(rig.notices.length + rig.engine.stalledEdgeReturns, 0, `${label}: nothing waits on a vacant slot`);
      for (const slot of [1, 2]) {
        const feeds = rig.engine.feedLog.filter((e) => e.slot === slot);
        assert.ok(rig.engine.contiguous(slot) >= frames, `${label}: vacant slot ${slot} contiguity follows the sim`);
        feeds.forEach((e, i) => {
          assert.equal(e.frame, delay + i, `${label}: slot ${slot} fed contiguously from \`delay\`, once per frame`);
          assert.deepEqual(e.input, NEUTRAL_INPUT, `${label}: slot ${slot} frame ${e.frame} must be neutral`);
        });
        const fedTo = at(feeds, feeds.length - 1).frame;
        assert.ok(fedTo >= frames + delay - 1, `${label}: slot ${slot} fed to simFrame + delay (${fedTo})`);
        for (let f = 0; f < frames - 10; f += 1) {
          assert.deepEqual(rig.engine.appliedInput(slot, f), NEUTRAL_INPUT, `${label}: slot ${slot} frame ${f}`);
        }
      }
      assert.equal(rig.engine.feedLog.filter((e) => e.slot === local).length, 0, `${label}: local slot is never fed`);
      const remoteFeeds = rig.engine.feedLog.filter((e) => e.slot === remote);
      assert.ok(remoteFeeds.length >= frames - 10, `${label}: remote slot ${remote} input reaches the engine`);
      for (const e of remoteFeeds) assert.deepEqual(e.input, peerInput(remote, e.frame), `${label}: frame ${e.frame}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Two peers, one at slot 0 and one at slot 2 (slot 1 vacant): inputs land in the SAME slot id on both engines.
// ---------------------------------------------------------------------------------------------------------------------
function assertTwoPeersAgreeOnSlotIdentity(mode: AttemptMode): void {
  const frames = 150;
  const delay = 2;
  const latencyMs = 25;
  const clock = { now: 0 };
  const a = makeRig({ mode, mask: MASK_SLOTS_0_AND_2, localSlot: 0, delay, clock });
  const c = makeRig({ mode, mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay, clock });
  const sentSeen = new Map<Rig, number>([
    [a, 0],
    [c, 0],
  ]);
  const inFlight: Array<{
    to: Rig;
    fromSlot: number;
    startFrame: number;
    frames: readonly N64Input[];
    ackFrame: number;
    atMs: number;
  }> = [];
  const pump = (from: Rig, to: Rig): void => {
    const seen = sentSeen.get(from) ?? 0;
    for (const p of from.sent.slice(seen)) {
      inFlight.push({
        to,
        fromSlot: p.slot,
        startFrame: p.startFrame,
        frames: p.frames,
        ackFrame: p.ackFrame,
        atMs: clock.now + latencyMs,
      });
    }
    sentSeen.set(from, from.sent.length);
  };
  const deadline = 20_000;
  while ((a.driver.getSimFrame() < frames + 20 || c.driver.getSimFrame() < frames + 20) && clock.now < deadline) {
    a.driver.tick();
    c.driver.tick();
    pump(a, c);
    pump(c, a);
    for (let i = inFlight.length - 1; i >= 0; i -= 1) {
      const pkt = at(inFlight, i);
      if (pkt.atMs > clock.now) continue;
      inFlight.splice(i, 1);
      pkt.frames.forEach((input, k) => pkt.to.driver.feedRemote(pkt.fromSlot, pkt.startFrame - k, input));
      pkt.to.driver.noteRemoteAck(pkt.fromSlot, pkt.ackFrame);
    }
    clock.now += 1;
  }
  assert.equal(a.fails.length + c.fails.length, 0, `${mode}: no failure expected`);
  assert.ok(
    a.driver.getSimFrame() >= frames && c.driver.getSimFrame() >= frames,
    `${mode}: both peers reach ${frames} frames`,
  );

  for (let f = 0; f < delay; f += 1) {
    for (const s of [0, 1, 2]) {
      assert.deepEqual(a.engine.appliedInput(s, f), NEUTRAL_INPUT, `${mode}: bootstrap frame ${f} slot ${s}`);
    }
  }
  for (let f = delay; f < frames - 30; f += 1) {
    const expected = new Map<number, N64Input>([
      [0, toC(peerInput(0, f))],
      [1, NEUTRAL_INPUT],
      [2, toC(peerInput(2, f))],
    ]);
    for (const [slot, input] of expected) {
      assert.deepEqual(
        a.engine.appliedInput(slot, f),
        input,
        `${mode}: peer at slot 0 applied slot ${slot} frame ${f}`,
      );
      assert.deepEqual(
        c.engine.appliedInput(slot, f),
        input,
        `${mode}: peer at slot 2 applied slot ${slot} frame ${f}`,
      );
    }
  }
}

test('two peers (slot 0 and slot 2, slot 1 vacant) apply identical inputs in identical slots: rollback', () => {
  assertTwoPeersAgreeOnSlotIdentity('rollback');
});

test('two peers (slot 0 and slot 2, slot 1 vacant) apply identical inputs in identical slots: lockstep', () => {
  assertTwoPeersAgreeOnSlotIdentity('lockstep');
});

// ---------------------------------------------------------------------------------------------------------------------
// K4 oracle (same idiom as v2-engine-driver.test.ts, but for local slot 2): real driver passes, mutated driver fails RED.
// ---------------------------------------------------------------------------------------------------------------------
function assertVacantFeedOracleForLocalSlot2(mutant: Mutants = {}): void {
  for (const mode of ['rollback', 'lockstep'] as const) {
    const rig = makeRig({ mode, mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay: 2, mutant });
    assert.deepEqual(rig.attempt.vacantSlots, [VACANT_SLOT]);
    assert.equal(rig.attempt.localSlot, LOCAL_SLOT);
    assert.equal(rig.attempt.numPlayers, 3);
    runUntilFrame(rig, 600, 30_000, autoPeers(1));
    assert.equal(rig.fails.length, 0, `${mode}: slot 2 above vacant slot 1 must never deadlock/fail`);
    assert.equal(rig.driver.getSimFrame(), 600, `${mode}: must run 600 frames`);
    assert.ok(
      rig.engine.contiguous(VACANT_SLOT) >= 600,
      `${mode}: vacant slot 1 must have been fed neutral input all the way`,
    );
  }
}

test('K4 mutantSkipVacantFeed with local slot 2: real driver passes the oracle, mutated driver fails RED', () => {
  assertVacantFeedOracleForLocalSlot2();
  assert.throws(
    () => assertVacantFeedOracleForLocalSlot2({ mutantSkipVacantFeed: true }),
    { name: 'AssertionError', message: /must never deadlock\/fail/ },
    'the mutant must be caught by the stall oracle itself, not by an incidental assertion',
  );
});

test('local slot 2 over vacant slot 1: feedRemoteBatch stall-wake and OOO gap-ask target slot 0 only', () => {
  const rig = makeRig({ mode: 'lockstep', mask: MASK_SLOTS_0_AND_2, localSlot: LOCAL_SLOT, delay: 2 });
  const gapAsks: Array<{ targetSlot: number; fromFrame: number; toFrame: number }> = [];
  const clock = { now: 0 };
  const attempt = normalizeAttempt(MASK_SLOTS_0_AND_2, LOCAL_SLOT, 2);
  const engine = new FakeCEngine(attempt);
  const driver = new EngineDriver(
    engine,
    {
      nowMs: () => clock.now,
      readLocalInput: () => NEUTRAL_INPUT,
      sendLocalInput: () => {},
      onStepped: () => {},
      emitStats: () => {},
      emitGapAsk: (a) => void gapAsks.push(a),
      emitStalled: () => {},
      emitStallCleared: () => {},
      fail: () => {},
    },
    {
      attemptId: ATTEMPT_ID,
      localSlot: LOCAL_SLOT,
      activeSlotMask: MASK_SLOTS_0_AND_2,
      delayFrames: 2,
      mode: 'lockstep',
    },
  );
  // Step bootstrap frames [0, 1], then stall at frame 2
  for (let i = 0; i < 3; i += 1) {
    clock.now += driver.tick();
  }
  assert.equal(driver.getSimFrame(), 2);
  assert.equal(driver.isStalled(), true);
  assert.ok(gapAsks.every((a) => a.targetSlot === REMOTE_SLOT));
  gapAsks.length = 0;

  // Out-of-order batch [4] past the 90ms shared OOO NACK cooldown triggers gap-ask for slot 0 frame 2..3, not vacant slot 1
  clock.now += 90;
  driver.feedRemoteBatch(REMOTE_SLOT, 4, [peerInput(REMOTE_SLOT, 4)]);
  assert.deepEqual(gapAsks, [{ attemptId: ATTEMPT_ID, targetSlot: REMOTE_SLOT, fromFrame: 2, toFrame: 3 }]);
  assert.equal(driver.isWakeReady(), false, 'hole at 2 still blocks lockstep');

  // Batch [3, 2] fills the hole and triggers immediate stall-wake
  clock.now += 1;
  driver.feedRemoteBatch(REMOTE_SLOT, 3, [peerInput(REMOTE_SLOT, 3), peerInput(REMOTE_SLOT, 2)]);
  assert.equal(driver.consumeWakeReady(), true);
  driver.tick();
  assert.equal(driver.getSimFrame(), 3);
  assert.equal(rig.fails.length, 0);
});
