import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadEsbuildMetafileEdges } from '../../scripts/impact-rules.ts';
import {
  backtestSince,
  buildImpactGraph,
  orderByValuePerCost,
  partitionSuitesLpt,
  selectImpactedSuites,
} from '../../scripts/select-impacted-suites.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('v2 impact selector gates V1/V2 browser & Mac ROM accurately and fails closed on unmapped/core/training files', () => {
  const graph = buildImpactGraph();

  const pureV2Ui = selectImpactedSuites(['web/play/play-v2.css'], graph);
  assert.equal(pureV2Ui.fullSuite, false);
  assert.equal(pureV2Ui.runV1Browser, false);
  assert.equal(pureV2Ui.runV2Browser, true);
  assert.equal(pureV2Ui.runV2MacRom, false);
  assert.ok(pureV2Ui.tsTests.includes('tests/ts/v2-vgp-design.test.ts'));

  const v1Play = selectImpactedSuites(['web/static/play.js'], graph);
  assert.equal(v1Play.runV1Browser, true);
  assert.equal(v1Play.runV2Browser, false);

  const workerBridge = selectImpactedSuites(['web/workers/worker-protocol.ts'], graph);
  assert.equal(workerBridge.runV1Browser, false);
  assert.equal(workerBridge.runV2Browser, true);
  assert.equal(workerBridge.runV2MacRom, true);
  assert.ok(workerBridge.tsTests.length > 0, 'worker-protocol change must pull dependent TS tests');

  const coreEdit = selectImpactedSuites(['core/kn_host.c'], graph);
  assert.equal(coreEdit.runV2MacRom, true);
  assert.ok(coreEdit.coreTests.includes('tests/core/core-abi-and-harnesses.test.mjs'));
  assert.ok(coreEdit.dstTests.includes('tests/dst/netcode-dst.test.ts'));

  const trainEdit = selectImpactedSuites(['tools/training/pareto_sweep.py'], graph);
  assert.ok(trainEdit.pyTrainingTests.includes('tests/training/test_pareto_sweep.py'));

  const unmapped = selectImpactedSuites(['Dockerfile'], graph);
  assert.equal(unmapped.fullSuite, true);
  assert.equal(unmapped.runV1Browser, true);
  assert.equal(unmapped.runV2Browser, true);
  assert.equal(unmapped.runV2MacRom, true);

  const wildcard = selectImpactedSuites(['package.json'], graph);
  assert.equal(wildcard.fullSuite, true);
  assert.equal(wildcard.runV1Browser, true);
  assert.equal(wildcard.runV2Browser, true);
  assert.equal(wildcard.runV2MacRom, true);
  assert.equal(wildcard.dstRequired, true);
});

test('loadEsbuildMetafileEdges parses esbuild metafiles into reverse dependency edges', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-meta-'));
  try {
    const metaPath = join(dir, 'meta.json');
    writeFileSync(
      metaPath,
      JSON.stringify({
        inputs: {
          'web/play/index.ts': { imports: [{ path: 'web/play/helper.ts' }, { path: 'node_modules/zod/index.js' }] },
        },
      }),
    );
    const rev = new Map<string, Set<string>>();
    loadEsbuildMetafileEdges(metaPath, rev);
    assert.ok(rev.get('web/play/helper.ts')?.has('web/play/index.ts'));
    assert.equal(rev.has('node_modules/zod/index.js'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('non-tautological historical backtest since 2026-12-01 achieves >=85% recall and cuts V1 false triggers >=70%', (t) => {
  const isShallow =
    execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: ROOT, encoding: 'utf8' }).trim() === 'true';
  if (isShallow) {
    t.skip('shallow git clone lacks Dec 2026 commit history for full backtest');
    return;
  }
  const graph = buildImpactGraph();
  const summary = backtestSince('2026-12-01', graph);
  assert.ok(summary.commitsEvaluated >= 100, `expected >=100 Dec 2026 commits, got ${summary.commitsEvaluated}`);
  assert.ok(
    summary.recallPct >= 85,
    `expected >=85% non-tautological recall, got ${summary.recallPct.toFixed(1)}% (missed: ${summary.missed.join(', ')})`,
  );
  assert.ok(
    summary.v1FalseTriggerEliminatedPct >= 70,
    `expected >=70% V1 false-trigger reduction, got ${summary.v1FalseTriggerEliminatedPct.toFixed(1)}%`,
  );
});

test('V2-staged web/static assets trigger both V1 and V2 browser suites', () => {
  const graph = buildImpactGraph();
  const sel = selectImpactedSuites(['web/static/play.css'], graph);
  assert.equal(sel.runV1Browser, true);
  assert.equal(sel.runV2Browser, true);
  const selErr = selectImpactedSuites(['web/static/error-v2.html'], graph);
  assert.equal(selErr.runV2Browser, true);
});
