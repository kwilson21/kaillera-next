import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAutoDelayFrames,
  computeJitterAwareDelayFrames,
  createPeerRttMeter,
  maxConnectedRemotePeerRttMs,
  PeerRttHistory,
} from '../../web/play/auto-delay.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';

function makeView(players: number, mode: 'rollback' | 'lockstep' = 'rollback'): RoomView {
  return {
    roomId: 'TEST01',
    roomVersion: 1,
    engineVersion: 'v2',
    mode,
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 1,
    gameId: null,
    romSha256: null,
    sessionSaveHash: null,
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < players ? `p${slot}` : null,
      name: slot < players ? `P${slot + 1}` : null,
      seatGeneration: slot < players ? 1 : 0,
      connected: slot < players,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: true,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state: 'playing',
  };
}

test('jitter-aware startup delay adds zero lag on clean LAN and steady WAN', () => {
  assert.equal(computeJitterAwareDelayFrames(Array(20).fill(8), 'rollback'), 1);
  assert.equal(computeJitterAwareDelayFrames(Array(20).fill(40), 'rollback'), 1);
  assert.equal(computeJitterAwareDelayFrames(Array(20).fill(80), 'rollback'), 1);
  assert.equal(computeJitterAwareDelayFrames(Array(20).fill(120), 'rollback'), 1);
  assert.equal(computeJitterAwareDelayFrames(Array(20).fill(160), 'rollback'), 1);
  assert.equal(computeJitterAwareDelayFrames(Array(20).fill(200), 'rollback'), 2);
});

test('jitter-aware startup delay reserves IQR tail on bimodal/spiky Wi-Fi links', () => {
  const bimodal = [55, 58, 60, 60, 62, 64, 65, 68, 70, 75, 150, 160, 170, 180, 190, 195, 200, 205, 210, 220];
  const view = makeView(2, 'rollback');
  const pointOnly = computeAutoDelayFrames(view, 0, () => 75);
  const jitterAware = computeAutoDelayFrames(
    view,
    0,
    () => 75,
    () => bimodal,
  );
  assert.equal(pointOnly, 1);
  assert.equal(jitterAware, 2);
});

test('jitter-aware startup delay falls back gracefully when sample arrays are empty or sparse', () => {
  const view = makeView(2, 'rollback');
  assert.equal(
    computeAutoDelayFrames(
      view,
      0,
      () => 200,
      () => [],
    ),
    2,
  );
  assert.equal(
    computeAutoDelayFrames(
      makeView(1),
      0,
      () => 200,
      () => [200],
    ),
    0,
  );
  // Fewer than 8 samples ignores jitter bump and keeps median-only formula
  assert.equal(computeJitterAwareDelayFrames([60, 60, 200, 200], 'rollback'), 1);
});

test('PeerRttHistory debounces and caps samples, and maxConnectedRemotePeerRttMs picks largest remote RTT', () => {
  const history = new PeerRttHistory(16, 250);
  for (let i = 0; i < 20; i += 1) {
    history.record(1, 50 + i, 1000 + i * 250);
    // Ignored within 250 ms debounce window
    history.record(1, 999, 1050 + i * 250);
  }
  const samples = history.getSamples(1);
  assert.equal(samples.length, 16);
  assert.equal(samples[0], 54);
  assert.equal(samples[15], 69);
  assert.equal(history.getSamples(2).length, 0);

  const view = makeView(3, 'rollback');
  assert.equal(
    maxConnectedRemotePeerRttMs(view, 0, (slot) => (slot === 1 ? 42 : slot === 2 ? 118 : 5)),
    118,
  );
  assert.equal(
    maxConnectedRemotePeerRttMs(view, 0, () => null),
    null,
  );

  // Sanitized constructor bounds, clearSlot/reset, and non-monotonic clock tolerance
  const safe = new PeerRttHistory(0, -10);
  safe.record(1, 50, 5000);
  safe.record(1, 80, 100); // clock went backwards -> accepted, never stuck
  assert.deepEqual(safe.getSamples(1), [80]);
  safe.clearSlot(1);
  assert.equal(safe.getSamples(1).length, 0);
  safe.record(2, 40, 200);
  safe.reset();
  assert.equal(safe.getSamples(2).length, 0);
});

test('createPeerRttMeter clears stale RTT history on seat reuse/disconnect and honors modeOverride', () => {
  let now = 1000;
  let rtt = 180;
  let view = makeView(2, 'rollback');
  const meter = createPeerRttMeter(
    { getMeasuredRttMs: () => rtt },
    () => view,
    () => 0,
    () => now,
  );

  // Fill slot 1 with high-jitter bimodal samples for peer p1
  for (let i = 0; i < 12; i += 1) {
    rtt = i < 6 ? 60 : 210;
    now += 300;
    meter.getAutoDelayFrames();
  }
  assert.equal(meter.getAutoDelayFrames('rollback'), 2);
  // Host switching dropdown to lockstep uses lockstep budget (0f) immediately
  assert.ok(meter.getAutoDelayFrames('lockstep') > meter.getAutoDelayFrames('rollback'));

  // Seat reuse (new pid/seatGeneration) invalidates p1's old high-jitter samples
  rtt = 40;
  view = {
    ...view,
    seats: view.seats.map((s) => (s.slot === 1 ? { ...s, pid: 'p9', seatGeneration: 2 } : s)),
  };
  assert.equal(meter.getAutoDelayFrames('rollback'), 1);

  // Disconnecting slot 1 clears its history too
  view = {
    ...view,
    seats: view.seats.map((s) => (s.slot === 1 ? { ...s, connected: false } : s)),
  };
  assert.equal(meter.getAutoDelayFrames('rollback'), 0);
});
