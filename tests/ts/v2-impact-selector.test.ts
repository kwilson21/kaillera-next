import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  backtestSince,
  buildImpactGraph,
  orderByValuePerCost,
  partitionSuitesLpt,
  selectImpactedSuites,
} from '../../scripts/select-impacted-suites.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('v2 impact selector skips V1 browser matrix on pure-V2 UI edits and triggers on V1 paths', () => {
  const graph = buildImpactGraph();

  const pureV2Ui = selectImpactedSuites(['web/play/play-v2.css'], graph);
  assert.equal(pureV2Ui.fullSuite, false);
  assert.equal(pureV2Ui.runV1Browser, false);
  assert.equal(pureV2Ui.runV2MacRom, false);

  const v1Play = selectImpactedSuites(['web/static/play.js'], graph);
  assert.equal(v1Play.runV1Browser, true);

  const workerBridge = selectImpactedSuites(['web/workers/worker-protocol.ts'], graph);
  assert.equal(workerBridge.runV1Browser, false);
  assert.equal(workerBridge.runV2MacRom, true);
  assert.ok(workerBridge.tsTests.length > 0, 'worker-protocol change must pull dependent TS tests');

  const wildcard = selectImpactedSuites(['package.json'], graph);
  assert.equal(wildcard.fullSuite, true);
  assert.equal(wildcard.runV1Browser, true);
  assert.equal(wildcard.runV2MacRom, true);
  assert.equal(wildcard.dstRequired, true);
});

test('LPT sharding balances makespan with shard-0 overhead and value-per-cost prioritizes touched suites', () => {
  const suites = ['slow-a.test.ts', 'slow-b.test.ts', 'med-a.test.ts', 'med-b.test.ts', 'fast-a.test.ts'];
  const timings = new Map<string, number>([
    ['slow-a.test.ts', 400],
    ['slow-b.test.ts', 350],
    ['med-a.test.ts', 200],
    ['med-b.test.ts', 180],
    ['fast-a.test.ts', 50],
  ]);
  const shards = partitionSuitesLpt(suites, 2, timings, 150);
  const flat = [...shards[0]!, ...shards[1]!].sort();
  assert.deepEqual(flat, [...suites].sort());
  const load0 = 150 + shards[0]!.reduce((s, f) => s + (timings.get(f) ?? 100), 0);
  const load1 = shards[1]!.reduce((s, f) => s + (timings.get(f) ?? 100), 0);
  assert.ok(Math.abs(load0 - load1) <= 200, `LPT imbalance too high: ${load0} vs ${load1}`);

  const ordered = orderByValuePerCost(
    ['slow-a.test.ts', 'fast-a.test.ts', 'med-b.test.ts'],
    ['med-b.test.ts'],
    timings,
  );
  assert.equal(ordered[0], 'med-b.test.ts', 'directly touched suite must run first');
  assert.equal(ordered[1], 'fast-a.test.ts', 'faster suite must outrank slower untouched suite');
});

test('historical backtest since 2026-12-01 achieves 100% recall and cuts V1 false triggers >=80%', (t) => {
  const isShallow =
    execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT, encoding: 'utf8' }).trim() === 'true';
  if (isShallow) {
    t.skip('shallow git clone lacks Dec 2026 commit history for full backtest');
    return;
  }
  const graph = buildImpactGraph();
  const summary = backtestSince('2026-12-01', graph);
  assert.ok(summary.commitsEvaluated >= 100, `expected >=100 Dec 2026 commits, got ${summary.commitsEvaluated}`);
  assert.equal(summary.recallPct, 100, `missed test-editing commits: ${summary.missed.join(', ')}`);
  assert.ok(
    summary.v1FalseTriggerEliminatedPct >= 80,
    `expected >=80% V1 false-trigger reduction, got ${summary.v1FalseTriggerEliminatedPct.toFixed(1)}%`,
  );
});
