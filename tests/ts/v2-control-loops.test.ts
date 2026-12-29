import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIRECT_CONNECT_DEADLINE_MS,
  DIRECT_CUSUM_THRESHOLD_MS,
  DIRECT_REPROBE_BASE_COOLDOWN_MS,
  DualPathTransport,
  type FallbackReason,
} from '../../web/transport/dual-path.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { PHASE_INTEGRAL_MAX_MS, SubFramePhaseTracker } from '../../web/netcode/symmetric-ggpo.ts';
import { computeJitterAwareDelayFrames } from '../../web/play/auto-delay.ts';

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

test('DualPathTransport CUSUM ignores isolated RTT spikes, catches sustained degradation, and re-probes with backoff', () => {
  let sfuRtt = 40;
  let directRtt = 25;
  const fallbacks: FallbackReason[] = [];
  const dual = new DualPathTransport({
    localSlot: 0,
    sfu: makeMockAdapter(() => sfuRtt),
    direct: makeMockAdapter(() => directRtt),
    policy: { activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
    onFallback: (r) => fallbacks.push(r),
  });

  assert.equal(dual.beginDirectProbe(1000), true);
  assert.equal(dual.markDirectConnected(1500), true);

  // Single +35 ms spike above SFU (excess=35, drift=25 -> score=10 < 75): MUST stay on direct-1v1
  directRtt = 75;
  assert.equal(dual.evaluateHealth(2000, 1), 'direct-1v1');
  assert.equal(dual.getCusumScore(), 10);

  // Recovery decays score cleanly back to 0
  directRtt = 25;
  assert.equal(dual.evaluateHealth(3000, 1), 'direct-1v1');
  assert.equal(dual.getCusumScore(), 0);

  // Sustained +50 ms degradation (excess - drift = 25 per check -> 3 checks hit 75) triggers fallback
  directRtt = 90;
  assert.equal(dual.evaluateHealth(4000, 1), 'direct-1v1');
  assert.equal(dual.evaluateHealth(5000, 1), 'direct-1v1');
  assert.equal(dual.evaluateHealth(6000, 1), 'sfu');
  assert.equal(fallbacks[fallbacks.length - 1], 'direct-rtt-degraded');
  assert.equal(dual.getReprobeAttempts(), 1);

  // Re-probe forbidden during cooldown, allowed after 30s backoff, forbidden if SFU-only preferred
  assert.equal(dual.canReprobeDirect(6000 + DIRECT_REPROBE_BASE_COOLDOWN_MS - 1), false);
  assert.equal(dual.canReprobeDirect(6000 + DIRECT_REPROBE_BASE_COOLDOWN_MS), true);
  dual.updatePolicy({ activeSlotCount: 2, localSfuOnlyPreferred: true, remoteSfuOnlyPreferred: false });
  assert.equal(dual.canReprobeDirect(6000 + DIRECT_REPROBE_BASE_COOLDOWN_MS + 1000), false);
  assert.ok(DIRECT_CUSUM_THRESHOLD_MS > 0 && DIRECT_CONNECT_DEADLINE_MS > 0);
  dual.close();
});

test('SubFramePhaseTracker PI-PLL eliminates clock-drift offset, filters outliers, and respects anti-windup', () => {
  const phase = new SubFramePhaseTracker();
  const frameMs = 1000 / 60;
  // Constant +0.08 ms/frame lag grows integrator smoothly toward bounded limit
  for (let i = 0; i < 40; i += 1) {
    phase.observeArrival(12.0, 0.0, 1, false, frameMs, 1);
    phase.consumeNudge(false);
  }
  const steadyInt = phase.getIntegratorMs(1);
  assert.ok(steadyInt < 0 && Math.abs(steadyInt) <= PHASE_INTEGRAL_MAX_MS);

  // Isolated outlier spike on slot 1 does not flip median-of-3 sign
  phase.observeArrival(1.0, 0.0, 1, false, frameMs, 1);
  const afterSpike = phase.consumeNudge(false);
  assert.ok(afterSpike < 0, `expected median-of-3 to reject single outlier, got ${afterSpike}`);

  // Anti-windup resets cleanly on stall
  phase.observeArrival(12.0, 0.0, 1, true, frameMs, 1);
  assert.equal(phase.getIntegratorMs(1), 0);
});

test('conformal auto-delay is smooth across IQR=24ms and adds bounded CPU headroom for slow phones', () => {
  const lowIqr = [70, 72, 74, 76, 78, 80, 82, 84, 92, 92, 93, 93, 94, 94, 95, 95];
  const highIqr = [60, 62, 64, 66, 68, 70, 72, 74, 96, 98, 100, 102, 104, 106, 108, 110];
  const dLow = computeJitterAwareDelayFrames(lowIqr, 'rollback');
  const dHigh = computeJitterAwareDelayFrames(highIqr, 'rollback');
  assert.ok(dHigh >= dLow && dHigh - dLow <= 1, `expected smooth transition, got ${dLow} -> ${dHigh}`);

  const desktopDelay = computeJitterAwareDelayFrames(Array(16).fill(175), 'rollback', 4.0);
  const slowPhoneDelay = computeJitterAwareDelayFrames(Array(16).fill(175), 'rollback', 12.0);
  assert.ok(slowPhoneDelay >= desktopDelay + 1, `expected slow phone headroom: ${desktopDelay} vs ${slowPhoneDelay}`);
});
