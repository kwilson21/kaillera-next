import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeTabuOscillations,
  evaluateMonotonePromotion,
  findUntestedNewV2Modules,
} from '../../scripts/check-agentic-promotion.ts';
import { buildImpactGraph } from '../../scripts/impact-rules.ts';

test('K4 mutant: ignoring soft regressions wrongly approves curve-error degradation', () => {
  const baseline = {
    hardInvariants: { mismatches: 0, mutantsGreen: 0, governanceErrors: 0, boundaryViolations: 0, locViolations: 0 },
    metrics: { vgpLatencyMs: 8.5, vgpCurveError: 0.01 },
  };
  const candidate = {
    hardInvariants: { mismatches: 0, mutantsGreen: 0, governanceErrors: 0, boundaryViolations: 0, locViolations: 0 },
    metrics: { vgpLatencyMs: 4.0, vgpCurveError: 0.2 },
  };
  assert.equal(evaluateMonotonePromotion(baseline, candidate).approved, false);
  assert.equal(evaluateMonotonePromotion(baseline, candidate, { mutantIgnoreSoftRegression: true }).approved, true);
});

test('K4 mutant: disabling tabu guard silently ignores recent revert without test pairing', () => {
  const recent = [
    {
      sha: 'd168a53f',
      timestampSec: 1_700_000_000,
      subject: 'revert: undo stick curve regression',
      files: ['web/ui/virtual-gamepad/vgp-stick.ts'],
    },
  ];
  assert.equal(analyzeTabuOscillations(['web/ui/virtual-gamepad/vgp-stick.ts'], recent).length, 1);
  assert.equal(
    analyzeTabuOscillations(['web/ui/virtual-gamepad/vgp-stick.ts'], recent, { mutantDisableTabuGuard: true }).length,
    0,
  );
});

test('K4 mutant: disabling zero-orphan check misses newly added untested V2 module', () => {
  const graph = buildImpactGraph();
  assert.equal(findUntestedNewV2Modules(['web/netcode/untested-orphan.ts'], graph).length, 1);
  assert.equal(
    findUntestedNewV2Modules(['web/netcode/untested-orphan.ts'], graph, { mutantDisableOrphanCheck: true }).length,
    0,
  );
});

test('K4 mutant: hard invariant breach (governanceErrors > 0 or NaN) MUST reject promotion', () => {
  const base = {
    hardInvariants: { mismatches: 0, mutantsGreen: 0, governanceErrors: 0, boundaryViolations: 0, locViolations: 0 },
    metrics: { vgpCurveError: 0 },
  };
  assert.equal(
    evaluateMonotonePromotion(base, {
      ...base,
      hardInvariants: { ...base.hardInvariants, governanceErrors: 1 },
    }).approved,
    false,
  );
  assert.equal(
    evaluateMonotonePromotion(base, {
      ...base,
      hardInvariants: { ...base.hardInvariants, locViolations: Number.NaN },
    }).approved,
    false,
  );
});
