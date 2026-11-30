import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareFastDelivery,
  networkQualityWindow,
  outcomeGrade,
  reconnectQualityReference,
} from './network-quality-windows.mjs';

test('a verified reconnect labels the episode with independent hashes before and after', () => {
  const report = {
    exercised: true,
    closed: { closed: true, was: { pc: 'connected', dc: 'open' } },
    window: { proven: true, from: 350, to: 500 },
  };
  const host = [];
  for (const first of [230, 530]) for (let frame = first; frame < first + 120; frame++) host[frame] = [frame, 1, 2];
  const guest = host.slice();
  guest[400] = [400, 10, 20];
  const reference = (side = guest, outcome = report, battleFrom = 150) =>
    reconnectQualityReference(outcome, battleFrom, host, side);
  assert.deepEqual(reference(), { grade: 'Unstable', finalizedFramesBefore: 120, finalizedFramesAfter: 120 });
  assert.equal(reference(guest, { ...report, exercised: false }), null);
  assert.equal(reference(guest, { ...report, window: { ...report.window, proven: false } }), null);
  assert.equal(reference(guest, report, 231), null);
  guest[649] = undefined;
  assert.equal(reference(), null);
  guest[649] = host[649];
  guest[230] = [230, 0, 2];
  assert.equal(reference(), null);
});

test('fast delivery pairs each sender with the opposite receiver and preserves window skew', () => {
  const host = { startMs: 100, endMs: 1100, startReadMs: 101, endReadMs: 1101, sent: 63, received: 67 };
  const guest = { startMs: 102, endMs: 1108, startReadMs: 110, endReadMs: 1120, sent: 66, received: 60 };
  assert.deepEqual(compareFastDelivery(host, guest), {
    startSkewMs: 2,
    endSkewMs: 8,
    startReadSkewMs: 9,
    endReadSkewMs: 19,
    hostToGuest: { sent: 63, received: 60 },
    guestToHost: { sent: 66, received: 67 },
  });
  assert.equal(compareFastDelivery(host, null), null);
  assert.equal(compareFastDelivery(host, { ...guest, received: -1 }), null);
});

test('quality uses only future symptoms to label the early observation', () => {
  const earlyRtt = { samples: 20, p50Ms: 12, p95Ms: 15 };
  const peer = {
    sync: [
      '1\t0\tf=0\trollback delay: RTT=12 jitter=2 mode=rollback budget=4f -> 1f',
      '2\t90\tf=20\tC-REPLAY start: depth=7 took=1ms',
      '3\t150\tf=28\tC-REPLAY start: depth=2 took=1ms',
      '4\t200\tf=38\tRB-INPUT-STALL-TIMEOUT f=38',
    ].join('\n'),
    fpsWindowStart: { t: 10, f: 16 },
    fpsWindowEnd: { t: 200, f: 38 },
    networkBaseline: {
      start: { rtt: earlyRtt, resyncs: 0, failedRollbacks: 0 },
      end: { rtt: {}, resyncs: 0, failedRollbacks: 0 },
      midpoint: {
        at: 100,
        frame: 20,
        snapshot: { resyncs: 0, failedRollbacks: 0 },
        arrivalGaps: {},
        relayPath: { localType: 'relay', remoteType: 'relay', iceRttMs: 11 },
        normalStepP95Ms: 3,
        timingCoverage: true,
      },
      outcomeTicks: [{ at: 150, path: 'normal', step: 2 }],
      outcomeCovered: true,
    },
  };
  const sample = networkQualityWindow(peer);
  assert.equal(sample.observation.rtt, earlyRtt);
  assert.equal(sample.observation.forwardFps, 4000 / 90);
  assert.equal(sample.observation.replayDepthP95, 7);
  assert.equal(sample.observation.iceRttMs, 11);
  assert.equal(sample.observation.autoDelayFrames, 1);
  assert.equal(sample.outcome.replayDepthP95, 2);
  assert.equal(sample.outcome.stallTimeouts, 0);
  assert.equal(outcomeGrade(sample, false), 'Good');
  assert.equal(outcomeGrade(sample, true), null);
  peer.networkBaseline.midpoint.snapshot.resyncs = 1;
  peer.networkBaseline.end.resyncs = 1;
  const afterRecovery = networkQualityWindow(peer);
  assert.equal(afterRecovery.observation.forwardFps, null);
  assert.equal(afterRecovery.observation.replayDepthP95, null);
  assert.equal(outcomeGrade(afterRecovery, false), 'Good');
  peer.sync = peer.sync.replace('C-REPLAY start: depth=7 took=1ms', 'RB-INPUT-STALL-TIMEOUT f=20');
  peer.networkBaseline.midpoint.snapshot.resyncs = 0;
  peer.networkBaseline.end.resyncs = 0;
  assert.equal(networkQualityWindow(peer).observation.forwardFps, null);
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
