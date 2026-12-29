import assert from 'node:assert/strict';
import test from 'node:test';
import { buildImpactGraph, selectImpactedSuites } from '../../scripts/select-impacted-suites.ts';

test('K4 mutant: dropping bridge edges loses cross-boundary neural model -> test linkage', () => {
  const healthy = buildImpactGraph();
  const mutated = buildImpactGraph({ mutantDropBridgeEdges: true });

  const healthySel = selectImpactedSuites(['web/static/neural_predictor_model.json'], healthy);
  const mutatedSel = selectImpactedSuites(['web/static/neural_predictor_model.json'], mutated);
  assert.ok(healthySel.coreTests.includes('tests/core/neural-predictor-default.test.ts'));
  assert.equal(mutatedSel.coreTests.includes('tests/core/neural-predictor-default.test.ts'), false);
});

test('K4 mutant: disabling fail-closed wildcard rule fails to trigger full suite on package.json', () => {
  const graph = buildImpactGraph();
  const healthy = selectImpactedSuites(['package.json'], graph);
  const mutated = selectImpactedSuites(['package.json'], graph, { mutantDisableFailClosed: true });

  assert.equal(healthy.fullSuite, true);
  assert.equal(mutated.fullSuite, false);
});
