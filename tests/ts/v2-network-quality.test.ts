import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyNetworkQualityStatus,
  classifyStatusFromGameplayQuality,
  NetworkQualityHysteresis,
  type NetworkQualityObservation,
} from '../../web/netcode/network-quality.ts';

const baseObs = (over: Partial<NetworkQualityObservation> = {}): NetworkQualityObservation => ({
  timingCoverage: true,
  normalStepP95Ms: 4,
  durationMs: 7000,
  forwardFps: 60,
  rtt: { samples: 20, p50Ms: 12, p95Ms: 16 },
  arrivalGaps: {
    lockstep: { samples: 30, p95Ms: 18, maxMs: 22 },
    'rollback-input': { samples: 30, p95Ms: 18 },
  },
  fastFrameGaps: { observedFrames: 420, missingFrames: 0, longestGapFrames: 0, maxAdvanceGapMs: 20 },
  ...over,
});

test('pacing-aware classifier grades links cleanly and flags CPU throttling instead of blaming the network', () => {
  assert.equal(classifyNetworkQualityStatus(baseObs()), 'Excellent');
  assert.equal(classifyNetworkQualityStatus(baseObs({ normalStepP95Ms: 19, forwardFps: 48 })), 'cpu-limited');
  assert.equal(
    classifyNetworkQualityStatus(
      baseObs({
        forwardFps: 20,
        arrivalGaps: {
          lockstep: { samples: 30, p95Ms: 400, maxMs: 6000 },
          'rollback-input': { samples: 30, p95Ms: 400 },
        },
        fastFrameGaps: { observedFrames: 120, missingFrames: 300, longestGapFrames: 25, maxAdvanceGapMs: 1000 },
      }),
    ),
    'Unstable',
  );
  assert.equal(classifyNetworkQualityStatus(baseObs({ timingCoverage: false })), 'unknown');
});

test('2-window hysteresis eliminates single-window grade flapping while surfacing cpu-limited and Unstable immediately', () => {
  const h = new NetworkQualityHysteresis();
  assert.equal(h.update('Excellent'), 'Excellent');
  // Single noisy dip does not change stable grade
  assert.equal(h.update('Good'), 'Excellent');
  assert.equal(h.update('Excellent'), 'Excellent');
  // Two consecutive matching windows commit transition
  assert.equal(h.update('Fair'), 'Excellent');
  assert.equal(h.update('Fair'), 'Fair');
  // Immediate surface on cpu-limited and Unstable
  assert.equal(h.update('cpu-limited'), 'cpu-limited');
  assert.equal(h.update('Unstable'), 'Unstable');
  h.reset();
  assert.equal(h.getStatus(), 'unknown');
});

test('classifyStatusFromGameplayQuality mirrors GQI completeness and CPU separation', () => {
  assert.equal(
    classifyStatusFromGameplayQuality({
      durationMs: 2000,
      forwardTicks: 60,
      forwardTps: 60,
      applicationRttMs: 20,
      forwardGapP95Ms: 17,
      inputStallShare: 0,
      meanNormalStepMs: 2,
    }),
    'unknown',
  );
  assert.equal(
    classifyStatusFromGameplayQuality({
      durationMs: 7000,
      forwardTicks: 420,
      forwardTps: 45,
      applicationRttMs: 20,
      forwardGapP95Ms: 22,
      inputStallShare: 0,
      meanNormalStepMs: 19,
    }),
    'cpu-limited',
  );
  assert.equal(
    classifyStatusFromGameplayQuality({
      durationMs: 7000,
      forwardTicks: 420,
      forwardTps: 60,
      applicationRttMs: 20,
      forwardGapP95Ms: 17,
      inputStallShare: 0,
      meanNormalStepMs: 2,
    }),
    'Excellent',
  );

  // Low forwardTps caps grade so stalled 15/40/50 FPS sessions are never mislabeled Excellent
  const cleanGq = {
    durationMs: 7000,
    forwardTicks: 420,
    forwardTps: 60,
    applicationRttMs: 20,
    forwardGapP95Ms: 17,
    inputStallShare: 0,
    meanNormalStepMs: 2,
  };
  assert.equal(classifyStatusFromGameplayQuality({ ...cleanGq, forwardTps: 15 }), 'Poor');
  assert.equal(classifyStatusFromGameplayQuality({ ...cleanGq, forwardTps: 40 }), 'Fair');
  assert.equal(classifyStatusFromGameplayQuality({ ...cleanGq, forwardTps: 50 }), 'Good');

  // NaN / negative inputs return 'unknown' in both classifiers
  assert.equal(classifyStatusFromGameplayQuality({ ...cleanGq, durationMs: Number.NaN }), 'unknown');
  assert.equal(classifyStatusFromGameplayQuality({ ...cleanGq, forwardTicks: -1 }), 'unknown');
  assert.equal(classifyStatusFromGameplayQuality({ ...cleanGq, inputStallShare: -0.1 }), 'unknown');
  assert.equal(classifyStatusFromGameplayQuality({ ...cleanGq, meanNormalStepMs: Number.NaN }), 'unknown');
  assert.equal(classifyNetworkQualityStatus(baseObs({ rtt: { samples: 20, p50Ms: -5, p95Ms: 20 } })), 'unknown');
  assert.equal(
    classifyNetworkQualityStatus(baseObs({ arrivalGaps: { lockstep: { samples: -1, p95Ms: 18, maxMs: 22 } } })),
    'unknown',
  );
  assert.equal(classifyNetworkQualityStatus(baseObs({ normalStepP95Ms: Number.NaN })), 'unknown');
});
