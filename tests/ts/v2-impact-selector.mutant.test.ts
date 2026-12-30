import assert from 'node:assert/strict';
import test from 'node:test';
import { buildImpactGraph, selectImpactedSuites } from '../../scripts/select-impacted-suites.ts';

test('K4 mutant: dropping bridge edges loses core/ and neural-model -> test linkage', () => {
  const healthy = buildImpactGraph();
  const mutated = buildImpactGraph({ mutantDropBridgeEdges: true });

  const healthySel = selectImpactedSuites(['web/static/neural_predictor_model.json'], healthy);
  const mutatedSel = selectImpactedSuites(['web/static/neural_predictor_model.json'], mutated, {
    mutantDropBridgeEdges: true,
  });
  assert.ok(healthySel.coreTests.includes('tests/core/neural-predictor-default.test.ts'));
  assert.equal(mutatedSel.coreTests.includes('tests/core/neural-predictor-default.test.ts'), false);

  const healthyCore = selectImpactedSuites(['core/kn_host.c'], healthy);
  const mutatedCore = selectImpactedSuites(['core/kn_host.c'], mutated, { mutantDropBridgeEdges: true });
  assert.ok(healthyCore.dstTests.includes('tests/dst/netcode-dst.test.ts'));
  assert.equal(mutatedCore.dstTests.includes('tests/dst/netcode-dst.test.ts'), false);
});

test('K4 mutant: disabling fail-closed rule drops full suite and browser/ROM flags on wildcard and unmapped files', () => {
  const graph = buildImpactGraph();
  for (const target of ['package.json', 'Dockerfile']) {
    const healthy = selectImpactedSuites([target], graph);
    const mutated = selectImpactedSuites([target], graph, { mutantDisableFailClosed: true });
    assert.equal(healthy.fullSuite, true);
    assert.equal(healthy.runV1Browser, true);
    assert.equal(healthy.runV2Browser, true);
    assert.equal(healthy.runV2MacRom, true);
    assert.equal(mutated.fullSuite, false);
    assert.equal(mutated.runV1Browser, false);
  }
});
