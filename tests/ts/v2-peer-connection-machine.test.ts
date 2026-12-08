import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DIRECT_CONNECT_DEADLINE_MS } from '../../web/transport/dual-path.ts';
import {
  FIXED_RETRY_BACKOFF_MS,
  HOST_RETURN_WAIT_MS,
  initPeerConnectionState,
  isDirectPolicyEligible,
  isOfferInitiator,
  isWaitPhase,
  MAX_TRANSPORT_RETRIES,
  SFU_ATTACH_DEADLINE_MS,
  transitionPeerConnection,
  WS_RECONNECT_DEADLINE_MS,
  type PeerConnectionEvent,
  type PeerConnectionState,
  type PeerPolicy,
} from '../../web/transport/peer-connection-machine.ts';

const P2P_ELIGIBLE: PeerPolicy = { activePlayers: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false };
const sig = (attemptId: number, remoteSlot: number, epoch: number, probeGeneration: number) => ({
  attemptId,
  remoteSlot,
  epoch,
  probeGeneration,
});

function stepAll(init: PeerConnectionState, events: readonly PeerConnectionEvent[]): PeerConnectionState {
  let cur = init;
  for (const ev of events) cur = transitionPeerConnection(cur, ev);
  return cur;
}

function assertInvariants(s: PeerConnectionState, ctx: string): void {
  assert.ok(s.retryCount >= 0 && s.retryCount <= MAX_TRANSPORT_RETRIES, `${ctx}: retryCount`);
  if (s.activePath === 'direct-1v1') {
    assert.equal(s.phase, 'direct-connected', `${ctx}: direct-1v1 requires direct-connected`);
    assert.equal(isDirectPolicyEligible(s.policy), true, `${ctx}: direct-1v1 violates policy`);
  }
  if (s.phase === 'direct-probing') {
    assert.equal(isDirectPolicyEligible(s.policy), true, `${ctx}: probing violates policy`);
    assert.equal(s.activePath, 'sfu', `${ctx}: activePath stays sfu while probing`);
  }
  if (isWaitPhase(s.phase)) {
    assert.ok(s.deadlineAtMs !== null && Number.isFinite(s.deadlineAtMs), `${ctx}: wait must set deadline`);
    const expired = transitionPeerConnection(s, { type: 'TICK', nowMs: s.deadlineAtMs });
    assert.equal(isWaitPhase(expired.phase), false, `${ctx}: TICK at deadline must exit wait ${s.phase}`);
  }
}

test('lower-slot offer ownership, glare guard, and polite responder promotion', () => {
  assert.deepEqual([isOfferInitiator(0, 1), isOfferInitiator(1, 0), isOfferInitiator(1, 1)], [true, false, false]);

  const lower = stepAll(initPeerConnectionState({ localSlot: 0, remoteSlot: 1, attemptId: 3, policy: P2P_ELIGIBLE }), [
    { type: 'SFU_ATTACH_START', nowMs: 100 },
    { type: 'SFU_OPENED', nowMs: 200 },
    { type: 'START_DIRECT_PROBE', nowMs: 300 },
  ]);
  assert.equal(lower.probeGeneration, 1);
  const glare = transitionPeerConnection(lower, { type: 'SIGNAL_OFFER', ...sig(3, 1, 0, 1) });
  assert.deepEqual([glare.lastRejection, glare.phase], ['glare-rejected', 'direct-probing']);

  const lowerConnected = stepAll(glare, [
    { type: 'LOCAL_OFFER_SENT', ...sig(3, 1, 0, 1) },
    { type: 'SIGNAL_ANSWER', ...sig(3, 1, 0, 1) },
    { type: 'DIRECT_CHANNEL_OPEN', ...sig(3, 1, 0, 1), nowMs: 500 },
  ]);
  assert.deepEqual(
    [lowerConnected.phase, lowerConnected.activePath, lowerConnected.lastRejection],
    ['direct-connected', 'direct-1v1', null],
  );

  const higher = stepAll(initPeerConnectionState({ localSlot: 1, remoteSlot: 0, attemptId: 3, policy: P2P_ELIGIBLE }), [
    { type: 'SFU_ATTACH_START', nowMs: 100 },
    { type: 'SFU_OPENED', nowMs: 200 },
    { type: 'START_DIRECT_PROBE', nowMs: 300 },
    { type: 'LOCAL_OFFER_SENT', ...sig(3, 0, 0, 1) },
  ]);
  assert.equal(higher.lastRejection, 'not-offer-owner');
  const higherEarly = transitionPeerConnection(higher, { type: 'DIRECT_CHANNEL_OPEN', ...sig(3, 0, 0, 1), nowMs: 400 });
  assert.deepEqual([higherEarly.phase, higherEarly.lastRejection], ['direct-probing', 'not-offer-owner']);

  const higherConnected = stepAll(higher, [
    { type: 'SIGNAL_OFFER', ...sig(3, 0, 0, 1) },
    { type: 'DIRECT_CHANNEL_OPEN', ...sig(3, 0, 0, 1), nowMs: 450 },
  ]);
  assert.deepEqual([higherConnected.phase, higherConnected.activePath], ['direct-connected', 'direct-1v1']);
});

test('stale attemptId, epoch, remoteSlot, and delayed probeGeneration signals are rejected', () => {
  const probing = stepAll(
    initPeerConnectionState({ localSlot: 0, remoteSlot: 1, attemptId: 5, epoch: 2, policy: P2P_ELIGIBLE }),
    [
      { type: 'SFU_ATTACH_START', nowMs: 0 },
      { type: 'SFU_OPENED', nowMs: 10 },
      { type: 'START_DIRECT_PROBE', nowMs: 20 },
      { type: 'LOCAL_OFFER_SENT', ...sig(5, 1, 2, 1) },
    ],
  );
  const staleAttempt = transitionPeerConnection(probing, { type: 'SIGNAL_ANSWER', ...sig(4, 1, 2, 1) });
  const staleEpoch = transitionPeerConnection(probing, { type: 'DIRECT_CHANNEL_OPEN', ...sig(5, 1, 1, 1), nowMs: 50 });
  const wrongPeer = transitionPeerConnection(probing, { type: 'SIGNAL_ICE_FAILED', ...sig(5, 2, 2, 1) });
  assert.deepEqual(
    [staleAttempt.lastRejection, staleEpoch.lastRejection, wrongPeer.lastRejection, probing.phase],
    ['stale-attempt', 'stale-epoch', 'wrong-peer', 'direct-probing'],
  );

  // Fallback from probe 1 then start probe 2: delayed probe-1 signals must be rejected as stale-probe.
  const probe2 = stepAll(probing, [
    { type: 'SIGNAL_ICE_FAILED', ...sig(5, 1, 2, 1) },
    { type: 'START_DIRECT_PROBE', nowMs: 100 },
    { type: 'LOCAL_OFFER_SENT', ...sig(5, 1, 2, 2) },
  ]);
  assert.equal(probe2.probeGeneration, 2);
  const lateIce1 = transitionPeerConnection(probe2, { type: 'SIGNAL_ICE_FAILED', ...sig(5, 1, 2, 1) });
  const lateOpen1 = transitionPeerConnection(probe2, { type: 'DIRECT_CHANNEL_OPEN', ...sig(5, 1, 2, 1), nowMs: 120 });
  assert.deepEqual(
    [lateIce1.phase, lateIce1.lastRejection, lateOpen1.phase, lateOpen1.lastRejection],
    ['direct-probing', 'stale-probe', 'direct-probing', 'stale-probe'],
  );
  const reset = transitionPeerConnection(probe2, { type: 'SESSION_RESET', attemptId: 6, epoch: 0 });
  assert.equal(reset.probeGeneration, 0);
});

test('all 4 ADR D7 P2P->SFU fallback triggers and probe timeout return cleanly to sfu-connected', () => {
  const init0 = initPeerConnectionState({ localSlot: 0, remoteSlot: 1, attemptId: 1, policy: P2P_ELIGIBLE });
  const probing = stepAll(init0, [
    { type: 'SFU_ATTACH_START', nowMs: 0 },
    { type: 'SFU_OPENED', nowMs: 50 },
    { type: 'START_DIRECT_PROBE', nowMs: 100 },
  ]);
  const connectDirect = () =>
    stepAll(probing, [
      { type: 'LOCAL_OFFER_SENT', ...sig(1, 1, 0, 1) },
      { type: 'SIGNAL_ANSWER', ...sig(1, 1, 0, 1) },
      { type: 'DIRECT_CHANNEL_OPEN', ...sig(1, 1, 0, 1), nowMs: 200 },
    ]);

  const iceFail = transitionPeerConnection(connectDirect(), { type: 'SIGNAL_ICE_FAILED', ...sig(1, 1, 0, 1) });
  const netChange = transitionPeerConnection(connectDirect(), { type: 'NETWORK_CHANGED', nowMs: 300 });
  const thirdPlayer = transitionPeerConnection(connectDirect(), {
    type: 'POLICY_UPDATED',
    policy: { activePlayers: 3, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
  });
  const sfuOnly = transitionPeerConnection(connectDirect(), {
    type: 'POLICY_UPDATED',
    policy: { activePlayers: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: true },
  });
  for (const [res, trigger] of [
    [iceFail, 'ice-failure'],
    [netChange, 'network-change'],
    [thirdPlayer, 'third-player-join'],
    [sfuOnly, 'sfu-only-preferred'],
  ] as const) {
    assert.deepEqual([res.phase, res.activePath, res.lastFallbackTrigger], ['sfu-connected', 'sfu', trigger]);
  }
  const probeTimedOut = transitionPeerConnection(probing, { type: 'TICK', nowMs: 100 + DIRECT_CONNECT_DEADLINE_MS });
  assert.deepEqual(
    [probeTimedOut.phase, probeTimedOut.activePath, probeTimedOut.lastFallbackTrigger],
    ['sfu-connected', 'sfu', 'direct-probe-timeout'],
  );
});

test('SFU_OPENED deadline guard, 6th-retry completion, exhaustion, and wall-clock deadlines', () => {
  const init2 = initPeerConnectionState({ localSlot: 0, remoteSlot: 1, attemptId: 2, policy: P2P_ELIGIBLE });
  const lateAttach = stepAll(init2, [
    { type: 'SFU_ATTACH_START', nowMs: 1_000 },
    { type: 'SFU_OPENED', nowMs: 1_000 + SFU_ATTACH_DEADLINE_MS },
  ]);
  assert.deepEqual([lateAttach.phase, lateAttach.terminalReason], ['failed', 'sfu-attach-timeout']);

  const lateReconnect = stepAll(init2, [
    { type: 'SFU_ATTACH_START', nowMs: 0 },
    { type: 'SFU_OPENED', nowMs: 100 },
    { type: 'SFU_LOST', nowMs: 500 },
    { type: 'SFU_OPENED', nowMs: 500 + WS_RECONNECT_DEADLINE_MS },
  ]);
  assert.deepEqual([lateReconnect.phase, lateReconnect.terminalReason], ['failed', 'reconnect-deadline']);

  const runRetries = (succeedOn6: boolean) => {
    let s = stepAll(init2, [
      { type: 'SFU_ATTACH_START', nowMs: 0 },
      { type: 'SFU_OPENED', nowMs: 100 },
      { type: 'SFU_LOST', nowMs: 1_000 },
    ]);
    const times: Array<number | null> = [s.nextRetryAtMs];
    for (let i = 0; i < MAX_TRANSPORT_RETRIES; i += 1) {
      s = transitionPeerConnection(s, { type: 'RETRY_ATTEMPT', nowMs: s.nextRetryAtMs! });
      times.push(s.nextRetryAtMs);
      assert.equal(s.phase, 'reconnecting');
      assert.equal(s.retryCount, i + 1);
    }
    if (succeedOn6) return { times, final: transitionPeerConnection(s, { type: 'SFU_OPENED', nowMs: 12_200 }) };
    return { times, final: transitionPeerConnection(s, { type: 'RETRY_ATTEMPT', nowMs: s.nextRetryAtMs! }) };
  };

  const ok6 = runRetries(true);
  assert.deepEqual([ok6.final.phase, ok6.final.retryCount], ['sfu-connected', 0]);
  const r1 = runRetries(false);
  const r2 = runRetries(false);
  assert.deepEqual(r1.times, r2.times, 'fixed backoff schedule must be zero-jitter deterministic');
  assert.deepEqual(r1.times, [1_150, 1_550, 2_350, 3_950, 7_150, 12_150, 17_150]);
  assert.deepEqual([r1.final.phase, r1.final.terminalReason, r1.final.retryCount], ['failed', 'retry-exhausted', 6]);

  const deadlineFail = stepAll(init2, [
    { type: 'SFU_ATTACH_START', nowMs: 0 },
    { type: 'SFU_OPENED', nowMs: 10 },
    { type: 'SFU_LOST', nowMs: 500 },
    { type: 'TICK', nowMs: 500 + WS_RECONNECT_DEADLINE_MS },
  ]);
  assert.deepEqual([deadlineFail.phase, deadlineFail.terminalReason], ['failed', 'reconnect-deadline']);
});

test('randomized event sequence walks uphold invariants across 500 runs', () => {
  let seed = 0x5eed1234;
  const nextRand = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0);
  for (let run = 0; run < 500; run += 1) {
    let nowMs = 1_000;
    let state = initPeerConnectionState({
      localSlot: run % 2,
      remoteSlot: (run + 1) % 2,
      attemptId: 1,
      policy: P2P_ELIGIBLE,
    });
    assertInvariants(state, `run=${run} init`);
    for (let step = 0; step < 25; step += 1) {
      nowMs += 200 + (nextRand() % 3_000);
      const r = nextRand() % 13;
      const att = state.attemptId - (nextRand() % 7 === 0 ? 1 : 0);
      const ep = state.epoch - (nextRand() % 9 === 0 ? 1 : 0);
      const pg = state.probeGeneration - (nextRand() % 5 === 0 ? 1 : 0);
      const rs = nextRand() % 11 === 0 ? 3 : state.remoteSlot;
      const meta = sig(att, rs, ep, pg);
      const events: readonly PeerConnectionEvent[] = [
        { type: 'SFU_ATTACH_START', nowMs },
        { type: 'SFU_OPENED', nowMs },
        { type: 'SFU_LOST', nowMs },
        { type: 'RETRY_ATTEMPT', nowMs },
        { type: 'START_DIRECT_PROBE', nowMs },
        { type: 'LOCAL_OFFER_SENT', ...meta },
        { type: 'SIGNAL_OFFER', ...meta },
        { type: 'SIGNAL_ANSWER', ...meta },
        { type: 'DIRECT_CHANNEL_OPEN', ...meta, nowMs },
        { type: 'SIGNAL_ICE_FAILED', ...meta },
        { type: 'NETWORK_CHANGED', nowMs },
        {
          type: 'POLICY_UPDATED',
          policy: {
            activePlayers: 2 + (nextRand() % 2),
            localSfuOnlyPreferred: (nextRand() & 1) === 1,
            remoteSfuOnlyPreferred: (nextRand() & 2) === 2,
          },
        },
        { type: 'TICK', nowMs },
      ];
      state = transitionPeerConnection(state, events[r]!);
      assertInvariants(state, `run=${run} step=${step}`);
    }
  }
});

test('docs/v2-transport-machines.md covers RoomDO + PeerConnectionMachine within <=180 lines', () => {
  const doc = readFileSync(new URL('../../docs/v2-transport-machines.md', import.meta.url), 'utf8');
  assert.ok(doc.split('\n').length <= 180);
  assert.equal((doc.match(/stateDiagram-v2/g) ?? []).length, 2);
  for (const token of [
    'sealFrame',
    'DISCONNECT_GRACE_S',
    'LOBBY_OWNER_GRACE_S',
    'SILENT_ROOM_GRACE_S',
    'SEAL_REPORT_DEADLINE_S',
    'probeGeneration',
    String(SFU_ATTACH_DEADLINE_MS),
    String(WS_RECONNECT_DEADLINE_MS),
    String(HOST_RETURN_WAIT_MS),
    String(DIRECT_CONNECT_DEADLINE_MS),
    String(FIXED_RETRY_BACKOFF_MS[0]),
  ]) {
    assert.ok(doc.includes(token), `docs/v2-transport-machines.md missing ${token}`);
  }
});
