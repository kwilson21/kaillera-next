import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { RoomViewSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import type { D1DatabaseLike, D1PreparedStatementLike, R2BucketLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import {
  OG_FRAME_MAX_BYTES,
  OG_FRAME_MAX_H,
  OG_FRAME_MAX_W,
  registerOgPreviewRoutes,
  type OgPreviewRouteDeps,
} from '../../worker/src/http/og-preview-routes.ts';
import { ROOM_LOOKUP_MAX_PER_MINUTE, SlidingWindowLimiter } from '../../worker/src/http/rate-limit.ts';
import { maybeRewriteOgHtml, type V2AssetRouteDeps } from '../../worker/src/http/v2-og-rewriter.ts';
import {
  createInMemoryR2Bucket,
  createLocalWorkerHarness,
  type WorkerAppDeps,
} from '../../worker/src/http/worker-bindings.ts';
import { createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OG_ROUTES_PATH = resolve(ROOT, 'worker/src/http/og-preview-routes.ts');
const OG_REWRITER_PATH = resolve(ROOT, 'worker/src/http/v2-og-rewriter.ts');

const SIGN_SECRET = 'og-privacy-signing-secret-32-bytes!';
const IP_SALT = 'og-privacy-ip-hash-salt-32-bytes!!!!';
const ADMIN_KEY = 'og-privacy-admin-key-2026!';
const TEST_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const ORIGIN = 'https://worker.test';

const JoinedReplySchema = z.object({ reconnectToken: z.string().nullable() });
const JOIN_HTML =
  '<!doctype html><html><head><meta property="og:title" content="placeholder" /><meta name="twitter:card" content="summary" /></head><body>Join</body></html>';

function makeJpeg(width: number, height: number, marker = 0xc0, extraBytes = 0): Uint8Array<ArrayBuffer> {
  const sof = [
    0xff,
    marker,
    0,
    0x0b,
    8,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    1,
    0x11,
    0,
  ];
  const head = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, ...sof, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0];
  const out = new Uint8Array(new ArrayBuffer(head.length + extraBytes + 2));
  out.set(head, 0);
  out.fill(0xaa, head.length, head.length + extraBytes);
  out.set([0xff, 0xd9], head.length + extraBytes);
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

function createMigratedSqlite(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const migDir = resolve(ROOT, 'worker/migrations');
  const files = readdirSync(migDir)
    .filter((n) => n.endsWith('.sql'))
    .sort();
  for (const file of files) {
    db.exec(readFileSync(resolve(migDir, file), 'utf8'));
  }
  return db;
}

function createTestEnv(
  opts: {
    readonly ogUploadIpMaxPerMin?: number;
    readonly ogUploadRoomMaxPerMin?: number;
    readonly ogUploadGlobalMaxPerMin?: number;
  } = {},
) {
  let clockMs = 1_797_000_000_000;
  const sqlite = createMigratedSqlite();
  const bucket: R2BucketLike & { readonly objects: Map<string, unknown> } = createInMemoryR2Bucket(() => clockMs);
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });

  const assetsFetcher = async (req: Request): Promise<Response> => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/join.html' || pathname === '/join') {
      return new Response(JOIN_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': String(JOIN_HTML.length) },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const baseDeps: WorkerAppDeps = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
    roomLookupLimiter: new SlidingWindowLimiter(ROOM_LOOKUP_MAX_PER_MINUTE, 60_000),
    nowMs: () => clockMs,
    db: wrapSqliteAsD1(sqlite),
    ogPreviewsBucket: bucket,
    assetsFetcher,
  };
  const withIp =
    opts.ogUploadIpMaxPerMin !== undefined ? { ...baseDeps, ogUploadIpMaxPerMin: opts.ogUploadIpMaxPerMin } : baseDeps;
  const withRoom =
    opts.ogUploadRoomMaxPerMin !== undefined
      ? { ...withIp, ogUploadRoomMaxPerMin: opts.ogUploadRoomMaxPerMin }
      : withIp;
  const finalDeps =
    opts.ogUploadGlobalMaxPerMin !== undefined
      ? { ...withRoom, ogUploadGlobalMaxPerMin: opts.ogUploadGlobalMaxPerMin }
      : withRoom;

  return {
    app: createWorkerApp(finalDeps),
    harness,
    sqlite,
    bucket,
    advanceMs: (deltaMs: number) => {
      clockMs += deltaMs;
    },
    close: () => {
      sqlite.close();
    },
  };
}

async function setupRoom(
  env: ReturnType<typeof createTestEnv>,
  roomId: string,
  opts: {
    readonly listed?: boolean;
    readonly hasPassword?: boolean;
    readonly captureAllowed?: boolean;
    readonly gameId?: string | null;
    readonly romSha256?: string;
    readonly start?: boolean;
  } = {},
) {
  const createRes = await env.app.request(`${ORIGIN}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId,
      roomName: `SecretRoom-${roomId}`,
      gameId: opts.gameId === undefined ? 'homebrew-64' : opts.gameId,
      mode: 'rollback',
      listed: opts.listed ?? true,
      hasPassword: opts.hasPassword ?? false,
      ...(opts.hasPassword ? { password: 'test-room-password' } : {}),
      captureAllowed: opts.captureAllowed ?? true,
    }),
  });
  assert.equal(createRes.status, 201);

  const ctrl = env.harness.rooms.get(roomId);
  assert.ok(ctrl);
  const join = async (connId: string, pid: string, name: string) => {
    const res = await ctrl.handleWsMessage(connId, {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid,
      name,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
      ...(opts.hasPassword ? { password: 'test-room-password' } : {}),
    });
    assert.equal(res.ok, true);
    const token = JoinedReplySchema.parse(res.reply).reconnectToken;
    assert.ok(token);
    return token;
  };
  const hostToken = await join('c-host', `host-${roomId}`, `SecretHost-${roomId}`);
  const guestToken = await join('c-guest', `guest-${roomId}`, `Guest-${roomId}`);
  const romSha = opts.romSha256 ?? TEST_SHA;
  assert.equal((await ctrl.handleWsMessage('c-host', { type: 'rom-ready', ready: true, sha256: romSha })).ok, true);
  assert.equal((await ctrl.handleWsMessage('c-guest', { type: 'rom-ready', ready: true, sha256: romSha })).ok, true);
  if (opts.start !== false) {
    const started = await ctrl.handleWsMessage('c-host', {
      type: 'start-attempt',
      mode: 'rollback',
      delay: 2,
      romSha256: romSha,
      sessionSaveHash: null,
    });
    assert.equal(started.ok, true);
  }
  return { hostToken, guestToken, ctrl };
}

async function putFrame(
  app: Hono,
  roomId: string,
  body: Uint8Array<ArrayBuffer>,
  opts: { readonly token?: string; readonly contentType?: string; readonly ip?: string; readonly length?: number } = {},
) {
  const headers = new Headers({
    'content-type': opts.contentType ?? 'image/jpeg',
    'cf-connecting-ip': opts.ip ?? '203.0.113.50',
  });
  if (opts.token) headers.set('authorization', `Bearer ${opts.token}`);
  if (opts.length !== undefined) headers.set('content-length', String(opts.length));
  return app.request(`${ORIGIN}/api/v2/rooms/${roomId}/frame`, { method: 'PUT', headers, body });
}

describe('C-OG-PREVIEW-GATE (D16)', () => {
  it('allows upload & serve & /join OG image for eligible public capture-allowed rooms', async () => {
    const env = createTestEnv();
    try {
      const { hostToken } = await setupRoom(env, 'PUB001', {
        listed: true,
        hasPassword: false,
        captureAllowed: true,
        gameId: 'homebrew-64',
      });
      const jpeg = makeJpeg(320, 240);
      const putRes = await putFrame(env.app, 'PUB001', jpeg, { token: hostToken });
      assert.equal(putRes.status, 200);

      for (const path of ['/room/PUB001/frame.jpg', '/api/v2/rooms/PUB001/og.jpg']) {
        const res = await env.app.request(`${ORIGIN}${path}`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'image/jpeg');
        assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.deepEqual(new Uint8Array(await res.arrayBuffer()), jpeg);
      }

      const joinRes = await env.app.request(`${ORIGIN}/join?room=PUB001`);
      assert.equal(joinRes.status, 200);
      const joinHtml = await joinRes.text();
      assert.ok(joinHtml.includes(`property="og:image" content="${ORIGIN}/api/v2/rooms/PUB001/og.jpg"`));
      assert.ok(joinHtml.includes('property="og:image:type" content="image/jpeg"'));
      assert.ok(joinHtml.includes('property="og:image:width" content="640"'));
      assert.ok(joinHtml.includes('property="og:image:height" content="480"'));
    } finally {
      env.close();
    }
  });

  it('enforces listed && !hasPassword && captureAllowed at upload (403), serve (404 even pre-seeded), and /join fallback', async () => {
    const env = createTestEnv();
    try {
      const jpeg = makeJpeg(320, 240);
      const unknownSha = 'a'.repeat(64);
      const blockedCases: ReadonlyArray<{
        readonly roomId: string;
        readonly listed: boolean;
        readonly hasPassword: boolean;
        readonly captureAllowed: boolean;
        readonly romSha256: string;
        readonly start: boolean;
        readonly expectHostMasked: boolean;
        readonly expectedImagePath: string;
        readonly expectedImageType: string;
      }> = [
        {
          roomId: 'UNLST1',
          listed: false,
          hasPassword: false,
          captureAllowed: true,
          romSha256: TEST_SHA,
          start: true,
          expectHostMasked: true,
          expectedImagePath: '/static/og/home.png',
          expectedImageType: 'image/png',
        },
        {
          roomId: 'PASS01',
          listed: true,
          hasPassword: true,
          captureAllowed: true,
          romSha256: TEST_SHA,
          start: true,
          expectHostMasked: true,
          expectedImagePath: '/static/og/home.png',
          expectedImageType: 'image/png',
        },
        {
          roomId: 'NOCAP1',
          listed: true,
          hasPassword: false,
          captureAllowed: false,
          romSha256: unknownSha,
          start: true,
          expectHostMasked: false,
          expectedImagePath: '/static/og/home.png',
          expectedImageType: 'image/png',
        },
        {
          roomId: 'NOCAP2',
          listed: true,
          hasPassword: false,
          captureAllowed: false,
          romSha256: TEST_SHA,
          start: true,
          expectHostMasked: false,
          expectedImagePath: '/static/og/cards/ssb64-play.jpg',
          expectedImageType: 'image/jpeg',
        },
        {
          roomId: 'LOBBY1',
          listed: true,
          hasPassword: false,
          captureAllowed: true,
          romSha256: unknownSha,
          start: false,
          expectHostMasked: false,
          expectedImagePath: '/static/og/home.png',
          expectedImageType: 'image/png',
        },
      ];

      for (const tc of blockedCases) {
        const { hostToken, guestToken } = await setupRoom(env, tc.roomId, {
          listed: tc.listed,
          hasPassword: tc.hasPassword,
          captureAllowed: tc.captureAllowed,
          gameId: 'homebrew-64',
          romSha256: tc.romSha256,
          start: tc.start,
        });

        // Non-host and disallowed room upload both rejected with 403
        assert.equal((await putFrame(env.app, tc.roomId, jpeg, { token: guestToken })).status, 403);
        assert.equal((await putFrame(env.app, tc.roomId, jpeg, { token: hostToken })).status, 403);

        // Pre-seed R2 directly to prove serve-time privacy gate returns 404 regardless of R2 contents
        await env.bucket.put(`og-previews/${tc.roomId}.jpg`, jpeg);
        assert.equal((await env.app.request(`${ORIGIN}/room/${tc.roomId}/frame.jpg`)).status, 404);
        assert.equal((await env.app.request(`${ORIGIN}/api/v2/rooms/${tc.roomId}/og.jpg`)).status, 404);

        // /join?room=... must NEVER reference /og.jpg and must fall back to generic /static/og/home.png (or static game card)
        const joinHtml = await (await env.app.request(`${ORIGIN}/join?room=${tc.roomId}`)).text();
        assert.equal(joinHtml.includes(`/api/v2/rooms/${tc.roomId}/og.jpg`), false);
        assert.ok(joinHtml.includes(`property="og:image" content="${ORIGIN}${tc.expectedImagePath}"`));
        assert.ok(joinHtml.includes(`property="og:image:type" content="${tc.expectedImageType}"`));
        if (tc.expectHostMasked) {
          assert.equal(joinHtml.includes(`SecretHost-${tc.roomId}`), false);
        }
      }

      // Disconnected room hides live frame on both serve routes and /join
      const live = await setupRoom(env, 'DISC01', { gameId: 'homebrew-64', romSha256: unknownSha });
      assert.equal((await putFrame(env.app, 'DISC01', jpeg, { token: live.hostToken })).status, 200);
      await live.ctrl.handleSocketClose('c-host');
      await live.ctrl.handleSocketClose('c-guest');
      assert.equal((await env.app.request(`${ORIGIN}/room/DISC01/frame.jpg`)).status, 404);
      assert.equal((await env.app.request(`${ORIGIN}/api/v2/rooms/DISC01/og.jpg`)).status, 404);
      const discJoinHtml = await (await env.app.request(`${ORIGIN}/join?room=DISC01`)).text();
      assert.ok(discJoinHtml.includes(`property="og:image" content="${ORIGIN}/static/og/home.png"`));
    } finally {
      env.close();
    }
  });

  it('validates JPEG content-type, magic, dimensions <= 640x480, size <= 50 KiB, and D1 rate limits', async () => {
    const env = createTestEnv({ ogUploadRoomMaxPerMin: 2, ogUploadIpMaxPerMin: 20, ogUploadGlobalMaxPerMin: 20 });
    try {
      const { hostToken } = await setupRoom(env, 'JPEG01');
      const put = (body: Uint8Array<ArrayBuffer>, opts: Omit<Parameters<typeof putFrame>[3], 'token'> = {}) =>
        putFrame(env.app, 'JPEG01', body, { ...opts, token: hostToken });

      assert.equal((await put(makeJpeg(320, 240), { contentType: 'image/png' })).status, 415);
      assert.equal((await put(new Uint8Array(new ArrayBuffer(0)))).status, 400);
      assert.equal((await put(new Uint8Array(new ArrayBuffer(12)).fill(0x41))).status, 400);
      assert.equal((await put(makeJpeg(OG_FRAME_MAX_W + 1, OG_FRAME_MAX_H))).status, 400);
      assert.equal((await put(makeJpeg(OG_FRAME_MAX_W, OG_FRAME_MAX_H + 1))).status, 400);
      assert.equal((await put(makeJpeg(320, 240, 0xc0, OG_FRAME_MAX_BYTES + 1))).status, 413);
      assert.equal((await put(makeJpeg(320, 240), { length: OG_FRAME_MAX_BYTES + 1 })).status, 413);

      // Valid 640x480 progressive SOF2 JPEG succeeds twice within room quota (2/min), 3rd -> 429
      const valid = makeJpeg(OG_FRAME_MAX_W, OG_FRAME_MAX_H, 0xc2);
      assert.equal((await put(valid, { ip: '198.51.100.1' })).status, 200);
      assert.equal((await put(valid, { ip: '198.51.100.2' })).status, 200);
      assert.equal((await put(valid, { ip: '198.51.100.3' })).status, 429);

      // Advance 2 minutes -> D1 quota window rolls over and succeeds again
      env.advanceMs(120_000);
      assert.equal((await put(valid, { ip: '198.51.100.4' })).status, 200);

      // Missing durable quota table fails closed with 429
      env.sqlite.exec('DROP TABLE og_preview_rate_limits');
      assert.equal((await put(valid, { ip: '198.51.100.5' })).status, 429);
    } finally {
      env.close();
    }
  });

  it('K4 negative control: privacy-bypass mutants in og-preview-routes and v2-og-rewriter fail RED', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'kn-og-privacy-mut-'));
    try {
      const compile = async (srcPath: string, orig: string, find: string, replace: string, outName: string) => {
        assert.ok(orig.includes(find), `mutant target not found in ${srcPath}`);
        const outfile = join(tmpDir, outName);
        await build({
          bundle: true,
          format: 'esm',
          platform: 'node',
          logLevel: 'silent',
          stdin: { contents: orig.replace(find, replace), resolveDir: dirname(srcPath), loader: 'ts' },
          outfile,
        });
        return pathToFileURL(outfile).href;
      };

      const routesOrig = readFileSync(OG_ROUTES_PATH, 'utf8');
      const rewriterOrig = readFileSync(OG_REWRITER_PATH, 'utf8');

      // Mutant 1: serveRoute skips !view.captureAllowed check on GET /room/:roomId/frame.jpg & /og.jpg
      const serveMutHref = await compile(
        OG_ROUTES_PATH,
        routesOrig,
        '      !view.captureAllowed ||\n      !view.seats.some((s) => s.connected)',
        '      !view.seats.some((s) => s.connected)',
        'og-serve-mut.mjs',
      );
      // SAFETY: esbuild bundled our own mutated og-preview-routes module into an isolated temp file.
      const serveMutMod = (await import(serveMutHref)) as {
        registerOgPreviewRoutes: typeof registerOgPreviewRoutes;
      };

      const jpeg = makeJpeg(320, 240);
      const privateView: RoomView = RoomViewSchema.parse({
        roomId: 'PRIV01',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: true,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p1',
        matchHostSlot: 0,
        attemptId: 1,
        delay: 2,
        gameId: 'homebrew-64',
        romSha256: null,
        sessionSaveHash: null,
        spectatorCount: 0,
        state: 'playing',
        seats: [
          {
            slot: 0,
            pid: 'p1',
            name: 'Host',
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
      });

      const bucket = createInMemoryR2Bucket();
      await bucket.put('og-previews/PRIV01.jpg', jpeg);
      const mutApp = new Hono();
      const routeDeps: OgPreviewRouteDeps = {
        tokenSigningSecret: SIGN_SECRET,
        ogPreviewsBucket: bucket,
        rooms: {
          getRoomView: async () => privateView,
          validateUploadScope: async () => ({ ok: true, reason: null, slot: 0, seatGeneration: 1, attemptId: 1 }),
        },
      };
      serveMutMod.registerOgPreviewRoutes(mutApp, routeDeps, () => 1_797_000_000_000);
      const leakedFrame = await mutApp.request(`${ORIGIN}/room/PRIV01/frame.jpg`);
      assert.equal(leakedFrame.status, 200, 'serve mutant should leak 200 so privacy assertion fails RED');
      assert.throws(() => assert.equal(leakedFrame.status, 404));

      // Mutant 2: v2-og-rewriter drops captureAllowed gate -> /join leaks /og.jpg instead of /static/og/home.png
      const rewMutHref = await compile(
        OG_REWRITER_PATH,
        rewriterOrig,
        '    !view.hasPassword &&\n    view.captureAllowed &&',
        '    !view.hasPassword &&',
        'og-rewriter-mut.mjs',
      );
      // SAFETY: esbuild bundled our own mutated v2-og-rewriter module into an isolated temp file.
      const rewMutMod = (await import(rewMutHref)) as {
        maybeRewriteOgHtml: typeof maybeRewriteOgHtml;
      };
      const rewDeps: V2AssetRouteDeps = {
        rooms: { getRoomView: async () => privateView },
        ogPreviewsBucket: bucket,
      };
      const rewritten = await rewMutMod.maybeRewriteOgHtml(
        'GET',
        new URL(`${ORIGIN}/join?room=PRIV01`),
        new Response(JOIN_HTML, { status: 200, headers: { 'content-type': 'text/html' } }),
        rewDeps,
      );
      const leakedJoinHtml = await rewritten.text();
      assert.ok(leakedJoinHtml.includes('/api/v2/rooms/PRIV01/og.jpg'));
      assert.throws(() => assert.ok(leakedJoinHtml.includes('/static/og/home.png')));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
