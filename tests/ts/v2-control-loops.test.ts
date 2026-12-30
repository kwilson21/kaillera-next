import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { PHASE_INTEGRAL_MAX_MS, SubFramePhaseTracker } from '../../web/netcode/symmetric-ggpo.ts';
import { computeAutoDelayFrames, computeJitterAwareDelayFrames, PeerRttHistory } from '../../web/play/auto-delay.ts';
import { DirectPathController } from '../../web/transport/direct-path-controller.ts';
import {
  DIRECT_CONNECT_DEADLINE_MS,
  DIRECT_CUSUM_THRESHOLD_MS,
  DIRECT_HEALTHY_RESET_DWELL_MS,
  DIRECT_REPROBE_BASE_COOLDOWN_MS,
  DualPathTransport,
  type FallbackReason,
} from '../../web/transport/dual-path.ts';
import type { ControlMessage, ControlRtcSignal } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { DirectDataChannelLike, DirectStatsEntry } from '../../web/transport/direct-rtc-shim.ts';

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

class MockDc {
  label: string;
  readyState: RTCDataChannelState = 'connecting';
  bufferedAmount = 0;
  binaryType: BinaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { readonly data: string | ArrayBuffer | Uint8Array }) => void) | null = null;
  constructor(label: string) {
    this.label = label;
  }
  send(_data: Uint8Array | ArrayBuffer | string): void {}
  close(): void {
    this.readyState = 'closed';
  }
  open(): void {
    this.readyState = 'open';
    this.onopen?.();
  }
}

class MockPc {
  iceConnectionState: RTCIceConnectionState = 'new';
  onicecandidate:
    | ((ev: {
        readonly candidate: {
          readonly candidate: string;
          readonly sdpMid?: string | null;
          readonly sdpMLineIndex?: number | null;
        } | null;
      }) => void)
    | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { readonly channel: DirectDataChannelLike }) => void) | null = null;
  dc: MockDc | null = null;
  closed = false;
  statsRttSec = 0.02;
  createDataChannel(label: string): DirectDataChannelLike {
    this.dc = new MockDc(label);
    return this.dc;
  }
  async createOffer(): Promise<{ readonly type: 'offer'; readonly sdp: string }> {
    return { type: 'offer', sdp: 'mock-offer' };
  }
  async createAnswer(): Promise<{ readonly type: 'answer'; readonly sdp: string }> {
    return { type: 'answer', sdp: 'mock-answer' };
  }
  async setLocalDescription(_desc: RTCSessionDescriptionInit): Promise<void> {}
  async setRemoteDescription(_desc: RTCSessionDescriptionInit): Promise<void> {}
  async addIceCandidate(_c: RTCIceCandidateInit): Promise<void> {}
  setConfiguration(_cfg: RTCConfiguration): void {}
  async getStats(): Promise<Map<string, DirectStatsEntry>> {
    return new Map([
      ['pair', { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: this.statsRttSec }],
    ]);
  }
  close(): void {
    this.closed = true;
    this.iceConnectionState = 'closed';
  }
}

function makeFakeSfu(localSlot: number) {
  const controlHandlers = new Set<(from: number, msg: ControlMessage) => void>();
  const sentControl: Array<ControlRtcSignal> = [];
  return {
    localSlot,
    rttMs: 40,
    sentControl,
    getActivePath: () => 'sfu' as const,
    switchPath: () => {},
    getRttMs: () => 40,
    getMeasuredRttMs: () => 40,
    sendInputs: (_p: Uint8Array, _t?: number) => {},
    sendControl: (m: ControlMessage) => {
      if (m.type === 'rtc-signal') sentControl.push(m);
    },
    onInputs: (_h: (from: number, p: Uint8Array) => void) => () => {},
    onControl: (h: (from: number, msg: ControlMessage) => void) => {
      controlHandlers.add(h);
      return () => controlHandlers.delete(h);
    },
    deliverControl: (from: number, msg: ControlMessage) => {
      for (const h of controlHandlers) h(from, msg);
    },
    close: () => {},
  };
}

test('DualPathTransport CUSUM ignores spikes, resists NaN, backs off 30/60/120s, caps at 3 re-probes, and resets on healthy dwell', () => {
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

  // NaN RTT sample must NOT poison CUSUM score.
  directRtt = Number.NaN;
  assert.equal(dual.evaluateHealth(1800, 1), 'direct-1v1');
  assert.equal(dual.getCusumScore(), 0);

  // Single +35 ms spike above SFU (excess=35, drift=25 -> score=10 < 75): MUST stay on direct-1v1.
  directRtt = 75;
  assert.equal(dual.evaluateHealth(2000, 1), 'direct-1v1');
  assert.equal(dual.getCusumScore(), 10);

  // Recovery decays score cleanly back to 0.
  directRtt = 25;
  assert.equal(dual.evaluateHealth(3000, 1), 'direct-1v1');
  assert.equal(dual.getCusumScore(), 0);

  // Sustained +50 ms degradation triggers fallback; 0 re-probes used so far.
  directRtt = 90;
  assert.equal(dual.evaluateHealth(4000, 1), 'direct-1v1');
  assert.equal(dual.evaluateHealth(5000, 1), 'direct-1v1');
  assert.equal(dual.evaluateHealth(6000, 1), 'sfu');
  assert.equal(fallbacks.at(-1), 'direct-rtt-degraded');
  assert.equal(dual.getReprobeAttempts(), 0);

  // Attempt 1 @ +30s -> fails timeout while on SFU (updates lastFallbackAtMs, NO 0 ms storm).
  assert.equal(dual.canReprobeDirect(6000 + DIRECT_REPROBE_BASE_COOLDOWN_MS - 1), false);
  assert.equal(dual.canReprobeDirect(6000 + DIRECT_REPROBE_BASE_COOLDOWN_MS), true);
  assert.equal(dual.beginDirectProbe(36_000), true);
  assert.equal(dual.getReprobeAttempts(), 1);
  dual.markDirectDisconnected(40_000, 'direct-connect-timeout');
  assert.equal(dual.canReprobeDirect(40_001), false);

  // Attempt 2 @ +60s -> fails ICE.
  assert.equal(dual.canReprobeDirect(40_000 + 60_000 - 1), false);
  assert.equal(dual.canReprobeDirect(40_000 + 60_000), true);
  assert.equal(dual.beginDirectProbe(100_000), true);
  assert.equal(dual.getReprobeAttempts(), 2);
  dual.markDirectDisconnected(101_000, 'direct-disconnected');

  // Attempt 3 @ +120s -> succeeds and resets ONLY after healthy dwell with cusumScore === 0.
  assert.equal(dual.canReprobeDirect(101_000 + 120_000 - 1), false);
  assert.equal(dual.canReprobeDirect(101_000 + 120_000), true);
  assert.equal(dual.beginDirectProbe(221_000), true);
  assert.equal(dual.getReprobeAttempts(), 3);
  assert.equal(dual.markDirectConnected(221_500), true);

  // Active degradation right at healthy dwell boundary must NOT reset attempts.
  directRtt = 80;
  dual.evaluateHealth(221_500 + DIRECT_HEALTHY_RESET_DWELL_MS, 1);
  assert.equal(dual.getReprobeAttempts(), 3);
  directRtt = 25;
  dual.evaluateHealth(221_500 + DIRECT_HEALTHY_RESET_DWELL_MS + 1000, 1);
  assert.equal(dual.getReprobeAttempts(), 0);

  // Network-change fallback clears stale re-probe eligibility.
  dual.markDirectDisconnected(300_000, 'network-change');
  assert.equal(dual.canReprobeDirect(400_000), false);
  assert.ok(DIRECT_CUSUM_THRESHOLD_MS > 0 && DIRECT_CONNECT_DEADLINE_MS > 0);
  dual.close();
});

test('DirectPathController prevents 0ms re-probe storm, avoids double-counting 1s RTT samples, and handles responder re-probe offers', async () => {
  const clock = { ms: 10_000 };
  const sfu0 = makeFakeSfu(0);
  const pcs0: MockPc[] = [];
  const c0 = new DirectPathController({
    localSlot: 0,
    remoteSlot: 1,
    attemptId: 7,
    sfu: sfu0,
    policy: { activePlayers: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
    nowMs: () => clock.ms,
    createPeerConnection: () => (pcs0.push(new MockPc()), pcs0.at(-1)!),
  });
  c0.onSfuOpened(clock.ms);
  c0.startDirectProbe(clock.ms);
  await new Promise<void>((resolve) => setImmediate(resolve));
  pcs0[0]!.dc!.open();
  assert.equal(c0.getTransport().getActivePath(), 'direct-1v1');

  // Single +65 ms spike evaluated via 1s pollRtt then tick(t+1000) AND tick(t+1500) MUST NOT double-count (score 40 < 75).
  pcs0[0]!.statsRttSec = 0.105; // 105ms vs sfu 40ms -> excess 65, drift 25 -> +40
  await c0.pollRtt(clock.ms);
  assert.equal(c0.getTransport().getActivePath(), 'direct-1v1');
  assert.equal(c0.getTransport().getCusumScore(), 40);
  clock.ms += 1_000;
  c0.tick(clock.ms);
  assert.equal(c0.getTransport().getActivePath(), 'direct-1v1');
  assert.equal(c0.getTransport().getCusumScore(), 40);
  clock.ms += 500;
  c0.tick(clock.ms);
  assert.equal(c0.getTransport().getActivePath(), 'direct-1v1');
  assert.equal(c0.getTransport().getCusumScore(), 40);

  // Null stats poll + repeated tick() MUST NOT re-score stale frozen direct RTT.
  const origGetStats = pcs0[0]!.getStats.bind(pcs0[0]!);
  pcs0[0]!.getStats = async () => {
    throw new Error('stats unavailable');
  };
  assert.equal(await c0.pollRtt(clock.ms), null);
  clock.ms += 2_000;
  c0.tick(clock.ms);
  clock.ms += 2_000;
  c0.tick(clock.ms);
  assert.equal(c0.getTransport().getCusumScore(), 40);
  assert.equal(c0.getTransport().getActivePath(), 'direct-1v1');
  pcs0[0]!.getStats = origGetStats;

  // Second fresh +65 ms pollRtt hits 80 >= 75 -> falls back with direct-rtt-degraded trigger (not probe-timeout).
  await c0.pollRtt(clock.ms);
  assert.equal(c0.getTransport().getActivePath(), 'sfu');
  assert.equal(c0.getState().lastFallbackTrigger, 'direct-rtt-degraded');

  // After 30s, initiator tick() auto re-probes once; timing out does NOT spawn another PC on the same tick.
  clock.ms += DIRECT_REPROBE_BASE_COOLDOWN_MS;
  c0.tick(clock.ms);
  assert.equal(pcs0.length, 2);
  clock.ms += DIRECT_CONNECT_DEADLINE_MS + 1;
  c0.tick(clock.ms);
  assert.equal(pcs0.length, 2);
  assert.equal(c0.getState().phase, 'sfu-connected');

  // onNetworkChanged while already on sfu-connected disarms reprobeEligible.
  c0.onNetworkChanged(clock.ms);
  clock.ms += DIRECT_REPROBE_BASE_COOLDOWN_MS * 8;
  c0.tick(clock.ms);
  assert.equal(pcs0.length, 2);
  c0.close();

  // Responder does NOT unilaterally auto-reprobe on tick(), and accepts higher probeGeneration offer even while unaccepted direct-probing.
  const sfu1 = makeFakeSfu(1);
  const pcs1: MockPc[] = [];
  const c1 = new DirectPathController({
    localSlot: 1,
    remoteSlot: 0,
    attemptId: 7,
    sfu: sfu1,
    policy: { activePlayers: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
    nowMs: () => clock.ms,
    createPeerConnection: () => (pcs1.push(new MockPc()), pcs1.at(-1)!),
  });
  c1.onSfuOpened(clock.ms);
  c1.getTransport().beginDirectProbe(clock.ms);
  c1.getTransport().markDirectDisconnected(clock.ms, 'direct-disconnected');
  clock.ms += DIRECT_REPROBE_BASE_COOLDOWN_MS * 2;
  c1.tick(clock.ms);
  assert.equal(pcs1.length, 0, 'responder must not unilaterally auto-reprobe');

  // Enter unaccepted direct-probing at gen 2, then upgrade cleanly on offer gen 3.
  assert.equal(c1.startDirectProbe(clock.ms, 2), true);
  assert.equal(c1.getState().probeGeneration, 2);
  assert.equal(c1.getState().remoteOfferAccepted, false);
  sfu1.deliverControl(0, {
    type: 'rtc-signal',
    attemptId: 7,
    epoch: 0,
    probeGeneration: 3,
    fromSlot: 0,
    targetSlot: 1,
    signal: { kind: 'offer', sdp: 'reprobe-offer' },
  });
  await Promise.resolve();
  assert.equal(c1.getState().phase, 'direct-probing');
  assert.equal(c1.getState().probeGeneration, 3);
  assert.equal(c1.getState().remoteOfferAccepted, true);
  assert.equal(pcs1.length, 2);
  c1.close();
});

test('SubFramePhaseTracker PI-PLL eliminates drift closed-loop, expires departed peers, handles NaN, and resets on silent stall', () => {
  const phase = new SubFramePhaseTracker();
  const frameMs = 1000 / 60;
  let lastStepAtMs = 0;
  let remoteLeadOffset = 1.5; // ms too late (arrival lags target lead by 1.5 ms)
  let initialErr = 0;
  let finalErr = 0;

  for (let i = 0; i < 60; i += 1) {
    const arriveMs = lastStepAtMs + (frameMs - (2.5 + remoteLeadOffset));
    phase.observeArrival(arriveMs, lastStepAtMs, 1, false, frameMs, 1);
    const nudge = phase.consumeNudge(false);
    if (i === 0) initialErr = Math.abs(remoteLeadOffset);
    // Simulate clock advancing with nudge + slight steady drift (+0.04 ms/frame).
    lastStepAtMs += frameMs + nudge;
    remoteLeadOffset += nudge + 0.04;
    if (i === 59) finalErr = Math.abs(remoteLeadOffset);
  }
  assert.ok(Math.abs(phase.getIntegratorMs(1)) <= PHASE_INTEGRAL_MAX_MS);
  assert.ok(finalErr < initialErr, `expected closed-loop drift reduction (${initialErr} -> ${finalErr})`);

  // NaN / Infinity / fractional slot inputs MUST be ignored safely.
  const before = phase.getIntegratorMs(1);
  phase.observeArrival(Number.NaN, lastStepAtMs, 1, false, frameMs, 1);
  phase.observeArrival(lastStepAtMs + 5, lastStepAtMs, 1, false, Number.POSITIVE_INFINITY, 1);
  phase.observeArrival(lastStepAtMs + 5, lastStepAtMs, 1, false, frameMs, 1.5);
  assert.equal(phase.getIntegratorMs(1), before);
  assert.equal(phase.getIntegratorMs(1.5), 0);

  // Cold-start pre-clamp anti-windup: saturated +8.0 ms error from curInt === 0 MUST NOT integrate.
  const cold = new SubFramePhaseTracker();
  cold.observeArrival(frameMs - 2.5 - 8.0, 0, 1, false, frameMs, 0);
  assert.equal(cold.getIntegratorMs(0), 0, 'pre-clamp saturation from zero must block windup');

  // Departed peer with large unsaturated error expires after 8 * frameMs WITHOUT hitting the 4 * frameMs stall reset.
  phase.observeArrival(lastStepAtMs + frameMs - 4.0, lastStepAtMs, 1, false, frameMs, 2);
  assert.notEqual(phase.getIntegratorMs(2), 0);
  for (let step = 3; step <= 9; step += 3) {
    const t = lastStepAtMs + frameMs * step;
    phase.observeArrival(t + frameMs - 2.5, t, 1, false, frameMs, 0);
    if (step === 6) phase.observeArrival(t + frameMs - 4.0, t, 1, false, frameMs, 1);
  }
  assert.equal(phase.getIntegratorMs(2), 0, 'slot 2 must expire after >8 * frameMs');
  assert.notEqual(phase.getIntegratorMs(1), 0, 'slot 1 must remain until stall jump');
  // Silent-stall jump (> 4 * frameMs) resets remaining integrator cleanly.
  const afterStall = lastStepAtMs + frameMs * 16;
  phase.observeArrival(afterStall + frameMs - 2.5, afterStall, 1, false, frameMs, 0);
  assert.equal(phase.getIntegratorMs(1), 0);
  assert.equal(phase.getIntegratorMs(2), 0);

  // consumeNudge(true) halves integrator and emits 0.
  phase.observeArrival(afterStall + frameMs - 4.0, afterStall, 1, false, frameMs, 0);
  const preSoft = phase.getIntegratorMs(0);
  assert.notEqual(preSoft, 0);
  assert.equal(phase.consumeNudge(true), 0);
  assert.equal(phase.getIntegratorMs(0), preSoft * 0.5);
});

test('conformal auto-delay is smooth in lockstep, resists single outlier at n=16, and forwards peerNormalStepMs', () => {
  const lowIqr = [70, 72, 74, 76, 78, 80, 82, 84, 92, 92, 93, 93, 94, 94, 95, 95];
  const highIqr = [60, 62, 64, 66, 68, 70, 72, 74, 96, 98, 100, 102, 104, 106, 108, 110];
  const dLow = computeJitterAwareDelayFrames(lowIqr, 'lockstep');
  const dHigh = computeJitterAwareDelayFrames(highIqr, 'lockstep');
  assert.ok(dHigh >= dLow && dHigh - dLow <= 1, `expected smooth lockstep transition, got ${dLow} -> ${dHigh}`);

  // Single 400 ms outlier among 15 spread inliers (IQR >= 26 ms so blend = 1) at n=16 must NOT jump rollback delay.
  const inliers = [120, 122, 125, 128, 132, 135, 138, 142, 146, 150, 154, 158, 162, 166, 170];
  const withOutlier = [...inliers, 400];
  const cleanDelay = computeJitterAwareDelayFrames([...inliers, 170], 'rollback');
  assert.equal(computeJitterAwareDelayFrames(withOutlier, 'rollback'), cleanDelay);

  // PeerRttHistory defaults to >= 20 samples.
  const hist = new PeerRttHistory();
  for (let i = 0; i < 20; i += 1) hist.record(1, 50 + i, i * 300);
  assert.equal(hist.getSamples(1).length, 20);

  // computeAutoDelayFrames forwards getPeerNormalStepMs cleanly.
  const makeSeat = (slot: number, pid: string | null) => ({
    slot,
    pid,
    name: pid,
    seatGeneration: 0,
    connected: pid !== null,
    disconnectedAtMs: null,
    sfuOnlyPreferred: false,
    romReady: pid !== null,
    sealedAtFrame: null,
  });
  const roomView: RoomView = {
    roomId: 'ABCD',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 0,
    gameId: null,
    romSha256: null,
    sessionSaveHash: null,
    seats: [makeSeat(0, 'p0'), makeSeat(1, 'p1'), makeSeat(2, null), makeSeat(3, null)],
    spectatorCount: 0,
    state: 'playing',
  };
  const dFast = computeAutoDelayFrames(
    roomView,
    0,
    () => 175,
    undefined,
    'rollback',
    () => 4.0,
  );
  const dSlow = computeAutoDelayFrames(
    roomView,
    0,
    () => 175,
    undefined,
    'rollback',
    () => 12.0,
  );
  assert.ok(dSlow >= dFast + 1, `expected CPU headroom forwarding: ${dFast} vs ${dSlow}`);
});
