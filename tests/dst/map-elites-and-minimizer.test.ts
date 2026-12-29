import assert from 'node:assert/strict';
import test from 'node:test';
import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import { runDstMatch } from './dst-harness.ts';
import { MapElitesArchive, mutateGenome, seedInitialGenomes } from './map-elites-archive.ts';
import { formatCorpusEntry, minimizeFailingTrace, minimizeHierarchicalTrace } from './trace-minimizer.ts';

test('MAP-Elites archive populates diverse 2P-4P DST behavioral cells deterministically', () => {
  const archive = new MapElitesArchive();
  const rng = new SeededRng(12345);
  const seeds = seedInitialGenomes(9000);
  for (let i = 0; i < 24; i += 1) {
    const parent = archive.pickParent(rng) ?? seeds[i % seeds.length]!;
    const g = mutateGenome(parent, rng, 9500 + i);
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
  assert.ok(archive.size() >= 6, `expected diverse archive cells, got ${archive.size()}`);
});

test('hierarchical ddmin shrinks block-structured traces in fewer oracle calls than flat ddmin', () => {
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

  const entry = formatCorpusEntry(10004, 'late_join', 'Missing seeded applied_tag_frame', hier.minimized.length);
  assert.equal(entry.seed, 10004);
  assert.equal(entry.scenario, 'late_join');
  assert.match(entry.note, /2 steps/);
});
