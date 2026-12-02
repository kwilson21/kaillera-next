import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { CheckpointRecovery } from '../../web/src/checkpoint-recovery.ts';
import { CheckpointJournal, neutral } from '../../web/src/checkpoint-journal.ts';
import { decodeCheckpoint, type CheckpointWire } from '../../web/src/checkpoint-wire.ts';
import type { Input } from '../../web/src/owner-proof.ts';

type Filter = (from: number, m: CheckpointWire) => boolean;

test('verified first inputs update pacing and freshness before the next frame', () => {
  const source = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
  const resume = source.indexOf('const _checkpointResume =');
  const begin = source.indexOf("_setLastSyncState(null, 'verified checkpoint');", resume);
  const end = source.indexOf('_unsafeCheckpointRoutes.clear();', begin);
  assert.ok(resume >= 0 && begin > resume && end > begin);
  const r = 1171;
  const advance = (returning: number, phantom = false) => {
    const frames = { 1: 1163, 2: 1170, 3: 1167 };
    const stamps = { 1: 10, 2: 11, 3: 12 };
    const context = vm.createContext({
      r,
      run: { returning },
      values: new Map([
        [0, neutral],
        [1, neutral],
        [2, neutral],
      ]),
      _playerSlot: 0,
      _localInputs: {},
      _remoteInputs: {},
      _lastRemoteFrame: 1170,
      _lastRemoteFramePerSlot: frames,
      _peerLastAdvanceTime: stamps,
      _peerPhantom: { 1: phantom },
      _inputFromTuple: (input: Input) => input,
      _settleInputsBefore: () => {},
      _feedCInput: () => {},
      _setLastSyncState: () => {},
      performance: { now: () => 500 },
      m: null,
    });
    vm.runInContext(source.slice(begin, end), context);
    return { frames, stamps, latest: context._lastRemoteFrame };
  };
  assert.deepEqual(advance(1), { frames: { 1: r, 2: r, 3: 1167 }, stamps: { 1: 500, 2: 500, 3: 12 }, latest: r });
  assert.deepEqual(advance(1, true), {
    frames: { 1: 1163, 2: r, 3: 1167 },
    stamps: { 1: 10, 2: 500, 3: 12 },
    latest: r,
  });
  assert.deepEqual(advance(-1), {
    frames: { 1: 1163, 2: 1170, 3: 1167 },
    stamps: { 1: 10, 2: 11, 3: 12 },
    latest: 1170,
  });
});

type TestPeer = {
  frame: number;
  scope: boolean;
  route: boolean;
  restores: number;
  steps: number;
  resumed: number;
  logged: string[];
  wake: (() => void) | null;
};
async function match(
  allow: Filter = () => true,
  size = 3,
  { span = 60, freezeImmediately = true, replayed = (_slot: number) => {} } = {},
) {
  const members = Array.from({ length: size }, (_, slot) => ({ slot, sid: 'player-' + slot }));
  const scope = { match: 'session', mask: (1 << size) - 1, fingerprint: 'core-rom', members };
  const state = members.map((): TestPeer => ({
    frame: 0,
    scope: true,
    route: true,
    restores: 0,
    steps: 0,
    resumed: 0,
    logged: [],
    wake: null,
  }));
  const queue: { from: number; msg: CheckpointWire }[] = [];
  const traffic: { from: number; msg: CheckpointWire }[] = [];
  const value = (slot: number, tag: number): Input => [tag % 2, slot, tag % 83, 0, 0];
  const peers = members.map(({ slot }) => {
    const s = state[slot];
    assert.ok(s);
    return new CheckpointRecovery(
      {
        scope: () => (s.scope ? scope : null),
        rosterConfirmed: () => true,
        frame: () => s.frame,
        delay: () => 2,
        safe: () => true,
        failed: () => 0,
        capture: () => ({
          frame: s.frame,
          bytes: Uint8Array.of(s.frame),
          hle: Uint8Array.of(9),
          hidden: Uint32Array.of(1),
          fifo: Uint32Array.of(5),
        }),
        install: (snapshot) => {
          s.frame = snapshot.frame;
          s.restores++;
          return true;
        },
        replay: (step) => {
          assert.equal(step.frame, s.frame);
          assert.deepEqual(
            step.inputs,
            members.map((m) => (s.frame < 2 ? neutral : value(m.slot, s.frame - 2))),
          );
          s.frame++;
          s.steps++;
          replayed(slot);
          return true;
        },
        prepare: (r) => r === s.frame,
        first: () => value(slot, span),
        resume: (r, inputs, run) => {
          assert.equal(r, span);
          assert.equal(run.request, 7);
          assert.equal(inputs.size, size);
          s.resumed++;
        },
        currentRoute: () => s.route,
        canReturn: (id) => id === 7,
        log: (l) => {
          s.logged.push(l);
        },
        unresolved: () => {},
        recovering: () => {},
        send: (raw) => {
          const msg = decodeCheckpoint(raw);
          assert.ok(msg);
          const packet = { from: slot, msg };
          traffic.push(packet);
          if (allow(slot, msg)) queue.push(packet);
        },
      },
      scope,
      slot,
      (wake: () => void) => {
        s.wake = wake;
        return () => {
          s.wake = null;
        };
      },
    );
  });
  function deliver(from: number, msg: CheckpointWire) {
    const sender = members[from],
      target = members.find((m) => m.sid === msg.targetSid);
    assert.ok(sender && target);
    peers[target.slot]?.receive({ ...msg, knFrom: { ...sender, owner: from === 0 } });
  }
  async function advance(until: () => boolean, advanceClock = () => {}) {
    for (let i = 0; i < 220; i++) {
      advanceClock();
      while (queue.length) {
        const next = queue.shift();
        if (next) deliver(next.from, next.msg);
      }
      for (const s of state) s.wake?.();
      if (until()) return;
      await delay(2);
    }
    assert.fail('coordinator did not reach expected state: ' + peers.map((p) => p.phase).join(','));
  }
  peers.forEach((p) => p.sample(0));
  await advance(() => state.every((s) => s.logged.some((l) => l.includes('CHECKPOINT-AGREED'))));
  peers.forEach((peer, slot) => {
    for (let tag = 0; tag < span; tag++) {
      peer.journal.witness(slot, tag, value(slot, tag));
      peer.journal.executed(
        tag,
        2,
        members.map(() => neutral),
      );
    }
  });
  state.forEach((s) => {
    s.frame = span - 60;
  });
  assert.equal(peers[0]?.request(1, 7), true);
  if (freezeImmediately) {
    state.forEach((s) => {
      s.frame = span;
    });
  }
  return { peers, state, traffic, advance, deliver };
}

test('three and four cores replay authored inputs and release once, with duplicate install receipts', async () => {
  for (const size of [3, 4]) {
    const m = await match(undefined, size);
    await m.advance(() => m.state.every((s) => s.resumed === 1));
    for (const p of m.traffic.filter((p) => p.msg.op === 'installed')) m.deliver(p.from, p.msg);
    for (const s of m.state) s.wake?.();
    assert.ok(m.state.every((s) => s.resumed === 1 && s.restores === 1 && s.steps === 60));
  }
});

test('four players can share the relay limit during a long protected reconnect', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const sent: number[] = [];
  let dropped = 0;
  const span = 2000;
  const m = await match(
    (_, message) => {
      if (message.op === 'vote') return true;
      while (sent[0] !== undefined && sent[0] < now - 1000) sent.shift();
      if (sent.length === 60) {
        dropped++;
        return false;
      }
      sent.push(now);
      return true;
    },
    4,
    { span },
  );
  await m.advance(
    () => dropped > 0 || m.state.every((s) => s.resumed === 1),
    () => (now += 100),
  );
  assert.equal(dropped, 0);
  assert.ok(m.state.every((s) => s.resumed === 1 && s.restores === 1 && s.steps === span));
});

test('an installed owner repairs a dropped final journal batch before the freeze deadline', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const span = 2000;
  let attempts = 0;
  const m = await match(
    (from, msg) => {
      if (from === 1 && msg.op === 'journal' && msg.targetSid === 'player-0' && msg.start === 1920)
        return ++attempts > 1;
      return true;
    },
    4,
    { span, freezeImmediately: false },
  );
  await m.advance(
    () => m.state.every((s) => s.resumed === 1) || m.peers[0]?.phase === 'unresolved',
    () => {
      now += 100;
      if (now === 5000) for (const s of m.state) s.frame = span;
    },
  );
  assert.equal(attempts, 2);
  assert.ok(now < 20000);
  assert.ok(m.state.every((s) => s.resumed === 1 && s.restores === 1 && s.steps === span));
});
test('returning owner records need the stamped sender, same epoch and exact bystander value', async () => {
  for (const attempt of ['wrong-owner', 'stale', 'conflict']) {
    const m = await match((from, msg) => from !== 1 || msg.op !== 'journal');
    await m.advance(() => m.peers.every((p) => p.phase === 'frozen'));
    for (const { msg } of m.traffic.filter((p) => p.from === 1 && p.msg.op === 'journal')) {
      if (msg.op !== 'journal') continue;
      if (attempt === 'conflict') {
        const target = m.peers.find((p) => p.self === Number(msg.targetSid.slice(-1)));
        target?.witness(1, 'player-1', msg.start, [4, 0, 0, 0, 0]);
        m.deliver(1, msg);
      } else if (attempt === 'stale') m.deliver(1, { ...msg, epoch: 11 });
      else m.deliver(2, msg);
    }
    m.state.forEach((s) => s.wake?.());
    assert.ok(m.state.every((s) => !s.resumed && !s.restores));
  }
});
test('a missing install receipt holds all players after replay and a replaced channel cannot commit', async () => {
  const m = await match((from, msg) => from !== 2 || msg.op !== 'installed');
  await m.advance(() => m.state.every((s) => s.logged.some((l) => l.includes('CHECKPOINT-INSTALLED'))));
  assert.ok(m.state.every((s) => !s.resumed));
  const host = m.state[0];
  assert.ok(host);
  host.route = false;
  const ack = m.traffic.find((p) => p.from === 2 && p.msg.op === 'installed' && p.msg.targetSid === 'player-0');
  assert.ok(ack);
  m.deliver(ack.from, ack.msg);
  await m.advance(() => m.peers.every((p) => p.phase === 'unresolved'));
  assert.ok(!m.traffic.some((p) => p.msg.op === 'release'));
});
test('an installed peer recovers a lost release and first input from the recorded decision', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let held = true;
  const m = await match(
    (_from, msg) => !(held && msg.targetSid === 'player-2' && ['ready', 'release'].includes(msg.op)),
  );
  await m.advance(() => m.peers[0]?.phase === 'committed' && m.peers[2]?.phase === 'installed');
  held = false;
  const frozen = m.traffic.find((p) => p.msg.op === 'freeze');
  assert.ok(frozen && frozen.msg.op === 'freeze');
  assert.ok(!m.traffic.some((p) => p.msg.op === 'decision'));
  await m.advance(
    () => m.state.every((s) => s.resumed === 1),
    () => (now += 100),
  );
  const count = m.traffic.length;
  m.deliver(2, { ...frozen.msg, op: 'decision', targetSid: 'player-0' });
  assert.deepEqual(
    m.traffic.slice(count).map((p) => p.msg.op),
    ['release', 'ready'],
  );
});
test('a replaced socket roster before the writes remains paused', async () => {
  const m = await match();
  const s = m.state[0];
  assert.ok(s);
  s.scope = false;
  s.wake?.();
  assert.equal(m.peers[0]?.phase, 'unresolved');
  assert.equal(s.restores, 0);
});
test('the bounded journal refuses conflicting observations and old tags cannot evict new ones', () => {
  const j = new CheckpointJournal(1, [0, 1, 2]);
  j.witness(1, 2048, neutral);
  j.witness(1, 0, [9, 0, 0, 0, 0]);
  assert.equal(j.owner(0), undefined);
  assert.deepEqual(j.owner(2048), neutral);
  j.executed(2048, 0, [neutral, neutral, neutral]);
  assert.ok(j.transcript(2048, 2049));
  j.witness(2, 2048, neutral);
  j.witness(2, 2048, [8, 0, 0, 0, 0]);
  assert.equal(j.transcript(2048, 2049), null);
});

test('a stopped frame pump still aborts on a changed route', async () => {
  const { peers, state } = await match();
  const host = state[0]!;
  host.frame = 20;
  host.route = false;
  host.wake?.();
  assert.equal(peers[0]?.phase, 'unresolved');
  assert.equal(host.restores, 0);
  assert.equal(host.wake, null);
});

test('a planned freeze holds the boundary until the recovery clock can process it', async () => {
  const { peers, state } = await match();
  const host = state[0]!;
  const recovery = peers[0]!;
  host.frame = 59;
  assert.equal(recovery.holdsFrame, false);
  host.wake?.();
  assert.equal(recovery.phase, 'approaching');
  host.frame = 60;
  assert.equal(recovery.holdsFrame, true);
  assert.equal(recovery.phase, 'approaching');
  host.wake?.();
  assert.equal(recovery.phase, 'frozen');
  assert.equal(recovery.holdsFrame, true);
});

test('a stopped frame pump expires before the planned checkpoint boundary', async (t) => {
  const startedAt = performance.now();
  const now = t.mock.method(performance, 'now', () => startedAt);
  const { peers, state } = await match();
  const host = state[0]!;
  host.frame = 20;
  now.mock.mockImplementation(() => startedAt + 19999);
  host.wake?.();
  assert.equal(peers[0]?.phase, 'approaching');
  now.mock.mockImplementation(() => startedAt + 20000);
  host.wake?.();
  assert.equal(peers[0]?.phase, 'unresolved');
  assert.equal(host.restores, 0);
  assert.equal(host.wake, null);
});

test('an admitted long replay can finish after the original deadline on a slower peer', async (t) => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const span = 1308;
  const m = await match(undefined, 3, {
    span,
    replayed: (slot) => {
      if (slot === 2) elapsed++;
    },
  });
  await m.advance(
    () =>
      m.peers[2]?.phase === 'replaying' &&
      m.state.slice(0, 2).every((s) => s.logged.some((line) => line.startsWith('CHECKPOINT-INSTALLED'))),
    () => (elapsed += 100),
  );
  assert.ok(m.state.every((s) => s.resumed === 0));
  elapsed = 20000;
  m.state[2]?.wake?.();
  assert.equal(m.peers[2]?.phase, 'replaying');
  await m.advance(() => m.state.every((s) => s.resumed === 1));
  assert.ok(m.state.every((s) => s.restores === 1 && s.steps === span));
});

test('the coordinator expires a missing install receipt at the fixed outer bound', async (t) => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const span = 2032;
  const m = await match((from, msg) => from !== 2 || msg.op !== 'installed', 3, { span });
  await m.advance(
    () => m.state.every((s) => s.logged.some((line) => line.startsWith('CHECKPOINT-INSTALLED'))),
    () => (elapsed += 100),
  );
  elapsed = 60639;
  m.state[0]?.wake?.();
  assert.equal(m.peers[0]?.phase, 'installed');
  elapsed = 60640;
  const ack = m.traffic.find((p) => p.from === 2 && p.msg.op === 'installed' && p.msg.targetSid === 'player-0');
  assert.ok(ack);
  m.deliver(ack.from, ack.msg);
  await m.advance(() => m.peers.every((p) => p.phase === 'unresolved'));
  assert.ok(m.state.every((s) => s.resumed === 0));
  assert.ok(!m.traffic.some((p) => p.msg.op === 'release'));
});

test('Low #7: constructor logs CHECKPOINT-ROSTER-DIGEST-FAILED instead of rejecting unhandled when digest fails', async (t) => {
  t.mock.method(crypto.subtle, 'digest', async () => {
    throw new Error('subtle unavailable');
  });
  const logs: string[] = [];
  const scope = {
    match: 'm-digest-fail',
    members: [
      { slot: 0, sid: 'p0' },
      { slot: 1, sid: 'p1' },
    ],
    fingerprint: 'fp',
    mask: 3,
  };
  const recovery = new CheckpointRecovery(
    {
      scope: () => scope,
      rosterConfirmed: () => true,
      frame: () => 0,
      delay: () => 2,
      safe: () => true,
      failed: () => 0,
      capture: () => null,
      install: () => true,
      replay: () => true,
      prepare: () => true,
      first: () => neutral,
      resume: () => {},
      canReturn: () => false,
      currentRoute: () => true,
      send: () => {},
      log: (s) => logs.push(s),
      recovering: () => {},
      unresolved: () => {},
    },
    scope,
    0,
  );
  await delay(10);
  recovery.close();
  assert.ok(logs.some((line) => line.startsWith('CHECKPOINT-ROSTER-DIGEST-FAILED')));
});
