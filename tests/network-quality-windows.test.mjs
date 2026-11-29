import assert from 'node:assert/strict';
import test from 'node:test';
import { networkQualityWindow, outcomeGrade } from './network-quality-windows.mjs';

test('quality uses only future symptoms to label the early observation', () => {
  const earlyRtt = { samples: 20, p50Ms: 12, p95Ms: 15 };
  const peer = {
    sync: [
      '1\t0\tf=0\trollback delay: RTT=12 jitter=2 mode=rollback budget=4f -> 1f',
      '2\t90\tf=20\tC-REPLAY start: depth=7 took=1ms',
      '3\t150\tf=28\tC-REPLAY start: depth=2 took=1ms',
      '4\t200\tf=38\tRB-INPUT-STALL-TIMEOUT f=38',
    ].join('\n'),
    fpsWindowStart: { t: 10 },
    fpsWindowEnd: { t: 200, f: 38 },
    networkBaseline: {
      start: { rtt: earlyRtt },
      end: { rtt: {}, resyncs: 0, failedRollbacks: 0 },
      midpoint: {
        at: 100,
        frame: 20,
        snapshot: { resyncs: 0, failedRollbacks: 0 },
        arrivalGaps: {},
        normalStepP95Ms: 3,
        timingCoverage: true,
      },
      outcomeTicks: [{ at: 150, path: 'normal', step: 2 }],
      outcomeCovered: true,
    },
  };
  const sample = networkQualityWindow(peer);
  assert.equal(sample.observation.rtt, earlyRtt);
  assert.equal(sample.observation.autoDelayFrames, 1);
  assert.equal(sample.outcome.replayDepthP95, 2);
  assert.equal(sample.outcome.stallTimeouts, 0);
  assert.equal(outcomeGrade(sample, false), 'Good');
  assert.equal(outcomeGrade(sample, true), null);
  peer.networkBaseline.midpoint.timingCoverage = false;
  assert.equal(networkQualityWindow(peer), null);
  peer.networkBaseline.midpoint.timingCoverage = true;
  peer.networkBaseline.outcomeCovered = false;
  assert.equal(networkQualityWindow(peer), null);
});

test('a pacing-only window needs forward-step evidence for an ordinary grade', () => {
  const outcome = { ticks: 300, forwardFps: 0, forwardGapMaxMs: 5000, normalStepMedianMs: null, replayDepthP95: 0 };
  assert.equal(outcomeGrade({ outcome }, false), null);
  assert.equal(outcomeGrade({ outcome: { ...outcome, stallTimeouts: 1 } }, false), 'Unstable');
});

test('forward progress sees a poor link even when the stall counter is empty', () => {
  const outcome = {
    ticks: 300,
    stallTicks: 0,
    forwardFps: 20,
    forwardGapMaxMs: 1450,
    normalStepMedianMs: 3,
    replayDepthP95: 2,
  };
  assert.equal(outcomeGrade({ outcome }, false), 'Poor');
  assert.equal(outcomeGrade({ outcome: { ...outcome, resyncs: 1 } }, false), 'Unstable');
});
