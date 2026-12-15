import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  DISCONNECT_GRACE_S,
  LOBBY_OWNER_GRACE_S,
  SEAL_REPORT_DEADLINE_S,
  WIRE_VERSION,
} from '../../shared/constants.ts';
import type { ClientWsMessage } from '../../shared/protocol/room-schemas.ts';
import { verifyReconnectToken } from '../../worker/src/auth/tokens.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { LobbyViewStore } from '../../worker/src/do/lobby-view-store.ts';
import { RoomDOController, type LobbyPublisher } from '../../worker/src/do/room-do.ts';
import { RoomDomain } from '../../worker/src/domain/room-state.ts';

function wrapNodeSqlite(db: DatabaseSync): PortableSqlStorage {
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const stmt = db.prepare(query);
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
        const rows: SqlRow[] = [];
        for (const r of stmt.all(...bindings)) {
          const out: Record<string, SqlValue> = {};
          for (const [k, v] of Object.entries(r)) {
            if (v === null || typeof v === 'string' || typeof v === 'number' || v instanceof Uint8Array) out[k] = v;
          }
          rows.push(out);
        }
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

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
  room.setRomReady('p1', true, { sha256: ROM_SHA }, 1000);
  room.setRomReady('p2', true, { sha256: ROM_SHA }, 1000);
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
  room.setRomReady('p1', true, { sha256: ROM_SHA }, 1000);
  room.setRomReady('p2', true, { sha256: ROM_SHA }, 1000);
  room.setRomReady('p3', true, { sha256: ROM_SHA }, 1000);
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
  solo.setRomReady('p1', true, { sha256: ROM_SHA }, 1000);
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
  lobby.setRomReady('p2', true, { sha256: ROM_SHA }, 40_000);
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
  late.setRomReady('p1', true, { sha256: ROM_SHA }, 1000);
  late.setRomReady('p2', true, { sha256: ROM_SHA }, 1000);
  late.setRomReady('p3', true, { sha256: ROM_SHA }, 1000);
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
  active.setRomReady('p1', true, { sha256: ROM_SHA }, 1000);
  active.setRomReady('p2', true, { sha256: ROM_SHA }, 1000);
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
  strm.setRomReady('p1', true, { sha256: ROM_SHA }, 1000);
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

test('RoomDomain.endAttempt enforces host/state/attemptId, resets match state, preserves monotonic attemptId, and allows restart', () => {
  const room = new RoomDomain({
    roomId: 'END01',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 1000,
  });
  room.joinPlayer('p1', 'Alice', 'c1', false, 1000);
  room.joinPlayer('p2', 'Bob', 'c2', false, 1000);
  room.joinPlayer('p3', 'Carol', 'c3', false, 1000);
  room.setRomReady('p1', true, { sha256: ROM_SHA }, 1000);
  room.setRomReady('p2', true, { sha256: ROM_SHA }, 1000);
  room.setRomReady('p3', true, { sha256: ROM_SHA }, 1000);

  // Reject in lobby before any attempt
  assert.deepEqual(room.endAttempt('p1', 0, 1500), { ok: false, reason: 'No active attempt' });

  const s1 = room.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 2000);
  assert.equal(s1.ok, true);
  assert.equal(s1.attemptId, 1);

  // Create active seal and result votes during attempt 1
  room.handleSocketClose(2, room.seats[2]!.seatGeneration, 'c3', 3000);
  room.sweepDeadlines(3000 + DISCONNECT_GRACE_S * 1000);
  assert.equal(room.activeSeals.has(2), true);
  room.reportMatchResult(1, 0, 0);
  room.reportMatchResult(1, 1, 1); // conflict-locked

  // Reject wrong attemptId, non-host seated player, and allow host
  assert.deepEqual(room.endAttempt('p1', 99, 40_000), { ok: false, reason: 'Attempt mismatch' });
  assert.deepEqual(room.endAttempt('p2', 1, 40_000), { ok: false, reason: 'Only host can end attempt' });

  const ended = room.endAttempt('p1', 1, 40_000);
  assert.deepEqual(ended, { ok: true, reason: null });
  assert.equal(room.state, 'lobby');
  assert.equal(room.attemptId, 1);
  assert.equal(room.isAttemptEnded(1), true);
  assert.equal(room.matchHostSlot, null);
  assert.equal(room.attemptSlots, null);
  assert.equal(room.activeSeals.size, 0);
  assert.equal(
    room.seats.every((s) => s.sealedAtFrame === null),
    true,
  );

  // Ended attempt 1 must reject match-result submissions in lobby (never pending/settled)
  assert.deepEqual(room.reportMatchResult(1, 0, 0), {
    attemptId: 1,
    status: 'unconfirmed-conflict',
    winnerSlot: null,
  });
  assert.deepEqual(room.reportMatchResult(1, 1, 0), {
    attemptId: 1,
    status: 'unconfirmed-conflict',
    winnerSlot: null,
  });

  // Next startAttempt increments attemptId monotonically (1 -> 2) and clears conflict lock
  const s2 = room.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 41_000);
  assert.equal(s2.ok, true);
  assert.equal(s2.attemptId, 2);
  assert.equal(room.reportMatchResult(2, 0, 1).status, 'pending');

  // Preserve connected or within-grace roomOwnerId even when matchHostSlot ends attempt
  room.matchHostSlot = 1;
  assert.deepEqual(room.endAttempt('p2', 2, 41_500), { ok: true, reason: null });
  assert.equal(room.roomOwnerId, 'p1', 'connected roomOwnerId must not be overwritten');

  const s3 = room.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 42_000);
  assert.equal(s3.ok, true);
  room.handleSocketClose(0, room.seats[0]!.seatGeneration, 'c1', 42_000);
  room.matchHostSlot = 1;
  assert.deepEqual(room.endAttempt('p2', 3, 42_000 + LOBBY_OWNER_GRACE_S * 1000 - 1), { ok: true, reason: null });
  assert.equal(room.roomOwnerId, 'p1', 'within-grace roomOwnerId must be preserved');
  assert.equal(room.ownerDisconnectedAtMs, 42_000);

  // Rotated matchHostSlot (after owner disconnected past owner-grace) transfers roomOwnerId
  room.joinPlayer('p1', 'Alice', 'c1-re', false, 48_000);
  const s4 = room.startAttempt('p1', 'rollback', 2, ROM_SHA, null, 49_000);
  assert.equal(s4.ok, true);
  room.handleSocketClose(0, room.seats[0]!.seatGeneration, 'c1-re', 50_000);
  room.sweepDeadlines(50_000 + DISCONNECT_GRACE_S * 1000);
  assert.equal(room.matchHostSlot, 1);
  assert.deepEqual(room.endAttempt('p2', 4, 88_000), { ok: true, reason: null });
  assert.equal(room.state, 'lobby');
  assert.equal(room.attemptId, 4);
  assert.equal(room.roomOwnerId, 'p2');
  assert.equal(room.ownerDisconnectedAtMs, null);
});

test('RoomDOController end-attempt transitions to lobby, republishes to LobbyDO, rejects invalid callers, and allows restart', async () => {
  const published: Array<{ readonly state: string; readonly version: number; readonly attemptId: number }> = [];
  const lobby: LobbyPublisher = {
    upsertRoom(input) {
      published.push({ state: input.view.state, version: input.view.roomVersion, attemptId: input.view.attemptId });
      return { accepted: true, reason: 'accepted' };
    },
  };
  let nowMs = 1_750_000_000_000;
  const ctrl = new RoomDOController({
    tokenSigningSecret: 'end-attempt-test-secret-at-least-32-bytes!',
    lobby,
    nowMs: () => nowMs,
  });
  await ctrl.allocateRoom({
    roomId: 'ENDDO1',
    roomName: 'End Attempt Room',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    nowMs,
  });
  const join = (pid: string, name: string, role: 'player' | 'spectator'): ClientWsMessage => ({
    type: 'join',
    wireVersion: WIRE_VERSION,
    pid,
    name,
    role,
    sfuOnlyPreferred: false,
    capabilities: [],
  });
  await ctrl.handleWsMessage('c-host', join('p-host', 'Alice', 'player'), nowMs);
  await ctrl.handleWsMessage('c-guest', join('p-guest', 'Bob', 'player'), nowMs);
  await ctrl.handleWsMessage('c-host', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, nowMs);
  await ctrl.handleWsMessage('c-guest', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, nowMs);
  await ctrl.handleWsMessage('c-spec', join('p-spec', 'Watcher', 'spectator'), nowMs);

  // Cannot end attempt while still in lobby
  const inLobby = await ctrl.handleWsMessage('c-host', { type: 'end-attempt', attemptId: 0 }, nowMs);
  assert.equal(inLobby.ok, false);
  assert.equal(inLobby.reply.code, 'END_REJECTED');

  nowMs += 1000;
  const started = await ctrl.handleWsMessage(
    'c-host',
    { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
    nowMs,
  );
  assert.equal(started.ok, true);
  assert.equal(published.at(-1)?.state, 'playing');

  // Spectator & non-host & wrong attemptId are rejected
  const specEnd = await ctrl.handleWsMessage('c-spec', { type: 'end-attempt', attemptId: 1 }, nowMs);
  assert.equal(specEnd.ok, false);
  assert.equal(specEnd.reply.code, 'UNAUTHORIZED');

  const guestEnd = await ctrl.handleWsMessage('c-guest', { type: 'end-attempt', attemptId: 1 }, nowMs);
  assert.equal(guestEnd.ok, false);
  assert.equal(guestEnd.reply.code, 'END_REJECTED');

  const wrongId = await ctrl.handleWsMessage('c-host', { type: 'end-attempt', attemptId: 99 }, nowMs);
  assert.equal(wrongId.ok, false);
  assert.equal(wrongId.reply.code, 'END_REJECTED');

  // Host ends active attempt -> reply + broadcast room-view(state: 'lobby', attemptId: 1), lobby updated
  nowMs += 1000;
  const ended = await ctrl.handleWsMessage('c-host', { type: 'end-attempt', attemptId: 1 }, nowMs);
  assert.equal(ended.ok, true);
  assert.equal(ended.reply.type, 'room-view');
  const endedBroadcast = ended.broadcasts.find((b) => b.type === 'room-view');
  assert.ok(endedBroadcast && endedBroadcast.type === 'room-view');
  assert.equal(endedBroadcast.view.state, 'lobby');
  assert.equal(endedBroadcast.view.attemptId, 1);
  assert.equal(endedBroadcast.view.matchHostSlot, null);
  assert.equal(published.at(-1)?.state, 'lobby');
  assert.equal(published.at(-1)?.attemptId, 1);

  // Match-result for ended attempt 1 in lobby must be rejected with MATCH_RESULT_REJECTED and zero settled broadcasts
  const staleResult = await ctrl.handleWsMessage(
    'c-host',
    { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 500 },
    nowMs,
  );
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.reply.code, 'MATCH_RESULT_REJECTED');
  assert.equal(
    staleResult.broadcasts.some((b) => b.type === 'match-result-settled'),
    false,
  );

  // Subsequent start-attempt succeeds with attemptId = 2 and accepts valid match-result settlement
  nowMs += 1000;
  const restarted = await ctrl.handleWsMessage(
    'c-host',
    { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
    nowMs,
  );
  assert.equal(restarted.ok, true);
  assert.equal(restarted.reply.type, 'attempt-started');
  assert.equal(restarted.reply.attemptId, 2);

  const rHost = await ctrl.handleWsMessage(
    'c-host',
    { type: 'match-result', attemptId: 2, winnerSlot: 0, finalFrame: 600 },
    nowMs,
  );
  const rGuest = await ctrl.handleWsMessage(
    'c-guest',
    { type: 'match-result', attemptId: 2, winnerSlot: 0, finalFrame: 600 },
    nowMs,
  );
  assert.equal(rHost.ok, true);
  assert.equal(rGuest.ok, true);
  assert.ok(rGuest.broadcasts.some((b) => b.type === 'match-result-settled' && b.status === 'settled'));
});

test('RoomDOController SQLite cold-wake after end-attempt clears active_seals, restores lobby rejoin, and emits zero seal alarms', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = wrapNodeSqlite(db);
  let nowMs = 1_750_000_000_000;
  const secret = 'sqlite-end-attempt-secret-at-least-32-bytes!';
  const ctrl1 = new RoomDOController({ tokenSigningSecret: secret, sql, nowMs: () => nowMs });
  await ctrl1.allocateRoom({
    roomId: 'SQLEND1',
    roomName: 'SQLite End Attempt',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    nowMs,
  });

  const join = (pid: string, name: string, reconnectToken?: string): ClientWsMessage => {
    const msg: Extract<ClientWsMessage, { readonly type: 'join' }> = {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid,
      name,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    };
    if (reconnectToken !== undefined) msg.reconnectToken = reconnectToken;
    return msg;
  };
  await ctrl1.handleWsMessage('c1', join('p1', 'Alice'), nowMs);
  await ctrl1.handleWsMessage('c2', join('p2', 'Bob'), nowMs);
  const j3 = await ctrl1.handleWsMessage('c3', join('p3', 'Carol'), nowMs);
  await ctrl1.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, nowMs);
  await ctrl1.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, nowMs);
  await ctrl1.handleWsMessage('c3', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, nowMs);
  const p3Token = typeof j3.reply.reconnectToken === 'string' ? j3.reply.reconnectToken : '';
  assert.ok(p3Token.length > 0);

  nowMs += 1000;
  const started = await ctrl1.handleWsMessage(
    'c1',
    { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
    nowMs,
  );
  assert.equal(started.ok, true);

  // P3 disconnects and crosses 30s grace so an active_seals row for attempt 1 is persisted in SQLite
  nowMs += 1000;
  await ctrl1.handleSocketClose('c3', nowMs);
  nowMs += DISCONNECT_GRACE_S * 1000 + 1;
  const sealAlarm = await ctrl1.handleAlarm(nowMs);
  assert.equal(sealAlarm.sealRequests.length, 1);
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM active_seals').toArray()[0]?.n, 1);

  // Host ends attempt 1 -> SQLite active_seals must be cleared immediately
  nowMs += 500;
  const ended = await ctrl1.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs);
  assert.equal(ended.ok, true);
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM active_seals').toArray()[0]?.n, 0);

  // Simulate DO eviction & cold wake into a brand-new RoomDOController backed by the same SQLite DB
  nowMs += 100;
  const ctrl2 = new RoomDOController({ tokenSigningSecret: secret, sql, nowMs: () => nowMs });
  ctrl2.ensureInitialized();
  const domain2 = ctrl2.getDomain();
  assert.ok(domain2);
  assert.equal(domain2.state, 'lobby');
  assert.equal(domain2.attemptId, 1);
  assert.equal(domain2.isAttemptEnded(1), true);
  assert.equal(domain2.activeSeals.size, 0);
  assert.equal(domain2.validateReconnectClaims('p3', 1, 1), 2);
  ctrl2.restoreSocketAttachment({
    connectionId: 'c1',
    pid: 'p1',
    role: 'player',
    slot: 0,
    seatGeneration: 1,
    joined: true,
  });
  const hydratedResult = await ctrl2.handleWsMessage(
    'c1',
    { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 400 },
    nowMs,
  );
  assert.equal(hydratedResult.ok, false);
  assert.equal(hydratedResult.reply.code, 'MATCH_RESULT_REJECTED');

  nowMs += SEAL_REPORT_DEADLINE_S * 1000;
  const wakeAlarm = await ctrl2.handleAlarm(nowMs);
  assert.deepEqual(wakeAlarm.sealRequests, []);
  assert.deepEqual(wakeAlarm.finalizedSeals, []);

  // Rejoin for previously-departed player succeeds cleanly in lobby
  const rejoinP3 = await ctrl2.handleWsMessage('c3-re', join('p3', 'Carol'), nowMs);
  assert.equal(rejoinP3.ok, true);
  assert.equal(rejoinP3.reply.slot, 2);
});

test('RoomDO explicit leave immediately vacates lobby seats and transfers owner, while socket close & active-match leave preserve grace', async () => {
  let clockMs = 1_000;
  const sql = wrapNodeSqlite(new DatabaseSync(':memory:'));
  const secret = 'explicit-leave-secret-at-least-32-bytes!';
  const join = (pid: string, name: string, reconnectToken?: string): ClientWsMessage => {
    const msg: Extract<ClientWsMessage, { readonly type: 'join' }> = {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid,
      name,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    };
    if (reconnectToken !== undefined) msg.reconnectToken = reconnectToken;
    return msg;
  };
  const ctrl = new RoomDOController({ tokenSigningSecret: secret, sql, nowMs: () => clockMs });
  await ctrl.allocateRoom({
    roomId: 'LEAVE1',
    roomName: 'Leave Test',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: true,
    nowMs: clockMs,
  });

  await ctrl.handleWsMessage('c1', join('p1', 'Alice'), clockMs);
  const j2 = await ctrl.handleWsMessage('c2', join('p2', 'Bob'), clockMs);
  const p2Token = typeof j2.reply.reconnectToken === 'string' ? j2.reply.reconnectToken : '';
  assert.ok(p2Token.length > 0);
  await ctrl.handleWsMessage('c3', join('p3', 'Carol'), clockMs);

  // Involuntary socket close in lobby keeps seat reserved under 30s grace.
  const dropP2 = await ctrl.handleSocketClose('c2', clockMs + 50);
  assert.equal(dropP2.ignoredStale, false);
  assert.equal(ctrl.getDomain()?.seats[1]?.pid, 'p2');
  assert.equal(ctrl.getDomain()?.seats[1]?.connected, false);

  // Reconnect P2 with token, then explicit { type: 'leave' } from owner P1 immediately vacates slot 0 and transfers owner to P2.
  const rejoinP2 = await ctrl.handleWsMessage('c2b', join('p2', 'Bob', p2Token), clockMs + 100);
  assert.equal(rejoinP2.ok, true);
  const leaveP1 = await ctrl.handleWsMessage('c1', { type: 'leave' }, clockMs + 150);
  assert.equal(leaveP1.ok, true);
  const dom = ctrl.getDomain()!;
  assert.equal(dom.seats[0]?.pid, null);
  assert.equal(dom.roomOwnerId, 'p2');

  // New player P4 can immediately claim vacated slot 0 without waiting 30s.
  const joinP4 = await ctrl.handleWsMessage('c4', join('p4', 'Dave'), clockMs + 200);
  assert.equal(joinP4.ok, true);
  assert.equal(joinP4.reply.slot, 0);

  // Mid-match explicit { type: 'leave' } must preserve active-match grace/seal semantics (never vacate active seat).
  await ctrl.handleWsMessage('c2b', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, clockMs + 250);
  await ctrl.handleWsMessage('c3', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, clockMs + 250);
  await ctrl.handleWsMessage('c4', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, clockMs + 250);
  const started = await ctrl.handleWsMessage(
    'c2b',
    { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
    clockMs + 300,
  );
  assert.equal(started.ok, true);
  const midLeaveP3 = await ctrl.handleWsMessage('c3', { type: 'leave' }, clockMs + 400);
  assert.equal(midLeaveP3.ok, true);
  assert.equal(dom.seats[2]?.pid, 'p3');
  assert.equal(dom.seats[2]?.connected, false);
});

test('solo host explicit leave in lobby or playing closes room, evicts LobbyDO, and start-attempt updates Remix 2.0.1 title', async () => {
  const secret = 'solo-close-secret-at-least-32-bytes!!';
  const remix201 = '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403';
  const join = (pid: string, name: string): ClientWsMessage => ({
    type: 'join',
    wireVersion: WIRE_VERSION,
    pid,
    name,
    role: 'player',
    sfuOnlyPreferred: false,
    capabilities: [],
  });

  // 1. Solo host leaves from lobby -> room closes and disappears from LobbyViewStore
  const lobbyStore = new LobbyViewStore();
  const cLobby = new RoomDOController({
    tokenSigningSecret: secret,
    sql: wrapNodeSqlite(new DatabaseSync(':memory:')),
    lobby: lobbyStore,
    nowMs: () => 1_000,
  });
  await cLobby.allocateRoom({
    roomId: 'SOLOL1',
    roomName: 'Solo Lobby',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: true,
    nowMs: 1_000,
  });
  await cLobby.handleWsMessage('c1', join('p1', 'Alice'), 1_100);
  assert.equal(lobbyStore.toLobbyListResponse(1_100).length, 1);
  await cLobby.handleWsMessage('c1', { type: 'leave' }, 1_200);
  assert.equal(cLobby.getDomain()?.state, 'closed');
  assert.equal(lobbyStore.toLobbyListResponse(1_200).length, 0);

  // 2. Solo host starts with Remix 2.0.1 (updates gameId + gameTitle) then explicitly leaves while playing -> room closes and disappears
  const cPlay = new RoomDOController({
    tokenSigningSecret: secret,
    sql: wrapNodeSqlite(new DatabaseSync(':memory:')),
    lobby: lobbyStore,
    nowMs: () => 2_000,
  });
  await cPlay.allocateRoom({
    roomId: 'SOLOP1',
    roomName: 'Solo Play',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: true,
    nowMs: 2_000,
  });
  await cPlay.handleWsMessage('c1', join('p1', 'Alice'), 2_100);
  await cPlay.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: remix201 }, 2_150);
  await cPlay.handleWsMessage(
    'c1',
    { type: 'start-attempt', mode: 'rollback', delay: 0, romSha256: remix201, sessionSaveHash: null },
    2_200,
  );
  const listed = lobbyStore.toLobbyListResponse(2_200);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.game, 'Smash Remix 2.0.1');
  assert.equal(listed[0]?.game_id, 'smash-remix');
  await cPlay.handleWsMessage('c1', { type: 'leave' }, 2_300);
  assert.equal(cPlay.getDomain()?.state, 'closed');
  assert.equal(lobbyStore.toLobbyListResponse(2_300).length, 0);
});

test('guest joining in lobby between attempts receives attemptId=0 reconnectToken and can reclaim seat during attempt 2', async () => {
  const secret = 'between-attempts-secret-at-least-32-b';
  let now = 10_000;
  const ctrl = new RoomDOController({
    tokenSigningSecret: secret,
    sql: wrapNodeSqlite(new DatabaseSync(':memory:')),
    nowMs: () => now,
  });
  await ctrl.allocateRoom({
    roomId: 'LOBBT1',
    roomName: 'Between Attempts',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: true,
    nowMs: now,
  });
  const join = (pid: string, name: string, reconnectToken?: string): ClientWsMessage => ({
    type: 'join',
    wireVersion: WIRE_VERSION,
    pid,
    name,
    role: 'player',
    sfuOnlyPreferred: false,
    capabilities: [],
    ...(reconnectToken ? { reconnectToken } : {}),
  });
  await ctrl.handleWsMessage('c1', join('p1', 'Host'), now);
  await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, (now += 50));
  const a1 = await ctrl.handleWsMessage(
    'c1',
    { type: 'start-attempt', mode: 'rollback', delay: 0, romSha256: ROM_SHA, sessionSaveHash: null },
    (now += 100),
  );
  assert.equal(a1.ok, true);
  const e1 = await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, (now += 100));
  assert.equal(e1.ok, true);
  const j2 = await ctrl.handleWsMessage('c2', join('p2', 'Guest'), (now += 100));
  assert.equal(j2.ok, true);
  const tok = typeof j2.reply.reconnectToken === 'string' ? j2.reply.reconnectToken : '';
  const claims = await verifyReconnectToken(tok, secret, Math.floor(now / 1000));
  assert.equal(claims?.attemptId, 0);
  await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, (now += 50));
  await ctrl.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, (now += 50));
  const a2 = await ctrl.handleWsMessage(
    'c1',
    { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
    (now += 100),
  );
  assert.equal(a2.ok, true);
  assert.equal(ctrl.getDomain()?.attemptId, 2);
  await ctrl.handleSocketClose('c2', (now += 100));
  const rejoin = await ctrl.handleWsMessage('c2b', join('p2', 'Guest', tok), (now += 500));
  assert.equal(rejoin.ok, true);
  assert.equal(rejoin.reply.slot, 1);
});
