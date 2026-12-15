import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from '../../shared/zod-jitless.ts';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { LobbyListResponseSchema } from '../../shared/protocol/room-schemas.ts';
import {
  AdminAuthGuard,
  constantTimeEquals,
  isAllowedWsOrigin,
  sanitizeUserText,
} from '../../worker/src/auth/admin.ts';
import {
  assertValidSecrets,
  hashClientIp,
  issueReconnectToken,
  verifyReconnectToken,
} from '../../worker/src/auth/tokens.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'security-contract-signing-secret-32b!';
const IP_SALT = 'security-contract-ip-hash-salt-32bytes!';
const ADMIN_KEY = 'security-contract-admin-key-2026!';
const TEST_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

const JoinedReplySchema = z.object({
  reconnectToken: z.string().nullable(),
  seatGeneration: z.number().int().optional(),
});

const UploadTokenResponseSchema = z.object({
  token: z.string(),
  objectKey: z.string(),
  retentionDays: z.number().int(),
  sessionSaveKey: z.string().nullable(),
  expiresAtSec: z.number().int(),
});

function createSecurityTestApp(
  opts: {
    readonly isProd?: boolean;
    readonly tokenSigningSecret?: string;
    readonly ipHashSalt?: string;
    readonly allowedWsOrigins?: readonly string[];
    readonly adminMaxFailures?: number;
    readonly adminLockoutMs?: number;
  } = {},
) {
  let clockMs = 1_750_000_000_000;
  const signSecret = opts.tokenSigningSecret ?? SIGN_SECRET;
  const harness = createLocalWorkerHarness(signSecret, { nowMs: () => clockMs });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'sec-test-app',
    cfRealtimeApiToken: 'sec-test-api-token',
    nowSec: () => Math.floor(clockMs / 1000),
    fetchFn: async () => Response.json({ sessionId: 'cf-sec-1', token: 'cf-hdr.cf-pay' }, { status: 200 }),
  });

  const baseDeps = {
    tokenSigningSecret: signSecret,
    ipHashSalt: opts.ipHashSalt ?? IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: opts.isProd ?? true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker,
    krecBucket: harness.krecBucket,
    nowMs: () => clockMs,
    adminMaxFailures: opts.adminMaxFailures ?? 3,
    adminLockoutMs: opts.adminLockoutMs ?? 60_000,
  };
  const app = createWorkerApp(
    opts.allowedWsOrigins !== undefined ? { ...baseDeps, allowedWsOrigins: opts.allowedWsOrigins } : baseDeps,
  );

  return {
    app,
    harness,
    nowSec: () => Math.floor(clockMs / 1000),
    advanceMs: (deltaMs: number) => {
      clockMs += deltaMs;
    },
  };
}

async function setupPlayingRoom(
  env: ReturnType<typeof createSecurityTestApp>,
  roomId: string,
): Promise<{ readonly hostToken: string; readonly guestToken: string }> {
  const createRes = await env.app.request('https://worker.test/api/v2/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId,
      roomName: 'Security Test Room',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: true,
    }),
  });
  assert.equal(createRes.status, 201);
  const ctrl = env.harness.rooms.get(roomId);
  assert.ok(ctrl);

  const joinPlayer = async (connId: string, pid: string, name: string) => {
    const joined = await ctrl.handleWsMessage(connId, {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid,
      name,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    });
    assert.equal(joined.ok, true);
    const parsed = JoinedReplySchema.parse(joined.reply);
    assert.ok(parsed.reconnectToken);
    return parsed.reconnectToken;
  };

  const hostToken = await joinPlayer('c-host', 'pid-host', 'Host');
  const guestToken = await joinPlayer('c-guest', 'pid-guest', 'Guest');
  assert.equal((await ctrl.handleWsMessage('c-host', { type: 'rom-ready', ready: true, sha256: TEST_SHA })).ok, true);
  assert.equal((await ctrl.handleWsMessage('c-guest', { type: 'rom-ready', ready: true, sha256: TEST_SHA })).ok, true);
  const started = await ctrl.handleWsMessage('c-host', {
    type: 'start-attempt',
    mode: 'rollback',
    delay: 2,
    romSha256: TEST_SHA,
    sessionSaveHash: null,
  });
  assert.equal(started.ok, true);
  return { hostToken, guestToken };
}

function makeUploadBody(
  roomId: string,
  opts: { readonly idempotencyKey?: string; readonly maxBytes?: number; readonly seatGeneration?: number } = {},
) {
  const base = {
    roomId,
    idempotencyKey: opts.idempotencyKey ?? 'idem-security-0001',
    maxBytes: opts.maxBytes ?? 65_536,
    hasMismatch: true,
    anyContributorWithdrawn: false,
    header: {
      schemaVersion: 2 as const,
      matchId: `${roomId}-1`,
      attemptId: 1,
      coreBuildId: TEST_SHA,
      romSha256: TEST_SHA,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: false,
      createdAtIso: '2026-12-14T00:00:00Z',
      lifecycle: 'diagnostics' as const,
    },
  };
  return opts.seatGeneration !== undefined ? { ...base, seatGeneration: opts.seatGeneration } : base;
}

describe('C-SECURITY-TOKENS-AUTH (D17)', () => {
  it('enforces split >=32-byte TOKEN_SIGNING_SECRET and IP_HASH_SALT fail-closed in production', async () => {
    const short31 = 'x'.repeat(31);
    assert.throws(() => assertValidSecrets({ tokenSigningSecret: short31, ipHashSalt: IP_SALT, isProd: true }));
    assert.throws(() => assertValidSecrets({ tokenSigningSecret: SIGN_SECRET, ipHashSalt: short31, isProd: true }));
    assert.throws(() => assertValidSecrets({ tokenSigningSecret: SIGN_SECRET, ipHashSalt: SIGN_SECRET, isProd: true }));

    assert.throws(() => createSecurityTestApp({ isProd: true, tokenSigningSecret: short31 }));
    assert.throws(() => createSecurityTestApp({ isProd: true, ipHashSalt: short31 }));
    assert.throws(() =>
      createSecurityTestApp({ isProd: true, tokenSigningSecret: SIGN_SECRET, ipHashSalt: SIGN_SECRET }),
    );

    assert.doesNotThrow(() => createSecurityTestApp({ isProd: false, tokenSigningSecret: 'dev', ipHashSalt: 'dev' }));
    assert.doesNotThrow(() => createSecurityTestApp({ isProd: true }));

    const hashA = await hashClientIp('198.51.100.7', IP_SALT);
    const hashB = await hashClientIp('198.51.100.7', SIGN_SECRET);
    assert.equal(hashA.length, 64);
    assert.match(hashA, /^[0-9a-f]{64}$/);
    assert.notEqual(hashA, hashB);
  });

  it('rejects expired, tampered, wrong-secret, and room-mismatched HMAC reconnectTokens', async () => {
    const env = createSecurityTestApp();
    await setupPlayingRoom(env, 'SECRM1');
    await setupPlayingRoom(env, 'SECRM2');

    const nowSec = env.nowSec();
    const shortLived = await issueReconnectToken(
      { kind: 'reconnect', roomId: 'SECRM1', pid: 'pid-host', seatGeneration: 1, attemptId: 1, exp: nowSec + 30 },
      SIGN_SECRET,
    );
    assert.ok(await verifyReconnectToken(shortLived, SIGN_SECRET, nowSec + 29));
    assert.equal(await verifyReconnectToken(shortLived, SIGN_SECRET, nowSec + 30), null);
    assert.equal(await verifyReconnectToken(shortLived, IP_SALT, nowSec), null);

    // Tamper payload character while preserving signature
    const [payloadB64, sigB64] = shortLived.split('.');
    assert.ok(payloadB64 && sigB64);
    const flippedChar = payloadB64[0] === 'A' ? 'B' : 'A';
    const tampered = `${flippedChar}${payloadB64.slice(1)}.${sigB64}`;
    assert.equal(await verifyReconnectToken(tampered, SIGN_SECRET, nowSec), null);

    // Tampered token on HTTP route -> 401
    const badRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tampered}` },
      body: JSON.stringify(makeUploadBody('SECRM1')),
    });
    assert.equal(badRes.status, 401);

    // Room mismatch -> 403
    const mismatchRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shortLived}` },
      body: JSON.stringify(makeUploadBody('SECRM2')),
    });
    assert.equal(mismatchRes.status, 403);

    const sfuMismatchRes = await env.app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'SECRM2', reconnectToken: shortLived }),
    });
    assert.equal(sfuMismatchRes.status, 403);

    // Expired token -> 401
    env.advanceMs(31_000);
    const expiredRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shortLived}` },
      body: JSON.stringify(makeUploadBody('SECRM1')),
    });
    assert.equal(expiredRes.status, 401);
  });

  it('enforces idempotent uploadToken, 409 conflicts, seat reassignment, attempt close, and upload PUT checks', async () => {
    const env = createSecurityTestApp();
    const { hostToken, guestToken } = await setupPlayingRoom(env, 'UPSEC1');

    // First issuance -> 200
    const req1 = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify(makeUploadBody('UPSEC1', { idempotencyKey: 'idem-same-key-01', maxBytes: 4096 })),
    });
    assert.equal(req1.status, 200);
    const tok1 = UploadTokenResponseSchema.parse(await req1.json());

    // Idempotent retry -> 200 with exact same token and objectKey
    env.advanceMs(5_000);
    const req2 = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify(makeUploadBody('UPSEC1', { idempotencyKey: 'idem-same-key-01', maxBytes: 4096 })),
    });
    assert.equal(req2.status, 200);
    const tok2 = UploadTokenResponseSchema.parse(await req2.json());
    assert.equal(tok2.token, tok1.token);
    assert.equal(tok2.objectKey, tok1.objectKey);

    // Conflicting parameters with same idempotencyKey -> 409
    const conflictRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify(makeUploadBody('UPSEC1', { idempotencyKey: 'idem-same-key-01', maxBytes: 8192 })),
    });
    assert.equal(conflictRes.status, 409);

    // Explicit stale seatGeneration in body -> 409
    const staleBodyGen = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify(makeUploadBody('UPSEC1', { idempotencyKey: 'idem-gen-body-01', seatGeneration: 2 })),
    });
    assert.equal(staleBodyGen.status, 409);

    // PUT upload enforces valid uploadToken, matching r2Key, and maxBytes
    const putNoAuth = await env.app.request(`https://worker.test/api/v2/uploads/${tok1.objectKey}`, {
      method: 'PUT',
      body: new Uint8Array([1, 2, 3, 4]),
    });
    assert.equal(putNoAuth.status, 401);

    const putWrongKey = await env.app.request('https://worker.test/api/v2/uploads/diagnostics/other/key.gz', {
      method: 'PUT',
      headers: { authorization: `Bearer ${tok1.token}` },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    assert.equal(putWrongKey.status, 403);

    const putTooLarge = await env.app.request(`https://worker.test/api/v2/uploads/${tok1.objectKey}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${tok1.token}` },
      body: new Uint8Array(4097),
    });
    assert.equal(putTooLarge.status, 413);

    const putOk = await env.app.request(`https://worker.test/api/v2/uploads/${tok1.objectKey}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${tok1.token}`, 'content-type': 'application/gzip' },
      body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
    });
    assert.equal(putOk.status, 201);

    // Seat reassignment: end attempt -> guest releases slot & reclaims slot (bumping seatGeneration),
    // then start attempt 2 -> old attemptId (closed attempt) AND old guestToken (stale seatGeneration) both 409!
    const ctrl = env.harness.rooms.get('UPSEC1')!;
    const endAttempt = await ctrl.handleWsMessage('c-host', { type: 'end-attempt', attemptId: 1 });
    assert.equal(endAttempt.ok, true);

    assert.equal((await ctrl.handleWsMessage('c-guest', { type: 'release-slot' })).ok, true);
    assert.equal((await ctrl.handleWsMessage('c-guest', { type: 'claim-slot', slot: 1 })).ok, true);
    assert.equal((await ctrl.handleWsMessage('c-host', { type: 'rom-ready', ready: true, sha256: TEST_SHA })).ok, true);
    assert.equal(
      (await ctrl.handleWsMessage('c-guest', { type: 'rom-ready', ready: true, sha256: TEST_SHA })).ok,
      true,
    );
    assert.equal(
      (
        await ctrl.handleWsMessage('c-host', {
          type: 'start-attempt',
          mode: 'rollback',
          delay: 2,
          romSha256: TEST_SHA,
          sessionSaveHash: null,
        })
      ).ok,
      true,
    );

    // Closed attempt (attemptId: 1 after attempt 2 started) -> 409
    const closedAttemptRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify(makeUploadBody('UPSEC1', { idempotencyKey: 'idem-closed-attempt' })),
    });
    assert.equal(closedAttemptRes.status, 409);

    // Reassigned seat (old guestToken has seatGeneration=1, seat now has seatGeneration=2) -> 409
    const oldGuestReassigned = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${guestToken}` },
      body: JSON.stringify({
        ...makeUploadBody('UPSEC1', { idempotencyKey: 'idem-old-seat-gen' }),
        header: { ...makeUploadBody('UPSEC1').header, attemptId: 2 },
      }),
    });
    assert.equal(oldGuestReassigned.status, 409);

    // Closing the room entirely -> uploadToken rejected with 409
    await ctrl.handleWsMessage('c-host', { type: 'leave' });
    await ctrl.handleWsMessage('c-guest', { type: 'leave' });
    const closedRoomRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({
        ...makeUploadBody('UPSEC1', { idempotencyKey: 'idem-closed-room' }),
        header: { ...makeUploadBody('UPSEC1').header, attemptId: 2 },
      }),
    });
    assert.equal(closedRoomRes.status, 409);
  });

  it('enforces WebSocket Origin check (fail-closed in prod, 403/426/200)', async () => {
    assert.equal(isAllowedWsOrigin(null, ['https://play.kaillera.test']), false);
    assert.equal(isAllowedWsOrigin('https://evil.test', ['https://play.kaillera.test']), false);
    assert.equal(isAllowedWsOrigin('https://play.kaillera.test', ['https://play.kaillera.test']), true);

    // Prod with empty allowedWsOrigins fails closed (403)
    const closedProd = createSecurityTestApp({ isProd: true, allowedWsOrigins: [] });
    await setupPlayingRoom(closedProd, 'WSPROD');
    const noOriginAllowlist = await closedProd.app.request('https://worker.test/api/v2/rooms/WSPROD/ws', {
      headers: { origin: 'https://worker.test', upgrade: 'websocket' },
    });
    assert.equal(noOriginAllowlist.status, 403);

    // Prod with explicit allowlist rejects missing/bad origin (403), missing upgrade (426), allows valid (200)
    const prod = createSecurityTestApp({ isProd: true, allowedWsOrigins: ['https://app.kaillera.test'] });
    await setupPlayingRoom(prod, 'WSROOM');

    const missingOrigin = await prod.app.request('https://worker.test/api/v2/rooms/WSROOM/ws', {
      headers: { upgrade: 'websocket' },
    });
    assert.equal(missingOrigin.status, 403);

    const evilOrigin = await prod.app.request('https://worker.test/api/v2/rooms/WSROOM/ws', {
      headers: { origin: 'https://app.kaillera.test.evil.example', upgrade: 'websocket' },
    });
    assert.equal(evilOrigin.status, 403);

    const missingUpgrade = await prod.app.request('https://worker.test/api/v2/rooms/WSROOM/ws', {
      headers: { origin: 'https://app.kaillera.test' },
    });
    assert.equal(missingUpgrade.status, 426);

    const allowedWs = await prod.app.request('https://worker.test/api/v2/rooms/WSROOM/ws', {
      headers: { origin: 'https://app.kaillera.test', upgrade: 'websocket' },
    });
    assert.equal(allowedWs.status, 200);
  });

  it('enforces constant-time Bearer ADMIN_KEY verification and per-IP 429 lockout', async () => {
    assert.equal(await constantTimeEquals('abc-secret', 'abc-secret'), true);
    assert.equal(await constantTimeEquals('abc-secret', 'abc-secrex'), false);
    assert.equal(await constantTimeEquals('abc-secret', 'abc'), false);

    const guard = new AdminAuthGuard(ADMIN_KEY, { maxFailures: 2, lockoutMs: 30_000 });
    assert.equal(await guard.authorize(null, 'ip-a', 1000), 'unauthorized');
    assert.equal(await guard.authorize('Bearer wrong', 'ip-a', 2000), 'unauthorized');
    assert.equal(await guard.authorize(`Bearer ${ADMIN_KEY}`, 'ip-a', 3000), 'locked');
    assert.equal(await guard.authorize(`Bearer ${ADMIN_KEY}`, 'ip-b', 3000), 'ok');
    assert.equal(await guard.authorize(`Bearer ${ADMIN_KEY}`, 'ip-a', 32_000), 'ok');

    // End-to-end via createWorkerApp GET /api/v2/admin/rooms
    const env = createSecurityTestApp({ adminMaxFailures: 2, adminLockoutMs: 60_000 });
    const reqAdmin = (ip: string, auth?: string) => {
      const headers = new Headers({ 'cf-connecting-ip': ip });
      if (auth !== undefined) headers.set('authorization', auth);
      return env.app.request('https://worker.test/api/v2/admin/rooms', { headers });
    };

    assert.equal((await reqAdmin('198.51.100.20')).status, 401);
    assert.equal((await reqAdmin('198.51.100.20', 'Bearer wrong-key-01')).status, 401);
    // Locked out even with the valid ADMIN_KEY!
    assert.equal((await reqAdmin('198.51.100.20', `Bearer ${ADMIN_KEY}`)).status, 429);
    // Other IP remains unaffected
    assert.equal((await reqAdmin('198.51.100.21', `Bearer ${ADMIN_KEY}`)).status, 200);
    // After lockout window expires, valid key succeeds again
    env.advanceMs(60_000);
    assert.equal((await reqAdmin('198.51.100.20', `Bearer ${ADMIN_KEY}`)).status, 200);
  });

  it('sanitizes user text with NFKC normalization and bidi/control stripping across unit and room creation', async () => {
    const raw = '  \u202eＦｏｘ\u061c\u200e\u2066\u0007 \u200fＳｔａｒ\u007f\u009b  ';
    assert.equal(sanitizeUserText(raw, 32), 'Fox Star');
    assert.equal(sanitizeUserText('ＡＢＣＤＥ', 3), 'ABC');

    const env = createSecurityTestApp();
    const createRes = await env.app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roomId: 'NFKC01',
        roomName: ' \u202eＳｍａｓｈ\u061c \u2066Ａｒｅｎａ\u2069\u0008 ',
        gameTitle: 'Ｓｕｐｅｒ\u202e Ｓｍａｓｈ',
        mode: 'rollback',
      }),
    });
    assert.equal(createRes.status, 201);

    const list = LobbyListResponseSchema.parse(await (await env.app.request('https://worker.test/list')).json());
    assert.equal(list[0]?.room_name, 'Smash Arena');
    assert.equal(list[0]?.game, 'Super Smash');
  });
});
