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

test('K4 mutant: omitting multiple-testing adjustment shrinks confidence radius improperly', () => {
  const spec = V2_GQI_METRIC_SPECS.find((m) => m.metric === 'applicationRttMs')!;
  const pairs = [
    {
      seed: 1,
      baselineValue: 40,
      candidateValue: 55,
      baselineDelayFrames: 1,
      candidateDelayFrames: 1,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    },
    {
      seed: 2,
      baselineValue: 40,
      candidateValue: 57,
      baselineDelayFrames: 1,
      candidateDelayFrames: 1,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    },
  ];
  const adjusted = evaluatePairedMsprt(spec, pairs, { metricCount: 6 });
  const unadjusted = evaluatePairedMsprt(spec, pairs, {
    metricCount: 6,
    mutantSkipMultipleTestingAdjustment: true,
  });
  assert.ok(unadjusted.halfWidth < adjusted.halfWidth);
});
