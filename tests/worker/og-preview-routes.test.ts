import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LobbyListResponseSchema } from '../../shared/protocol/room-schemas.ts';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { z } from '../../shared/zod-jitless.ts';
import { issueReconnectToken } from '../../worker/src/auth/tokens.ts';
import {
  createCloudflareCronDeps,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type R2BucketLike,
  type R2ListResultLike,
} from '../../worker/src/cron/cf-adapters.ts';
import { OG_PREVIEW_TTL_MS } from '../../worker/src/cron/handlers.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import type { DurableObjectNamespaceLike, UploadScopeCheck } from '../../worker/src/do/room-do-storage.ts';
import type { RoomDOController } from '../../worker/src/do/room-do.ts';
import {
  OG_FRAME_MAX_BYTES,
  OG_FRAME_MAX_H,
  OG_FRAME_MAX_W,
  OG_UPLOAD_IP_MAX_PER_MINUTE,
  OG_UPLOAD_ROOM_MAX_PER_MINUTE,
  parseJpegDimensions,
} from '../../worker/src/http/og-preview-routes.ts';
import { ROOM_LOOKUP_MAX_PER_MINUTE, SlidingWindowLimiter } from '../../worker/src/http/rate-limit.ts';
import {
  createInMemoryR2Bucket,
  createLocalWorkerHarness,
  type WorkerAppDeps,
} from '../../worker/src/http/worker-bindings.ts';
import workerEntry, {
  createWorkerApp,
  resetIsolateCachesForTest,
  type CloudflareWorkerEnv,
} from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SIGN_SECRET = 'og-preview-signing-secret-32-bytes!!';
const IP_SALT = 'og-preview-ip-hash-salt-32-bytes!!!!';
const TEST_SHA = '73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130';
const NOW_MS = 1_796_700_000_000;

const PutResponseSchema = z.object({ ok: z.literal(true), objectKey: z.string() });
const JoinedReplySchema = z.object({ reconnectToken: z.string().nullable() });
const UploadCheckSchema = z.object({
  pid: z.string(),
  seatGeneration: z.number().int(),
  attemptId: z.number().int(),
  tokenAttemptId: z.number().int().optional(),
  slot: z.number().int().optional(),
});

function makeJpeg(w: number, h: number, marker = 0xc0, pad = 0): Uint8Array<ArrayBuffer> {
  const sof = [0xff, marker, 0, 0x0b, 8, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 1, 0x11, 0];
  const head = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, ...sof, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0];
  const out = new Uint8Array(new ArrayBuffer(head.length + pad + 2));
  out.set(head, 0);
  out.fill(0xaa, head.length, head.length + pad);
  out.set([0xff, 0xd9], head.length + pad);
  return out;
}

function toSqlRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
  }
  return out;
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

function createOgDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const migDir = resolve(ROOT, 'worker/migrations');
  for (const f of readdirSync(migDir)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(resolve(migDir, f), 'utf8'));
  }
  return db;
}

function makeRoomApp(opts: { readonly withBucket?: boolean; readonly readDeadlineMs?: number } = {}) {
  const sqlite = createOgDb();
  const bucket: R2BucketLike | undefined = opts.withBucket !== false ? createInMemoryR2Bucket(() => NOW_MS) : undefined;
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => NOW_MS });
  const baseDeps: WorkerAppDeps = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: 'og-preview-admin-key-2026',
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
    roomLookupLimiter: new SlidingWindowLimiter(ROOM_LOOKUP_MAX_PER_MINUTE, 60_000),
    nowMs: () => NOW_MS,
    db: wrapSqliteAsD1(sqlite),
  };
  const withBucket = bucket ? { ...baseDeps, ogPreviewsBucket: bucket } : baseDeps;
  const finalDeps =
    opts.readDeadlineMs !== undefined ? { ...withBucket, frameReadDeadlineMs: opts.readDeadlineMs } : withBucket;
  return { app: createWorkerApp(finalDeps), harness, sqlite, bucket };
}

type TestEnv = ReturnType<typeof makeRoomApp>;

async function joinTwoAndMaybeStart(ctrl: RoomDOController, start: boolean, password?: string) {
  const join = async (connId: string, pid: string) => {
    const res = await ctrl.handleWsMessage(connId, {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid,
      name: pid,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
      ...(password ? { password } : {}),
    });
    assert.equal(res.ok, true);
    const token = JoinedReplySchema.parse(res.reply).reconnectToken;
    assert.ok(token);
    return token;
  };
  const hostToken = await join('conn-host', 'host-pid');
  const guestToken = await join('conn-guest', 'guest-pid');
  assert.equal(
    (await ctrl.handleWsMessage('conn-host', { type: 'rom-ready', ready: true, sha256: TEST_SHA })).ok,
    true,
  );
  assert.equal(
    (await ctrl.handleWsMessage('conn-guest', { type: 'rom-ready', ready: true, sha256: TEST_SHA })).ok,
    true,
  );
  if (start) {
    const res = await ctrl.handleWsMessage('conn-host', {
      type: 'start-attempt',
      mode: 'rollback',
      delay: 2,
      romSha256: TEST_SHA,
      sessionSaveHash: null,
    });
    assert.equal(res.ok, true);
  }
  return { hostToken, guestToken, ctrl };
}

async function setupRoom(
  env: TestEnv,
  roomId: string,
  opts: {
    readonly listed?: boolean;
    readonly hasPassword?: boolean;
    readonly captureAllowed?: boolean;
    readonly start?: boolean;
  } = {},
) {
  const created = await env.app.request('https://worker.test/api/v2/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId,
      roomName: 'Smash Remix Live',
      mode: 'rollback',
      captureAllowed: opts.captureAllowed ?? true,
      listed: opts.listed ?? true,
      hasPassword: opts.hasPassword ?? false,
      ...(opts.hasPassword ? { password: 'test-room-password' } : {}),
    }),
  });
  assert.equal(created.status, 201);
  const ctrl = env.harness.rooms.get(roomId);
  assert.ok(ctrl);
  return joinTwoAndMaybeStart(ctrl, opts.start !== false, opts.hasPassword ? 'test-room-password' : undefined);
}

async function putFrame(
  app: TestEnv['app'],
  roomId: string,
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
  opts: { readonly token?: string; readonly contentType?: string; readonly ip?: string; readonly length?: number } = {},
) {
  const headers = new Headers({
    'content-type': opts.contentType ?? 'image/jpeg',
    'cf-connecting-ip': opts.ip ?? '203.0.113.10',
  });
  if (opts.token) headers.set('authorization', `Bearer ${opts.token}`);
  if (opts.length !== undefined) headers.set('content-length', String(opts.length));
  const init: RequestInit & { duplex: 'half' } = { method: 'PUT', headers, body, duplex: 'half' };
  return app.request(new Request(`https://worker.test/api/v2/rooms/${roomId}/frame`, init));
}

describe('OG preview routes (Stage 7 E2-OG)', () => {
  it('parseJpegDimensions parses SOF0/SOF2 within bounds and rejects malformed headers', () => {
    assert.deepEqual(parseJpegDimensions(makeJpeg(320, 240, 0xc0)), { width: 320, height: 240 });
    assert.deepEqual(parseJpegDimensions(makeJpeg(OG_FRAME_MAX_W, OG_FRAME_MAX_H, 0xc2)), { width: 640, height: 480 });
    assert.equal(parseJpegDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), null);
    assert.equal(parseJpegDimensions(makeJpeg(0, 240)), null);
    assert.equal(parseJpegDimensions(makeJpeg(320, 240).subarray(0, 12)), null);
    assert.equal(parseJpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])), null);
  });

  it('uploads valid JPEG from host, upserts og_previews, and serves GET /room/:roomId/frame.jpg', async () => {
    const env = makeRoomApp();
    try {
      const { hostToken } = await setupRoom(env, 'ROOM01');
      const jpeg = makeJpeg(320, 240);
      const putRes = await putFrame(env.app, 'ROOM01', jpeg, { token: hostToken });
      assert.equal(putRes.status, 200);
      assert.equal(PutResponseSchema.parse(await putRes.json()).objectKey, 'og-previews/ROOM01.jpg');

      const stored = await env.bucket?.get('og-previews/ROOM01.jpg');
      assert.ok(stored?.arrayBuffer);
      assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), jpeg);
      const row = env.sqlite
        .prepare('SELECT object_key, listed, has_password, capture_allowed FROM og_previews WHERE room_id = ?')
        .get('ROOM01');
      assert.deepEqual(row ? { ...row } : null, {
        object_key: 'og-previews/ROOM01.jpg',
        listed: 1,
        has_password: 0,
        capture_allowed: 1,
      });

      const getRes = await env.app.request('https://worker.test/room/ROOM01/frame.jpg', {
        headers: { 'cf-connecting-ip': '203.0.113.11' },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('content-type'), 'image/jpeg');
      assert.equal(getRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
      assert.equal(getRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), jpeg);

      const ogRes = await env.app.request('https://worker.test/api/v2/rooms/ROOM01/og.jpg', {
        headers: { 'cf-connecting-ip': '203.0.113.12' },
      });
      assert.equal(ogRes.status, 200);
      assert.equal(ogRes.headers.get('content-type'), 'image/jpeg');
      assert.equal(ogRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
      assert.equal(ogRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(new Uint8Array(await ogRes.arrayBuffer()), jpeg);

      const listRes = await env.app.request('https://worker.test/list');
      assert.equal(listRes.status, 200);
      const list = LobbyListResponseSchema.parse(await listRes.json());
      assert.equal(list[0]?.started_at, Math.floor(NOW_MS / 1000));
      assert.equal(list[0]?.frame_url, `/room/ROOM01/frame.jpg?t=${Math.floor(NOW_MS / 1000)}`);
      assert.equal(list[0]?.frame_age_s, 0);
    } finally {
      env.sqlite.close();
    }
  });

  it('rejects unauthorized, non-host, wrong-room, missing-room, invalid roomId, and missing-bucket PUTs', async () => {
    const env = makeRoomApp();
    const noBucket = makeRoomApp({ withBucket: false });
    try {
      const { hostToken, guestToken } = await setupRoom(env, 'ROOM02');
      const jpeg = makeJpeg(320, 240);
      const putSt = (id: string, opts: Parameters<typeof putFrame>[3] = {}) =>
        putFrame(env.app, id, jpeg, opts).then((r) => r.status);
      assert.equal(await putSt('bad!', { token: hostToken }), 400);
      assert.equal(await putSt('ROOM02'), 401);
      assert.equal(await putSt('ROOM02', { token: 'invalid.token' }), 401);
      assert.equal(await putSt('ROOM99', { token: hostToken }), 403);
      assert.equal(await putSt('ROOM02', { token: guestToken }), 403);
      const missingTok = await issueReconnectToken(
        {
          kind: 'reconnect',
          roomId: 'NONE99',
          pid: 'host-pid',
          seatGeneration: 1,
          attemptId: 1,
          exp: Math.floor(NOW_MS / 1000) + 300,
        },
        SIGN_SECRET,
      );
      assert.equal(await putSt('NONE99', { token: missingTok }), 404);
      const noBucketRoom = await setupRoom(noBucket, 'NOBKT1');
      assert.equal((await putFrame(noBucket.app, 'NOBKT1', jpeg, { token: noBucketRoom.hostToken })).status, 503);
    } finally {
      env.sqlite.close();
      noBucket.sqlite.close();
    }
  });

  it('blocks lobby, unlisted, passworded, capture-disabled, and disconnected rooms on PUT and GET', async () => {
    const env = makeRoomApp();
    try {
      const jpeg = makeJpeg(320, 240);
      const cases: ReadonlyArray<
        readonly [string, { listed?: boolean; hasPassword?: boolean; captureAllowed?: boolean; start?: boolean }]
      > = [
        ['LOBBY1', { start: false }],
        ['UNLIST', { listed: false }],
        ['LOCKED', { hasPassword: true }],
        ['NOCAP1', { captureAllowed: false }],
      ];
      for (const [id, opts] of cases) {
        const room = await setupRoom(env, id, opts);
        assert.equal((await putFrame(env.app, id, jpeg, { token: room.hostToken })).status, 403);
        await env.bucket?.put(`og-previews/${id}.jpg`, jpeg);
        assert.equal((await env.app.request(`https://worker.test/room/${id}/frame.jpg`)).status, 404);
        assert.equal((await env.app.request(`https://worker.test/api/v2/rooms/${id}/og.jpg`)).status, 404);
      }
      const live = await setupRoom(env, 'LIVE01');
      assert.equal((await putFrame(env.app, 'LIVE01', jpeg, { token: live.hostToken })).status, 200);
      await live.ctrl.handleSocketClose('conn-host');
      await live.ctrl.handleSocketClose('conn-guest');
      assert.equal((await env.app.request('https://worker.test/room/LIVE01/frame.jpg')).status, 404);
      assert.equal((await env.app.request('https://worker.test/api/v2/rooms/LIVE01/og.jpg')).status, 404);
      assert.equal((await env.app.request('https://worker.test/room/bad!/frame.jpg')).status, 404);
      assert.equal((await env.app.request('https://worker.test/api/v2/rooms/bad!/og.jpg')).status, 404);
      assert.equal((await env.app.request('https://worker.test/room/MISS01/frame.jpg')).status, 404);
      assert.equal((await env.app.request('https://worker.test/api/v2/rooms/MISS01/og.jpg')).status, 404);
    } finally {
      env.sqlite.close();
    }
  });

  it('enforces JPEG format, 640x480 bounds, 50 KiB limit, deadline timeout, and rate limiting', async () => {
    const env = makeRoomApp({ readDeadlineMs: 25 });
    try {
      const { hostToken } = await setupRoom(env, 'LIMIT1');
      const putSt = (
        b: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
        o: Omit<Parameters<typeof putFrame>[3], 'token'> = {},
      ) => putFrame(env.app, 'LIMIT1', b, { ...o, token: hostToken }).then((r) => r.status);

      assert.equal(await putSt(makeJpeg(320, 240), { contentType: 'image/png' }), 415);
      assert.equal(await putSt(new Uint8Array(new ArrayBuffer(0))), 400);
      assert.equal(await putSt(new Uint8Array(new ArrayBuffer(8)).fill(0x55)), 400);
      assert.equal(await putSt(makeJpeg(641, 480)), 400);
      assert.equal(await putSt(makeJpeg(640, 481)), 400);
      assert.equal(await putSt(makeJpeg(320, 240, 0xc0, OG_FRAME_MAX_BYTES + 1)), 413);
      assert.equal(await putSt(makeJpeg(320, 240), { length: OG_FRAME_MAX_BYTES + 1 }), 413);

      let cancelled = false;
      const slow = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new Uint8Array([0xff, 0xd8])),
        cancel: () => {
          cancelled = true;
        },
      });
      assert.equal(await putSt(slow), 408);
      await new Promise<void>((r) => globalThis.setTimeout(r, 10));
      assert.equal(cancelled, true);

      const jpeg = makeJpeg(320, 240);
      for (let i = 0; i < OG_UPLOAD_ROOM_MAX_PER_MINUTE; i += 1) {
        assert.equal(await putSt(jpeg, { ip: '198.51.100.40' }), 200);
      }
      assert.equal(await putSt(jpeg, { ip: '198.51.100.40' }), 429);
      for (let i = 0; i < ROOM_LOOKUP_MAX_PER_MINUTE - OG_UPLOAD_ROOM_MAX_PER_MINUTE - 1; i += 1) {
        assert.equal(
          (
            await env.app.request('https://worker.test/room/LIMIT1/frame.jpg', {
              headers: { 'cf-connecting-ip': '198.51.100.40' },
            })
          ).status,
          200,
        );
      }
      const getLimited = await env.app.request('https://worker.test/room/LIMIT1/frame.jpg', {
        headers: { 'cf-connecting-ip': '198.51.100.40' },
      });
      assert.equal(getLimited.status, 429);
    } finally {
      env.sqlite.close();
    }
  });

  it('enforces durable cross-isolate D1 upload quota (room, IP, global) and prunes expired quota windows', async () => {
    const sqlite = createOgDb();
    let clockMs = NOW_MS;
    const d1 = wrapSqliteAsD1(sqlite);
    const bucket = createInMemoryR2Bucket(() => clockMs);
    const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });
    const makeIsolate = (globalMax?: number) => {
      const deps: WorkerAppDeps = {
        tokenSigningSecret: SIGN_SECRET,
        ipHashSalt: IP_SALT,
        adminKey: 'og-preview-admin-key-2026',
        isProd: true,
        rooms: harness.roomAdapter,
        lobby: harness.lobbyAdapter,
        sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
        roomLookupLimiter: new SlidingWindowLimiter(1000, 60_000),
        nowMs: () => clockMs,
        db: d1,
        ogPreviewsBucket: bucket,
      };
      return createWorkerApp(globalMax !== undefined ? { ...deps, ogUploadGlobalMaxPerMin: globalMax } : deps);
    };
    const isoA = makeIsolate();
    const isoB = makeIsolate();
    const isoC = makeIsolate(OG_UPLOAD_ROOM_MAX_PER_MINUTE + 3);
    try {
      const { hostToken: tok1 } = await setupRoom({ app: isoA, harness, sqlite, bucket }, 'QUOTA1');
      const { hostToken: tok2 } = await setupRoom({ app: isoA, harness, sqlite, bucket }, 'QUOTA2');
      const jpeg = makeJpeg(320, 240);

      // Room/principal quota across 2 isolates with distinct IPs (12 + 8 = 20 allowed, 21st -> 429)
      for (let i = 0; i < 12; i += 1) {
        assert.equal((await putFrame(isoA, 'QUOTA1', jpeg, { token: tok1, ip: `10.1.0.${i}` })).status, 200);
      }
      for (let i = 0; i < OG_UPLOAD_ROOM_MAX_PER_MINUTE - 12; i += 1) {
        assert.equal((await putFrame(isoB, 'QUOTA1', jpeg, { token: tok1, ip: `10.2.0.${i}` })).status, 200);
      }
      assert.equal((await putFrame(isoB, 'QUOTA1', jpeg, { token: tok1, ip: '10.3.0.1' })).status, 429);

      // Global quota enforced on isoC across a fresh room/IP
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await putFrame(isoC, 'QUOTA2', jpeg, { token: tok2, ip: '10.4.0.1' })).status, 200);
      }
      assert.equal((await putFrame(isoC, 'QUOTA2', jpeg, { token: tok2, ip: '10.4.0.2' })).status, 429);

      // Per-IP quota across isolates using invalid-token early gate (30 allowed, 31st -> 429)
      for (let i = 0; i < OG_UPLOAD_IP_MAX_PER_MINUTE; i += 1) {
        const target = i < 15 ? isoA : isoB;
        assert.equal((await putFrame(target, 'QUOTA2', jpeg, { token: 'bad', ip: '198.51.100.88' })).status, 401);
      }
      assert.equal((await putFrame(isoB, 'QUOTA2', jpeg, { token: 'bad', ip: '198.51.100.88' })).status, 429);

      // Advance 2+ windows -> expired quota rows pruned and quota restored
      clockMs += 180_000;
      assert.equal((await putFrame(isoA, 'QUOTA1', jpeg, { token: tok1, ip: '198.51.100.88' })).status, 200);
      const stale = sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM og_preview_rate_limits WHERE window_id < ?')
        .get(Math.floor(clockMs / 60_000) - 1);
      assert.equal(stale?.cnt, 0);

      // Fail closed (429) if durable quota table is missing/unreadable while deps.db is configured
      sqlite.exec('DROP TABLE og_preview_rate_limits');
      assert.equal((await putFrame(isoA, 'QUOTA1', jpeg, { token: tok1, ip: '198.51.100.99' })).status, 429);
    } finally {
      sqlite.close();
    }
  });

  it('cleans up expired D1 og_previews rows and stale/orphaned R2 og-previews/* via cron with pagination', async () => {
    const sqlite = createOgDb();
    const nowMs = Date.UTC(2026, 11, 12, 12, 0, 0);
    const d1 = wrapSqliteAsD1(sqlite);
    const ogBucket = createInMemoryR2Bucket(() => nowMs);
    try {
      const expiredIso = new Date(nowMs - OG_PREVIEW_TTL_MS - 60_000).toISOString();
      const freshIso = new Date(nowMs - 60_000).toISOString();
      const ins = sqlite.prepare(
        'INSERT INTO og_previews (room_id, object_key, listed, has_password, capture_allowed, updated_at) VALUES (?, ?, 1, 0, 1, ?)',
      );
      ins.run('EXP001', 'og-previews/EXP001.jpg', expiredIso);
      ins.run('LIVE01', 'og-previews/LIVE01.jpg', freshIso);

      const deletedKeys: string[] = [];
      const pages = [
        {
          objects: [
            { key: 'og-previews/EXP001.jpg', uploaded: new Date(nowMs - OG_PREVIEW_TTL_MS - 60_000) },
            { key: 'og-previews/ORPHAN1.jpg', uploaded: new Date(nowMs - OG_PREVIEW_TTL_MS - 120_000) },
          ],
          truncated: true,
          cursor: 'p2',
        },
        {
          objects: [
            { key: 'og-previews/LIVE01.jpg', uploaded: new Date(nowMs - 60_000) },
            { key: 'og-previews/ORPHAN_FRESH.jpg', uploaded: new Date(nowMs - 60_000) },
            { key: 'og-previews/ORPHAN2.jpg', uploaded: new Date(nowMs - OG_PREVIEW_TTL_MS - 120_000) },
          ],
          truncated: false,
        },
      ] satisfies readonly R2ListResultLike[];
      const pagedBucket: R2BucketLike = {
        ...ogBucket,
        async list(opts) {
          const page = opts?.cursor === 'p2' ? pages[1]! : pages[0]!;
          return {
            ...page,
            objects: page.objects.filter((o) => !deletedKeys.includes(o.key)),
          };
        },
        async delete(keys) {
          for (const k of Array.isArray(keys) ? keys : [keys]) deletedKeys.push(k);
        },
      };

      const cron = createCloudflareCronDeps({ DB: d1, OG_PREVIEWS_BUCKET: pagedBucket }, nowMs);
      const res = await cron.r2OrphanSweep?.();
      assert.ok(res);
      assert.equal(res.ok, true);
      assert.equal(res.ogPreviewsDeleted, 3);
      assert.equal(res.ogPreviewsFailed, 0);
      assert.deepEqual(deletedKeys, ['og-previews/EXP001.jpg', 'og-previews/ORPHAN1.jpg', 'og-previews/ORPHAN2.jpg']);
      const remaining = sqlite.prepare('SELECT room_id FROM og_previews ORDER BY room_id').all();
      assert.deepEqual(
        remaining.map((r) => r.room_id),
        ['LIVE01'],
      );

      // Failed R2 deletion keeps D1 row intact and reports failure cleanly
      ins.run('FAIL01', 'og-previews/FAIL01.jpg', expiredIso);
      const failBucket: R2BucketLike = {
        ...ogBucket,
        async list() {
          return { objects: [], truncated: false };
        },
        async delete() {
          throw new Error('R2 delete failed');
        },
      };
      const failCron = createCloudflareCronDeps({ DB: d1, OG_PREVIEWS_BUCKET: failBucket }, nowMs);
      const failRes = await failCron.r2OrphanSweep?.();
      assert.ok(failRes);
      assert.equal(failRes.ok, false);
      assert.equal(failRes.ogPreviewsFailed, 1);
      const stillPresent = sqlite.prepare("SELECT room_id FROM og_previews WHERE room_id = 'FAIL01'").get();
      assert.equal(stillPresent?.room_id, 'FAIL01');
    } finally {
      sqlite.close();
    }
  });

  it('wires OG_PREVIEWS_BUCKET and DB through workerEntry.fetch', async () => {
    resetIsolateCachesForTest();
    const db = createOgDb();
    const entryNow = Date.now();
    const bucket = createInMemoryR2Bucket(() => entryNow);
    const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => entryNow });
    try {
      await harness.roomAdapter.allocateRoom({
        roomId: 'ENTRY1',
        roomName: 'Entry Room',
        mode: 'rollback',
        listed: true,
        hasPassword: false,
        captureAllowed: true,
      });
      const ctrl = harness.rooms.get('ENTRY1');
      assert.ok(ctrl);
      const { hostToken } = await joinTwoAndMaybeStart(ctrl, true);
      const roomNs: DurableObjectNamespaceLike = {
        idFromName: (name) => ({ toString: () => name }),
        get: (id) => ({
          async fetch(req: Request): Promise<Response> {
            const path = new URL(req.url).pathname;
            const roomId = id.toString();
            if (path === '/view') {
              const view = await harness.roomAdapter.getRoomView(roomId);
              return view ? Response.json(view) : new Response('not found', { status: 404 });
            }
            if (path === '/validate-upload') {
              const p = UploadCheckSchema.parse(await req.json());
              const base: UploadScopeCheck = { pid: p.pid, seatGeneration: p.seatGeneration, attemptId: p.attemptId };
              const withToken = p.tokenAttemptId !== undefined ? { ...base, tokenAttemptId: p.tokenAttemptId } : base;
              return Response.json(
                await harness.roomAdapter.validateUploadScope(
                  roomId,
                  p.slot !== undefined ? { ...withToken, slot: p.slot } : withToken,
                ),
              );
            }
            return new Response('not found', { status: 404 });
          },
        }),
      };
      const lobbyNs: DurableObjectNamespaceLike = {
        idFromName: (name) => ({ toString: () => name }),
        get: () => ({ fetch: (req: Request) => harness.lobby.handleFetch(req) }),
      };
      const wenv: CloudflareWorkerEnv = {
        TOKEN_SIGNING_SECRET: SIGN_SECRET,
        IP_HASH_SALT: IP_SALT,
        ADMIN_KEY: 'worker-entry-admin-key-2026',
        ENVIRONMENT: 'test',
        ROOM_DO: roomNs,
        LOBBY_DO: lobbyNs,
        OG_PREVIEWS_BUCKET: bucket,
        DB: wrapSqliteAsD1(db),
      };
      const jpeg = makeJpeg(640, 480);
      const putRes = await workerEntry.fetch(
        new Request('https://worker.test/api/v2/rooms/ENTRY1/frame', {
          method: 'PUT',
          headers: { authorization: `Bearer ${hostToken}`, 'content-type': 'image/jpeg' },
          body: jpeg,
        }),
        wenv,
      );
      assert.equal(putRes.status, 200);
      const getRes = await workerEntry.fetch(new Request('https://worker.test/room/ENTRY1/frame.jpg'), wenv);
      assert.equal(getRes.status, 200);
      assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), jpeg);
      const ogRes = await workerEntry.fetch(new Request('https://worker.test/api/v2/rooms/ENTRY1/og.jpg'), wenv);
      assert.equal(ogRes.status, 200);
      assert.deepEqual(new Uint8Array(await ogRes.arrayBuffer()), jpeg);

      const listWhilePlaying = LobbyListResponseSchema.parse(
        await (await workerEntry.fetch(new Request('https://worker.test/list'), wenv)).json(),
      );
      assert.equal(listWhilePlaying[0]?.started_at, Math.floor(entryNow / 1000));
      assert.match(listWhilePlaying[0]?.frame_url ?? '', /^\/room\/ENTRY1\/frame\.jpg\?t=\d+$/);

      const endRes = await ctrl.handleWsMessage('conn-host', { type: 'end-attempt', attemptId: 1 });
      assert.equal(endRes.ok, true);
      const listAfterEnd = LobbyListResponseSchema.parse(
        await (await workerEntry.fetch(new Request('https://worker.test/list'), wenv)).json(),
      );
      assert.equal(listAfterEnd[0]?.started_at, null);
      assert.equal(listAfterEnd[0]?.frame_url, null);
      assert.equal(listAfterEnd[0]?.frame_age_s, null);
      assert.equal(
        (await workerEntry.fetch(new Request('https://worker.test/api/v2/rooms/ENTRY1/og.jpg'), wenv)).status,
        404,
      );
    } finally {
      db.close();
      resetIsolateCachesForTest();
    }
  });
});
