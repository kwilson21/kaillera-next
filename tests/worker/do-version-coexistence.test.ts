import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { LobbyListResponseSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import { migrateDoStorage } from '../../worker/src/do/do-migrate.ts';
import {
  DO_SCHEMA_VERSION,
  type PortableSqlStorage,
  type SqlRow,
  type SqlValue,
} from '../../worker/src/do/do-schema.ts';
import { LobbyDOController } from '../../worker/src/do/lobby-do.ts';
import { LOBBY_HEARTBEAT_INTERVAL_MS, RoomDOController, type LobbyPublisher } from '../../worker/src/do/room-do.ts';

function toSqlRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) {
      out[k] = v;
    }
  }
  return out;
}

function wrapNodeSqlite(db: DatabaseSync): PortableSqlStorage {
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const stmt = db.prepare(query);
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
        const rows: SqlRow[] = [];
        for (const r of stmt.all(...bindings)) {
          rows.push(toSqlRow(r));
        }
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

function makeRoomView(overrides: Partial<RoomView> = {}): RoomView {
  return {
    roomId: 'COEX01',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p1',
    matchHostSlot: 0,
    attemptId: 0,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    seats: [
      {
        slot: 0,
        pid: 'p1',
        name: 'Alice',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: true,
        sealedAtFrame: null,
      },
      {
        slot: 1,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
      {
        slot: 2,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
      {
        slot: 3,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
    ],
    spectatorCount: 0,
    state: 'lobby',
    ...overrides,
  };
}

const SECRET = 'do-version-coexistence-secret-0123456789abcdef';
const ROM_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

describe('C-CUTOVER-DRAIN-REVERT-COEXIST: DO SQLite V/V+1 coexistence & LobbyDO republish', () => {
  it('supports v4->v5 additive upgrade, v4 worker reading v5 storage safely, and v3 fail-closed beyond V+1', async () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);
    let now = 10_000;

    // 1. Seed a live v4 DO with room_meta, room_seats, room_runtime_meta, and sfu_sessions.
    const v4Mig = migrateDoStorage(sql, { targetVersion: 4, nowMs: () => now });
    assert.equal(v4Mig.currentVersion, 4);
    assert.deepEqual(v4Mig.appliedVersions, [1, 2, 3, 4]);

    sql.exec(
      `INSERT INTO room_meta (
        id, room_id, room_version, mode, listed, has_password, capture_allowed,
        room_owner_id, match_host_slot, attempt_id, delay, game_id, rom_sha256,
        rom_name, rom_size, rom_sharing,
        session_save_hash, state, updated_at_ms, engine_version, attempt_slots_json, sfu_provider
      ) VALUES (1, 'V4LIVE', 6, 'rollback', 1, 0, 1, 'p1', 0, 1, 2, 'ssb64', ?, 'Smash.z64', 12582912, 0, NULL, 'playing', ?, 'v2', '[0,1]', 'cloudflare-realtime')`,
      ROM_SHA,
      now,
    );
    sql.exec(
      `INSERT INTO room_runtime_meta (id, room_name, game_title, owner_disconnected_at_ms)
       VALUES (1, 'Legacy V4 Room', 'Super Smash Bros.', NULL)`,
    );
    sql.exec(
      `INSERT INTO room_seats (slot, pid, name, seat_generation, connected, disconnected_at_ms, sfu_only_preferred, rom_ready, sealed_at_frame)
       VALUES (0, 'p1', 'Alice', 1, 1, NULL, 0, 1, NULL),
              (1, 'p2', 'Bob', 1, 1, NULL, 1, 1, NULL)`,
    );

    // 2. Rolling deploy upgrades DO additively from v4 -> v5 without losing rows.
    now += 100;
    const v5Mig = migrateDoStorage(sql, { nowMs: () => now });
    assert.equal(v5Mig.previousVersion, 4);
    assert.equal(v5Mig.currentVersion, DO_SCHEMA_VERSION);
    assert.deepEqual(v5Mig.appliedVersions, [5]);

    // 3. v4 worker opening v5 storage (V reading V+1) succeeds cleanly without downgrade.
    const v4ReadV5 = migrateDoStorage(sql, { targetVersion: 4, nowMs: () => now });
    assert.equal(v4ReadV5.previousVersion, 5);
    assert.equal(v4ReadV5.currentVersion, 5);
    assert.deepEqual(v4ReadV5.appliedVersions, []);

    const v4Rows = sql
      .exec(`SELECT room_id, room_version, attempt_slots_json, sfu_provider FROM room_meta WHERE id = 1`)
      .toArray();
    assert.equal(v4Rows.length, 1);
    assert.equal(v4Rows[0]?.room_id, 'V4LIVE');
    assert.equal(v4Rows[0]?.room_version, 6);
    assert.equal(v4Rows[0]?.attempt_slots_json, '[0,1]');
    assert.equal(v4Rows[0]?.sfu_provider, 'cloudflare-realtime');

    // 4. v3 worker opening v5 storage (> V+1) fails closed!
    assert.throws(
      () => migrateDoStorage(sql, { targetVersion: 3, nowMs: () => now }),
      /exceeds rolling-deploy V\+1 window/,
    );

    // 5. Current v5 RoomDOController hydrates cleanly from the v4->v5 upgraded DB.
    const lobby = new LobbyDOController({ sql, nowMs: () => now });
    const room = new RoomDOController({
      tokenSigningSecret: SECRET,
      sql,
      lobby,
      nowMs: () => now,
    });
    const hydratedView = await room.getView(now);
    assert.ok(hydratedView);
    assert.equal(hydratedView.roomId, 'V4LIVE');
    assert.equal(hydratedView.roomVersion, 6);
    assert.equal(hydratedView.state, 'playing');
    assert.equal(hydratedView.seats[0]?.pid, 'p1');
    assert.equal(hydratedView.seats[1]?.sfuOnlyPreferred, true);

    // 6. Future additive V+1 schema (v6) opened by current v5 RoomDOController coexists safely; v7 fails closed.
    sql.exec('ALTER TABLE room_meta ADD COLUMN future_flag INTEGER NOT NULL DEFAULT 0');
    sql.exec('UPDATE schema_meta SET schema_version = 6, updated_at_ms = ? WHERE id = 1', now);
    const v5ControllerOnV6 = new RoomDOController({
      tokenSigningSecret: SECRET,
      sql,
      lobby,
      nowMs: () => now,
    });
    const v6View = await v5ControllerOnV6.getView(now);
    assert.equal(v6View?.roomId, 'V4LIVE');
    assert.equal(v6View?.roomVersion, 6);

    sql.exec('UPDATE schema_meta SET schema_version = 7, updated_at_ms = ? WHERE id = 1', now);
    const v5ControllerOnV7 = new RoomDOController({
      tokenSigningSecret: SECRET,
      sql,
      lobby,
      nowMs: () => now,
    });
    await assert.rejects(() => v5ControllerOnV7.getView(now), /exceeds rolling-deploy V\+1 window/);

    db.close();
  });

  it('coexists mixed engineVersion v1 and v2 rooms in LobbyDOController with monotonic roomVersion', async () => {
    let now = 20_000;
    const lobby = new LobbyDOController({ nowMs: () => now });
    const room = new RoomDOController({
      tokenSigningSecret: SECRET,
      lobby,
      nowMs: () => now,
    });

    // Publish an active v1 room into LobbyDOController.
    const v1Upsert = lobby.upsertRoom({
      view: makeRoomView({
        roomId: 'V1ROOM',
        roomVersion: 2,
        engineVersion: 'v1',
        seats: [
          {
            slot: 0,
            pid: 'v1-host',
            name: 'V1Host',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            romReady: true,
            sealedAtFrame: null,
          },
          ...makeRoomView().seats.slice(1),
        ],
      }),
      roomName: 'Legacy V1 Arena',
      gameTitle: 'Super Smash Bros.',
      nowMs: now,
    });
    assert.equal(v1Upsert.accepted, true);

    // Create and join a v2 room via RoomDOController pushing to the same LobbyDOController.
    await room.allocateRoom({
      roomId: 'V2ROOM',
      roomName: 'Modern V2 Arena',
      gameId: 'ssb64',
      gameTitle: 'Super Smash Bros.',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: now,
    });
    now += 50;
    const joinRes = await room.handleWsMessage(
      'conn-v2',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'v2-host',
        name: 'V2Host',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
      },
      now,
    );
    assert.equal(joinRes.ok, true);

    const list = LobbyListResponseSchema.parse(lobby.getList(now));
    assert.equal(list.length, 2);
    const codes = list.map((item) => item.room_code);
    assert.deepEqual(codes, ['V1ROOM', 'V2ROOM']);
    assert.equal(lobby.getEntry('V1ROOM')?.view.engineVersion, 'v1');
    assert.equal(lobby.getEntry('V2ROOM')?.view.engineVersion, 'v2');

    // Stale v1 update with non-monotonic roomVersion is rejected without forceRepublish.
    const staleV1 = lobby.upsertRoom({
      view: makeRoomView({
        roomId: 'V1ROOM',
        roomVersion: 2,
        engineVersion: 'v1',
        spectatorCount: 9,
      }),
      roomName: 'Legacy V1 Arena',
      gameTitle: 'Super Smash Bros.',
      nowMs: now + 10,
    });
    assert.equal(staleV1.accepted, false);
    assert.equal(staleV1.reason, 'stale-version');

    const adminRooms = lobby.listAdminRooms(now);
    assert.equal(adminRooms.length, 2);
  });

  it('republishes active RoomDO state after LobbyDO restart and continues roomVersion++ monotonicity', async () => {
    let now = 50_000;
    let activeLobby = new LobbyDOController({ nowMs: () => now });
    const proxyPublisher: LobbyPublisher = {
      upsertRoom: (input) => activeLobby.upsertRoom(input),
    };

    const room = new RoomDOController({
      tokenSigningSecret: SECRET,
      lobby: proxyPublisher,
      nowMs: () => now,
    });

    await room.allocateRoom({
      roomId: 'REPUB1',
      roomName: 'Republish Arena',
      gameId: 'ssb64',
      gameTitle: 'Super Smash Bros.',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: now,
    });
    now += 100;
    await room.handleWsMessage(
      'c-1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p-1',
        name: 'HostOne',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
      },
      now,
    );
    const vBeforeRestart = (await room.getView(now))?.roomVersion ?? 0;
    assert.ok(vBeforeRestart >= 2);
    assert.equal(activeLobby.getList(now).length, 1);

    // Simulate LobbyDO eviction / restart: fresh empty LobbyDOController instance.
    now += 1_000;
    activeLobby = new LobbyDOController({ nowMs: () => now });
    assert.equal(activeLobby.getList(now).length, 0);

    // Explicit republish restores the room into the restarted LobbyDO.
    const repubRes = await room.republishToLobby(now);
    assert.equal(repubRes?.accepted, true);
    assert.equal(activeLobby.getList(now).length, 1);
    assert.equal(activeLobby.getEntry('REPUB1')?.view.roomVersion, vBeforeRestart);

    // Simulate a second LobbyDO restart recovered via RoomDO heartbeat alarm.
    activeLobby = new LobbyDOController({ nowMs: () => now });
    assert.equal(activeLobby.getList(now).length, 0);
    now += LOBBY_HEARTBEAT_INTERVAL_MS + 100;
    const alarmOutcome = await room.handleAlarm(now);
    assert.equal(alarmOutcome.heartbeatPublished, true);
    assert.equal(activeLobby.getList(now).length, 1);

    // Subsequent room mutation increments roomVersion++ monotonically and propagates.
    now += 50;
    const renameRes = await room.handleWsMessage('c-1', { type: 'set-name', name: 'HostRenamed' }, now);
    assert.equal(renameRes.ok, true);
    const vAfterRename = (await room.getView(now))?.roomVersion ?? 0;
    assert.equal(vAfterRename, vBeforeRestart + 1);
    assert.equal(activeLobby.getList(now)[0]?.host_name, 'HostRenamed');
    assert.equal(activeLobby.getEntry('REPUB1')?.view.roomVersion, vAfterRename);
  });
});
