import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { SubFramePhaseTracker } from '../../web/netcode/symmetric-ggpo.ts';
import { computeJitterAwareDelayFrames } from '../../web/play/auto-delay.ts';
import { DualPathTransport } from '../../web/transport/dual-path.ts';

function makeMockAdapter(rttGetter: () => number) {
  const net = new LocalFakeNetwork(1, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
  const peer = net.createPeer(0);
  return {
    ...peer,
    localSlot: 0,
    getRttMs: () => rttGetter(),
    getMeasuredRttMs: () => rttGetter(),
    sendInputs: (p: Uint8Array, t?: number) => peer.sendInputs(p, t),
    sendControl: (m: Parameters<typeof peer.sendControl>[0], t?: number) => peer.sendControl(m, t),
    onInputs: (h: Parameters<typeof peer.onInputs>[0]) => peer.onInputs(h),
    onControl: (h: Parameters<typeof peer.onControl>[0]) => peer.onControl(h),
    close: () => peer.close(),
  };
}

test('K4 mutant: collapsing CUSUM threshold causes a single transient +35ms RTT spike to tear down direct-1v1', () => {
  const sfuRtt = 40;
  let directRtt = 25;
  const healthy = new DualPathTransport({
    localSlot: 0,
    sfu: makeMockAdapter(() => sfuRtt),
    direct: makeMockAdapter(() => directRtt),
    policy: { activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
  });
  const mutated = new DualPathTransport({
    localSlot: 0,
    sfu: makeMockAdapter(() => sfuRtt),
    direct: makeMockAdapter(() => directRtt),
    policy: { activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
    cusumThresholdMs: 0.001,
  });

  healthy.beginDirectProbe(0);
  healthy.markDirectConnected(100);
  mutated.beginDirectProbe(0);
  mutated.markDirectConnected(100);

  directRtt = 75; // single +35ms spike (> 25ms drift, well below 75ms CUSUM threshold)
  assert.equal(healthy.evaluateHealth(500, 1), 'direct-1v1');
  assert.equal(mutated.evaluateHealth(500, 1), 'sfu');
  assert.throws(
    () =>
      new DualPathTransport({
        localSlot: 0,
        sfu: makeMockAdapter(() => sfuRtt),
        direct: makeMockAdapter(() => directRtt),
        policy: { activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
        cusumThresholdMs: 0,
      }),
    RangeError,
  );
  healthy.close();
  mutated.close();
});

test('K4 mutant: skipping stall reset leaves stale PI-PLL integrator wound across a stall', () => {
  const frameMs = 1000 / 60;
  const tracker = new SubFramePhaseTracker();
  for (let i = 0; i < 6; i += 1) {
    // Unsaturated -1.5 ms arrival offset (|PHASE_KP * 1.5| = 0.18 < 0.35) legitimately winds up the integrator.
    tracker.observeArrival(i * frameMs + frameMs - 4.0, i * frameMs, 1, false, frameMs, 1);
    tracker.consumeNudge(false);
  }
  assert.notEqual(tracker.getIntegratorMs(1), 0);
  tracker.observeArrival(6 * frameMs + 4, 6 * frameMs, 1, true, frameMs, 1);
  assert.equal(tracker.getIntegratorMs(1), 0);
});

test('K4 mutant: conformal upper quantile resists single extreme outlier while raw max inflates delay', () => {
  const samples = [120, 122, 125, 128, 132, 135, 138, 142, 146, 150, 154, 158, 162, 166, 170, 400];
  const conformalDelay = computeJitterAwareDelayFrames(samples, 'lockstep');
  const rawMaxDelay = computeJitterAwareDelayFrames([Math.max(...samples)], 'lockstep');
  assert.ok(conformalDelay < rawMaxDelay, `expected conformal (${conformalDelay}) < rawMax (${rawMaxDelay})`);
});
