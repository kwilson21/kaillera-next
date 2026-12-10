import assert from 'node:assert/strict';
import test from 'node:test';
import { DISCONNECT_GRACE_S, SEAL_REPORT_DEADLINE_S } from '../../shared/constants.ts';
import { RoomDomain } from '../../worker/src/domain/room-state.ts';

const ROM_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

test('D5 RoomDO stale socket close never clears a reconnected or reclaimed seat', () => {
  const room = new RoomDomain({
    roomId: 'ROOM1',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: true,
    nowMs: 1000,
  });

  const j1 = room.joinPlayer('p1', 'Alice', 'conn-1', false, 1000);
  assert.equal(j1.ok, true);
  assert.equal(j1.seat?.slot, 0);
  const gen1 = j1.seat!.seatGeneration;

  // Player reconnects on new socket conn-2 BEFORE old socket conn-1 close arrives
  const j2 = room.joinPlayer('p1', 'Alice', 'conn-2', false, 1500);
  assert.equal(j2.ok, true);

  // Stale close from conn-1 MUST be ignored
  const stale = room.handleSocketClose(0, gen1, 'conn-1', 1600);
  assert.equal(stale.ignoredStale, true);
  assert.equal(room.seats[0]?.connected, true);

  // Real close from conn-2 takes effect
  const live = room.handleSocketClose(0, gen1, 'conn-2', 1700);
  assert.equal(live.ignoredStale, false);
  assert.equal(room.seats[0]?.connected, false);
});

test('D5 RoomDO conflicting match results never rotate winners (settles unconfirmed-conflict)', () => {
  const room = new RoomDomain({
    roomId: 'ROOM2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });
  room.joinPlayer('p1', 'Alice', 'c1', false, 1000);
  room.joinPlayer('p2', 'Bob', 'c2', false, 1000);
  const started = room.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 2000);
  assert.equal(started.ok, true);

  const r1 = room.reportMatchResult(started.attemptId, 0, 0);
  assert.equal(r1.status, 'pending');
  const r2 = room.reportMatchResult(started.attemptId, 1, 1);
  assert.equal(r2.status, 'unconfirmed-conflict');
  assert.equal(r2.winnerSlot, null);

  // OG preview privacy gate enforces listed && !password && captureAllowed (D16)
  assert.equal(room.isOgPreviewAllowed(), false);
});

test('D7 RoomDO departed-slot sealFrame computes max(reported)+1 and excludes non-reporters after 3s', () => {
  const room = new RoomDomain({
    roomId: 'ROOM3',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: true,
    nowMs: 1000,
  });
  room.joinPlayer('p1', 'Alice', 'c1', false, 1000);
  room.joinPlayer('p2', 'Bob', 'c2', false, 1000);
  room.joinPlayer('p3', 'Carol', 'c3', false, 1000);
  const started = room.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 2000);
  assert.equal(started.ok, true);

  // P3 disconnects at t=5000 and stays gone past 30s grace
  room.handleSocketClose(2, room.seats[2]!.seatGeneration, 'c3', 5000);
  const graceExpiry = 5000 + DISCONNECT_GRACE_S * 1000;
  room.sweepDeadlines(graceExpiry);
  assert.equal(room.activeSeals.has(2), true);

  // Only P1 reports within 3s (frame 420); P2 fails to report before deadline
  const early = room.submitSealReport(started.attemptId, 2, 0, 420, graceExpiry + 1000);
  assert.equal(early, null);

  const afterDeadline = room.sweepDeadlines(graceExpiry + SEAL_REPORT_DEADLINE_S * 1000);
  assert.deepEqual(afterDeadline.finalizedSeals, [{ slot: 2, sealFrame: 421 }]);
  assert.equal(room.seats[2]?.sealedAtFrame, 421);

  // Reconnect to a sealed seat must be rejected (Codex P1)
  const rejoinSealed = room.joinPlayer('p3', 'Carol', 'c3-late', false, graceExpiry + 5000);
  assert.equal(rejoinSealed.ok, false);
});

test('Codex P1 regressions: solo delay=0, late seal report exclusion, and last lobby owner expiry', () => {
  // 1. Solo attempt must require delay === 0
  const solo = new RoomDomain({
    roomId: 'SOLO1',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });
  solo.joinPlayer('p1', 'Alice', 'c1', false, 1000);
  assert.equal(solo.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 2000).ok, false);
  assert.equal(solo.startAttempt('p1', 'rollback', 0, ROM_SHA, null, 2000).ok, true);

  // 2. Last lobby owner expiry clears roomOwnerId so next joiner can own & start
  const lobby = new RoomDomain({
    roomId: 'LOB01',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });
  const ownerJoin = lobby.joinPlayer('p1', 'Alice', 'c1', false, 1000);
  lobby.handleSocketClose(0, ownerJoin.seat!.seatGeneration, 'c1', 2000);
  lobby.sweepDeadlines(2000 + DISCONNECT_GRACE_S * 1000);
  assert.equal(lobby.roomOwnerId, null);
  const nextJoin = lobby.joinPlayer('p2', 'Bob', 'c2', false, 2000 + DISCONNECT_GRACE_S * 1000 + 100);
  assert.equal(nextJoin.ok, true);
  assert.equal(lobby.roomOwnerId, 'p2');
  assert.equal(lobby.startAttempt('p2', 'rollback', 0, ROM_SHA, null, 40_000).ok, true);

  // 3. Late seal report arriving at/after deadlineAtMs must be excluded from max(reported)+1
  const late = new RoomDomain({
    roomId: 'LATE1',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });
  late.joinPlayer('p1', 'Alice', 'c1', false, 1000);
  late.joinPlayer('p2', 'Bob', 'c2', false, 1000);
  late.joinPlayer('p3', 'Carol', 'c3', false, 1000);
  const att = late.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 2000);
  late.handleSocketClose(2, late.seats[2]!.seatGeneration, 'c3', 5000);
  const graceEnd = 5000 + DISCONNECT_GRACE_S * 1000;
  late.sweepDeadlines(graceEnd);
  // P1 reports 100 on time; P2 reports 999 AFTER deadline before sweep ran
  assert.equal(late.submitSealReport(att.attemptId, 2, 0, 100, graceEnd + 500), null);
  const finalized = late.submitSealReport(att.attemptId, 2, 1, 999, graceEnd + SEAL_REPORT_DEADLINE_S * 1000);
  assert.equal(finalized, 101);
  // Duplicate post-finalization report must NOT increment roomVersion
  const verAfterFinalize = late.roomVersion;
  assert.equal(late.submitSealReport(att.attemptId, 2, 0, 100, graceEnd + 5000), null);
  assert.equal(late.roomVersion, verAfterFinalize);

  // 4. Connected room stays open past 5-min silent timeout; conflicting results stay terminal; rollback host seal reassigns host
  const active = new RoomDomain({
    roomId: 'ACT01',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });
  active.joinPlayer('p1', 'Alice', 'c1', false, 1000);
  active.joinPlayer('p2', 'Bob', 'c2', false, 1000);
  const a1 = active.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 2000);
  // Past 10 minutes with connected players: room MUST stay playing (never silent-closed)
  active.sweepDeadlines(2000 + 600_000);
  assert.equal(active.state, 'playing');

  // Disconnected P2 in 30s grace still blocks early settlement
  active.handleSocketClose(1, active.seats[1]!.seatGeneration, 'c2', 700_000);
  assert.equal(active.reportMatchResult(a1.attemptId, 0, 0).status, 'pending');
  // Conflict stays terminal even if P2 retries with matching winner
  assert.equal(active.reportMatchResult(a1.attemptId, 1, 1).status, 'unconfirmed-conflict');
  assert.equal(active.reportMatchResult(a1.attemptId, 1, 0).status, 'unconfirmed-conflict');

  // Rollback host (slot 0) disconnects & seals -> matchHostSlot reassigns to connected slot 1
  active.joinPlayer('p2', 'Bob', 'c2-re', false, 705_000);
  active.handleSocketClose(0, active.seats[0]!.seatGeneration, 'c1', 710_000);
  active.sweepDeadlines(710_000 + DISCONNECT_GRACE_S * 1000);
  assert.equal(active.matchHostSlot, 1);

  // 5. Streaming host departure/seal ends match back to lobby rather than rotating to a ROM-less guest
  const strm = new RoomDomain({
    roomId: 'STRMHOST',
    mode: 'streaming',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });
  strm.joinPlayer('p1', 'Host', 'c1', false, 1000);
  strm.joinPlayer('p2', 'Guest', 'c2', false, 1000);
  strm.startAttempt('p1', 'streaming', 2, ROM_SHA, null, 2000);
  strm.handleSocketClose(0, strm.seats[0]!.seatGeneration, 'c1', 3000);
  strm.sweepDeadlines(3000 + DISCONNECT_GRACE_S * 1000);
  assert.equal(strm.state, 'lobby');
  assert.equal(strm.matchHostSlot, null);
  assert.equal(strm.attemptSlots, null);
});

test('K4 mutant: disabling connectionId guard causes stale close to wrongly drop reconnected seat', () => {
  const mutantRoom = new RoomDomain({
    roomId: 'MUT1',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
    mutantIgnoreConnectionId: true,
  });
  const j1 = mutantRoom.joinPlayer('p1', 'Alice', 'conn-1', false, 1000);
  mutantRoom.joinPlayer('p1', 'Alice', 'conn-2', false, 1500);
  const stale = mutantRoom.handleSocketClose(0, j1.seat!.seatGeneration, 'conn-1', 1600);
  // Mutant proves the stale-close assertion catches regressions!
  assert.equal(stale.ignoredStale, false);
  assert.equal(mutantRoom.seats[0]?.connected, false);
});
