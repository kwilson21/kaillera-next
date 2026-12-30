import assert from 'node:assert/strict';
import test from 'node:test';
import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import { runDstMatch } from './dst-harness.ts';
import { MapElitesArchive, mutateGenome, seedInitialGenomes } from './map-elites-archive.ts';
import { formatCorpusEntry, minimizeFailingTrace, minimizeHierarchicalTrace } from './trace-minimizer.ts';

test('MAP-Elites archive explores 2P-4P, burst_jitter, and upward mutations deterministically', () => {
  const runArchive = () => {
    const archive = new MapElitesArchive();
    const rng = new SeededRng(12345);
    const seeds = seedInitialGenomes(9000);
    const playerCounts = new Set<number>();
    const profiles = new Set<string>();
    let maxDelay = 0;
    let maxJitter = 0;
    for (let i = 0; i < 64; i += 1) {
      const g =
        i < seeds.length ? seeds[i]! : mutateGenome(archive.pickParent(rng) ?? seeds[i % seeds.length]!, rng, 9500 + i);
      playerCounts.add(g.playerCount);
      profiles.add(g.directedProfile);
      if (g.delay > maxDelay) maxDelay = g.delay;
      if (g.jitterFrames > maxJitter) maxJitter = g.jitterFrames;
      const res = runDstMatch(g.seed, g.scenario, {
        frames: 150,
        playerCount: g.playerCount,
        delay: g.delay,
        lossRate: g.lossRate,
        jitterFrames: g.jitterFrames,
        baseLatencyFrames: g.baseLatencyFrames,
        directedProfile: g.directedProfile,
      });
      assert.equal(res.ok, true, `MAP-Elites genome ${g.seed} (${g.playerCount}p ${g.scenario}) failed: ${res.reason}`);
      archive.record(g, { maxRollbackDepth: res.maxRollbackDepth ?? 0, rollbacks: res.rollbacks });
    }
    return { keys: archive.cellKeyList().sort(), playerCounts, profiles, maxDelay, maxJitter };
  };

  const run1 = runArchive();
  const run2 = runArchive();
  assert.deepEqual(run1.keys, run2.keys, 'MAP-Elites archive must be deterministic across identical runs');
  assert.ok(run1.keys.length >= 10, `expected diverse archive cells, got ${run1.keys.length}`);
  assert.deepEqual([...run1.playerCounts].sort(), [2, 3, 4]);
  assert.ok(run1.profiles.has('burst_jitter'), 'burst_jitter profile must be reachable');
  assert.ok(run1.maxDelay >= 4, `expected upward delay mutations >= 4, got ${run1.maxDelay}`);
  assert.ok(run1.maxJitter >= 4, `expected upward jitter mutations >= 4, got ${run1.maxJitter}`);
});

test('DST regressions: seed 29778 late_join eviction re-anchor and 4P departed_slot_seal', () => {
  const lateJoin = runDstMatch(29778, 'late_join', {
    frames: 300,
    playerCount: 2,
    delay: 1,
    lossRate: 0.026975143523886788,
    jitterFrames: 0,
    baseLatencyFrames: 1,
    directedProfile: 'uniform',
  });
  assert.equal(lateJoin.ok, true, `seed 29778 late_join failed: ${lateJoin.reason}`);

  for (let s = 0; s < 12; s += 1) {
    const seal4p = runDstMatch(50_000 + s, 'departed_slot_seal', {
      frames: 300,
      playerCount: 4,
      delay: 2,
      lossRate: 0.06,
      jitterFrames: 3,
      baseLatencyFrames: 2,
      directedProfile: 'burst_jitter',
    });
    assert.equal(seal4p.ok, true, `4P departed_slot_seal seed ${50_000 + s} failed: ${seal4p.reason}`);
  }
});

test('hierarchical ddmin enforces maxOracleCalls strictly, propagates hitCallCap, and avoids comma key collisions', () => {
  const trace: string[] = [];
  for (let blk = 0; blk < 12; blk += 1) {
    for (let i = 0; i < 4; i += 1) {
      trace.push(blk === 7 && i === 2 ? 'BUG_A' : blk === 7 && i === 3 ? 'BUG_B' : `ok_${blk}_${i}`);
    }
  }
  const oracle = (cand: readonly string[]): boolean => cand.includes('BUG_A') && cand.includes('BUG_B');
  const flat = minimizeFailingTrace(trace, oracle, (x) => x);
  const hier = minimizeHierarchicalTrace(
    trace,
    oracle,
    (x) => x,
    (x) => (x.startsWith('BUG') ? 'fault' : x.slice(0, 5)),
  );
  assert.deepEqual(hier.minimized, ['BUG_A', 'BUG_B']);
  assert.ok(hier.oracleCalls <= flat.oracleCalls, `expected hier (${hier.oracleCalls}) <= flat (${flat.oracleCalls})`);

  // Strict maxOracleCalls cap + hitCallCap propagation.
  let actualCalls = 0;
  const capped = minimizeHierarchicalTrace(
    trace,
    (cand) => {
      actualCalls += 1;
      return oracle(cand);
    },
    (x) => x,
    (x) => x.slice(0, 5),
    { maxOracleCalls: 2 },
  );
  assert.ok(actualCalls <= 2, `oracle invoked ${actualCalls} times > cap 2`);
  assert.ok(capped.oracleCalls <= 2, `reported oracleCalls ${capped.oracleCalls} > cap 2`);
  assert.equal(capped.hitCallCap, true);

  // Comma-containing block keys must NOT collide (["a,b","c"] vs ["a","b,c"]).
  const commaTrace = ['a,b', 'c', 'a', 'b,c'];
  const commaRes = minimizeHierarchicalTrace(
    commaTrace,
    (cand) => cand.includes('a') && cand.includes('b,c'),
    (x) => x,
    (x) => (x === 'a,b' || x === 'c' ? 'g1' : 'g2'),
  );
  assert.deepEqual(commaRes.minimized, ['a', 'b,c']);

  const entry = formatCorpusEntry(10004, 'late_join', 'Missing seeded applied_tag_frame', hier.minimized.length, {
    playerCount: 3,
    delay: 2,
    lossRate: 0.04,
  });
  assert.equal(entry.seed, 10004);
  assert.equal(entry.scenario, 'late_join');
  assert.equal(entry.playerCount, 3);
  assert.match(entry.note, /2 steps/);
});
