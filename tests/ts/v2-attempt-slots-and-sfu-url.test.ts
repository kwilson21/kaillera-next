import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { DISCONNECT_GRACE_S, WIRE_VERSION } from '../../shared/constants.ts';
import { LobbyClient, WorkerCreateRoomResponseSchema, resolvePlayUrl } from '../../web/lobby/index.ts';
import { planEngineBoot, seatMaskOf } from '../../web/play/attempt-plan.ts';
import { parsePlayLaunchParams } from '../../web/play/launch-params.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';
import { RoomDomain } from '../../worker/src/domain/room-state.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const SIGN_SECRET = 'attempt-slots-signing-secret-32-bytes-min!';

function wrapSqlite(db: DatabaseSync): PortableSqlStorage {
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const stmt = db.prepare(query);
      const upper = query.trim().toUpperCase();
      if (!upper.startsWith('SELECT') && !upper.startsWith('PRAGMA')) {
        stmt.run(...bindings);
        return { toArray: () => [] };
      }
      const rows = stmt.all(...bindings).map((raw: Record<string, SQLOutputValue>) => {
        const out: SqlRow = {};
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
        }
        return out;
      });
      return { toArray: () => rows };
    },
  };
}

const ROOM_DEFAULTS = { mode: 'rollback', listed: false, hasPassword: false, captureAllowed: false } as const;
const JOIN_DEFAULTS = { type: 'join', wireVersion: WIRE_VERSION, role: 'player', sfuOnlyPreferred: false } as const;

describe('attemptSlots freeze on RoomDomain + seatMaskOf (#566)', () => {
  it('excludes a disconnected seat in 30s grace from attemptSlots and boots without stall', () => {
    let now = 10_000;
    const room = new RoomDomain({ ...ROOM_DEFAULTS, roomId: 'GRACE1', nowMs: now });
    assert.equal(room.joinPlayer('p1', 'Alice', 'c1', false, now).ok, true);
    assert.equal(room.joinPlayer('p2', 'Bob', 'c2', false, now).ok, true);
    assert.equal(room.setRomReady('p1', true, { sha256: SHA }, now).ok, true);
    assert.equal(room.handleSocketClose(1, 1, 'c2', now + 500).ignoredStale, false);

    now += 1000;
    assert.equal(room.startAttempt('p1', 'rollback', 0, SHA, null, now).ok, true);
    const view = room.toView();
    assert.deepEqual(view.attemptSlots, [0]);
    assert.equal(view.sfuProvider, 'cloudflare-realtime');
    assert.equal(seatMaskOf(view), 0b0001);
    assert.deepEqual(planEngineBoot({ view, soloRequested: false, localSlot: 0, frozenMask: undefined }), {
      kind: 'boot',
      attemptId: 1,
      localSlot: 0,
      activeSlotMask: 0b0001,
      delayFrames: 0,
      mode: 'rollback',
    });
    assert.deepEqual(planEngineBoot({ view, soloRequested: false, localSlot: 1, frozenMask: undefined }), {
      kind: 'spectate',
      attemptId: 1,
    });

    now += (DISCONNECT_GRACE_S + 300) * 1000;
    room.handleSocketClose(0, 1, 'c1', now);
    room.sweepDeadlines(now + 120_000);
    assert.equal(room.state, 'closed');
    assert.equal(room.toView().attemptSlots, undefined);
  });

  it('ignores non-participant votes and settles immediately on frozen attemptSlots when disconnected P2 reconnects mid-attempt', () => {
    const now = 15_000;
    const room = new RoomDomain({ ...ROOM_DEFAULTS, roomId: 'RESL01', nowMs: now });
    room.joinPlayer('p1', 'Alice', 'c1', false, now);
    room.joinPlayer('p2', 'Bob', 'c2', false, now);
    room.setRomReady('p1', true, { sha256: SHA }, now);
    room.handleSocketClose(1, 1, 'c2', now + 100);
    assert.equal(room.startAttempt('p1', 'rollback', 0, SHA, null, now + 200).ok, true);
    assert.deepEqual(room.toView().attemptSlots, [0]);

    // P2 reconnects mid-attempt (held seat in 30s grace, excluded from attemptSlots).
    assert.equal(room.joinPlayer('p2', 'Bob', 'c2b', false, now + 300).ok, true);
    assert.deepEqual(room.reportMatchResult(1, 1, 1), { attemptId: 1, status: 'pending', winnerSlot: null });
    assert.deepEqual(room.reportMatchResult(1, 0, 0), { attemptId: 1, status: 'settled', winnerSlot: 0 });
  });

  it('preserves legacy seatMaskOf for v2 -> v3 migrated playing rooms with attempt_slots_json = NULL', async () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapSqlite(db);
    const { migrateDoStorage } = await import('../../worker/src/do/do-migrate.ts');
    migrateDoStorage(sql, { targetVersion: 2 });
    sql.exec(
      `INSERT INTO room_meta (id, room_id, room_version, mode, attempt_id, delay, state, updated_at_ms)
       VALUES (1, 'LEGACY1', 3, 'rollback', 1, 2, 'playing', 5000)`,
    );
    sql.exec(`INSERT INTO room_seats (slot, pid, name, seat_generation, connected) VALUES (0, 'p1', 'A', 1, 1)`);
    sql.exec(`INSERT INTO room_seats (slot, pid, name, seat_generation, connected) VALUES (1, 'p2', 'B', 1, 1)`);

    const wake = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql, nowMs: () => 6000 });
    const view = await wake.getView(6000);
    assert.ok(view);
    assert.equal(view.state, 'playing');
    assert.equal(view.attemptSlots, undefined);
    assert.equal(seatMaskOf(view), 0b0011);
    db.close();
  });

  it('skips any subsequently sealed slot in attemptSlots and rehydrates attemptSlots + sfuProvider from DO v3 SQLite', async () => {
    const db = new DatabaseSync(':memory:');
    let now = 30_000;
    const first = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: wrapSqlite(db), nowMs: () => now });
    await first.allocateRoom({
      ...ROOM_DEFAULTS,
      roomId: 'DOV3RM',
      roomName: 'DO v3',
      sfuProvider: 'livekit',
      nowMs: now,
    });
    await first.handleWsMessage('c1', { ...JOIN_DEFAULTS, pid: 'p1', name: 'Alice', capabilities: [] }, now);
    await first.handleWsMessage('c2', { ...JOIN_DEFAULTS, pid: 'p2', name: 'Bob', capabilities: [] }, now);
    await first.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA }, now);
    await first.handleSocketClose('c2', now + 100);
    now += 500;
    assert.equal(
      (
        await first.handleWsMessage(
          'c1',
          { type: 'start-attempt', mode: 'rollback', delay: 0, romSha256: SHA, sessionSaveHash: null },
          now,
        )
      ).ok,
      true,
    );

    const coldWake = new RoomDOController({
      tokenSigningSecret: SIGN_SECRET,
      sql: wrapSqlite(db),
      nowMs: () => now + 1000,
    });
    const rehydrated = await coldWake.getView(now + 1000);
    assert.ok(rehydrated);
    assert.deepEqual(rehydrated.attemptSlots, [0]);
    assert.equal(rehydrated.sfuProvider, 'livekit');

    // Also prove sealed slot inside attemptSlots is skipped by seatMaskOf.
    const sealed = { ...rehydrated.seats[0]!, sealedAtFrame: 50 };
    assert.equal(seatMaskOf({ ...rehydrated, seats: [sealed, ...rehydrated.seats.slice(1)] }), 0);
    db.close();
  });
});

describe('resolvePlayUrl SFU provider propagation (#574)', () => {
  it('appends ?sfu=livekit only for livekit, preserves default URL byte-for-byte, and round-trips via parsePlayLaunchParams', () => {
    const def = resolvePlayUrl('ROOM01', 'v2', { name: 'Alice', pid: 'p-1' });
    assert.equal(def, '/play/play-v2.html?room=ROOM01&name=Alice&pid=p-1');
    assert.equal(
      resolvePlayUrl('ROOM01', 'v2', { name: 'Alice', pid: 'p-1', sfuProvider: 'cloudflare-realtime' }),
      def,
    );
    const lk = resolvePlayUrl('ROOM01', 'v2', { name: 'Alice', pid: 'p-1', sfuProvider: 'livekit' });
    assert.equal(lk, '/play/play-v2.html?room=ROOM01&name=Alice&pid=p-1&sfu=livekit');
    assert.equal(parsePlayLaunchParams(new URL(lk, 'https://k.test').search).sfuProvider, 'livekit');
    assert.equal(parsePlayLaunchParams(new URL(def, 'https://k.test').search).sfuProvider, 'cloudflare-realtime');
  });

  it('propagates sfuProvider from POST /api/v2/rooms view into LobbyClient.createRoom resolvedPlayUrl', async () => {
    const harness = createLocalWorkerHarness(SIGN_SECRET);
    const sfuBroker = new SfuCredentialBroker({
      primaryProvider: 'livekit',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    });
    const app = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: 'sfu-url-ip-salt-at-least-32-bytes!!!!!!!!!',
      adminKey: 'sfu-url-admin-key-2026',
      isProd: false,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker,
      krecBucket: harness.krecBucket,
    });
    const created = await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roomId: 'LKIT01',
        roomName: 'LiveKit Room',
        mode: 'streaming',
        captureAllowed: false,
        sfuProvider: 'livekit',
      }),
    });
    assert.equal(created.status, 201);
    const body = WorkerCreateRoomResponseSchema.parse(await created.json());
    assert.equal(body.view.sfuProvider, 'livekit');

    const livekitLobby = new LobbyClient({
      baseUrl: 'https://worker.test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ roomId: 'LKIT02', roomVersion: 1, view: { ...body.view, roomId: 'LKIT02' } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const lkCreated = await livekitLobby.createRoom(
      {
        roomName: 'LiveKit Lobby Room',
        hostName: 'Alice',
        mode: 'streaming',
        engineVersion: 'v2',
        listed: true,
        captureAllowed: false,
      },
      'p-alice',
    );
    assert.equal(lkCreated.resolvedPlayUrl, '/play/play-v2.html?room=LKIT02&name=Alice&pid=p-alice&sfu=livekit');

    const defaultCreated = await new LobbyClient({
      baseUrl: 'https://worker.test',
      fetchImpl: async (input, init) => app.request(String(input), init),
    }).createRoom(
      {
        roomName: 'Default Room',
        hostName: 'Alice',
        mode: 'rollback',
        engineVersion: 'v2',
        listed: true,
        captureAllowed: false,
      },
      'p-alice',
    );
    assert.equal(
      defaultCreated.resolvedPlayUrl,
      `/play/play-v2.html?room=${defaultCreated.roomId}&name=Alice&pid=p-alice`,
    );
  });
});
