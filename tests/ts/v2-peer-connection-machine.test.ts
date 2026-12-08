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
  assert.equal(isOfferInitiator(0, 1), true);
  assert.equal(isOfferInitiator(1, 0), false);
  assert.equal(isOfferInitiator(1, 1), false);

  const lower = stepAll(initPeerConnectionState({ localSlot: 0, remoteSlot: 1, attemptId: 3, policy: P2P_ELIGIBLE }), [
    { type: 'SFU_ATTACH_START', nowMs: 100 },
    { type: 'SFU_OPENED', nowMs: 200 },
    { type: 'START_DIRECT_PROBE', nowMs: 300 },
  ]);
  const glare = transitionPeerConnection(lower, { type: 'SIGNAL_OFFER', attemptId: 3, remoteSlot: 1, epoch: 0 });
  assert.equal(glare.lastRejection, 'glare-rejected');
  assert.equal(glare.phase, 'direct-probing');

  const lowerConnected = stepAll(glare, [
    { type: 'LOCAL_OFFER_SENT', attemptId: 3, remoteSlot: 1, epoch: 0 },
    { type: 'SIGNAL_ANSWER', attemptId: 3, remoteSlot: 1, epoch: 0 },
    { type: 'DIRECT_CHANNEL_OPEN', attemptId: 3, remoteSlot: 1, epoch: 0, nowMs: 500 },
  ]);
  assert.deepEqual(
    [lowerConnected.phase, lowerConnected.activePath, lowerConnected.lastRejection],
    ['direct-connected', 'direct-1v1', null],
  );

  const higher = stepAll(initPeerConnectionState({ localSlot: 1, remoteSlot: 0, attemptId: 3, policy: P2P_ELIGIBLE }), [
    { type: 'SFU_ATTACH_START', nowMs: 100 },
    { type: 'SFU_OPENED', nowMs: 200 },
    { type: 'START_DIRECT_PROBE', nowMs: 300 },
    { type: 'LOCAL_OFFER_SENT', attemptId: 3, remoteSlot: 0, epoch: 0 },
  ]);
  assert.equal(higher.lastRejection, 'not-offer-owner');
  const higherEarly = transitionPeerConnection(higher, {
    type: 'DIRECT_CHANNEL_OPEN',
    attemptId: 3,
    remoteSlot: 0,
    epoch: 0,
    nowMs: 400,
  });
  assert.deepEqual([higherEarly.phase, higherEarly.lastRejection], ['direct-probing', 'not-offer-owner']);

  const higherConnected = stepAll(higher, [
    { type: 'SIGNAL_OFFER', attemptId: 3, remoteSlot: 0, epoch: 0 },
    { type: 'DIRECT_CHANNEL_OPEN', attemptId: 3, remoteSlot: 0, epoch: 0, nowMs: 450 },
  ]);
  assert.deepEqual([higherConnected.phase, higherConnected.activePath], ['direct-connected', 'direct-1v1']);
});

test('stale attemptId, epoch, and wrong remoteSlot signals are deterministically ignored', () => {
  const probing = stepAll(
    initPeerConnectionState({ localSlot: 0, remoteSlot: 1, attemptId: 5, epoch: 2, policy: P2P_ELIGIBLE }),
    [
      { type: 'SFU_ATTACH_START', nowMs: 0 },
      { type: 'SFU_OPENED', nowMs: 10 },
      { type: 'START_DIRECT_PROBE', nowMs: 20 },
      { type: 'LOCAL_OFFER_SENT', attemptId: 5, remoteSlot: 1, epoch: 2 },
    ],
  );
  const staleAttempt = transitionPeerConnection(probing, {
    type: 'SIGNAL_ANSWER',
    attemptId: 4,
    remoteSlot: 1,
    epoch: 2,
  });
  const staleEpoch = transitionPeerConnection(probing, {
    type: 'DIRECT_CHANNEL_OPEN',
    attemptId: 5,
    remoteSlot: 1,
    epoch: 1,
    nowMs: 50,
  });
  const wrongPeer = transitionPeerConnection(probing, {
    type: 'SIGNAL_ICE_FAILED',
    attemptId: 5,
    remoteSlot: 2,
    epoch: 2,
  });
  assert.deepEqual(
    [
      staleAttempt.lastRejection,
      staleAttempt.phase,
      staleEpoch.lastRejection,
      staleEpoch.phase,
      wrongPeer.lastRejection,
      wrongPeer.phase,
    ],
    ['stale-attempt', 'direct-probing', 'stale-epoch', 'direct-probing', 'wrong-peer', 'direct-probing'],
  );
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
      { type: 'LOCAL_OFFER_SENT', attemptId: 1, remoteSlot: 1, epoch: 0 },
      { type: 'SIGNAL_ANSWER', attemptId: 1, remoteSlot: 1, epoch: 0 },
      { type: 'DIRECT_CHANNEL_OPEN', attemptId: 1, remoteSlot: 1, epoch: 0, nowMs: 200 },
    ]);

  const iceFail = transitionPeerConnection(connectDirect(), {
    type: 'SIGNAL_ICE_FAILED',
    attemptId: 1,
    remoteSlot: 1,
    epoch: 0,
  });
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

test('bounded fixed-backoff retry exhaustion and wall-clock deadlines terminate cleanly in failed', () => {
  const init2 = initPeerConnectionState({ localSlot: 0, remoteSlot: 1, attemptId: 2, policy: P2P_ELIGIBLE });
  const attachTimeout = stepAll(init2, [
    { type: 'SFU_ATTACH_START', nowMs: 1_000 },
    { type: 'TICK', nowMs: 1_000 + SFU_ATTACH_DEADLINE_MS },
  ]);
  assert.deepEqual([attachTimeout.phase, attachTimeout.terminalReason], ['failed', 'sfu-attach-timeout']);

  const runFixedBackoff = () => {
    let s = stepAll(init2, [
      { type: 'SFU_ATTACH_START', nowMs: 0 },
      { type: 'SFU_OPENED', nowMs: 100 },
      { type: 'SFU_LOST', nowMs: 1_000 },
    ]);
    const times: Array<number | null> = [s.nextRetryAtMs];
    for (let i = 0; i < MAX_TRANSPORT_RETRIES; i += 1) {
      assert.equal(s.phase, 'reconnecting');
      s = transitionPeerConnection(s, { type: 'RETRY_ATTEMPT', nowMs: s.nextRetryAtMs! });
      times.push(s.nextRetryAtMs);
    }
    return { times, final: s };
  };

  const r1 = runFixedBackoff();
  const r2 = runFixedBackoff();
  assert.deepEqual(r1.times, r2.times, 'fixed backoff schedule must be zero-jitter deterministic');
  assert.deepEqual(r1.times, [1_150, 1_550, 2_350, 3_950, 7_150, 12_150, null]);
  assert.deepEqual([r1.final.phase, r1.final.terminalReason, r1.final.retryCount], ['failed', 'retry-exhausted', 5]);

  const deadlineFail = stepAll(init2, [
    { type: 'SFU_ATTACH_START', nowMs: 0 },
    { type: 'SFU_OPENED', nowMs: 10 },
    { type: 'SFU_LOST', nowMs: 500 },
    { type: 'TICK', nowMs: 500 + WS_RECONNECT_DEADLINE_MS },
  ]);
  assert.deepEqual([deadlineFail.phase, deadlineFail.terminalReason], ['failed', 'reconnect-deadline']);

  const reset = transitionPeerConnection(deadlineFail, { type: 'SESSION_RESET', attemptId: 3, epoch: 1 });
  assert.deepEqual([reset.phase, reset.attemptId, reset.epoch, reset.terminalReason], ['idle', 3, 1, null]);
});

test('randomized event sequence walks uphold invariants across 500 runs', () => {
  let seed = 0x5eed1234;
  const nextRand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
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
      const rs = nextRand() % 11 === 0 ? 3 : state.remoteSlot;
      const events: readonly PeerConnectionEvent[] = [
        { type: 'SFU_ATTACH_START', nowMs },
        { type: 'SFU_OPENED', nowMs },
        { type: 'SFU_LOST', nowMs },
        { type: 'RETRY_ATTEMPT', nowMs },
        { type: 'START_DIRECT_PROBE', nowMs },
        { type: 'LOCAL_OFFER_SENT', attemptId: att, remoteSlot: rs, epoch: ep },
        { type: 'SIGNAL_OFFER', attemptId: att, remoteSlot: rs, epoch: ep },
        { type: 'SIGNAL_ANSWER', attemptId: att, remoteSlot: rs, epoch: ep },
        { type: 'DIRECT_CHANNEL_OPEN', attemptId: att, remoteSlot: rs, epoch: ep, nowMs },
        { type: 'SIGNAL_ICE_FAILED', attemptId: att, remoteSlot: rs, epoch: ep },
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
  const lines = doc.split('\n');
  assert.ok(lines.length <= 180, `docs/v2-transport-machines.md=${lines.length} > 180 lines`);
  const diagrams = doc.match(/stateDiagram-v2/g) ?? [];
  assert.equal(diagrams.length, 2, 'must contain RoomDO and PeerConnectionMachine stateDiagram-v2 blocks');
  for (const token of [
    'sealFrame',
    'DISCONNECT_GRACE_S',
    'LOBBY_OWNER_GRACE_S',
    'SILENT_ROOM_GRACE_S',
    'SEAL_REPORT_DEADLINE_S',
    String(SFU_ATTACH_DEADLINE_MS),
    String(WS_RECONNECT_DEADLINE_MS),
    String(HOST_RETURN_WAIT_MS),
    String(DIRECT_CONNECT_DEADLINE_MS),
    String(FIXED_RETRY_BACKOFF_MS[0]),
  ]) {
    assert.ok(doc.includes(token), `docs/v2-transport-machines.md missing ${token}`);
  }
});
