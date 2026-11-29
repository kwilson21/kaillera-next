import assert from 'node:assert/strict';
import test from 'node:test';
import { createGameplayQuality } from '../../web/src/page/gameplay-quality.ts';

test('GQI counts forward completions, main-thread replay work and input waits separately', () => {
  const q = createGameplayQuality(1000);
  for (let i = 1; i <= 300; i++) q.record({ path: 'normal', step: 4 }, 1000 + (i * 1000) / 60);
  assert.deepEqual(q.summary(6000, 20), {
    version: 1,
    score: 100,
    durationMs: 5000,
    forwardTicks: 300,
    profiledTicks: 300,
    forwardTps: 60,
    applicationRttMs: 20,
    forwardGapP95Ms: 17,
    inputStallShare: 0,
    replayStepsPerForwardTick: 0,
    meanNormalStepMs: 4,
  });
  q.record({ path: 'stall' });
  q.record({ path: 'replay', burstSteps: 6 });
  const paused = q.summary(11000, 100);
  assert.equal(paused.forwardTps, 30);
  assert.equal(paused.inputStallShare, 0.003);
  assert.equal(paused.replayStepsPerForwardTick, 0.02);
  assert.ok(paused.score !== null && paused.score < 100);
});

test('partial observations retain measured components and withhold the composite score', () => {
  const q = createGameplayQuality(1000);
  assert.equal(q.summary(1000, null).forwardGapP95Ms, null);
  for (let i = 1; i <= 120; i++) q.record({ path: 'normal', step: 5 }, 1000 + i * 300);
  assert.equal(q.summary(37000, 40).forwardGapP95Ms, 300);
  assert.equal(q.summary(37000, null).score, null);
  q.record({ path: 'replay', workerCoproc: true, burstSteps: 0 });
  const worker = q.summary(38000, 40);
  assert.equal(worker.replayStepsPerForwardTick, null);
  assert.equal(worker.score, null);
});
