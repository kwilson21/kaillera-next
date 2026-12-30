import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareBenchmarkFiles,
  evaluatePairedMsprt,
  MultiFidelityBenchScreener,
  V2_GQI_METRIC_SPECS,
  type PairedSample,
} from '../../scripts/v2-sequential-bench.ts';

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

test('paired mSPRT rejects clear regressions quickly and accepts non-inferior runs', () => {
  const rttSpec = V2_GQI_METRIC_SPECS.find((m) => m.metric === 'applicationRttMs')!;
  const regressed: PairedSample[] = [];
  for (let i = 0; i < 6; i += 1) {
    regressed.push({
      seed: i + 1,
      baselineValue: 40,
      candidateValue: 85 + (i % 2),
      baselineDelayFrames: 1,
      candidateDelayFrames: 1,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    });
  }
  const rej = evaluatePairedMsprt(rttSpec, regressed, { metricCount: 6 });
  assert.equal(rej.decision, 'reject-regression');

  const neutral: PairedSample[] = [];
  for (let i = 0; i < 12; i += 1) {
    neutral.push({
      seed: i + 1,
      baselineValue: 40,
      candidateValue: 40 + (i % 2 === 0 ? 1 : -1),
      baselineDelayFrames: 1,
      candidateDelayFrames: 1,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    });
  }
  const acc = evaluatePairedMsprt(rttSpec, neutral, { metricCount: 6 });
  assert.equal(acc.decision, 'accept-noninferior');
});

test('paired mSPRT respects anytime-valid false-alarm rate under sequential peeking', () => {
  const spec = V2_GQI_METRIC_SPECS.find((m) => m.metric === 'meanNormalStepMs')!;
  const rng = makeRng(4242);
  let falseAlarms = 0;
  const trials = 200;
  for (let t = 0; t < trials; t += 1) {
    const pairs: PairedSample[] = [];
    for (let s = 1; s <= 15; s += 1) {
      const noise = (rng() - 0.5) * 1.4;
      pairs.push({
        seed: s,
        baselineValue: 5,
        candidateValue: 5 + noise,
        baselineDelayFrames: 1,
        candidateDelayFrames: 1,
        failedRollbacks: 0,
        resyncs: 0,
        hashMismatches: 0,
      });
      if (evaluatePairedMsprt(spec, pairs, { alpha: 0.05, metricCount: 4 }).decision === 'reject-regression') {
        falseAlarms += 1;
        break;
      }
    }
  }
  assert.ok(falseAlarms / trials <= 0.05, `false-alarm rate too high: ${falseAlarms}/${trials}`);
});

test('overflow GQI bins stay conservative and delay mismatch fails invalid', () => {
  const gapSpec = V2_GQI_METRIC_SPECS.find((m) => m.metric === 'forwardGapP95Ms')!;
  const mismatch = evaluatePairedMsprt(gapSpec, [
    {
      seed: 1,
      baselineValue: 20,
      candidateValue: 20,
      baselineDelayFrames: 1,
      candidateDelayFrames: 2,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    },
    {
      seed: 2,
      baselineValue: 20,
      candidateValue: 20,
      baselineDelayFrames: 1,
      candidateDelayFrames: 2,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    },
  ]);
  assert.equal(mismatch.decision, 'invalid');

  const overflow = evaluatePairedMsprt(
    gapSpec,
    [
      {
        seed: 1,
        baselineValue: 260,
        candidateValue: 320,
        baselineDelayFrames: 1,
        candidateDelayFrames: 1,
        failedRollbacks: 0,
        resyncs: 0,
        hashMismatches: 0,
      },
      {
        seed: 2,
        baselineValue: 260,
        candidateValue: 320,
        baselineDelayFrames: 1,
        candidateDelayFrames: 1,
        failedRollbacks: 0,
        resyncs: 0,
        hashMismatches: 0,
      },
    ],
    { isOverflowGapMetric: true },
  );
  assert.ok(overflow.lowerBound < overflow.upperBound);
});

test('MultiFidelityBenchScreener prunes dominated and infeasible configs before browser trials', () => {
  const screener = new MultiFidelityBenchScreener();
  const { promote, prunedIds } = screener.screen([
    { id: 'best-fast', costUnits: 1, latencyMs: 16, rollbackSteps: 2, bwSavingsPct: 84, feasible: true },
    { id: 'dominated', costUnits: 2, latencyMs: 22, rollbackSteps: 4, bwSavingsPct: 80, feasible: true },
    { id: 'infeasible', costUnits: 1, latencyMs: 10, rollbackSteps: 0, bwSavingsPct: 90, feasible: false },
    { id: 'alt-bw', costUnits: 2, latencyMs: 18, rollbackSteps: 2, bwSavingsPct: 88, feasible: true },
  ]);
  assert.deepEqual(
    promote.map((c) => c.id),
    ['best-fast', 'alt-bw'],
  );
  assert.deepEqual(prunedIds, ['dominated', 'infeasible']);
});

test('paired mSPRT confidence radius scales proportionally across metric magnitudes (sigma2 numerator fix)', () => {
  const mkSamples = (scale: number): PairedSample[] =>
    Array.from({ length: 10 }, (_, idx) => ({
      seed: idx + 1,
      baselineValue: 10 * scale,
      candidateValue: (10 + (idx % 2 === 0 ? 0.5 : -0.5)) * scale,
      baselineDelayFrames: 1,
      candidateDelayFrames: 1,
      failedRollbacks: 0,
      resyncs: 0,
      hashMismatches: 0,
    }));
  const unit = evaluatePairedMsprt({ metric: 'm', direction: 1, absFloor: 1, relFraction: 0.1 }, mkSamples(1), {
    alpha: 0.05,
    metricCount: 4,
  });
  const micro = evaluatePairedMsprt({ metric: 'm', direction: 1, absFloor: 1e-3, relFraction: 0.1 }, mkSamples(1e-3), {
    alpha: 0.05,
    metricCount: 4,
  });
  const macro = evaluatePairedMsprt({ metric: 'm', direction: 1, absFloor: 1e3, relFraction: 0.1 }, mkSamples(1e3), {
    alpha: 0.05,
    metricCount: 4,
  });
  assert.ok(Math.abs(micro.halfWidth / unit.halfWidth - 1e-3) < 1e-9);
  assert.ok(Math.abs(macro.halfWidth / unit.halfWidth - 1e3) < 1e-6);
  assert.equal(micro.decision, unit.decision);
  assert.equal(macro.decision, unit.decision);
});

test('compareBenchmarkFiles fails closed on empty/missing metrics, duplicate seeds, NaN, and candidate hard gates', () => {
  const base = JSON.stringify({
    metrics: [
      {
        metric: 'applicationRttMs',
        direction: 1,
        absFloor: 10,
        relFraction: 0.1,
        samples: [
          { seed: 1, value: 40, delayFrames: 1, failedRollbacks: 1 },
          { seed: 2, value: 40, delayFrames: 1 },
        ],
      },
    ],
  });
  assert.equal(compareBenchmarkFiles(JSON.stringify({ metrics: [] }), base).status, 'invalid');
  assert.equal(compareBenchmarkFiles(base, JSON.stringify({ metrics: [] })).status, 'invalid');
  assert.equal(
    compareBenchmarkFiles(
      base,
      JSON.stringify({
        metrics: [
          {
            metric: 'applicationRttMs',
            direction: 1,
            absFloor: 10,
            relFraction: 0.1,
            samples: [
              { seed: 1, value: 40, delayFrames: 1 },
              { seed: 1, value: 40, delayFrames: 1 },
            ],
          },
        ],
      }),
    ).status,
    'invalid',
  );
  // Baseline-only failedRollback must NOT blame candidate.
  const candClean = JSON.stringify({
    metrics: [
      {
        metric: 'applicationRttMs',
        direction: 1,
        absFloor: 10,
        relFraction: 0.1,
        samples: [
          { seed: 1, value: 40, delayFrames: 1 },
          { seed: 2, value: 40, delayFrames: 1 },
        ],
      },
    ],
  });
  assert.notEqual(compareBenchmarkFiles(base, candClean).status, 'regression');

  // Non-finite alpha, tau, and sample value each independently return invalid.
  const validPair = {
    seed: 1,
    baselineValue: 1,
    candidateValue: 1,
    baselineDelayFrames: 1,
    candidateDelayFrames: 1,
    failedRollbacks: 0,
    resyncs: 0,
    hashMismatches: 0,
  };
  const mSpec = { metric: 'm', direction: 1 as const, absFloor: 1, relFraction: 0.1 };
  assert.equal(evaluatePairedMsprt(mSpec, [validPair], { alpha: Number.NaN }).decision, 'invalid');
  assert.equal(evaluatePairedMsprt(mSpec, [validPair], { tau: Number.NaN }).decision, 'invalid');
  assert.equal(evaluatePairedMsprt(mSpec, [{ ...validPair, baselineValue: Number.NaN }]).decision, 'invalid');

  // Overflow-gap mMax conservative bound: 50% (20,230) + 50% (400,300) must NOT falsely reject-regression.
  const mixedOverflowPairs = Array.from({ length: 40 }, (_, i) => ({
    seed: i + 1,
    baselineValue: i % 2 === 0 ? 20 : 400,
    candidateValue: i % 2 === 0 ? 230 : 300,
    baselineDelayFrames: 1,
    candidateDelayFrames: 1,
    failedRollbacks: 0,
    resyncs: 0,
    hashMismatches: 0,
  }));
  const ovRes = evaluatePairedMsprt(
    { metric: 'forwardGapP95Ms', direction: 1, absFloor: 8.33, relFraction: 0.2 },
    mixedOverflowPairs,
    { isOverflowGapMetric: true },
  );
  assert.notEqual(ovRes.decision, 'reject-regression', `expected conservative bound, got ${ovRes.reason}`);

  // Duplicate metric names return invalid.
  const dupBase = JSON.stringify({
    metrics: [
      { metric: 'm', direction: 1, absFloor: 1, relFraction: 0.1, samples: [{ seed: 1, value: 1, delayFrames: 1 }] },
      { metric: 'm', direction: 1, absFloor: 1, relFraction: 0.1, samples: [{ seed: 1, value: 1, delayFrames: 1 }] },
    ],
  });
  assert.equal(compareBenchmarkFiles(dupBase, candClean).status, 'invalid');

  // Unpaired candidate hard-gate failure still returns regression.
  const candUnpairedFail = JSON.stringify({
    metrics: [
      {
        metric: 'applicationRttMs',
        direction: 1,
        absFloor: 10,
        relFraction: 0.1,
        samples: [
          { seed: 1, value: 40, delayFrames: 1 },
          { seed: 2, value: 40, delayFrames: 1 },
          { seed: 99, value: 40, delayFrames: 1, hashMismatches: 1 },
        ],
      },
    ],
  });
  assert.equal(compareBenchmarkFiles(base, candUnpairedFail).status, 'regression');
});
