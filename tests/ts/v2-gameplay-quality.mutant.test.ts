import assert from 'node:assert/strict';
import test from 'node:test';
import { computeGameplayQualityScore, GameplayQualityMeter } from '../../web/netcode/gameplay-quality.ts';

test('K4 mutant: GQI v1 score must drop sharply on input stalls and missing replay work must never score complete', () => {
  const clean = computeGameplayQualityScore({
    elapsedMs: 10_000,
    forwardTicks: 600,
    profiledTicks: 600,
    stalls: 0,
    replaySteps: 0,
    totalStepMs: 1200,
    workerReplay: false,
    forwardGapP95Ms: 17,
    pingMs: 20,
  });
  const stalled = computeGameplayQualityScore({
    elapsedMs: 10_000,
    forwardTicks: 600,
    profiledTicks: 800,
    stalls: 200,
    replaySteps: 0,
    totalStepMs: 1200,
    workerReplay: false,
    forwardGapP95Ms: 17,
    pingMs: 20,
  });
  assert.equal(clean, 100);
  assert.ok(stalled !== null && stalled < 65, `Expected stall-heavy GQI < 65, got ${stalled}`);

  // Worker-offloaded replay leaves replay coverage unavailable -> score MUST be null
  const meter = new GameplayQualityMeter(0);
  for (let i = 1; i <= 320; i += 1) {
    meter.record({ path: 'normal', stepMs: 2 }, i * 16.67);
  }
  meter.record({ path: 'replay', workerCoproc: true }, 321 * 16.67);
  const incomplete = meter.summary(321 * 16.67, 20);
  assert.equal(incomplete.replayStepsPerForwardTick, null);
  assert.equal(incomplete.score, null);
});
