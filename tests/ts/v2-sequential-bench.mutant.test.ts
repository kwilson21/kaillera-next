import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePairedMsprt, V2_GQI_METRIC_SPECS } from '../../scripts/v2-sequential-bench.ts';

test('K4 mutant: allowing mismatched delay frames masks invalid benchmark comparison', () => {
  const spec = V2_GQI_METRIC_SPECS.find((m) => m.metric === 'applicationRttMs')!;
  const pairs = [
    {
      seed: 1,
      baselineValue: 40,
      candidateValue: 40,
      baselineDelayFrames: 1,
      candidateDelayFrames: 3,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    },
    {
      seed: 2,
      baselineValue: 40,
      candidateValue: 40,
      baselineDelayFrames: 1,
      candidateDelayFrames: 3,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    },
  ];
  assert.equal(evaluatePairedMsprt(spec, pairs).decision, 'invalid');
  assert.notEqual(evaluatePairedMsprt(spec, pairs, { mutantAllowDelayMismatch: true }).decision, 'invalid');
});

test('K4 mutant: omitting multiple-testing adjustment flips continue to false reject-regression', () => {
  const spec = { metric: 'applicationRttMs', direction: 1 as const, absFloor: 10, relFraction: 0.1 };
  const pairs = Array.from({ length: 12 }, (_, idx) => ({
    seed: idx + 1,
    baselineValue: 40,
    candidateValue: 56 + (idx % 2 === 0 ? 1 : -1) * 5,
    baselineDelayFrames: 1,
    candidateDelayFrames: 1,
    failedRollbacks: 0,
    resyncs: 0,
    hashMismatches: 0,
  }));
  const adjusted = evaluatePairedMsprt(spec, pairs, { alpha: 0.05, metricCount: 500 });
  const unadjusted = evaluatePairedMsprt(spec, pairs, {
    alpha: 0.05,
    metricCount: 500,
    mutantSkipMultipleTestingAdjustment: true,
  });
  assert.ok(unadjusted.halfWidth < adjusted.halfWidth);
  assert.equal(adjusted.decision, 'continue');
  assert.equal(unadjusted.decision, 'reject-regression');
});
