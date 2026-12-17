import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'fflate';
import { DISCONNECT_GRACE_S, WIRE_VERSION } from '../../shared/constants.ts';
import { RoomMatchesResponseSchema } from '../../shared/protocol/match-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import { encodeSharedRmgkKrecBundle } from '../../web/play/krec-upload-helpers.ts';
import { parseRmgkKrec } from '../../web/play/krec-classic.ts';
import { KrecRecorder } from '../../web/play/krec-v2.ts';
import {
  createCloudflareCronDeps,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from '../../worker/src/cron/cf-adapters.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import type { DurableObjectNamespaceLike } from '../../worker/src/do/room-do-storage.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';
import { createCfRoomMatchAdapter } from '../../worker/src/http/api-schemas.ts';
import {
  KREC_MATCH_DECOMPRESSED_MAX_BYTES,
  KREC_MATCH_UPLOAD_MAX_BYTES,
} from '../../worker/src/http/room-matches-routes.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SIGN_SECRET = 'room-matches-signing-secret-32b!!';
const IP_SALT = 'room-matches-ip-hash-salt-32byte!';
const ADMIN_KEY = 'room-matches-admin-key-2026!';
const ROM_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const CORE_SHA = 'a'.repeat(64);
const SAVE_SHA = 'b'.repeat(64);

const KrecUploadOkSchema = z.object({ ok: z.boolean(), objectKey: z.string(), sizeBytes: z.number().optional() });

function toSqlRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
  }
  return out;
}

function wrapNodeSqlite(db: DatabaseSync): PortableSqlStorage {
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const stmt = db.prepare(query);
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
        const rows = stmt.all(...bindings).map((r) => toSqlRow(r));
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

function wrapSqliteAsD1(db: DatabaseSync): D1DatabaseLike {
  return {
    prepare(query: string): D1PreparedStatementLike {
      let bound: ReadonlyArray<SqlValue> = [];
      const stmt: D1PreparedStatementLike = {
        bind(...values: ReadonlyArray<SqlValue>) {
          bound = values;
          return stmt;
        },
        async all() {
          return {
            results: db
              .prepare(query)
              .all(...bound)
              .map((r) => toSqlRow(r)),
          };
        },
        async run() {
          db.prepare(query).run(...bound);
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function setupD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(resolve(ROOT, 'worker/migrations/0001_v2_expand.sql'), 'utf8'));
  db.exec(readFileSync(resolve(ROOT, 'worker/migrations/0006_v2_krec_subjects.sql'), 'utf8'));
  return { db, d1: wrapSqliteAsD1(db) };
}

function toBodyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function setupTestApp(opts: { readonly d1?: D1DatabaseLike } = {}) {
  let now = 1_700_000_000_000;
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => now });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'v2-test-app',
    cfRealtimeApiToken: 'cf-test-tok',
  });
  const baseDeps = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker,
    krecBucket: harness.krecBucket,
    nowMs: () => now,
  };
  const app = createWorkerApp(opts.d1 ? { ...baseDeps, db: opts.d1 } : baseDeps);
  return {
    app,
    harness,
    nowMs: () => now,
    advanceMs(delta: number) {
      now += delta;
    },
  };
}

async function joinAndReadyRoom(
  ctrl: RoomDOController,
  nowMs: () => number,
  opts: { readonly consent?: 'consented' | 'declined' } = {},
) {
  const consent = opts.consent ?? 'consented';
  const j1 = await ctrl.handleWsMessage(
    'c1',
    {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      trainingConsent: consent,
    },
    nowMs(),
  );
  const j2 = await ctrl.handleWsMessage(
    'c2',
    {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p2',
      name: 'Bob',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      trainingConsent: consent,
    },
    nowMs(),
  );
  const jSpec = await ctrl.handleWsMessage(
    'cSpec',
    {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p-spec',
      name: 'Watcher',
      role: 'spectator',
      sfuOnlyPreferred: false,
      capabilities: [],
    },
    nowMs(),
  );
  await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, nowMs());
  await ctrl.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, nowMs());
  return {
    p1Token: String(j1.reply.reconnectToken),
    p2Token: String(j2.reply.reconnectToken),
    specToken: String(jSpec.reply.spectatorToken),
  };
}

function makeKrc1Gz(roomId: string, attemptId: number, romSha256 = ROM_SHA, matchId = `${roomId}-${attemptId}`) {
  return encodeSharedRmgkKrecBundle({
    gameName: 'Super Smash Bros.',
    playerNumber: 1,
    numPlayers: 2,
    playerNames: ['Alice', 'Bob'],
    records: [
      { frame: 0, slot: 0, input: { buttons: 0x8000, lx: 12, ly: -5, cx: 0, cy: 0 } },
      { frame: 1, slot: 1, input: { buttons: 0x4000, lx: -20, ly: 10, cx: 0, cy: 0 } },
    ],
    metadata: { matchId, attemptId, romSha256, coreBuildId: CORE_SHA, delay: 2, sessionSaveHash: null },
  });
}

describe('RoomDO Match History, DO SQLite v5 & Per-Match .krec API (M1)', () => {
  it('tracks multiple matches across settlement, end-attempt, alarm expiry, and socket close; persists across DO cold wake', async () => {
    const { db } = setupD1();
    const doSql = wrapNodeSqlite(db);
    let now = 10_000;
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs: () => now });
    await ctrl.allocateRoom({
      roomId: 'HIST01',
      roomName: 'History Room',
      gameId: 'ssb64',
      gameTitle: 'Super Smash Bros.',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: now,
    });
    await ctrl.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        trainingConsent: 'consented',
      },
      now,
    );
    await ctrl.handleWsMessage(
      'c2',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p2',
        name: 'Bob',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        trainingConsent: 'consented',
      },
      now,
    );
    await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, now);
    await ctrl.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, now);

    // Match 1: rollback, settled via match-result then ended via end-attempt
    now += 1000;
    const s1 = await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      now,
    );
    assert.equal(s1.ok, true);
    now += 5000;
    await ctrl.handleWsMessage('c1', { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 3600 }, now);
    await ctrl.handleWsMessage('c2', { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 3600 }, now);
    now += 500;
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, now);

    // Match 2: lockstep, ended via end-attempt without match-result settlement
    now += 1000;
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'lockstep', delay: 3, romSha256: ROM_SHA, sessionSaveHash: SAVE_SHA },
      now,
    );
    now += 4000;
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 2 }, now);

    // Match 3: streaming, ended via alarm when host disconnects past grace
    now += 1000;
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'streaming', delay: 1, romSha256: ROM_SHA, sessionSaveHash: null },
      now,
    );
    now += 1000;
    await ctrl.handleSocketClose('c1', now, false);
    now += DISCONNECT_GRACE_S * 1000 + 100;
    await ctrl.handleAlarm(now);

    // Re-open RoomDOController on same SQLite DB to verify cold-wake hydration
    const wokenCtrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs: () => now });
    wokenCtrl.restoreSocketAttachment(ctrl.getAttachment('c2')!);
    const matches = await wokenCtrl.getMatches(now);
    assert.ok(matches);
    assert.equal(matches.length, 3);
    // Ordered newest-first
    assert.deepEqual(
      matches.map((m) => m.attemptId),
      [3, 2, 1],
    );
    assert.equal(matches[0]?.mode, 'streaming');
    assert.equal(matches[0]?.status, 'ended');
    assert.ok(matches[0]?.endedAtMs !== null);
    assert.equal(matches[0]?.krecAvailable, false);
    assert.match(matches[0]?.krecUnavailableReason ?? '', /streaming/i);

    assert.equal(matches[1]?.mode, 'lockstep');
    assert.equal(matches[1]?.status, 'ended');
    assert.equal(matches[1]?.winnerSlot, null);
    assert.match(matches[1]?.krecUnavailableReason ?? '', /cold-boot/i);

    assert.equal(matches[2]?.mode, 'rollback');
    assert.equal(matches[2]?.status, 'settled');
    assert.equal(matches[2]?.winnerSlot, 0);
    assert.equal(matches[2]?.finalFrame, 3600);
    assert.equal(matches[2]?.players.length, 2);
    assert.deepEqual(matches[2]?.players, [
      { slot: 0, name: 'Alice' },
      { slot: 1, name: 'Bob' },
    ]);

    // Match 4: socket explicitLeave ending an active match closes room & finalizes match row
    now += 500;
    const rejoin = await wokenCtrl.handleWsMessage(
      'c1-rejoin',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        trainingConsent: 'consented',
      },
      now,
    );
    assert.equal(rejoin.ok, true);
    await wokenCtrl.handleWsMessage('c1-rejoin', { type: 'rom-ready', ready: true, sha256: ROM_SHA }, now);
    const s4 = await wokenCtrl.handleWsMessage(
      'c2',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      now,
    );
    assert.equal(s4.ok, true);
    await wokenCtrl.handleWsMessage('c2', { type: 'leave' }, now);
    await wokenCtrl.handleWsMessage('c1-rejoin', { type: 'leave' }, now);
    const afterLeave = await wokenCtrl.getMatches(now);
    assert.equal(afterLeave?.[0]?.attemptId, 4);
    assert.equal(afterLeave?.[0]?.status, 'ended');
    assert.ok(afterLeave?.[0]?.endedAtMs !== null);
    db.close();
  });

  it('serves GET /matches, uploads + downloads KRC1 & KNREC replays, registers D1 krec_artifacts against orphan sweep, and enforces idempotency', async () => {
    const { db, d1 } = setupD1();
    const { app, harness, nowMs, advanceMs } = setupTestApp({ d1 });

    // Unknown room returns 404, invalid roomId returns 400
    assert.equal((await app.request('https://worker.test/api/v2/rooms/BAD!/matches')).status, 400);
    assert.equal((await app.request('https://worker.test/api/v2/rooms/MISS01/matches')).status, 404);

    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'MATCH1',
        roomName: 'Match Arena',
        gameId: 'ssb64',
        gameTitle: 'Super Smash Bros.',
        mode: 'rollback',
        listed: true,
        captureAllowed: true,
      }),
    });
    const ctrl = harness.rooms.get('MATCH1')!;
    const { p1Token, p2Token, specToken } = await joinAndReadyRoom(ctrl, nowMs);

    // Match 1 (KRC1 upload)
    advanceMs(1000);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    advanceMs(2000);
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());

    // Match 2 (KNREC upload)
    advanceMs(1000);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    advanceMs(2000);
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 2 }, nowMs());

    const listBefore = RoomMatchesResponseSchema.parse(
      await (await app.request('https://worker.test/api/v2/rooms/MATCH1/matches')).json(),
    );
    assert.equal(listBefore.roomId, 'MATCH1');
    assert.deepEqual(
      listBefore.matches.map((m) => m.attemptId),
      [2, 1],
    );
    assert.equal(listBefore.matches[0]?.krecAvailable, false);

    // Upload KRC1 for match 1 (after attempt 2 already ran!)
    const krc1 = makeKrc1Gz('MATCH1', 1);
    const up1 = await app.request('https://worker.test/api/v2/rooms/MATCH1/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc1.gz),
    });
    assert.equal(up1.status, 201);
    const up1Json = KrecUploadOkSchema.parse(await up1.json());
    assert.equal(up1Json.ok, true);
    assert.match(up1Json.objectKey, /^shared\/MATCH1-1\/1\/replay-[0-9a-f-]+\.krec\.gz$/);
    assert.equal(up1Json.sizeBytes, krc1.gz.byteLength);

    // Duplicate upload from player 2 returns 200 idempotently without overwriting R2
    const putStampBefore = harness.krecBucket.objects.get(up1Json.objectKey)?.uploadedAtMs;
    advanceMs(500);
    const up1Dup = await app.request('https://worker.test/api/v2/rooms/MATCH1/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p2Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc1.gz),
    });
    assert.equal(up1Dup.status, 200);
    assert.deepEqual(await up1Dup.json(), {
      ok: true,
      objectKey: up1Json.objectKey,
      deduplicated: true,
    });
    assert.equal(harness.krecBucket.objects.get(up1Json.objectKey)?.uploadedAtMs, putStampBefore);

    // Upload KNREC for match 2
    const rec2 = new KrecRecorder({
      schemaVersion: 2,
      lifecycle: 'shared',
      matchId: 'MATCH1-2',
      attemptId: 2,
      coreBuildId: CORE_SHA,
      romSha256: ROM_SHA,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: true,
      createdAtIso: new Date(nowMs()).toISOString(),
    });
    rec2.recordInput(0, 0, { buttons: 0x8000, lx: 5, ly: 0, cx: 0, cy: 0 });
    const knrecRaw = rec2.encode();
    const knrecGz = gzipSync(knrecRaw, { level: 6 });
    const up2 = await app.request('https://worker.test/api/v2/rooms/MATCH1/matches/2/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: knrecGz,
    });
    assert.equal(up2.status, 201);
    const up2Json = KrecUploadOkSchema.parse(await up2.json());

    // Verify D1 krec_artifacts rows exist with lifecycle='shared' and 30d expiry, surviving runR2OrphanSweep past 1h grace
    const d1Rows = db
      .prepare('SELECT match_id, attempt_id, lifecycle, object_key, expires_at FROM krec_artifacts ORDER BY attempt_id')
      .all();
    assert.equal(d1Rows.length, 2);
    assert.equal(d1Rows[0]?.['lifecycle'], 'shared');
    assert.equal(d1Rows[0]?.['object_key'], up1Json.objectKey);

    // GET /matches reflects krecAvailable=true for both matches
    const listAfter = RoomMatchesResponseSchema.parse(
      await (await app.request('https://worker.test/api/v2/rooms/MATCH1/matches')).json(),
    );
    assert.equal(listAfter.matches[0]?.krecAvailable, true);
    assert.equal(listAfter.matches[1]?.krecAvailable, true);

    // GET .../krec succeeds for player & spectator and returns exact raw KRC1 / KNREC bytes
    const dl1 = await app.request('https://worker.test/api/v2/rooms/MATCH1/matches/1/krec', {
      headers: { Authorization: `Bearer ${p2Token}` },
    });
    assert.equal(dl1.status, 200);
    assert.equal(dl1.headers.get('content-type'), 'application/octet-stream');
    assert.equal(dl1.headers.get('content-disposition'), 'attachment; filename="MATCH1-1.krec"');
    const dl1Bytes = new Uint8Array(await dl1.arrayBuffer());
    assert.deepEqual(dl1Bytes, krc1.raw);
    assert.equal(parseRmgkKrec(dl1Bytes).magic, 'KRC1');

    const dl2 = await app.request('https://worker.test/api/v2/rooms/MATCH1/matches/2/krec', {
      headers: { Authorization: `Bearer ${specToken}` },
    });
    assert.equal(dl2.status, 200);
    assert.deepEqual(new Uint8Array(await dl2.arrayBuffer()), knrecRaw);

    // Missing R2 blob returns 404 cleanly
    await harness.krecBucket.delete(up1Json.objectKey);
    const dlMissing = await app.request('https://worker.test/api/v2/rooms/MATCH1/matches/1/krec', {
      headers: { Authorization: `Bearer ${p1Token}` },
    });
    assert.equal(dlMissing.status, 404);

    // Run orphan sweep past 1h grace and verify match 2 replay in R2 survives via D1 krec_artifacts registration
    advanceMs(2 * 3_600_000);
    const cron = createCloudflareCronDeps({ DB: d1, KREC_BUCKET: harness.krecBucket }, nowMs());
    const sweepRes = await cron.r2OrphanSweep!();
    assert.equal(sweepRes.ok, true);
    assert.equal(sweepRes.orphansDeleted, 0);
    assert.ok(harness.krecBucket.objects.has(up2Json.objectKey));
    db.close();
  });

  it('blocks R2 upload on consent withdrawal, rejects auth/header/format violations, gzip bombs, and oversized payloads', async () => {
    const { app, harness, nowMs, advanceMs } = setupTestApp();
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'GUARD1',
        roomName: 'Guard Room',
        mode: 'rollback',
        listed: true,
        captureAllowed: true,
      }),
    });
    const ctrl = harness.rooms.get('GUARD1')!;
    const { p1Token, specToken } = await joinAndReadyRoom(ctrl, nowMs);

    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());
    const validKrc = makeKrc1Gz('GUARD1', 1);

    // Auth checks
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
          method: 'POST',
          body: toBodyBytes(validKrc.gz),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
          method: 'POST',
          headers: { Authorization: `Bearer ${specToken}`, 'Content-Type': 'application/gzip' },
          body: toBodyBytes(validKrc.gz),
        })
      ).status,
      401,
    );
    assert.equal((await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec')).status, 401);

    // Content-Type & X-Krec-Truncated checks
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
          method: 'POST',
          headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/octet-stream' },
          body: toBodyBytes(validKrc.gz),
        })
      ).status,
      415,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${p1Token}`,
            'Content-Type': 'application/gzip',
            'X-Krec-Truncated': '1',
          },
          body: toBodyBytes(validKrc.gz),
        })
      ).status,
      400,
    );

    // Metadata mismatch checks (wrong attemptId, wrong romSha256)
    const wrongAttempt = makeKrc1Gz('GUARD1', 99, ROM_SHA, 'GUARD1-1');
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
          method: 'POST',
          headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
          body: toBodyBytes(wrongAttempt.gz),
        })
      ).status,
      400,
    );
    const wrongRom = makeKrc1Gz('GUARD1', 1, 'f'.repeat(64));
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
          method: 'POST',
          headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
          body: toBodyBytes(wrongRom.gz),
        })
      ).status,
      400,
    );

    // Oversized compressed upload rejected with 413
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${p1Token}`,
            'Content-Type': 'application/gzip',
            'Content-Length': String(KREC_MATCH_UPLOAD_MAX_BYTES + 1),
          },
          body: new Uint8Array([0x1f, 0x8b]),
        })
      ).status,
      413,
    );

    // Gzip bomb (> 32 MiB decompressed) rejected with 413
    const bombPlain = new Uint8Array(KREC_MATCH_DECOMPRESSED_MAX_BYTES + 65_536);
    const bombGz = gzipSync(bombPlain, { level: 9 });
    assert.ok(bombGz.byteLength < 256 * 1024);
    const bombResp = await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: bombGz,
    });
    assert.equal(bombResp.status, 413);

    // Consent withdrawal after match end blocks R2 upload and markMatchKrecUploaded with 403
    await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'withdrawn' }, nowMs());
    const afterWithdraw = await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(validKrc.gz),
    });
    assert.equal(afterWithdraw.status, 403);
    assert.equal(harness.krecBucket.objects.size, 0);
    const refusedMark = await ctrl.markMatchKrecUploaded(1, 'shared/GUARD1-1/1/replay.krec.gz');
    assert.equal(refusedMark.ok, false);
    assert.equal(refusedMark.rejected, 'consent');

    // Corrupted stored R2 blob on a consented match returns 422 on GET
    await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'consented' }, nowMs());
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 2 }, nowMs());
    await harness.krecBucket.put('shared/GUARD1-2/2/replay.krec.gz', bombGz);
    const matchRow = await ctrl.getMatchDetail(2);
    assert.ok(matchRow);
    const markedBomb = await ctrl.markMatchKrecUploaded(2, 'shared/GUARD1-2/2/replay.krec.gz');
    assert.equal(markedBomb.ok, true);
    const dlBomb = await app.request('https://worker.test/api/v2/rooms/GUARD1/matches/2/krec', {
      headers: { Authorization: `Bearer ${p1Token}` },
    });
    assert.equal(dlBomb.status, 422);
  });

  it('bridges DO HTTP match endpoints cleanly via createCfRoomMatchAdapter', async () => {
    let now = 50_000;
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, nowMs: () => now });
    await ctrl.allocateRoom({
      roomId: 'CFHTTP',
      roomName: 'CF Bridge',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: now,
    });
    await ctrl.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        trainingConsent: 'consented',
      },
      now,
    );
    await ctrl.handleWsMessage(
      'c2',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p2',
        name: 'Bob',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        trainingConsent: 'consented',
      },
      now,
    );
    await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, now);
    await ctrl.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, now);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      now,
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, now);

    const fakeNs: DurableObjectNamespaceLike = {
      idFromName: (name) => ({ toString: () => name }),
      get: () => ({ fetch: (req) => ctrl.handleFetch(req) }),
    };
    const cfAdapter = createCfRoomMatchAdapter(fakeNs);

    const list = await cfAdapter.getRoomMatches('CFHTTP');
    assert.equal(list?.length, 1);
    assert.equal(list?.[0]?.matchId, 'CFHTTP-1');

    const detail = await cfAdapter.getRoomMatch('CFHTTP', 1);
    assert.equal(detail?.allPlayersConsented, true);
    assert.equal(detail?.coldBoot, true);

    const memberOk = await cfAdapter.verifyMatchMember('CFHTTP', { pid: 'p1', seatGeneration: 1, tokenAttemptId: 0 });
    assert.equal(memberOk.ok, true);

    const claimed = await cfAdapter.claimMatchKrecUpload('CFHTTP', 1, 'claim-1');
    assert.deepEqual(claimed, { ok: true, objectKey: '', deduplicated: false });
    const claimBusy = await cfAdapter.claimMatchKrecUpload('CFHTTP', 1, 'claim-2');
    assert.equal(claimBusy.ok, false);
    assert.equal(claimBusy.rejected, 'in-progress');
    await cfAdapter.releaseMatchKrecUpload('CFHTTP', 1, 'claim-1');

    const marked = await cfAdapter.markMatchKrecUploaded('CFHTTP', 1, 'shared/CFHTTP-1/1/replay.krec.gz');
    assert.deepEqual(marked, { ok: true, objectKey: 'shared/CFHTTP-1/1/replay.krec.gz', deduplicated: false });
    const markedDup = await cfAdapter.markMatchKrecUploaded('CFHTTP', 1, 'shared/CFHTTP-1/1/replay.krec.gz');
    assert.deepEqual(markedDup, { ok: true, objectKey: 'shared/CFHTTP-1/1/replay.krec.gz', deduplicated: true });
  });

  it('does not retroactively invalidate ended consented matches when a player declines in the lobby', async () => {
    const { db, d1 } = setupD1();
    const { app, harness, nowMs, advanceMs } = setupTestApp({ d1 });
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'DECL01',
        roomName: 'Decline Scope Room',
        mode: 'rollback',
        listed: true,
        captureAllowed: true,
      }),
    });
    const ctrl = harness.rooms.get('DECL01')!;
    const { p1Token } = await joinAndReadyRoom(ctrl, nowMs);

    // Match 1 completes while both players are consented
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    advanceMs(1000);
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());

    // Player 2 declines in the lobby before match 2
    advanceMs(200);
    await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'declined' }, nowMs());
    const match1AfterLobbyDecline = await ctrl.getMatchDetail(1);
    assert.equal(match1AfterLobbyDecline?.allPlayersConsented, true);

    // Match 2 starts & ends with player 2 declined
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    advanceMs(1000);
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 2 }, nowMs());
    assert.equal((await ctrl.getMatchDetail(2))?.allPlayersConsented, false);
    assert.equal((await ctrl.getMatchDetail(1))?.allPlayersConsented, true);

    // Delayed upload for ended match 1 still succeeds with 201
    const krc1 = makeKrc1Gz('DECL01', 1);
    const up1 = await app.request('https://worker.test/api/v2/rooms/DECL01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc1.gz),
    });
    assert.equal(up1.status, 201);
    assert.equal((await ctrl.getMatchDetail(1))?.krecReady, true);
    db.close();
  });

  it('preserves consented seat status on mid-match reconnect without trainingConsent in join', async () => {
    const { app, harness, nowMs, advanceMs } = setupTestApp();
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'RECON1',
        roomName: 'Reconnect Consent Room',
        mode: 'rollback',
        listed: true,
        captureAllowed: true,
      }),
    });
    const ctrl = harness.rooms.get('RECON1')!;
    const { p1Token, p2Token } = await joinAndReadyRoom(ctrl, nowMs);

    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    advanceMs(500);
    await ctrl.handleSocketClose('c2', nowMs(), false);

    // Reconnect without re-sending trainingConsent preserves existing 'consented' seat status
    advanceMs(500);
    const rejoin = await ctrl.handleWsMessage(
      'c2-rejoin',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p2',
        name: 'Bob',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        reconnectToken: p2Token,
      },
      nowMs(),
    );
    assert.equal(rejoin.ok, true);
    assert.equal((await ctrl.getMatchDetail(1))?.allPlayersConsented, true);

    advanceMs(500);
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());
    const krc1 = makeKrc1Gz('RECON1', 1);
    const up1 = await app.request('https://worker.test/api/v2/rooms/RECON1/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc1.gz),
    });
    assert.equal(up1.status, 201);
  });

  it('records endedAtMs and status=ended when kick or ban terminates an active match', async () => {
    const { db } = setupD1();
    const doSql = wrapNodeSqlite(db);
    let now = 30_000;
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs: () => now });
    await ctrl.allocateRoom({
      roomId: 'MODEND',
      roomName: 'Moderation End Room',
      mode: 'streaming',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: now,
    });
    await joinAndReadyRoom(ctrl, () => now);

    // Transfer roomOwnerId to p2 in lobby so p1 sits at slot 0 (becomes matchHostSlot) while p2 owns the room
    await ctrl.handleWsMessage('c1', { type: 'leave' }, now);
    await ctrl.handleWsMessage(
      'c1-back',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        trainingConsent: 'consented',
      },
      now,
    );
    await ctrl.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, now);
    await ctrl.handleWsMessage('c1-back', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, now);

    // Streaming attempt 1: p2 kicks matchHostSlot p1 -> ends match
    now += 1000;
    const s1 = await ctrl.handleWsMessage(
      'c2',
      { type: 'start-attempt', mode: 'streaming', delay: 1, romSha256: ROM_SHA, sessionSaveHash: null },
      now,
    );
    assert.equal(s1.ok, true);
    now += 2000;
    const kickRes = await ctrl.handleWsMessage('c2', { type: 'kick', targetPid: 'p1' }, now);
    assert.equal(kickRes.ok, true);
    const m1 = await ctrl.getMatchDetail(1);
    assert.equal(m1?.status, 'ended');
    assert.equal(m1?.endedAtMs, now);

    // Rejoin p3 at slot 0 and test ban terminating streaming attempt 2
    now += 500;
    await ctrl.handleWsMessage(
      'c3',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p3',
        name: 'Cara',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        trainingConsent: 'consented',
      },
      now,
    );
    await ctrl.handleWsMessage('c3', { type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'Smash.z64' }, now);
    const s2 = await ctrl.handleWsMessage(
      'c2',
      { type: 'start-attempt', mode: 'streaming', delay: 1, romSha256: ROM_SHA, sessionSaveHash: null },
      now,
    );
    assert.equal(s2.ok, true);
    now += 2500;
    const banRes = await ctrl.handleWsMessage('c2', { type: 'ban', targetPid: 'p3' }, now);
    assert.equal(banRes.ok, true);
    const m2 = await ctrl.getMatchDetail(2);
    assert.equal(m2?.status, 'ended');
    assert.equal(m2?.endedAtMs, now);
    db.close();
  });

  it('aborts and cleans up R2 and D1 when consent is withdrawn mid-upload', async () => {
    const { db, d1 } = setupD1();
    const { app, harness, nowMs, advanceMs } = setupTestApp({ d1 });
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'RACE01',
        roomName: 'Upload Race Room',
        mode: 'rollback',
        listed: true,
        captureAllowed: true,
      }),
    });
    const ctrl = harness.rooms.get('RACE01')!;
    const { p1Token } = await joinAndReadyRoom(ctrl, nowMs);

    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());
    const krc1 = makeKrc1Gz('RACE01', 1);

    // Subcase A: consent withdrawn mid-put (during R2 put before D1 persistence & DO mark)
    const origPut = harness.krecBucket.put.bind(harness.krecBucket);
    let withdrawDuringPut = true;
    harness.krecBucket.put = async (key, value, opts) => {
      await origPut(key, value, opts);
      if (withdrawDuringPut) {
        withdrawDuringPut = false;
        await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'withdrawn' }, nowMs());
      }
    };
    const racePutResp = await app.request('https://worker.test/api/v2/rooms/RACE01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc1.gz),
    });
    assert.equal(racePutResp.status, 403);
    assert.equal(harness.krecBucket.objects.size, 0);
    assert.equal(db.prepare('SELECT object_key FROM krec_artifacts').all().length, 0);
    assert.equal((await ctrl.getMatchDetail(1))?.krecReady, false);

    // Subcase B: consent withdrawn right before DO markMatchKrecUploaded on match 2
    await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'consented' }, nowMs());
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 2 }, nowMs());
    const krc2 = makeKrc1Gz('RACE01', 2);
    const origMark = harness.roomAdapter.markMatchKrecUploaded.bind(harness.roomAdapter);
    let withdrawBeforeMark = true;
    harness.roomAdapter.markMatchKrecUploaded = async (rId, aId, key, cId) => {
      if (withdrawBeforeMark) {
        withdrawBeforeMark = false;
        await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'withdrawn' }, nowMs());
      }
      return origMark(rId, aId, key, cId);
    };
    const raceMarkResp = await app.request('https://worker.test/api/v2/rooms/RACE01/matches/2/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc2.gz),
    });
    assert.equal(raceMarkResp.status, 403);
    assert.equal(harness.krecBucket.objects.size, 0);
    assert.equal(db.prepare('SELECT object_key FROM krec_artifacts').all().length, 0);
    assert.equal((await ctrl.getMatchDetail(2))?.krecReady, false);
    db.close();
  });

  it('blocks downloads and hides krecAvailable after consent withdrawal (including lobby reconnect withdrawal)', async () => {
    const { db, d1 } = setupD1();
    const doSql = wrapNodeSqlite(db);
    const { app, harness, nowMs, advanceMs } = setupTestApp({ d1 });
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs });
    await ctrl.allocateRoom({
      roomId: 'WTHDL1',
      roomName: 'Withdraw Download Room',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: nowMs(),
    });
    harness.rooms.set('WTHDL1', ctrl);
    const { p1Token, p2Token, specToken } = await joinAndReadyRoom(ctrl, nowMs);

    // Match 1 & Match 2 both complete consented; Match 1 replay is uploaded before withdrawal
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());
    const krc1 = makeKrc1Gz('WTHDL1', 1);
    const up1 = await app.request('https://worker.test/api/v2/rooms/WTHDL1/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc1.gz),
    });
    assert.equal(up1.status, 201);
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/rooms/WTHDL1/matches/1/krec', {
          headers: { Authorization: `Bearer ${specToken}` },
        })
      ).status,
      200,
    );

    // Player 2 disconnects in lobby, then reconnects in lobby with trainingConsent='withdrawn'
    advanceMs(500);
    await ctrl.handleSocketClose('c2', nowMs(), false);
    const rejoinWithdraw = await ctrl.handleWsMessage(
      'c2-rejoin',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p2',
        name: 'Bob',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
        reconnectToken: p2Token,
        trainingConsent: 'withdrawn',
      },
      nowMs(),
    );
    assert.equal(rejoinWithdraw.ok, true);

    // Both summary listing and GET download must block access after withdrawal (and survive DO cold wake)
    const woken = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs });
    const wokenList = await woken.getMatches(nowMs());
    assert.equal(wokenList?.[0]?.krecAvailable, false);
    assert.equal(wokenList?.[0]?.krecUnavailableReason, 'Consent withdrawn');

    const dlPlayerAfterWithdraw = await app.request('https://worker.test/api/v2/rooms/WTHDL1/matches/1/krec', {
      headers: { Authorization: `Bearer ${p1Token}` },
    });
    assert.equal(dlPlayerAfterWithdraw.status, 403);
    const dlSpecAfterWithdraw = await app.request('https://worker.test/api/v2/rooms/WTHDL1/matches/1/krec', {
      headers: { Authorization: `Bearer ${specToken}` },
    });
    assert.equal(dlSpecAfterWithdraw.status, 403);

    // Fresh match 2 after player 2 consents, then match 2 uploaded and withdrawn via set-training-consent
    await ctrl.handleWsMessage('c2-rejoin', { type: 'set-training-consent', consent: 'consented' }, nowMs());
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 2 }, nowMs());
    const krc2 = makeKrc1Gz('WTHDL1', 2);
    const up2 = await app.request('https://worker.test/api/v2/rooms/WTHDL1/matches/2/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc2.gz),
    });
    assert.equal(up2.status, 201);
    await ctrl.handleWsMessage('c2-rejoin', { type: 'set-training-consent', consent: 'withdrawn' }, nowMs());
    const dl2After = await app.request('https://worker.test/api/v2/rooms/WTHDL1/matches/2/krec', {
      headers: { Authorization: `Bearer ${p1Token}` },
    });
    assert.equal(dl2After.status, 403);
    const listAfter = RoomMatchesResponseSchema.parse(
      await (await app.request('https://worker.test/api/v2/rooms/WTHDL1/matches')).json(),
    );
    assert.equal(listAfter.matches[0]?.krecAvailable, false);
    assert.equal(listAfter.matches[0]?.krecUnavailableReason, 'Consent withdrawn');
    db.close();
  });

  it('prevents concurrent uploads from overwriting R2 or deleting another upload, and releases claims on failure', async () => {
    const { db, d1 } = setupD1();
    const { app, harness, nowMs, advanceMs } = setupTestApp({ d1 });
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'CONC01',
        roomName: 'Concurrent Upload Room',
        mode: 'rollback',
        listed: true,
        captureAllowed: true,
      }),
    });
    const ctrl = harness.rooms.get('CONC01')!;
    const { p1Token, p2Token } = await joinAndReadyRoom(ctrl, nowMs);

    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());

    const krcP1 = makeKrc1Gz('CONC01', 1);
    const krcP2 = encodeSharedRmgkKrecBundle({
      gameName: 'Super Smash Bros.',
      playerNumber: 2,
      numPlayers: 2,
      playerNames: ['Alice', 'Bob'],
      records: [{ frame: 0, slot: 1, input: { buttons: 0x0001, lx: 40, ly: 0, cx: 0, cy: 0 } }],
      metadata: {
        matchId: 'CONC01-1',
        attemptId: 1,
        romSha256: ROM_SHA,
        coreBuildId: CORE_SHA,
        delay: 2,
        sessionSaveHash: null,
      },
    });

    // Hold P1's R2 put open while P2 attempts a concurrent upload
    let releasePut!: () => void;
    let putStarted!: () => void;
    const putStartedPromise = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const origPut = harness.krecBucket.put.bind(harness.krecBucket);
    let gateNextPut = true;
    harness.krecBucket.put = async (key, value, opts) => {
      if (gateNextPut) {
        gateNextPut = false;
        putStarted();
        await putGate;
      }
      await origPut(key, value, opts);
    };

    const p1Promise = app.request('https://worker.test/api/v2/rooms/CONC01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krcP1.gz),
    });
    await putStartedPromise;

    const p2Resp = await app.request('https://worker.test/api/v2/rooms/CONC01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p2Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krcP2.gz),
    });
    assert.equal(p2Resp.status, 409);

    releasePut();
    const p1Resp = await p1Promise;
    assert.equal(p1Resp.status, 201);
    const p1Json = KrecUploadOkSchema.parse(await p1Resp.json());
    assert.deepEqual(harness.krecBucket.objects.get(p1Json.objectKey)?.bytes, krcP1.gz);

    // Retry after completion returns 200 deduplicated without overwriting P1's replay
    const p2Retry = await app.request('https://worker.test/api/v2/rooms/CONC01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p2Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krcP2.gz),
    });
    assert.equal(p2Retry.status, 200);
    assert.equal(KrecUploadOkSchema.parse(await p2Retry.json()).objectKey, p1Json.objectKey);
    assert.deepEqual(harness.krecBucket.objects.get(p1Json.objectKey)?.bytes, krcP1.gz);

    // On match 2, verify failed R2 put releases claim so subsequent upload succeeds
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 2 }, nowMs());
    const krcM2 = makeKrc1Gz('CONC01', 2);
    harness.krecBucket.put = async () => {
      throw new Error('transient R2 failure');
    };
    const failedUp = await app.request('https://worker.test/api/v2/rooms/CONC01/matches/2/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krcM2.gz),
    });
    assert.equal(failedUp.status, 500);

    harness.krecBucket.put = origPut;
    const recoveredUp = await app.request('https://worker.test/api/v2/rooms/CONC01/matches/2/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p2Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krcM2.gz),
    });
    assert.equal(recoveredUp.status, 201);
    db.close();
  });

  it('clears saved winner and settled status when match-result transitions from settled to unconfirmed-conflict', async () => {
    const { db } = setupD1();
    const doSql = wrapNodeSqlite(db);
    let now = 80_000;
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs: () => now });
    await ctrl.allocateRoom({
      roomId: 'CONFL1',
      roomName: 'Conflict Room',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: now,
    });
    await joinAndReadyRoom(ctrl, () => now);
    now += 500;
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      now,
    );
    await ctrl.handleWsMessage('c1', { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 2400 }, now);
    await ctrl.handleWsMessage('c2', { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 2400 }, now);
    assert.equal((await ctrl.getMatchDetail(1))?.status, 'settled');
    assert.equal((await ctrl.getMatchDetail(1))?.winnerSlot, 0);

    // Player 2 changes vote -> unconfirmed-conflict must clear winnerSlot, finalFrame, and settled status
    await ctrl.handleWsMessage('c2', { type: 'match-result', attemptId: 1, winnerSlot: 1, finalFrame: 2400 }, now);
    const afterConflict = await ctrl.getMatchDetail(1);
    assert.equal(afterConflict?.status, 'playing');
    assert.equal(afterConflict?.winnerSlot, null);
    assert.equal(afterConflict?.finalFrame, null);

    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, now);
    const woken = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs: () => now });
    const summary = (await woken.getMatches(now))?.[0];
    assert.equal(summary?.status, 'ended');
    assert.equal(summary?.winnerSlot, null);
    assert.equal(summary?.finalFrame, null);
    db.close();
  });

  it('rejects KRC1 replays with valid RMGKMETA trailer but broken or unknown record stream without blocking corrected uploads', async () => {
    const { app, harness, nowMs, advanceMs } = setupTestApp();
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'DAMG01',
        roomName: 'Damaged KRC1 Room',
        mode: 'rollback',
        listed: true,
        captureAllowed: true,
      }),
    });
    const ctrl = harness.rooms.get('DAMG01')!;
    const { p1Token } = await joinAndReadyRoom(ctrl, nowMs);
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());

    const valid = makeKrc1Gz('DAMG01', 1);
    // Case A: unknown record byte right at offset 400 while RMGKMETA trailer remains intact
    const unknownRecRaw = new Uint8Array(valid.raw);
    unknownRecRaw[400] = 0x99;
    const unknownResp = await app.request('https://worker.test/api/v2/rooms/DAMG01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(gzipSync(unknownRecRaw, { level: 6 })),
    });
    assert.equal(unknownResp.status, 400);

    // Case B: truncated 0x12 frame record (declares larger byte length than remaining space before RMGKMETA trailer)
    const truncRecRaw = new Uint8Array(valid.raw);
    const dv = new DataView(truncRecRaw.buffer);
    dv.setUint16(401, 0x0fff, true);
    const truncResp = await app.request('https://worker.test/api/v2/rooms/DAMG01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(gzipSync(truncRecRaw, { level: 6 })),
    });
    assert.equal(truncResp.status, 400);
    assert.equal((await ctrl.getMatchDetail(1))?.krecReady, false);

    // Corrected upload succeeds with 201
    const goodResp = await app.request('https://worker.test/api/v2/rooms/DAMG01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(valid.gz),
    });
    assert.equal(goodResp.status, 201);
  });

  it('preserves accepted R2/D1 replay if markMatchKrecUploaded reply is lost and persists upload claims across DO wake', async () => {
    const { db, d1 } = setupD1();
    const doSql = wrapNodeSqlite(db);
    const { app, harness, nowMs, advanceMs } = setupTestApp({ d1 });
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs });
    await ctrl.allocateRoom({
      roomId: 'LOST01',
      roomName: 'Lost Reply Room',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: nowMs(),
    });
    harness.rooms.set('LOST01', ctrl);
    const { p1Token } = await joinAndReadyRoom(ctrl, nowMs);
    advanceMs(500);
    await ctrl.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      nowMs(),
    );
    await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, nowMs());

    // Claim persists across DO cold wake in SQLite
    const c1 = await ctrl.claimMatchKrecUpload(1, 'claim-wake-1');
    assert.equal(c1.ok, true);
    const woken = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: doSql, nowMs });
    const c2 = await woken.claimMatchKrecUpload(1, 'claim-wake-2');
    assert.equal(c2.ok, false);
    assert.equal(c2.rejected, 'in-progress');
    await woken.releaseMatchKrecUpload(1, 'claim-wake-1');
    harness.rooms.set('LOST01', woken);

    // Simulate markMatchKrecUploaded persisting krecReady=true in DO then throwing on lost reply
    const krc1 = makeKrc1Gz('LOST01', 1);
    const origMark = harness.roomAdapter.markMatchKrecUploaded.bind(harness.roomAdapter);
    harness.roomAdapter.markMatchKrecUploaded = async (rId, aId, key, claimId) => {
      await origMark(rId, aId, key, claimId);
      throw new Error('DO reply lost');
    };
    const resp = await app.request('https://worker.test/api/v2/rooms/LOST01/matches/1/krec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1Token}`, 'Content-Type': 'application/gzip' },
      body: toBodyBytes(krc1.gz),
    });
    assert.equal(resp.status, 200);
    const respJson = KrecUploadOkSchema.parse(await resp.json());
    assert.equal(harness.krecBucket.objects.has(respJson.objectKey), true);
    assert.equal(db.prepare('SELECT object_key FROM krec_artifacts').all().length, 1);
    const dl = await app.request('https://worker.test/api/v2/rooms/LOST01/matches/1/krec', {
      headers: { Authorization: `Bearer ${p1Token}` },
    });
    assert.equal(dl.status, 200);
    assert.deepEqual(new Uint8Array(await dl.arrayBuffer()), krc1.raw);
    db.close();
  });
});
