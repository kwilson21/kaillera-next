import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { ClientWsMessage } from '../../shared/protocol/room-schemas.ts';
import { hashRoomPassword } from '../../worker/src/auth/password.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { migrateDoStorage } from '../../worker/src/do/do-migrate.ts';
import { RoomDOController, type LobbyPublisher } from '../../worker/src/do/room-do.ts';
import { loadPersistedRoomState } from '../../worker/src/do/room-do-persistence.ts';
import { projectRoomAnswer } from '../../worker/src/http/site-routes.ts';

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

function makeHarness(nowStart = 1000) {
  const db = new DatabaseSync(':memory:');
  const sql = wrapNodeSqlite(db);
  migrateDoStorage(sql);
  let clock = nowStart;
  const published: Array<{ roomId: string; listed: boolean; hasPassword: boolean }> = [];
  const evictedSessions: string[] = [];
  const lobby: LobbyPublisher = {
    upsertRoom(input) {
      published.push({ roomId: input.view.roomId, listed: input.view.listed, hasPassword: input.view.hasPassword });
      return { accepted: true, reason: 'accepted' };
    },
  };
  const makeCtrl = () =>
    new RoomDOController({
      tokenSigningSecret: 'test-secret-key-for-passwords-moderation',
      sql,
      lobby,
      nowMs: () => clock,
      onSfuSessionsEvicted: (sessions) => {
        for (const s of sessions) evictedSessions.push(s.sessionId);
      },
    });
  return { db, sql, published, evictedSessions, makeCtrl, setNow: (ts: number) => void (clock = ts) };
}

function joinMsg(
  pid: string,
  name: string,
  role: 'player' | 'spectator',
  extra: Partial<Extract<ClientWsMessage, { readonly type: 'join' }>> = {},
): ClientWsMessage {
  return {
    type: 'join',
    wireVersion: WIRE_VERSION,
    pid,
    name,
    role,
    sfuOnlyPreferred: false,
    capabilities: ['rollback-v2'],
    ...extra,
  };
}

test('RoomDO live password set, enforce, persist, clear, and /room/:id hasPassword projection', async () => {
  const h = makeHarness();
  let ctrl = h.makeCtrl();
  await ctrl.allocateRoom({
    roomId: 'PW01',
    roomName: 'Password Room',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: true,
    nowMs: 1000,
  });

  const hostJoin = await ctrl.handleWsMessage('conn-host', joinMsg('host1', 'Host', 'player'), 1010);
  assert.equal(hostJoin.ok, true);

  // Non-owner cannot change password
  const guestJoin = await ctrl.handleWsMessage('conn-p2', joinMsg('p2', 'Guest', 'player'), 1020);
  assert.equal(guestJoin.ok, true);
  const nonOwnerSet = await ctrl.handleWsMessage('conn-p2', { type: 'update-room-settings', password: 'secret' }, 1030);
  assert.equal(nonOwnerSet.ok, false);
  assert.equal(nonOwnerSet.reply.code, 'UNAUTHORIZED');

  // Host sets password live -> unlisted + captureAllowed=false + PBKDF2 persisted
  const setPw = await ctrl.handleWsMessage(
    'conn-host',
    { type: 'update-room-settings', password: 'secret', listed: true, captureAllowed: true },
    1040,
  );
  assert.equal(setPw.ok, true);
  const view1 = await ctrl.getView();
  assert.ok(view1);
  assert.equal(view1.hasPassword, true);
  assert.equal(view1.listed, false);
  assert.equal(view1.captureAllowed, false);
  assert.equal(h.published.at(-1)?.hasPassword, true);
  assert.equal(h.published.at(-1)?.listed, false);

  const infoLocked = projectRoomAnswer(view1, 'Host', 'Password Room', 1045);
  assert.equal(infoLocked.hasPassword, true);

  // Wrong / missing password rejected for new player
  const noPw = await ctrl.handleWsMessage('conn-p3', joinMsg('p3', 'P3', 'player'), 1050);
  assert.equal(noPw.ok, false);
  assert.equal(noPw.reply.code, 'INVALID_PASSWORD');

  const wrongPw = await ctrl.handleWsMessage('conn-p3', joinMsg('p3', 'P3', 'player', { password: 'nope' }), 1060);
  assert.equal(wrongPw.ok, false);
  assert.equal(wrongPw.reply.code, 'INVALID_PASSWORD');

  // Rehydrate from SQL and verify password survives hibernate/reload
  ctrl = h.makeCtrl();
  const reloaded = loadPersistedRoomState(h.sql);
  assert.ok(reloaded?.passwordHash);
  assert.ok(reloaded?.passwordSalt);

  const goodPw = await ctrl.handleWsMessage('conn-p3', joinMsg('p3', 'P3', 'player', { password: 'secret' }), 1070);
  assert.equal(goodPw.ok, true);

  // Host clears password after DO attachment restore -> clears room_password_meta and unlocks listing
  ctrl.restoreSocketAttachment({
    connectionId: 'conn-host',
    pid: 'host1',
    role: 'player',
    slot: 0,
    seatGeneration: 1,
    joined: true,
  });
  const clearPw = await ctrl.handleWsMessage('conn-host', { type: 'update-room-settings', password: null }, 1080);
  assert.equal(clearPw.ok, true);
  const view2 = await ctrl.getView();
  assert.ok(view2);
  assert.equal(view2.hasPassword, false);
  assert.equal(projectRoomAnswer(view2, 'Host', 'Password Room', 1085).hasPassword, false);

  const afterClearHydrated = loadPersistedRoomState(h.sql);
  assert.equal(afterClearHydrated?.passwordHash, null);
  assert.equal(afterClearHydrated?.passwordSalt, null);

  const openJoin = await ctrl.handleWsMessage('conn-p4', joinMsg('p4', 'P4', 'player'), 1090);
  assert.equal(openJoin.ok, true);
});

test('RoomDO kick and ban enforcement for players, spectators, active matches, and persistence', async () => {
  const h = makeHarness();
  const initialPw = await hashRoomPassword('open-sesame');
  let ctrl = h.makeCtrl();
  await ctrl.allocateRoom({
    roomId: 'MOD01',
    roomName: 'Mod Room',
    mode: 'rollback',
    listed: false,
    hasPassword: true,
    captureAllowed: false,
    passwordHash: initialPw.hashHex,
    passwordSalt: initialPw.saltHex,
    nowMs: 2000,
  });

  await ctrl.handleWsMessage('c-host', joinMsg('host1', 'Host', 'player', { password: 'open-sesame' }), 2010);
  await ctrl.handleWsMessage('c-p2', joinMsg('p2', 'P2', 'player', { password: 'open-sesame' }), 2020);
  await ctrl.handleWsMessage('c-spec', joinMsg('sp1', 'Watcher', 'spectator', { password: 'open-sesame' }), 2030);

  const regSpec = await ctrl.registerSfuSession({
    sessionId: 'sfu-spec-session-1234',
    pid: 'sp1',
    slot: -1,
    seatGeneration: 0,
    attemptId: 0,
  });
  assert.equal(regSpec.ok, true);

  // Non-owner / self / unknown rejections
  const nonOwnerKick = await ctrl.handleWsMessage('c-p2', { type: 'kick', targetPid: 'host1' }, 2040);
  assert.equal(nonOwnerKick.ok, false);
  assert.equal(nonOwnerKick.reply.code, 'UNAUTHORIZED');

  const selfKick = await ctrl.handleWsMessage('c-host', { type: 'kick', targetPid: 'host1' }, 2045);
  assert.equal(selfKick.ok, false);
  assert.equal(selfKick.reply.code, 'INVALID_TARGET');

  const missingBan = await ctrl.handleWsMessage('c-host', { type: 'ban', targetPid: 'ghost' }, 2048);
  assert.equal(missingBan.ok, false);
  assert.equal(missingBan.reply.code, 'TARGET_NOT_FOUND');

  // Kick spectator -> removed, SFU session evicted, unicast + close frame 4003
  const kickSpec = await ctrl.handleWsMessage('c-host', { type: 'kick', targetPid: 'sp1' }, 2050);
  assert.equal(kickSpec.ok, true);
  assert.equal(kickSpec.unicasts?.[0]?.connectionId, 'c-spec');
  assert.deepEqual(kickSpec.closeConnections?.[0], {
    connectionId: 'c-spec',
    code: 4003,
    reason: 'You have been kicked from this room',
  });
  assert.ok(h.evictedSessions.includes('sfu-spec-session-1234'));
  assert.equal((await ctrl.getView())?.spectatorCount, 0);

  // Kick seated lobby player -> slot vacated, close 4003, player CAN rejoin
  const kickP2 = await ctrl.handleWsMessage('c-host', { type: 'kick', targetPid: 'p2' }, 2060);
  assert.equal(kickP2.ok, true);
  assert.equal(kickP2.closeConnections?.[0]?.code, 4003);
  assert.equal((await ctrl.getView())?.seats[1]?.pid, null);

  const rejoinAfterKick = await ctrl.handleWsMessage(
    'c-p2-b',
    joinMsg('p2', 'P2', 'player', { password: 'open-sesame' }),
    2070,
  );
  assert.equal(rejoinAfterKick.ok, true);

  // Ban seated player -> vacated, close 4004, banned PID rejected even after DO SQL rehydration
  const banP2 = await ctrl.handleWsMessage('c-host', { type: 'ban', targetPid: 'p2' }, 2080);
  assert.equal(banP2.ok, true);
  assert.deepEqual(banP2.closeConnections?.[0], {
    connectionId: 'c-p2-b',
    code: 4004,
    reason: 'You have been banned from this room',
  });

  ctrl = h.makeCtrl();
  const hydrated = loadPersistedRoomState(h.sql);
  assert.equal(hydrated?.room.bannedPids.has('p2'), true);

  const bannedRejoin = await ctrl.handleWsMessage(
    'c-p2-c',
    joinMsg('p2', 'P2', 'player', { password: 'open-sesame' }),
    2090,
  );
  assert.equal(bannedRejoin.ok, false);
  assert.equal(bannedRejoin.reply.code, 'BANNED');

  // Playing-state kick starts seal collection
  ctrl.restoreSocketAttachment({
    connectionId: 'c-host',
    pid: 'host1',
    role: 'player',
    slot: 0,
    seatGeneration: 1,
    joined: true,
  });
  const sha = 'a'.repeat(64);
  const p3Join = await ctrl.handleWsMessage('c-p3', joinMsg('p3', 'P3', 'player', { password: 'open-sesame' }), 2100);
  assert.equal(p3Join.ok, true);
  const p3ReconnectToken = typeof p3Join.reply.reconnectToken === 'string' ? p3Join.reply.reconnectToken : null;
  assert.ok(p3ReconnectToken);
  await ctrl.handleWsMessage(
    'c-host',
    { type: 'rom-ready', ready: true, sha256: sha, name: 'Test.z64', size: 1024 },
    2110,
  );
  await ctrl.handleWsMessage(
    'c-p3',
    { type: 'rom-ready', ready: true, sha256: sha, name: 'Test.z64', size: 1024 },
    2120,
  );
  const startRes = await ctrl.handleWsMessage(
    'c-host',
    { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: sha, sessionSaveHash: null },
    2130,
  );
  assert.equal(startRes.ok, true);

  const kickDuringPlay = await ctrl.handleWsMessage('c-host', { type: 'kick', targetPid: 'p3' }, 2140);
  assert.equal(kickDuringPlay.ok, true);
  assert.equal(kickDuringPlay.closeConnections?.[0]?.code, 4003);
  assert.ok(kickDuringPlay.broadcasts.some((b) => b.type === 'seal-request' && b.departedSlot === 1));

  const staleReclaim = await ctrl.handleWsMessage(
    'c-p3-retry',
    joinMsg('p3', 'P3', 'player', { password: 'open-sesame', reconnectToken: p3ReconnectToken }),
    2150,
  );
  assert.equal(staleReclaim.ok, false);
  assert.equal(staleReclaim.reply.code, 'STALE_RECONNECT_TOKEN');

  // Returning to lobby via end-attempt immediately vacates kicked/banned mid-match seat
  const endRes = await ctrl.handleWsMessage(
    'c-host',
    { type: 'end-attempt', attemptId: (await ctrl.getView())!.attemptId },
    2160,
  );
  assert.equal(endRes.ok, true);
  const viewAfterEnd = await ctrl.getView();
  assert.equal(viewAfterEnd?.state, 'lobby');
  assert.equal(viewAfterEnd?.seats[1]?.pid, null);
});

test('Greptile regressions: concurrent password ordering and multi-socket spectator ban revocation', async () => {
  const h = makeHarness();
  const ctrl = h.makeCtrl();
  await ctrl.allocateRoom({
    roomId: 'RACE01',
    roomName: 'Race Room',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: true,
    nowMs: 3000,
  });
  await ctrl.handleWsMessage('c-host', joinMsg('host1', 'Host', 'player'), 3010);

  // Race 1: slow password set followed by immediate password clear -> clear must win
  const pendingSet = ctrl.handleWsMessage('c-host', { type: 'update-room-settings', password: 'first' }, 3020);
  const immediateClear = await ctrl.handleWsMessage('c-host', { type: 'update-room-settings', password: null }, 3021);
  const setOutcome = await pendingSet;
  assert.equal(immediateClear.ok, true);
  assert.equal(setOutcome.ok, false);
  assert.equal(setOutcome.reply.code, 'SUPERSEDED');
  assert.equal((await ctrl.getView())?.hasPassword, false);

  // Race 2: two concurrent password sets -> second password wins cleanly
  const firstSet = ctrl.handleWsMessage('c-host', { type: 'update-room-settings', password: 'old-pw' }, 3030);
  const secondSet = ctrl.handleWsMessage('c-host', { type: 'update-room-settings', password: 'new-pw' }, 3031);
  const [r1, r2] = await Promise.all([firstSet, secondSet]);
  assert.equal(r1.ok, false);
  assert.equal(r1.reply.code, 'SUPERSEDED');
  assert.equal(r2.ok, true);
  const oldPwJoin = await ctrl.handleWsMessage('c-g1', joinMsg('g1', 'G1', 'player', { password: 'old-pw' }), 3040);
  assert.equal(oldPwJoin.reply.code, 'INVALID_PASSWORD');
  const newPwJoin = await ctrl.handleWsMessage('c-g1b', joinMsg('g1', 'G1', 'player', { password: 'new-pw' }), 3045);
  assert.equal(newPwJoin.ok, true);

  // Multi-socket spectator ban revokes ALL sockets & blocks hibernate attachment restoration
  const sp1Join = await ctrl.handleWsMessage(
    'c-sp-1',
    joinMsg('sp9', 'Spy', 'spectator', { password: 'new-pw' }),
    3050,
  );
  assert.equal(sp1Join.ok, true);
  const spToken = typeof sp1Join.reply.spectatorToken === 'string' ? sp1Join.reply.spectatorToken : undefined;
  assert.ok(spToken);
  const sp2Join = await ctrl.handleWsMessage(
    'c-sp-2',
    joinMsg('sp9', 'Spy', 'spectator', { password: 'new-pw', spectatorToken: spToken }),
    3051,
  );
  assert.equal(sp2Join.ok, true);
  const banRes = await ctrl.handleWsMessage('c-host', { type: 'ban', targetPid: 'sp9' }, 3060);
  assert.equal(banRes.ok, true);
  const closedIds = (banRes.closeConnections ?? []).map((c) => c.connectionId).sort();
  assert.deepEqual(closedIds, ['c-sp-1', 'c-sp-2']);

  ctrl.restoreSocketAttachment({
    connectionId: 'c-sp-stale',
    pid: 'sp9',
    role: 'spectator',
    slot: null,
    seatGeneration: 0,
    joined: true,
  });
  assert.equal(ctrl.getDomain()?.spectators.has('sp9'), false);
  assert.equal(ctrl.getAttachment('c-sp-stale'), null);
});

test('Greptile regression: mid-match kick marker cleared on sweepDeadlines lobby return does not evict rejoined player', async () => {
  const h = makeHarness(4000);
  const ctrl = h.makeCtrl();
  const sha = 'b'.repeat(64);
  await ctrl.allocateRoom({
    roomId: 'STRK01',
    roomName: 'Streaming Kick',
    mode: 'streaming',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    nowMs: 4000,
  });
  await ctrl.handleWsMessage('c-h', joinMsg('h1', 'Host', 'player'), 4010);
  await ctrl.handleWsMessage('c-p2', joinMsg('p2', 'P2', 'player'), 4020);
  await ctrl.handleWsMessage(
    'c-h',
    { type: 'rom-ready', ready: true, sha256: sha, name: 'Test.z64', size: 1024 },
    4030,
  );
  await ctrl.handleWsMessage(
    'c-h',
    { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: sha, sessionSaveHash: null },
    4040,
  );

  // Kick p2 during play -> seals/marks p2
  const kickRes = await ctrl.handleWsMessage('c-h', { type: 'kick', targetPid: 'p2' }, 4050);
  assert.equal(kickRes.ok, true);

  // Host disconnects in streaming -> sweepDeadlines returns room to lobby and must clear moderatedInPlayPids
  await ctrl.handleSocketClose('c-h', 4060, false);
  h.setNow(4060 + 65_000);
  await ctrl.handleAlarm(4060 + 65_000);
  const lobbyView = await ctrl.getView();
  assert.equal(lobbyView?.state, 'lobby');
  assert.equal(ctrl.getDomain()?.moderatedInPlayPids.size, 0);

  // New host (or p2 rejoining) starts another match and ends it -> rejoined p2 stays seated
  const p2Join2 = await ctrl.handleWsMessage('c-p2-2', joinMsg('p2', 'P2', 'player'), 70_000);
  assert.equal(p2Join2.ok, true);
  const hJoin2 = await ctrl.handleWsMessage('c-h2', joinMsg('h2', 'Host2', 'player'), 70_010);
  assert.equal(hJoin2.ok, true);
  await ctrl.handleWsMessage(
    'c-p2-2',
    { type: 'rom-ready', ready: true, sha256: sha, name: 'Test.z64', size: 1024 },
    70_020,
  );
  const s2 = await ctrl.handleWsMessage(
    'c-p2-2',
    { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: sha, sessionSaveHash: null },
    70_030,
  );
  assert.equal(s2.ok, true);
  const end2 = await ctrl.handleWsMessage(
    'c-p2-2',
    { type: 'end-attempt', attemptId: (await ctrl.getView())!.attemptId },
    70_040,
  );
  assert.equal(end2.ok, true);
  const finalView = await ctrl.getView();
  assert.equal(
    finalView?.seats.some((s) => s.pid === 'p2'),
    true,
  );
});
