import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyNetworkQualityStatus,
  classifyStatusFromGameplayQuality,
  NetworkQualityHysteresis,
} from '../../web/netcode/network-quality.ts';

test('K4 mutant: CPU-throttled step times (>= 16.67ms) MUST never be labeled Excellent or Good', () => {
  for (const stepMs of [16.67, 19, 25, 40]) {
    const status = classifyNetworkQualityStatus({
      timingCoverage: true,
      normalStepP95Ms: stepMs,
      durationMs: 7000,
      forwardFps: 50,
      rtt: { samples: 20, p50Ms: 15, p95Ms: 20 },
      arrivalGaps: {
        lockstep: { samples: 30, p95Ms: 20, maxMs: 25 },
        'rollback-input': { samples: 30, p95Ms: 20 },
      },
    });
    assert.equal(status, 'cpu-limited', `step=${stepMs}ms must classify cpu-limited, got ${status}`);
  }
});

test('K4 mutant: hysteresis MUST suppress single-window flapping across alternating grades', () => {
  const h = new NetworkQualityHysteresis();
  let changes = 0;
  let prev = h.update('Good');
  for (let i = 0; i < 20; i += 1) {
    const next = h.update(i % 2 === 0 ? 'Fair' : 'Good');
    if (next !== prev) changes += 1;
    prev = next;
  }
  assert.equal(changes, 0, `Expected 0 flapping transitions under 2-window hysteresis, got ${changes}`);
});

test('K4 mutant: GQI status classifier MUST never label low-FPS or NaN-poisoned windows Excellent', () => {
  const lowFps = classifyStatusFromGameplayQuality({
    durationMs: 7000,
    forwardTicks: 420,
    forwardTps: 15,
    applicationRttMs: 15,
    forwardGapP95Ms: 17,
    inputStallShare: 0,
    meanNormalStepMs: 2,
  });
  assert.notEqual(lowFps, 'Excellent');
  assert.equal(lowFps, 'Poor');

  const poisoned = classifyStatusFromGameplayQuality({
    durationMs: 7000,
    forwardTicks: 420,
    forwardTps: 60,
    applicationRttMs: 15,
    forwardGapP95Ms: 17,
    inputStallShare: Number.NaN,
    meanNormalStepMs: 2,
  });
  assert.equal(poisoned, 'unknown');
});
