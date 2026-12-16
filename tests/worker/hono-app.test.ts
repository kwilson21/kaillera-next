import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getTableName } from 'drizzle-orm';
import { z } from 'zod';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { LobbyListResponseSchema, RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { verifyUploadToken } from '../../worker/src/auth/tokens.ts';
import {
  JobHealthStampSchema,
  dispatchScheduledCron,
  runR2OrphanSweep,
  runRefreshNeuralPredictor,
} from '../../worker/src/cron/handlers.ts';
import { coreBuilds, krecArtifacts, ogPreviews, r2DeleteQueue } from '../../worker/src/db/schema.ts';
import workerEntry, { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker, type SfuBrokerConfig } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'hono-app-signing-secret-at-least-32-bytes!!';
const IP_SALT = 'hono-app-ip-hash-salt-at-least-32-bytes!!!!';
const ADMIN_KEY = 'super-secret-admin-key-v2-12345';
const SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

const CreateRoomResponseSchema = z.object({
  roomId: z.string(),
  roomVersion: z.number().int(),
  view: RoomViewSchema,
});

const SfuGrantResponseSchema = z.object({
  provider: z.enum(['cloudflare-realtime', 'livekit']),
  roomId: z.string(),
  attemptId: z.number().int(),
  slot: z.number().int(),
  canPublishMedia: z.boolean(),
  canSendInputs: z.boolean(),
  endpointUrl: z.string(),
  token: z.string(),
});

const UploadTokenResponseSchema = z.object({
  token: z.string(),
  objectKey: z.string(),
  retentionDays: z.number().int(),
  sessionSaveKey: z.string().nullable(),
  expiresAtSec: z.number().int(),
});

const AdminRoomsResponseSchema = z.object({
  rooms: z.array(z.object({ roomId: z.string(), roomName: z.string() })),
});

function setupApp(opts: { readonly cfPrimaryFail?: boolean } = {}) {
  let clockMs = 1_700_000_000_000;
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });
  const baseBrokerCfg = {
    primaryProvider: 'cloudflare-realtime' as const,
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'v2-test-app',
    cfRealtimeApiToken: 'cf-realtime-api-token-test',
    livekitEndpoint: 'wss://livekit.local.test',
    livekitApiKey: 'lk-test-api-key',
    livekitApiSecret: 'lk-test-api-secret-at-least-32-bytes!!',
    nowSec: () => Math.floor(clockMs / 1000),
    fetchFn: async () =>
      Response.json({ sessionId: 'cf-sess-12345', token: 'cf-tok-header.cf-tok-payload' }, { status: 200 }),
  };
  const brokerCfg: SfuBrokerConfig = opts.cfPrimaryFail
    ? {
        ...baseBrokerCfg,
        cfRealtimeIssuer: async () => {
          throw new Error('CF Realtime 503');
        },
      }
    : baseBrokerCfg;
  const sfuBroker = new SfuCredentialBroker(brokerCfg);

  const app = createWorkerApp({
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker,
    krecBucket: harness.krecBucket,
    allowedWsOrigins: ['https://kaillera-next.thesuperhuman.us'],
    nowMs: () => clockMs,
    adminMaxFailures: 2,
    adminLockoutMs: 60_000,
  });

  return {
    app,
    harness,
    advanceMs(delta: number) {
      clockMs += delta;
    },
  };
}

describe('Live Hono v4 Cloudflare Worker App (Phase 1B end-to-end)', () => {
  it('serves GET /health, creates rooms via Zod-validated POST /api/v2/rooms, lists on GET /list, and supports LobbyDO republish', async () => {
    const { app, harness } = setupApp();

    const health = await app.request('https://worker.test/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, engine: 'v2', status: 'ok' });

    // Strict Zod validation rejects unknown injected fields
    const badCreate = await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Bad', mode: 'rollback', injected: true }),
    });
    assert.equal(badCreate.status, 400);

    // Valid room creation allocates RoomDO and publishes to LobbyDO
    const created = await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'SMASH1',
        roomName: '  Smash\u202e East  ',
        gameId: 'ssb64',
        gameTitle: 'Super Smash Bros.',
        mode: 'rollback',
        listed: true,
        hasPassword: false,
        captureAllowed: true,
      }),
    });
    assert.equal(created.status, 201);
    const createdJson = CreateRoomResponseSchema.parse(await created.json());
    assert.equal(createdJson.roomId, 'SMASH1');
    assert.equal(createdJson.roomVersion, 1);

    // Fetch authoritative RoomView from RoomDO
    const roomResp = await app.request('https://worker.test/api/v2/rooms/SMASH1');
    assert.equal(roomResp.status, 200);
    const roomView = RoomViewSchema.parse(await roomResp.json());
    assert.equal(roomView.roomId, 'SMASH1');
    assert.equal(roomView.engineVersion, 'v2');

    // GET /list preserves exact v1+v2 schema compat
    const listResp = await app.request('https://worker.test/list');
    assert.equal(listResp.status, 200);
    const parsedList = LobbyListResponseSchema.parse(await listResp.json());
    assert.equal(parsedList.length, 1);
    assert.equal(parsedList[0]?.room_code, 'SMASH1');
    assert.equal(parsedList[0]?.room_name, 'Smash East');

    // Simulate LobbyDO restart (clears entry) -> RoomDO republishes cleanly
    harness.lobby.removeRoom('SMASH1');
    assert.equal(LobbyListResponseSchema.parse(await (await app.request('https://worker.test/list')).json()).length, 0);
    const repub = await harness.rooms.get('SMASH1')!.republishToLobby();
    assert.equal(repub?.accepted, true);
    assert.equal(LobbyListResponseSchema.parse(await (await app.request('https://worker.test/list')).json()).length, 1);

    // WS upgrade route checks Origin + Upgrade header
    const wsBadOrigin = await app.request('https://worker.test/api/v2/rooms/SMASH1/ws', {
      headers: { Origin: 'https://evil.example', Upgrade: 'websocket' },
    });
    assert.equal(wsBadOrigin.status, 403);

    const wsNoUpgrade = await app.request('https://worker.test/api/v2/rooms/SMASH1/ws', {
      headers: { Origin: 'https://kaillera-next.thesuperhuman.us' },
    });
    assert.equal(wsNoUpgrade.status, 426);

    const wsOk = await app.request('https://worker.test/api/v2/rooms/SMASH1/ws', {
      headers: { Origin: 'https://kaillera-next.thesuperhuman.us', Upgrade: 'websocket' },
    });
    assert.equal(wsOk.status, 200);
  });

  it('issues scoped SFU credentials (CF Realtime primary, LiveKit secondary + failover) with strict D8 permissions', async () => {
    const { app, harness } = setupApp();
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'SFU01', roomName: 'SFU Room', mode: 'streaming' }),
    });
    const roomCtrl = harness.rooms.get('SFU01')!;
    const hostJoin = await roomCtrl.handleWsMessage('c-host', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p-host',
      name: 'Host',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    assert.equal(hostJoin.ok, true);
    const hostToken = String(hostJoin.reply.reconnectToken);

    const specJoin = await roomCtrl.handleWsMessage('c-spec', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p-spec',
      name: 'Watcher',
      role: 'spectator',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    assert.equal(specJoin.ok, true);
    const spectatorToken = String(specJoin.reply.spectatorToken);

    const hostRes = await app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'SFU01', reconnectToken: hostToken }),
    });
    assert.equal(hostRes.status, 200);
    const hostGrant = SfuGrantResponseSchema.parse(await hostRes.json());
    assert.equal(hostGrant.provider, 'cloudflare-realtime');
    assert.equal(hostGrant.canPublishMedia, true);
    assert.equal(hostGrant.canSendInputs, true);
    assert.ok(hostGrant.token.includes('.'));

    // Spectator strictly cannot publish media or send inputs; explicit LiveKit secondary issues HS256 JWT
    const specRes = await app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'SFU01',
        spectatorToken,
        preferredProvider: 'livekit',
      }),
    });
    assert.equal(specRes.status, 200);
    const specGrant = SfuGrantResponseSchema.parse(await specRes.json());
    assert.equal(specGrant.provider, 'livekit');
    assert.equal(specGrant.canPublishMedia, false);
    assert.equal(specGrant.canSendInputs, false);
    assert.equal(specGrant.token.split('.').length, 3);

    // Automatic failover to LiveKit when CF Realtime primary fails
    const failover = setupApp({ cfPrimaryFail: true });
    await failover.app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'SFU02', roomName: 'Failover', mode: 'rollback' }),
    });
    const fbRoom = failover.harness.rooms.get('SFU02')!;
    await fbRoom.handleWsMessage('c1', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    const p2Join = await fbRoom.handleWsMessage('c2', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p2',
      name: 'Bob',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    const p2Token = String(p2Join.reply.reconnectToken);
    const fbRes = await failover.app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'SFU02', reconnectToken: p2Token }),
    });
    assert.equal(fbRes.status, 200);
    const fbGrant = SfuGrantResponseSchema.parse(await fbRes.json());
    assert.equal(fbGrant.provider, 'livekit');
    assert.equal(fbGrant.canPublishMedia, false);
    assert.equal(fbGrant.canSendInputs, true);
    assert.equal(fbGrant.slot, 1);
  });

  it('issues idempotent HMAC upload tokens enforcing D15 3-lifecycle rules and D17 seat/attempt scoping', async () => {
    const { app, harness } = setupApp();
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'UPL01', roomName: 'Upload Room', mode: 'rollback', captureAllowed: true }),
    });
    const roomCtrl = harness.rooms.get('UPL01')!;
    const join = await roomCtrl.handleWsMessage('c1', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    assert.equal(join.ok, true);
    const reconnectToken = String(join.reply.reconnectToken);
    assert.equal((await roomCtrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA })).ok, true);
    const start = await roomCtrl.handleWsMessage('c1', {
      type: 'start-attempt',
      mode: 'rollback',
      delay: 0,
      romSha256: SHA,
      sessionSaveHash: SHA,
    });
    assert.equal(start.ok, true);

    const baseHeader = {
      schemaVersion: 2 as const,
      matchId: 'UPL01-1',
      attemptId: 1,
      coreBuildId: SHA,
      romSha256: SHA,
      sessionSaveHash: SHA,
      delay: 0,
      playerCount: 1,
      coldBoot: true,
      allPlayersConsented: true,
      createdAtIso: '2026-12-03T12:00:00Z',
    };

    // diagnostics without mismatch -> 403 rejected (D15)
    const noMismatch = await app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'UPL01',
        reconnectToken,
        slot: 0,
        seatGeneration: 1,
        idempotencyKey: 'idem-diag-001',
        maxBytes: 1024 * 1024,
        hasMismatch: false,
        anyContributorWithdrawn: false,
        header: { ...baseHeader, lifecycle: 'diagnostics' },
      }),
    });
    assert.equal(noMismatch.status, 403);

    // diagnostics WITH mismatch -> 200 HMAC-signed token + idempotent retry returns identical token
    const diagPayload = JSON.stringify({
      roomId: 'UPL01',
      reconnectToken,
      slot: 0,
      seatGeneration: 1,
      idempotencyKey: 'idem-diag-002',
      maxBytes: 2 * 1024 * 1024,
      hasMismatch: true,
      anyContributorWithdrawn: false,
      header: { ...baseHeader, lifecycle: 'diagnostics' },
    });
    const ok1 = await app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: diagPayload,
    });
    assert.equal(ok1.status, 200);
    const tok1 = UploadTokenResponseSchema.parse(await ok1.json());
    assert.equal(tok1.objectKey, 'diagnostics/UPL01-1/1/trace.knrec.gz');
    assert.equal(tok1.retentionDays, 7);
    assert.equal(tok1.sessionSaveKey, `diagnostics/session-saves/${SHA}.bin.gz`);
    const verified = await verifyUploadToken(tok1.token, SIGN_SECRET, 1_700_000_000);
    assert.equal(verified?.idempotencyKey, 'idem-diag-002');
    assert.equal(verified?.r2Key, 'diagnostics/UPL01-1/1/trace.knrec.gz');

    // Idempotent retry returns exact same token
    const ok2 = await app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: diagPayload,
    });
    assert.equal(ok2.status, 200);
    const tok2 = UploadTokenResponseSchema.parse(await ok2.json());
    assert.equal(tok2.token, tok1.token);

    // Reusing same idempotencyKey with different maxBytes -> 409 Conflict
    const conflict = await app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'UPL01',
        reconnectToken,
        slot: 0,
        seatGeneration: 1,
        idempotencyKey: 'idem-diag-002',
        maxBytes: 4 * 1024 * 1024,
        hasMismatch: true,
        anyContributorWithdrawn: false,
        header: { ...baseHeader, lifecycle: 'diagnostics' },
      }),
    });
    assert.equal(conflict.status, 409);

    // Wrong seatGeneration (seat reassigned) or stale attemptId -> 409 Conflict (D17)
    const staleSeat = await app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'UPL01',
        reconnectToken,
        slot: 0,
        seatGeneration: 99,
        idempotencyKey: 'idem-diag-003',
        maxBytes: 1024,
        hasMismatch: true,
        anyContributorWithdrawn: false,
        header: { ...baseHeader, lifecycle: 'diagnostics' },
      }),
    });
    assert.equal(staleSeat.status, 409);
  });

  it('protects GET /api/v2/admin/rooms with timing-safe bidi-stripped Bearer auth and lockout', async () => {
    const { app, advanceMs } = setupApp();
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'ADM01', roomName: 'Admin Visible', mode: 'rollback' }),
    });

    // Missing or wrong key -> 401
    const r1 = await app.request('https://worker.test/api/v2/admin/rooms', {
      headers: { 'cf-connecting-ip': '203.0.113.10' },
    });
    assert.equal(r1.status, 401);

    const r2 = await app.request('https://worker.test/api/v2/admin/rooms', {
      headers: { 'cf-connecting-ip': '203.0.113.10', Authorization: 'Bearer wrong-key' },
    });
    assert.equal(r2.status, 401);

    // 3rd attempt within lockout window -> 429 even with valid key
    const rLocked = await app.request('https://worker.test/api/v2/admin/rooms', {
      headers: { 'cf-connecting-ip': '203.0.113.10', Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(rLocked.status, 429);

    // Advance past lockout; C1/ASCII control characters in HTTP header stripped cleanly -> 200
    advanceMs(65_000);
    const rOk = await app.request('https://worker.test/api/v2/admin/rooms', {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        Authorization: `Bearer \u0007${ADMIN_KEY}\u009f`,
      },
    });
    assert.equal(rOk.status, 200);
    const body = AdminRoomsResponseSchema.parse(await rOk.json());
    assert.equal(body.rooms.length, 1);
    assert.equal(body.rooms[0]?.roomId, 'ADM01');
  });

  it('runs K6 cron handlers (refresh-neural-predictor & r2-orphan-sweep) and validates Drizzle schema tables', async () => {
    // 1. Drizzle portable D1 schema tables match 0001_v2_expand.sql
    assert.equal(getTableName(coreBuilds), 'core_builds');
    assert.equal(getTableName(krecArtifacts), 'krec_artifacts');
    assert.equal(getTableName(r2DeleteQueue), 'r2_delete_queue');
    assert.equal(getTableName(ogPreviews), 'og_previews');

    // 2. Monday refresh-neural-predictor cron off legacy server/
    let publishedVersion: string | null = 'v1';
    const refreshRes = await runRefreshNeuralPredictor({
      runId: 'run-weights-42',
      nowIso: () => '2026-12-07T06:00:00Z',
      fetchCandidateWeights: async () => ({
        schemaVersion: 2,
        modelVersion: 'v2-2026-12-07',
        trainedAtIso: '2026-12-07T05:30:00Z',
        featureDim: 64,
        weightsSha256: SHA,
      }),
      getPublishedVersion: async () => publishedVersion,
      publishWeights: async (w) => {
        publishedVersion = w.modelVersion;
      },
    });
    assert.equal(refreshRes.ok, true);
    assert.equal(refreshRes.updated, true);
    assert.equal(publishedVersion, 'v2-2026-12-07');
    assert.equal(JobHealthStampSchema.parse(refreshRes.healthStamp).job, 'refresh-neural-predictor');

    // 3. Daily r2-orphan-sweep cron enforces R2-before-D1 + retry queue + orphan sweep
    const ops: string[] = [];
    const nowMs = Date.parse('2026-12-07T04:15:00Z');
    const sweepRes = await runR2OrphanSweep({
      runId: 'run-sweep-99',
      nowMs: () => nowMs,
      listExpiredMatches: async () => [{ matchId: 'm-exp', objectKeys: ['diagnostics/m-exp/1/krec.gz'] }],
      listRetryDeletes: async () => [{ objectKey: 'shared/m-old/1/replay.gz', matchId: 'm-old' }],
      markRetrySucceeded: async (k) => {
        ops.push(`retry-ok:${k}`);
      },
      listR2PrefixObjects: async (prefix) =>
        prefix === 'diagnostics/'
          ? [
              { key: 'diagnostics/known/1/krec.gz', uploadedAtMs: nowMs - 7_200_000 },
              { key: 'diagnostics/orphan/1/krec.gz', uploadedAtMs: nowMs - 7_200_000 },
              { key: 'diagnostics/fresh-inflight/1/krec.gz', uploadedAtMs: nowMs - 60_000 },
            ]
          : [],
      listKnownD1Keys: async () => new Set(['diagnostics/known/1/krec.gz']),
      retentionStorage: {
        async deleteR2Object(key) {
          ops.push(`r2-del:${key}`);
        },
        async enqueueRetryDelete(key) {
          ops.push(`retry-enq:${key}`);
        },
        async deleteD1MatchRows(matchId) {
          ops.push(`d1-del:${matchId}`);
        },
      },
    });
    assert.equal(sweepRes.ok, true);
    assert.equal(sweepRes.expiredMatchesProcessed, 1);
    assert.equal(sweepRes.retriedDeleted, 1);
    assert.equal(sweepRes.orphansDeleted, 1);
    assert.deepEqual(ops, [
      'r2-del:diagnostics/m-exp/1/krec.gz',
      'd1-del:m-exp',
      'r2-del:shared/m-old/1/replay.gz',
      'retry-ok:shared/m-old/1/replay.gz',
      'r2-del:diagnostics/orphan/1/krec.gz',
    ]);
    assert.equal(JobHealthStampSchema.parse(sweepRes.healthStamp).job, 'r2-orphan-sweep');

    // 4. Worker default scheduled entrypoint dispatches cleanly
    let dispatched = false;
    await workerEntry.scheduled({ cron: '15 4 * * *', scheduledTime: nowMs }, {}, undefined, {
      r2OrphanSweep: async () => {
        dispatched = true;
        return sweepRes;
      },
    });
    assert.equal(dispatched, true);

    const directDispatch = await dispatchScheduledCron('0 6 * * 1', {
      refreshNeuralPredictor: async () => refreshRes,
    });
    assert.equal(directDispatch?.ok, true);
  });

  it('defaults public non-password rooms to listed=true, captureAllowed=true and enforces private defaults for passworded rooms', async () => {
    const { app } = setupApp();
    const postRoom = async (body: {
      readonly roomId: string;
      readonly roomName: string;
      readonly listed?: boolean;
      readonly hasPassword?: boolean;
      readonly password?: string;
      readonly captureAllowed?: boolean;
    }) => {
      const res = await app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 201);
      return CreateRoomResponseSchema.parse(await res.json()).view;
    };

    const pub = await postRoom({ roomId: 'PUB01', roomName: 'Public Default' });
    assert.equal(pub.listed, true);
    assert.equal(pub.hasPassword, false);
    assert.equal(pub.captureAllowed, true);

    const optOut = await postRoom({ roomId: 'PUB02', roomName: 'Public OptOut', captureAllowed: false });
    assert.equal(optOut.listed, true);
    assert.equal(optOut.captureAllowed, false);

    const unlisted = await postRoom({ roomId: 'UNL01', roomName: 'Unlisted Default', listed: false });
    assert.equal(unlisted.listed, false);
    assert.equal(unlisted.captureAllowed, false);

    const unlistedCap = await postRoom({
      roomId: 'UNL02',
      roomName: 'Unlisted KREC',
      listed: false,
      captureAllowed: true,
    });
    assert.equal(unlistedCap.listed, false);
    assert.equal(unlistedCap.captureAllowed, true);

    const locked = await postRoom({
      roomId: 'PWD01',
      roomName: 'Private Locked',
      hasPassword: true,
      password: 'hono-room-secret',
      listed: true,
      captureAllowed: true,
    });
    assert.equal(locked.hasPassword, true);
    assert.equal(locked.listed, false);
    assert.equal(locked.captureAllowed, false);

    const list = LobbyListResponseSchema.parse(await (await app.request('https://worker.test/list')).json());
    assert.deepEqual(list.map((r) => r.room_code).sort(), ['PUB01', 'PUB02']);
  });

  it('publishes started_at in Unix seconds on GET /list while playing and clears it on return to lobby', async () => {
    const { app, harness, advanceMs } = setupApp();
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'META01', roomName: 'Meta Room', mode: 'rollback' }),
    });
    const ctrl = harness.rooms.get('META01')!;
    await ctrl.handleWsMessage('c1', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
    advanceMs(5_000);
    const startRes = await ctrl.handleWsMessage('c1', {
      type: 'start-attempt',
      mode: 'rollback',
      delay: 0,
      romSha256: SHA,
      sessionSaveHash: null,
    });
    assert.equal(startRes.ok, true);

    const playingList = LobbyListResponseSchema.parse(await (await app.request('https://worker.test/list')).json());
    assert.equal(playingList[0]?.status, 'playing');
    assert.equal(playingList[0]?.started_at, 1_700_000_005);
    assert.equal(playingList[0]?.frame_url, null);
    assert.equal(playingList[0]?.frame_age_s, null);

    const endRes = await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 });
    assert.equal(endRes.ok, true);
    const lobbyList = LobbyListResponseSchema.parse(await (await app.request('https://worker.test/list')).json());
    assert.equal(lobbyList[0]?.status, 'lobby');
    assert.equal(lobbyList[0]?.started_at, null);
    assert.equal(lobbyList[0]?.frame_url, null);
    assert.equal(lobbyList[0]?.frame_age_s, null);
  });
});
