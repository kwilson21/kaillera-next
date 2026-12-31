import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { DISCONNECT_GRACE_S, LOBBY_OWNER_GRACE_S, SILENT_ROOM_GRACE_S, WIRE_VERSION } from '../../shared/constants.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { hashRoomPassword } from '../../worker/src/auth/password.ts';
import { LobbyDOController } from '../../worker/src/do/lobby-do.ts';
import {
  LOBBY_HEARTBEAT_INTERVAL_MS,
  RoomDO,
  RoomDOController,
  type DurableObjectNamespaceLike,
  type RoomDoEnv,
  type RoomDurableObjectStateLike,
  type RoomSocketAttachment,
  type WorkerWebSocketLike,
} from '../../worker/src/do/room-do.ts';
import {
  createCloudflareDeps,
  createInMemoryR2Bucket,
  createLocalWorkerHarness,
  resetIsolateCachesForTest,
  type CloudflareWorkerEnv,
} from '../../worker/src/http/worker-bindings.ts';
import workerEntry, { createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'codex-fixes-signing-secret-at-least-32-bytes!';
const IP_SALT = 'codex-fixes-ip-hash-salt-at-least-32-bytes!!!';
const ADMIN_KEY = 'codex-fixes-admin-secret-key-2026';
const SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const OTHER_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const JoinTokenReplySchema = z.object({ reconnectToken: z.string().min(1) });
const UploadTokenSchema = z.object({ token: z.string().min(1), objectKey: z.string().min(1) });
const SfuGrantPartialSchema = z.object({
  canPublishMedia: z.boolean(),
  canSendInputs: z.boolean(),
  slot: z.number().int(),
});
const HealthStampPartialSchema = z.object({ job: z.string(), lastConclusion: z.string() });
const PublishedModelSchema = z.object({ modelVersion: z.string() });
const PublicLobbyItemSchema = z.array(z.object({ room_code: z.string() }));
const AdminRoomsSchema = z.object({
  rooms: z.array(z.object({ roomId: z.string(), listed: z.boolean() })),
});
const JwtHeaderSchema = z.object({ alg: z.string(), typ: z.string() });
const LiveKitJwtPayloadSchema = z.object({
  iss: z.string(),
  exp: z.number(),
  video: z.object({
    room: z.string(),
    roomJoin: z.boolean(),
    canPublish: z.boolean(),
    canPublishData: z.boolean(),
    canSubscribe: z.boolean(),
  }),
});

interface MockSocket extends WorkerWebSocketLike {
  readonly sent: string[];
  attachment: RoomSocketAttachment | null;
}

interface FakeRoomDoNamespaceBundle {
  readonly ns: DurableObjectNamespaceLike;
  readonly instances: Map<string, RoomDO>;
  readonly acceptedSockets: WorkerWebSocketLike[];
}

interface CfUpgradeResponse extends Response {
  readonly webSocket?: WorkerWebSocketLike;
}

interface MutableRuntimeGlobals {
  WebSocketPair?: new () => { readonly 0: WorkerWebSocketLike; readonly 1: WorkerWebSocketLike };
  Response: typeof Response;
}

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
        const rows = stmt.all(...bindings).map((r) => toSqlRow(r));
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

function wrapNodeSqliteAsD1(db: DatabaseSync): D1DatabaseLike {
  return {
    prepare(query: string): D1PreparedStatementLike {
      let bound: ReadonlyArray<SqlValue> = [];
      const stmtLike: D1PreparedStatementLike = {
        bind(...values: ReadonlyArray<SqlValue>) {
          bound = values;
          return stmtLike;
        },
        async all() {
          const stmt = db.prepare(query);
          const rows = stmt.all(...bound).map((r) => toSqlRow(r));
          return { results: rows };
        },
        async run() {
          const stmt = db.prepare(query);
          stmt.run(...bound);
          return { success: true };
        },
      };
      return stmtLike;
    },
  };
}

function makeMockSocket(): MockSocket {
  const sent: string[] = [];
  const sock: MockSocket = {
    sent,
    attachment: null,
    send(data: string) {
      sock.sent.push(data);
    },
    close() {},
    serializeAttachment(att: RoomSocketAttachment) {
      sock.attachment = att;
    },
    deserializeAttachment() {
      return sock.attachment;
    },
  };
  return sock;
}

function createFakeRoomDoNamespace(
  tokenSigningSecret: string,
  lobbyCtrl?: LobbyDOController,
): FakeRoomDoNamespaceBundle {
  const instances = new Map<string, RoomDO>();
  const acceptedSockets: WorkerWebSocketLike[] = [];
  const lobbyNs: DurableObjectNamespaceLike | undefined = lobbyCtrl
    ? {
        idFromName(name: string) {
          return { toString: () => name };
        },
        get() {
          return { fetch: (req: Request) => lobbyCtrl.handleFetch(req) };
        },
      }
    : undefined;

  const ns: DurableObjectNamespaceLike = {
    idFromName(name: string) {
      return { toString: () => name };
    },
    get(id) {
      const key = id.toString();
      let roomDo = instances.get(key);
      if (!roomDo) {
        const db = new DatabaseSync(':memory:');
        const sql = wrapNodeSqlite(db);
        const state: RoomDurableObjectStateLike = {
          storage: { sql },
          async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
            return cb();
          },
          acceptWebSocket(ws: WorkerWebSocketLike) {
            acceptedSockets.push(ws);
          },
          getWebSockets() {
            return acceptedSockets;
          },
        };
        const resolvedEnv: RoomDoEnv = lobbyNs
          ? { TOKEN_SIGNING_SECRET: tokenSigningSecret, LOBBY_DO: lobbyNs }
          : { TOKEN_SIGNING_SECRET: tokenSigningSecret };
        roomDo = new RoomDO(state, resolvedEnv);
        instances.set(key, roomDo);
      }
      return {
        fetch: (request: Request) => roomDo.fetch(request),
      };
    },
  };
  return { ns, instances, acceptedSockets };
}

function decodeBase64UrlSchema<T>(segment: string, schema: z.ZodType<T>): T {
  const padded = segment.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (segment.length % 4)) % 4);
  return schema.parse(JSON.parse(Buffer.from(padded, 'base64').toString('utf8')));
}

describe('PR #544 Codex Review Fixes (All 19 Findings)', () => {
  it('Fix #1: RoomDO.fetch() performs real WebSocketPair upgrade, accepts server socket, initializes attachment, and returns 101', async () => {
    const { ns, acceptedSockets } = createFakeRoomDoNamespace(SIGN_SECRET);
    const stub = ns.get(ns.idFromName('WSUP1'));

    // Unallocated room returns 404 even on Upgrade: websocket
    const missingWs = await stub.fetch(new Request('https://room.internal/ws', { headers: { Upgrade: 'websocket' } }));
    assert.equal(missingWs.status, 404);

    // Allocate room cleanly via wire JSON
    const allocRes = await stub.fetch(
      new Request('https://room.internal/allocate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: 'WSUP1',
          roomName: 'WS Upgrade Room',
          mode: 'rollback',
          listed: true,
          hasPassword: false,
          captureAllowed: false,
        }),
      }),
    );
    assert.equal(allocRes.status, 201);

    const globals: MutableRuntimeGlobals = globalThis;
    const origPair = globals.WebSocketPair;
    const origResponse = globals.Response;
    let lastClientSock: WorkerWebSocketLike | null = null;
    let capturedStatus = 0;
    let capturedClientSocket: WorkerWebSocketLike | undefined;

    class MockWebSocketPair {
      readonly 0: WorkerWebSocketLike;
      readonly 1: WorkerWebSocketLike;
      constructor() {
        this[0] = makeMockSocket();
        this[1] = makeMockSocket();
        lastClientSock = this[0];
      }
    }

    const MockCfResponse = new Proxy(origResponse, {
      construct(target, args: [BodyInit | null, (ResponseInit & { readonly webSocket?: WorkerWebSocketLike })?]) {
        const init = args[1];
        if (init?.status === 101 && init.webSocket) {
          capturedStatus = 101;
          capturedClientSocket = init.webSocket;
          const resp = new target(null, { status: 200 });
          Object.defineProperty(resp, 'status', { value: 101 });
          Object.defineProperty(resp, 'webSocket', { value: init.webSocket });
          return resp;
        }
        return Reflect.construct(target, args);
      },
    });

    globals.WebSocketPair = MockWebSocketPair;
    globals.Response = MockCfResponse;
    try {
      const wsRes: CfUpgradeResponse = await stub.fetch(
        new Request('https://worker.test/api/v2/rooms/WSUP1/ws', { headers: { Upgrade: 'websocket' } }),
      );

      assert.equal(wsRes.status, 101);
      assert.equal(capturedStatus, 101);
      assert.equal(capturedClientSocket, lastClientSock);
      assert.equal(wsRes.webSocket, lastClientSock);
      assert.equal(acceptedSockets.length, 1);
      const serverAtt = acceptedSockets[0]?.deserializeAttachment?.();
      assert.ok(serverAtt?.connectionId);
      assert.equal(serverAtt?.joined, false);
    } finally {
      if (origPair === undefined) delete globals.WebSocketPair;
      else globals.WebSocketPair = origPair;
      globals.Response = origResponse;
    }
  });

  it('Fix #2: RoomDOController hydrates room, seats, roomOwnerId, attemptId, and activeSeals from SQLite on cold start', async () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);
    let clockMs = 10_000;

    const first = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql, nowMs: () => clockMs });
    await first.allocateRoom({
      roomId: 'COLD1',
      roomName: 'Cold Start Room',
      gameTitle: 'SSB64',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
      nowMs: clockMs,
    });
    for (const [pid, name] of [
      ['p1', 'Alice'],
      ['p2', 'Bob'],
      ['p3', 'Carol'],
    ] as const) {
      const j = await first.handleWsMessage(
        `c-${pid}`,
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid,
          name,
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
        },
        clockMs,
      );
      assert.equal(j.ok, true);
      const r = await first.handleWsMessage(`c-${pid}`, { type: 'rom-ready', ready: true, sha256: SHA }, clockMs);
      assert.equal(r.ok, true);
    }
    const started = await first.handleWsMessage(
      'c-p1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: SHA, sessionSaveHash: null },
      clockMs,
    );
    assert.equal(started.ok, true);

    clockMs = 15_000;
    await first.handleSocketClose('c-p3', clockMs);
    clockMs = 15_000 + DISCONNECT_GRACE_S * 1000;
    await first.handleAlarm(clockMs);
    const p1Report = await first.handleWsMessage(
      'c-p1',
      { type: 'seal-report', attemptId: 1, departedSlot: 2, highestContiguousFrame: 500 },
      clockMs + 500,
    );
    assert.equal(p1Report.ok, true);
    assert.equal(p1Report.reply.finalizedSealFrame, null);
    const versionBeforeEviction = first.getDomain()!.roomVersion;

    const rehydrated = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql, nowMs: () => clockMs + 600 });
    assert.equal(rehydrated.isAllocated(), true);
    const view = await rehydrated.getView(clockMs + 600);
    assert.ok(view);
    assert.equal(view.roomId, 'COLD1');
    assert.equal(view.roomVersion, versionBeforeEviction);
    assert.equal(view.roomOwnerId, 'p1');
    assert.equal(view.attemptId, 1);
    assert.equal(view.seats[0]?.pid, 'p1');
    assert.equal(view.seats[1]?.pid, 'p2');
    assert.equal(view.seats[2]?.pid, 'p3');

    const hydratedSeal = rehydrated.getDomain()?.activeSeals.get(2);
    assert.ok(hydratedSeal);
    assert.equal(hydratedSeal.reports.get(0), 500);
    assert.equal(hydratedSeal.finalizedSealFrame, null);

    rehydrated.restoreSocketAttachment({
      connectionId: 'c-p2',
      pid: 'p2',
      role: 'player',
      slot: 1,
      seatGeneration: 1,
      joined: true,
    });
    const p2Report = await rehydrated.handleWsMessage(
      'c-p2',
      { type: 'seal-report', attemptId: 1, departedSlot: 2, highestContiguousFrame: 512 },
      clockMs + 800,
    );
    assert.equal(p2Report.ok, true);
    assert.equal(p2Report.reply.finalizedSealFrame, 513);

    db.close();
  });

  it('Fix #3 & #9 & #8: workerEntry.fetch preserves AdminAuthGuard + upload idempotency across fetches, strips nowMs on /allocate, and rejects duplicate roomId with 409', async () => {
    resetIsolateCachesForTest();
    const lobbyCtrl = new LobbyDOController();
    const { ns: roomNs, instances } = createFakeRoomDoNamespace(SIGN_SECRET, lobbyCtrl);
    const lobbyNs: DurableObjectNamespaceLike = {
      idFromName(name: string) {
        return { toString: () => name };
      },
      get() {
        return { fetch: (req: Request) => lobbyCtrl.handleFetch(req) };
      },
    };
    const bucket = createInMemoryR2Bucket();
    const makeEnv = (): CloudflareWorkerEnv => ({
      TOKEN_SIGNING_SECRET: SIGN_SECRET,
      IP_HASH_SALT: IP_SALT,
      ADMIN_KEY,
      ALLOWED_WS_ORIGINS: 'https://kaillera.test',
      ROOM_DO: roomNs,
      LOBBY_DO: lobbyNs,
      KREC_BUCKET: bucket,
    });

    const create1 = await workerEntry.fetch(
      new Request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'WIRE1', roomName: 'Wire Room', mode: 'rollback', captureAllowed: true }),
      }),
      makeEnv(),
    );
    assert.equal(create1.status, 201);

    const createDup = await workerEntry.fetch(
      new Request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'WIRE1', roomName: 'Overwrite Attempt', mode: 'rollback' }),
      }),
      makeEnv(),
    );
    assert.equal(createDup.status, 409);
    assert.deepEqual(await createDup.json(), { error: 'room_already_exists' });

    for (let i = 0; i < 5; i += 1) {
      const fail = await workerEntry.fetch(
        new Request('https://worker.test/api/v2/admin/rooms', {
          headers: { 'cf-connecting-ip': '198.51.100.7', Authorization: 'Bearer wrong' },
        }),
        makeEnv(),
      );
      assert.equal(fail.status, 401);
    }
    const locked = await workerEntry.fetch(
      new Request('https://worker.test/api/v2/admin/rooms', {
        headers: { 'cf-connecting-ip': '198.51.100.7', Authorization: `Bearer ${ADMIN_KEY}` },
      }),
      makeEnv(),
    );
    assert.equal(locked.status, 429);

    const roomDo = instances.get('WIRE1')!;
    const sock = makeMockSocket();
    await roomDo.webSocketMessage(
      sock,
      JSON.stringify({
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      }),
    );
    const joinReply = JoinTokenReplySchema.parse(JSON.parse(sock.sent[0]!));
    await roomDo.webSocketMessage(sock, JSON.stringify({ type: 'rom-ready', ready: true, sha256: SHA }));
    await roomDo.webSocketMessage(
      sock,
      JSON.stringify({ type: 'start-attempt', mode: 'rollback', delay: 0, romSha256: SHA, sessionSaveHash: null }),
    );

    const uploadReqBody = {
      roomId: 'WIRE1',
      reconnectToken: joinReply.reconnectToken,
      idempotencyKey: 'idem-isolate-001',
      maxBytes: 4096,
      hasMismatch: true,
      anyContributorWithdrawn: false,
      header: {
        schemaVersion: 2,
        lifecycle: 'diagnostics',
        matchId: 'WIRE1-1',
        attemptId: 1,
        coreBuildId: SHA,
        romSha256: SHA,
        sessionSaveHash: null,
        delay: 0,
        playerCount: 1,
        coldBoot: true,
        allPlayersConsented: true,
        createdAtIso: '2026-12-03T12:00:00Z',
      },
    };
    const u1 = await workerEntry.fetch(
      new Request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(uploadReqBody),
      }),
      makeEnv(),
    );
    assert.equal(u1.status, 200);
    const tok1 = UploadTokenSchema.parse(await u1.json());

    const u2 = await workerEntry.fetch(
      new Request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(uploadReqBody),
      }),
      makeEnv(),
    );
    assert.equal(u2.status, 200);
    const tok2 = UploadTokenSchema.parse(await u2.json());
    assert.equal(tok2.token, tok1.token);

    const uConflict = await workerEntry.fetch(
      new Request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...uploadReqBody, maxBytes: 8192 }),
      }),
      makeEnv(),
    );
    assert.equal(uConflict.status, 409);

    const cfDeps = createCloudflareDeps(makeEnv());
    const allocated = await cfDeps.rooms.allocateRoom({
      roomId: 'WIRE2',
      roomName: 'Strip NowMs',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 123_456,
    });
    assert.equal(allocated.roomId, 'WIRE2');

    let clock = 1000;
    const closedCtrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, nowMs: () => clock });
    await closedCtrl.allocateRoom({
      roomId: 'REUSE1',
      roomName: 'Old',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: clock,
    });
    clock += SILENT_ROOM_GRACE_S * 1000;
    const reopened = await closedCtrl.allocateRoom({
      roomId: 'REUSE1',
      roomName: 'New',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: clock,
    });
    assert.equal(reopened.state, 'lobby');
  });

  it('Fix #4, #5 & #16: authenticates SFU + upload tokens against authoritative RoomDO seats and serves PUT /api/v2/uploads', async () => {
    let clockMs = 1_700_000_000_000;
    const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });
    const sfuBroker = new SfuCredentialBroker({
      primaryProvider: 'livekit',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      livekitEndpoint: 'wss://lk.test',
      livekitApiKey: 'lk-key',
      livekitApiSecret: 'lk-secret-at-least-32-bytes-long!!',
      nowSec: () => Math.floor(clockMs / 1000),
    });
    const app = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker,
      krecBucket: harness.krecBucket,
      allowedWsOrigins: ['https://kaillera.test'],
      nowMs: () => clockMs,
      uploadTokenTtlSec: 60,
    });

    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'AUTH1', roomName: 'Auth Room', mode: 'streaming', captureAllowed: false }),
    });
    const ctrl = harness.rooms.get('AUTH1')!;
    const p1 = await ctrl.handleWsMessage('c1', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p1',
      name: 'Host',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    const p2 = await ctrl.handleWsMessage('c2', {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'p2',
      name: 'Guest',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    const p1Tok = String(p1.reply.reconnectToken);
    const p2Tok = String(p2.reply.reconnectToken);
    await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
    await ctrl.handleWsMessage('c1', {
      type: 'start-attempt',
      mode: 'streaming',
      delay: 2,
      romSha256: SHA,
      sessionSaveHash: null,
    });

    assert.equal(
      (
        await app.request('https://worker.test/api/v2/sfu/credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId: 'AUTH1' }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/sfu/credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId: 'AUTH1', reconnectToken: p2Tok, role: 'host' }),
        })
      ).status,
      400,
    );
    const p2Sfu = await app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'AUTH1', reconnectToken: p2Tok }),
    });
    assert.equal(p2Sfu.status, 200);
    const p2Grant = SfuGrantPartialSchema.parse(await p2Sfu.json());
    assert.equal(p2Grant.canPublishMedia, false);
    assert.equal(p2Grant.canSendInputs, true);
    assert.equal(p2Grant.slot, 1);

    const fakeSpec = await app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'AUTH1', spectatorPid: 'not-joined' }),
    });
    assert.equal(fakeSpec.status, 401);

    const baseHeader = {
      schemaVersion: 2 as const,
      matchId: 'AUTH1-1',
      attemptId: 1,
      coreBuildId: SHA,
      romSha256: SHA,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: true,
      createdAtIso: '2026-12-03T12:00:00Z',
    };
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/uploads/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            roomId: 'AUTH1',
            slot: 0,
            idempotencyKey: 'idem-unauth-01',
            maxBytes: 1024,
            hasMismatch: true,
            anyContributorWithdrawn: false,
            header: { ...baseHeader, lifecycle: 'diagnostics' },
          }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/uploads/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            roomId: 'AUTH1',
            reconnectToken: p2Tok,
            slot: 0,
            idempotencyKey: 'idem-wrong-slot',
            maxBytes: 1024,
            hasMismatch: true,
            anyContributorWithdrawn: false,
            header: { ...baseHeader, lifecycle: 'diagnostics' },
          }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/uploads/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            roomId: 'AUTH1',
            reconnectToken: p1Tok,
            idempotencyKey: 'idem-wrong-rom',
            maxBytes: 1024,
            hasMismatch: true,
            anyContributorWithdrawn: false,
            header: { ...baseHeader, romSha256: OTHER_SHA, lifecycle: 'diagnostics' },
          }),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/uploads/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            roomId: 'AUTH1',
            reconnectToken: p1Tok,
            idempotencyKey: 'idem-forged-consent',
            maxBytes: 1024,
            hasMismatch: false,
            anyContributorWithdrawn: false,
            header: { ...baseHeader, lifecycle: 'shared' },
          }),
        })
      ).status,
      403,
    );

    const tokRes = await app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId: 'AUTH1',
        reconnectToken: p1Tok,
        idempotencyKey: 'idem-e2e-upload',
        maxBytes: 16,
        hasMismatch: true,
        anyContributorWithdrawn: false,
        header: { ...baseHeader, lifecycle: 'diagnostics' },
      }),
    });
    assert.equal(tokRes.status, 200);
    const issued = UploadTokenSchema.parse(await tokRes.json());

    const payloadBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const putOk = await app.request('https://worker.test/api/v2/uploads', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${issued.token}`, 'Content-Type': 'application/gzip' },
      body: payloadBytes,
    });
    assert.equal(putOk.status, 201);
    const stored = harness.krecBucket.objects.get(issued.objectKey);
    assert.ok(stored);
    assert.deepEqual(Array.from(stored.bytes), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(stored.customMetadata?.['roomId'], 'AUTH1');

    const putKeyedOk = await app.request(`https://worker.test/api/v2/uploads/${issued.objectKey}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${issued.token}` },
      body: new Uint8Array([9, 10]),
    });
    assert.equal(putKeyedOk.status, 201);

    const putWrongKey = await app.request('https://worker.test/api/v2/uploads/diagnostics/other/1/krec.gz', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${issued.token}` },
      body: new Uint8Array([1, 2]),
    });
    assert.equal(putWrongKey.status, 403);

    const putOversized = await app.request('https://worker.test/api/v2/uploads', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${issued.token}` },
      body: new Uint8Array(32),
    });
    assert.equal(putOversized.status, 413);

    const putTampered = await app.request('https://worker.test/api/v2/uploads', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${issued.token}tampered` },
      body: new Uint8Array([1, 2]),
    });
    assert.equal(putTampered.status, 401);

    clockMs += 65_000;
    const putExpired = await app.request('https://worker.test/api/v2/uploads', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${issued.token}` },
      body: new Uint8Array([1, 2]),
    });
    assert.equal(putExpired.status, 401);
  });

  it('Fix #6: production workerEntry.scheduled wires live R2/D1 adapters and writes K6 health stamps', async () => {
    const nowMs = Date.parse('2026-12-07T04:15:00Z');
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE krec_artifacts (
        artifact_id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        attempt_id INTEGER NOT NULL,
        lifecycle TEXT NOT NULL,
        object_key TEXT NOT NULL UNIQUE,
        session_save_key TEXT,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE r2_delete_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        object_key TEXT NOT NULL UNIQUE,
        match_id TEXT NOT NULL,
        last_error TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        next_retry_at TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO krec_artifacts (artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('a1', 'm-expired', 1, 'diagnostics', 'diagnostics/m-expired/1/krec.gz', null, '2026-12-01T00:00:00Z');
    db.prepare(
      `INSERT INTO krec_artifacts (artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('a2', 'm-active', 1, 'diagnostics', 'diagnostics/m-active/1/krec.gz', null, '2026-12-30T00:00:00Z');
    db.prepare(`INSERT INTO r2_delete_queue (object_key, match_id, next_retry_at) VALUES (?, ?, ?)`).run(
      'shared/m-retry/1/replay.gz',
      'm-retry',
      '2026-12-01T00:00:00Z',
    );

    let bucketClock = nowMs - 7_200_000;
    const bucket = createInMemoryR2Bucket(() => bucketClock);
    await bucket.put('diagnostics/m-expired/1/krec.gz', new Uint8Array([1]));
    await bucket.put('diagnostics/m-active/1/krec.gz', new Uint8Array([2]));
    await bucket.put('diagnostics/orphan/1/krec.gz', new Uint8Array([3]));
    await bucket.put('shared/m-retry/1/replay.gz', new Uint8Array([4]));
    await bucket.put(
      'models/neural-predictor/candidate.json',
      JSON.stringify({
        schemaVersion: 2,
        modelVersion: 'v2-live-2026-12-07',
        trainedAtIso: '2026-12-07T03:00:00Z',
        featureDim: 64,
        weightsSha256: SHA,
      }),
    );

    const d1 = wrapNodeSqliteAsD1(db);
    bucketClock = nowMs;

    await workerEntry.scheduled({ cron: '15 4 * * *', scheduledTime: nowMs }, { DB: d1, KREC_BUCKET: bucket });

    assert.equal(bucket.objects.has('diagnostics/m-expired/1/krec.gz'), false);
    assert.equal(bucket.objects.has('diagnostics/orphan/1/krec.gz'), false);
    assert.equal(bucket.objects.has('shared/m-retry/1/replay.gz'), false);
    assert.equal(bucket.objects.has('diagnostics/m-active/1/krec.gz'), true);
    const remainingArtifacts = db.prepare('SELECT match_id FROM krec_artifacts').all();
    assert.equal(remainingArtifacts.length, 1);
    const sweepStampObj = await bucket.get('health-stamps/r2-orphan-sweep.json');
    assert.ok(sweepStampObj);
    const sweepStamp = HealthStampPartialSchema.parse(JSON.parse(await sweepStampObj.text!()));
    assert.equal(sweepStamp.job, 'r2-orphan-sweep');
    assert.equal(sweepStamp.lastConclusion, 'success');

    await workerEntry.scheduled({ cron: '0 6 * * 1', scheduledTime: nowMs }, { DB: d1, KREC_BUCKET: bucket });
    const publishedObj = await bucket.get('models/neural-predictor/published.json');
    assert.ok(publishedObj);
    const published = PublishedModelSchema.parse(JSON.parse(await publishedObj.text!()));
    assert.equal(published.modelVersion, 'v2-live-2026-12-07');
    const refreshStampObj = await bucket.get('health-stamps/refresh-neural-predictor.json');
    assert.ok(refreshStampObj);
    const refreshStamp = HealthStampPartialSchema.parse(JSON.parse(await refreshStampObj.text!()));
    assert.equal(refreshStamp.lastConclusion, 'success');

    db.close();
  });

  it('Fix #7 & #17: active rooms stay alive in LobbyDO via 60s heartbeat alarms and expired owner-grace never tight-loops', async () => {
    let clockMs = 10_000;
    const alarms: number[] = [];
    const lobby = new LobbyDOController({ nowMs: () => clockMs });
    const room = new RoomDOController({
      tokenSigningSecret: SIGN_SECRET,
      lobby,
      storage: {
        async setAlarm(ts: number) {
          alarms.push(ts);
        },
      },
      nowMs: () => clockMs,
    });

    await room.allocateRoom({
      roomId: 'HB001',
      roomName: 'Long Match',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: clockMs,
    });
    await room.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      clockMs,
    );
    await room.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA }, clockMs);
    await room.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 0, romSha256: SHA, sessionSaveHash: null },
      clockMs,
    );

    assert.equal(alarms[alarms.length - 1], clockMs + LOBBY_HEARTBEAT_INTERVAL_MS);

    for (let step = 0; step < 3; step += 1) {
      clockMs += LOBBY_HEARTBEAT_INTERVAL_MS;
      const res = await room.handleAlarm(clockMs);
      assert.equal(res.heartbeatPublished, true);
      assert.equal(lobby.getList(clockMs).length, 1);
      assert.equal(lobby.getList(clockMs)[0]?.room_code, 'HB001');
    }

    let clock2 = 1_000;
    const alarms2: number[] = [];
    const soloRoom = new RoomDOController({
      tokenSigningSecret: SIGN_SECRET,
      storage: {
        async setAlarm(ts: number) {
          alarms2.push(ts);
        },
      },
      nowMs: () => clock2,
    });
    await soloRoom.allocateRoom({
      roomId: 'OWN01',
      roomName: 'Owner Grace Test',
      mode: 'rollback',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: clock2,
    });
    await soloRoom.handleWsMessage(
      'c-own',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Solo',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      clock2,
    );
    clock2 = 2_000;
    await soloRoom.handleSocketClose('c-own', clock2);
    assert.equal(alarms2[alarms2.length - 1], 2_000 + LOBBY_OWNER_GRACE_S * 1000);

    clock2 = 2_000 + LOBBY_OWNER_GRACE_S * 1000;
    await soloRoom.handleAlarm(clock2);
    const nextAfterGrace = alarms2[alarms2.length - 1];
    assert.equal(nextAfterGrace, 2_000 + DISCONNECT_GRACE_S * 1000);
    assert.ok(nextAfterGrace! > clock2);
  });

  it('Fix #10, #11, #12 & #19: enforces reconnect tokens on seat reclaim, rejects superseded sockets & double-joins, broadcasts settled results, caps spectators at 16', async () => {
    const room = new RoomDOController({ tokenSigningSecret: SIGN_SECRET });
    await room.allocateRoom({
      roomId: 'SEC01',
      roomName: 'Security Room',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });

    const j1 = await room.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      1000,
    );
    assert.equal(j1.ok, true);
    const p1Token = String(j1.reply.reconnectToken);

    const dupJoin = await room.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p-ghost',
        name: 'Ghost',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      1050,
    );
    assert.equal(dupJoin.ok, false);
    assert.equal(dupJoin.reply.code, 'already_joined');
    assert.equal(room.getDomain()?.seats[1]?.pid, null);

    const hijack = await room.handleWsMessage(
      'c-attacker',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Attacker',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      1100,
    );
    assert.equal(hijack.ok, false);
    assert.equal(hijack.reply.code, 'reconnect_token_required');

    const reconnected = await room.handleWsMessage(
      'c1-new',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        reconnectToken: p1Token,
        capabilities: [],
      },
      1200,
    );
    assert.equal(reconnected.ok, true);

    const j2 = await room.handleWsMessage(
      'c2',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p2',
        name: 'Bob',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      1250,
    );
    assert.equal(j2.ok, true);
    await room.handleWsMessage('c1-new', { type: 'rom-ready', ready: true, sha256: SHA }, 1260);
    await room.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: SHA }, 1260);

    const supStart = await room.handleWsMessage(
      'c1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: SHA, sessionSaveHash: null },
      1300,
    );
    assert.equal(supStart.ok, false);
    assert.equal(supStart.reply.code, 'superseded_connection');

    const started = await room.handleWsMessage(
      'c1-new',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: SHA, sessionSaveHash: null },
      1350,
    );
    assert.equal(started.ok, true);

    const supSeal = await room.handleWsMessage(
      'c1',
      { type: 'seal-report', attemptId: 1, departedSlot: 1, highestContiguousFrame: 10 },
      1400,
    );
    assert.equal(supSeal.ok, false);
    assert.equal(supSeal.reply.code, 'superseded_connection');

    const supResult = await room.handleWsMessage(
      'c1',
      { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 100 },
      1450,
    );
    assert.equal(supResult.ok, false);
    assert.equal(supResult.reply.code, 'superseded_connection');

    const supLeave = await room.handleWsMessage('c1', { type: 'leave' }, 1500);
    assert.equal(supLeave.ok, false);
    assert.equal(supLeave.reply.code, 'superseded_connection');
    assert.equal(room.getDomain()?.seats[0]?.connected, true);

    const r1 = await room.handleWsMessage(
      'c1-new',
      { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 500 },
      1600,
    );
    assert.equal(r1.ok, true);
    assert.equal(
      r1.broadcasts.some((b) => b.type === 'match-result-settled'),
      false,
    );

    const r2 = await room.handleWsMessage(
      'c2',
      { type: 'match-result', attemptId: 1, winnerSlot: 0, finalFrame: 500 },
      1650,
    );
    assert.equal(r2.ok, true);
    assert.ok(
      r2.broadcasts.some(
        (b) => b.type === 'match-result-settled' && b.status === 'settled' && b.winnerSlot === 0 && b.attemptId === 1,
      ),
    );

    await room.handleWsMessage('c1-new', { type: 'end-attempt', attemptId: 1 }, 1680);
    await room.handleWsMessage(
      'c1-new',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: SHA, sessionSaveHash: null },
      1700,
    );
    await room.handleWsMessage('c1-new', { type: 'match-result', attemptId: 2, winnerSlot: 0, finalFrame: 600 }, 1750);
    const conflictRes = await room.handleWsMessage(
      'c2',
      { type: 'match-result', attemptId: 2, winnerSlot: 1, finalFrame: 600 },
      1800,
    );
    assert.ok(
      conflictRes.broadcasts.some(
        (b) =>
          b.type === 'match-result-settled' &&
          b.status === 'unconfirmed-conflict' &&
          b.winnerSlot === null &&
          b.attemptId === 2,
      ),
    );

    for (let i = 1; i <= 16; i += 1) {
      const s = await room.handleWsMessage(
        `c-spec-${i}`,
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: `spec-${i}`,
          name: `Spec ${i}`,
          role: 'spectator',
          sfuOnlyPreferred: false,
          capabilities: [],
        },
        2000 + i,
      );
      assert.equal(s.ok, true);
    }
    const spec17 = await room.handleWsMessage(
      'c-spec-17',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'spec-17',
        name: 'Spec 17',
        role: 'spectator',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      2020,
    );
    assert.equal(spec17.ok, false);
    assert.equal(spec17.reply.code, 'spectator_capacity_reached');
  });

  it('Fix #13: SFU broker issues valid HS256 LiveKit JWTs, calls CF Realtime API, fails over on error, and fails closed when unconfigured', async () => {
    const unconfigured = new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' });
    await assert.rejects(
      () => unconfigured.issueGrant({ roomId: 'R1', attemptId: 1, slot: 0, role: 'host' }),
      /not configured/,
    );

    let seenUrl = '';
    let seenAuth = '';
    const cfBroker = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-42',
      cfRealtimeApiToken: 'cf-secret-token',
      fetchFn: async (input, init) => {
        seenUrl = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        seenAuth = headers.get('authorization') ?? '';
        return Response.json({ sessionId: 'cf-session-99' }, { status: 200 });
      },
    });
    const cfGrant = await cfBroker.issueGrant({ roomId: 'R1', attemptId: 2, slot: 0, role: 'host' }, { nowSec: 1000 });
    assert.equal(seenUrl, 'https://rtc.live.cloudflare.com/v1/apps/app-42/sessions/new');
    assert.equal(seenAuth, 'Bearer cf-secret-token');
    assert.equal(cfGrant.provider, 'cloudflare-realtime');
    assert.equal(cfGrant.token, 'cf-session-99');

    const lkSecret = 'livekit-hmac-secret-32-bytes-minimum!';
    const failoverBroker = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-42',
      cfRealtimeApiToken: 'cf-secret-token',
      livekitEndpoint: 'wss://lk.example',
      livekitApiKey: 'APIkey123',
      livekitApiSecret: lkSecret,
      fetchFn: async () => new Response('upstream error', { status: 503 }),
    });
    const lkGrant = await failoverBroker.issueGrant(
      { roomId: 'R1', attemptId: 2, slot: 0, role: 'host' },
      { nowSec: 1_700_000_000 },
    );
    assert.equal(lkGrant.provider, 'livekit');
    const parts = lkGrant.token.split('.');
    assert.equal(parts.length, 3);
    const header = decodeBase64UrlSchema(parts[0]!, JwtHeaderSchema);
    const payload = decodeBase64UrlSchema(parts[1]!, LiveKitJwtPayloadSchema);
    assert.deepEqual(header, { alg: 'HS256', typ: 'JWT' });
    assert.equal(payload.iss, 'APIkey123');
    assert.equal(payload.exp, 1_700_003_600);
    assert.equal(payload.video.room, 'R1:2');
    assert.equal(payload.video.roomJoin, true);
    assert.equal(payload.video.canPublish, true);
    assert.equal(payload.video.canPublishData, true);
    assert.equal(payload.video.canSubscribe, true);

    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(lkSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const sigPadded =
      parts[2]!.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (parts[2]!.length % 4)) % 4);
    const sigBytes = new Uint8Array(Buffer.from(sigPadded, 'base64'));
    const verified = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    assert.equal(verified, true);
  });

  it('Fix #14, #15 & #18: fails closed when ENVIRONMENT or ALLOWED_WS_ORIGINS omitted, and includes unlisted rooms in admin directory', async () => {
    const prodDefaultDeps = createCloudflareDeps({});
    assert.equal(prodDefaultDeps.isProd, true);
    assert.throws(() => createWorkerApp(prodDefaultDeps), /TOKEN_SIGNING_SECRET/);

    const stagingDeps = createCloudflareDeps({ ENVIRONMENT: 'staging' });
    assert.equal(stagingDeps.isProd, true);
    assert.throws(() => createWorkerApp(stagingDeps), /TOKEN_SIGNING_SECRET/);

    assert.equal(createCloudflareDeps({ ENVIRONMENT: 'development' }).isProd, false);
    assert.equal(createCloudflareDeps({ ENVIRONMENT: 'test' }).isProd, false);

    const harness = createLocalWorkerHarness(SIGN_SECRET);
    const appNoOrigins = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
    });
    await appNoOrigins.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'PUB01', roomName: 'Public Room', mode: 'rollback', listed: true }),
    });
    await appNoOrigins.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'PRIV1', roomName: 'Private Unlisted', mode: 'rollback', listed: false }),
    });

    const wsBlocked = await appNoOrigins.request('https://worker.test/api/v2/rooms/PUB01/ws', {
      headers: { Origin: 'https://kaillera.test', Upgrade: 'websocket' },
    });
    assert.equal(wsBlocked.status, 403);

    const publicList = PublicLobbyItemSchema.parse(
      await (await appNoOrigins.request('https://worker.test/list')).json(),
    );
    assert.deepEqual(
      publicList.map((r) => r.room_code),
      ['PUB01'],
    );

    const adminRes = await appNoOrigins.request('https://worker.test/api/v2/admin/rooms', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(adminRes.status, 200);
    const adminBody = AdminRoomsSchema.parse(await adminRes.json());
    assert.equal(adminBody.rooms.length, 2);
    assert.deepEqual(
      adminBody.rooms.map((r) => ({ roomId: r.roomId, listed: r.listed })),
      [
        { roomId: 'PRIV1', listed: false },
        { roomId: 'PUB01', listed: true },
      ],
    );
  });

  it('SEC-002 & SEC-003a: gates broadcasts on joined auth and closes >16 KiB WS frames before JSON.parse', async () => {
    const { ns, instances, acceptedSockets } = createFakeRoomDoNamespace(SIGN_SECRET);
    const stub = ns.get(ns.idFromName('AUTHBC1'));
    await stub.fetch(
      new Request('https://room.internal/allocate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: 'AUTHBC1',
          roomName: 'Auth BC',
          mode: 'rollback',
          listed: true,
          hasPassword: false,
          captureAllowed: false,
        }),
      }),
    );
    const roomDo = instances.get('AUTHBC1')!;
    const attBase = { role: 'player' as const, slot: null, seatGeneration: 0 };
    const unjoined = makeMockSocket();
    unjoined.serializeAttachment?.({ ...attBase, connectionId: 'c-u', pid: '', joined: false });
    const noPid = makeMockSocket();
    noPid.serializeAttachment?.({ ...attBase, connectionId: 'c-n', pid: '', joined: true });
    const noAtt = makeMockSocket();
    const joined = makeMockSocket();
    acceptedSockets.push(unjoined, noPid, noAtt, joined);
    await roomDo.webSocketMessage(
      joined,
      JSON.stringify({
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      }),
    );
    joined.sent.length = 0;
    await roomDo.webSocketMessage(joined, JSON.stringify({ type: 'rom-ready', ready: true, sha256: SHA }));
    assert.equal(unjoined.sent.length, 0);
    assert.equal(noPid.sent.length, 0);
    assert.equal(noAtt.sent.length, 0);
    assert.ok(joined.sent.some((m) => m.includes('"type":"room-view"')));

    const origParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = (...args: Parameters<typeof JSON.parse>) => {
      parseCalls += 1;
      return origParse(...args);
    };
    try {
      for (const payload of ['a'.repeat(16_385), 'é'.repeat(9_000), new ArrayBuffer(16_385)]) {
        const closed: Array<{ code: number | undefined; reason: string | undefined }> = [];
        const ws: MockSocket = {
          ...makeMockSocket(),
          close: (code?: number, reason?: string) => {
            closed.push({ code, reason });
          },
        };
        await roomDo.webSocketMessage(ws, payload);
        assert.deepEqual(closed, [{ code: 1009, reason: 'Message too large' }]);
        assert.equal(ws.sent.length, 0);
        assert.equal(parseCalls, 0);
      }
    } finally {
      JSON.parse = origParse;
    }
  });

  it('SEC-003b: throttles failed room password joins per IP for 5m without invoking PBKDF2 while locked out', async () => {
    const digest = await hashRoomPassword('correct-horse');
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET });
    let clockMs = 10_000;
    await ctrl.allocateRoom({
      roomId: 'THROT1',
      roomName: 'Throttle',
      mode: 'rollback',
      listed: false,
      hasPassword: true,
      captureAllowed: false,
      passwordHash: digest.hashHex,
      passwordSalt: digest.saltHex,
      nowMs: clockMs,
    });
    const join = (pid: string, password: string) => ({
      type: 'join' as const,
      wireVersion: 2 as const,
      pid,
      name: pid,
      role: 'player' as const,
      sfuOnlyPreferred: false,
      capabilities: [],
      password,
    });
    const origDerive = crypto.subtle.deriveBits.bind(crypto.subtle);
    let deriveCalls = 0;
    crypto.subtle.deriveBits = (...args: Parameters<typeof crypto.subtle.deriveBits>) => {
      deriveCalls += 1;
      return origDerive(...args);
    };
    try {
      for (let i = 1; i <= 5; i += 1) {
        const res = await ctrl.handleWsMessage(`c-${i}`, join(`p${i}`, 'wrong'), clockMs + i, '203.0.113.10');
        assert.equal(res.ok, false);
        assert.equal(res.reply.code, 'INVALID_PASSWORD');
      }
      assert.equal(deriveCalls, 5);
      deriveCalls = 0;
      const locked = await ctrl.handleWsMessage('c-6', join('p6', 'correct-horse'), clockMs + 6, '203.0.113.10');
      assert.equal(locked.ok, false);
      assert.equal(locked.reply.code, 'RATE_LIMITED');
      assert.equal(deriveCalls, 0);
      assert.equal(
        (await ctrl.handleWsMessage('c-other', join('po', 'correct-horse'), clockMs + 7, '203.0.113.20')).ok,
        true,
      );
      assert.equal(deriveCalls, 1);
      clockMs += 300_005;
      assert.equal((await ctrl.handleWsMessage('c-7', join('p7', 'correct-horse'), clockMs, '203.0.113.10')).ok, true);
    } finally {
      crypto.subtle.deriveBits = origDerive;
    }
  });

  it('SEC-003b: prevents concurrent join burst TOCTOU from bypassing the 5-attempt per-IP password throttle', async () => {
    const digest = await hashRoomPassword('correct-horse');
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET });
    const clockMs = 10_000;
    await ctrl.allocateRoom({
      roomId: 'THROT2',
      roomName: 'Throttle Burst',
      mode: 'rollback',
      listed: false,
      hasPassword: true,
      captureAllowed: false,
      passwordHash: digest.hashHex,
      passwordSalt: digest.saltHex,
      nowMs: clockMs,
    });
    const join = (pid: string, password: string) => ({
      type: 'join' as const,
      wireVersion: 2 as const,
      pid,
      name: pid,
      role: 'player' as const,
      sfuOnlyPreferred: false,
      capabilities: [],
      password,
    });
    const origDerive = crypto.subtle.deriveBits.bind(crypto.subtle);
    let deriveCalls = 0;
    crypto.subtle.deriveBits = (...args: Parameters<typeof crypto.subtle.deriveBits>) => {
      deriveCalls += 1;
      return origDerive(...args);
    };
    try {
      const results = await Promise.all([
        ...Array.from({ length: 5 }, (_, i) =>
          ctrl.handleWsMessage(`c-${i}`, join(`p${i}`, 'wrong'), clockMs, '203.0.113.10'),
        ),
        ctrl.handleWsMessage('c-5', join('p5', 'correct-horse'), clockMs, '203.0.113.10'),
      ]);
      const invalid = results.filter((r) => !r.ok && r.reply.code === 'INVALID_PASSWORD');
      const rateLimited = results.filter((r) => !r.ok && r.reply.code === 'RATE_LIMITED');
      assert.ok(deriveCalls <= 5, `expected <= 5 PBKDF2 calls, got ${deriveCalls}`);
      assert.ok(invalid.length <= 5, `expected <= 5 INVALID_PASSWORD replies, got ${invalid.length}`);
      assert.equal(results[5]!.ok, false);
      assert.equal(results[5]!.reply.code, 'RATE_LIMITED');
      assert.ok(rateLimited.length >= 1);
      assert.equal(ctrl.getDomain()?.seats[0]?.pid, null);
    } finally {
      crypto.subtle.deriveBits = origDerive;
    }
  });

  it('SEC-003b: preserves an active locked-out IP when 256 unlocked distinct IPs fail once', async () => {
    const digest = await hashRoomPassword('correct-horse');
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET });
    const clockMs = 10_000;
    await ctrl.allocateRoom({
      roomId: 'THROT3',
      roomName: 'Throttle LRU',
      mode: 'rollback',
      listed: false,
      hasPassword: true,
      captureAllowed: false,
      passwordHash: digest.hashHex,
      passwordSalt: digest.saltHex,
      nowMs: clockMs,
    });
    const join = (pid: string, password: string) => ({
      type: 'join' as const,
      wireVersion: 2 as const,
      pid,
      name: pid,
      role: 'player' as const,
      sfuOnlyPreferred: false,
      capabilities: [],
      password,
    });
    const origDerive = crypto.subtle.deriveBits.bind(crypto.subtle);
    let deriveCalls = 0;
    let fakeMismatch = true;
    crypto.subtle.deriveBits = (...args: Parameters<typeof crypto.subtle.deriveBits>) => {
      deriveCalls += 1;
      return fakeMismatch ? Promise.resolve(new ArrayBuffer(32)) : origDerive(...args);
    };
    try {
      for (let i = 1; i <= 5; i += 1) {
        const res = await ctrl.handleWsMessage(`c-lock-${i}`, join(`pl${i}`, 'wrong'), clockMs + i, '203.0.113.10');
        assert.equal(res.ok, false);
        assert.equal(res.reply.code, 'INVALID_PASSWORD');
      }
      for (let i = 0; i < 256; i += 1) {
        const res = await ctrl.handleWsMessage(
          `c-flood-${i}`,
          join(`pf${i}`, 'wrong'),
          clockMs + 10 + i,
          `198.51.100.${i}`,
        );
        assert.equal(res.ok, false);
        assert.equal(res.reply.code, 'INVALID_PASSWORD');
      }
      deriveCalls = 0;
      fakeMismatch = false;
      const locked = await ctrl.handleWsMessage(
        'c-retry',
        join('pl-ok', 'correct-horse'),
        clockMs + 300,
        '203.0.113.10',
      );
      assert.equal(locked.ok, false);
      assert.equal(locked.reply.code, 'RATE_LIMITED');
      assert.equal(deriveCalls, 0);
      const other = await ctrl.handleWsMessage('c-other', join('po', 'correct-horse'), clockMs + 301, '203.0.113.20');
      assert.equal(other.ok, true);
      assert.equal(deriveCalls, 1);
    } finally {
      crypto.subtle.deriveBits = origDerive;
    }
  });
});
