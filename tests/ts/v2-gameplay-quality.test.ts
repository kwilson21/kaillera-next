import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeGameplayQualityScore,
  finalizeGameplayQualityWithRtt,
  GameplayQualityMeter,
} from '../../web/netcode/gameplay-quality.ts';
import { createMeteredCoreBridge } from '../../web/workers/worker-driver-host.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';

test('GQI v1 completeness gates return null score until duration, forward ticks, and RTT are present', () => {
  const meter = new GameplayQualityMeter(0);
  // Too few ticks / too short duration
  for (let i = 1; i <= 100; i += 1) {
    meter.record({ path: 'normal', stepMs: 2 }, i * 16.67);
  }
  assert.equal(meter.summary(100 * 16.67, 25).score, null);

  // Enough ticks & duration, but missing RTT
  for (let i = 101; i <= 320; i += 1) {
    meter.record({ path: 'normal', stepMs: 2 }, i * 16.67);
  }
  const noRtt = meter.summary(320 * 16.67, null);
  assert.equal(noRtt.version, 1);
  assert.equal(noRtt.score, null);
  assert.equal(noRtt.forwardTicks, 320);

  // Finalizing with RTT fills score cleanly (16.67 ms = 59.988 TPS -> ~99.997)
  const withRtt = finalizeGameplayQualityWithRtt(noRtt, 20);
  assert.equal(withRtt.applicationRttMs, 20);
  assert.ok(withRtt.score !== null && withRtt.score >= 99.99);
});

test('GQI v1 ranks scenarios monotonically and handles overflow gap bucket accurately', () => {
  const runScenario = (fps: number, rtt: number, stallEvery: number, replaySteps: number, stepMs: number): number => {
    const g = new GameplayQualityMeter(0);
    const dt = 1000 / fps;
    let t = 0;
    for (let i = 1; i <= 420; i += 1) {
      t += dt;
      if (stallEvery > 0 && i % stallEvery === 0) g.record({ path: 'stall' }, t);
      else {
        g.record({ path: 'normal', stepMs }, t);
        if (replaySteps > 0) g.record({ path: 'replay', replaySteps }, t);
      }
    }
    const score = g.summary(t, rtt).score;
    assert.ok(score !== null);
    return score;
  };

  const lan = runScenario(60, 15, 0, 0, 2);
  const wan = runScenario(60, 60, 0, 0.1, 3);
  const jitter = runScenario(55, 80, 50, 0.5, 4);
  const storm = runScenario(35, 120, 4, 1.5, 6);
  assert.ok(
    lan > wan && wan > jitter && jitter > storm,
    `Expected LAN>${lan}>WAN>${wan}>Jitter>${jitter}>Storm>${storm}`,
  );

  // Overflow bin (256) uses longestGapMs
  const ov = new GameplayQualityMeter(0);
  let t = 0;
  for (let i = 1; i <= 320; i += 1) {
    t += i % 10 === 0 ? 310 : 16;
    ov.record({ path: 'normal', stepMs: 2 }, t);
  }
  const s = ov.summary(t, 20);
  assert.equal(s.forwardGapP95Ms, 310);
});

test('GQI v1 handles missing replayFrames() as null replay rate and records exact deltas when available', () => {
  let now = 0;
  let replayTotal = 0;
  const metered = createMeteredCoreBridge(
    {
      step: () => {
        now += 16.67;
        replayTotal += 1;
        return 0;
      },
      feed: () => 0,
      rollbacks: () => 0,
      replayFrames: () => replayTotal,
      sampleConfirmedHash: () => 0,
    },
    () => now,
  );
  for (let i = 0; i < 320; i += 1) metered.bridge.step(NEUTRAL_INPUT);
  const summary = metered.meter.summary(now, 25);
  assert.equal(summary.replayStepsPerForwardTick, 1);
  assert.ok(summary.score !== null && summary.score < 100);
});

test('GQI v1 keeps markReplayUnavailable sticky across reset, counts -5/-6 stalls, and guards invalid inputs', () => {
  // Absent replayFrames() marks replay coverage unavailable even after reset()
  let now = 0;
  let rc = -5;
  const noReplay = createMeteredCoreBridge(
    {
      step: () => {
        now += 16.67;
        return rc;
      },
      feed: () => 0,
      rollbacks: () => 0,
      sampleConfirmedHash: () => 0,
    },
    () => now,
  );
  noReplay.bridge.step(NEUTRAL_INPUT);
  rc = -6;
  noReplay.bridge.step(NEUTRAL_INPUT);
  assert.equal(noReplay.getCoreStallTicks(), 2);
  noReplay.meter.reset(now);
  rc = 0;
  for (let i = 0; i < 320; i += 1) noReplay.bridge.step(NEUTRAL_INPUT);
  const sNoReplay = noReplay.meter.summary(now, 20);
  assert.equal(sNoReplay.replayStepsPerForwardTick, null);
  assert.equal(sNoReplay.score, null);

  // Malformed normal tick (missing/negative/NaN stepMs) does not increment observed or corrupt counters
  const meter = new GameplayQualityMeter(0);
  meter.record({ path: 'normal' }, 16);
  meter.record({ path: 'normal', stepMs: Number.NaN }, 32);
  meter.record({ path: 'normal', stepMs: -1 }, 48);
  meter.record({ path: 'normal', stepMs: Number.POSITIVE_INFINITY }, 64);
  meter.record({ path: 'replay', replaySteps: -5 }, 80);
  meter.record({ path: 'normal', stepMs: 2 }, Number.NaN);
  assert.equal(meter.summary(100, 20).profiledTicks, 0);

  // computeGameplayQualityScore rejects NaN / negative / Infinity inputs cleanly
  const baseInput = {
    elapsedMs: 10_000,
    forwardTicks: 600,
    profiledTicks: 600,
    stalls: 0,
    replaySteps: 0,
    totalStepMs: 1200,
    workerReplay: false,
    forwardGapP95Ms: 17,
    pingMs: 20,
  };
  assert.equal(computeGameplayQualityScore({ ...baseInput, elapsedMs: -1 }), null);
  assert.equal(computeGameplayQualityScore({ ...baseInput, stalls: Number.NaN }), null);
  assert.equal(computeGameplayQualityScore({ ...baseInput, totalStepMs: Number.POSITIVE_INFINITY }), null);
  assert.equal(computeGameplayQualityScore({ ...baseInput, forwardGapP95Ms: -1 }), null);
  assert.equal(computeGameplayQualityScore({ ...baseInput, pingMs: Number.NaN }), null);

  // finalizeGameplayQualityWithRtt preserves null score when ping is null
  for (let i = 1; i <= 320; i += 1) meter.record({ path: 'normal', stepMs: 2 }, i * 16.67);
  const scored = finalizeGameplayQualityWithRtt(meter.summary(320 * 16.67, null), 20);
  assert.ok(scored.score !== null);
  const cleared = finalizeGameplayQualityWithRtt(scored, null);
  assert.equal(cleared.applicationRttMs, null);
  assert.equal(cleared.score, null);
  // Bit-exact match with direct summary when ping is known
  assert.equal(scored.score, meter.summary(320 * 16.67, 20).score);
});
