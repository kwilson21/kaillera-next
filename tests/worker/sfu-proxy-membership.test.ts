import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { DISCONNECT_GRACE_S, SILENT_ROOM_GRACE_S, WIRE_VERSION } from '../../shared/constants.ts';
import { issueReconnectToken, issueUploadToken } from '../../worker/src/auth/tokens.ts';
import { evaluateRoomMember } from '../../worker/src/do/room-do-http.ts';
import { RoomDomain } from '../../worker/src/domain/room-state.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

/**
 * Pins the SFU proxy membership gate (PR #549 thread "validate room membership before proxying SFU calls"):
 *   worker/src/index.ts           POST /api/v2/sfu/cf/:subpath{.+}  (bearer -> verifyReconnectToken -> rooms.verifyMember -> 403)
 *   worker/src/do/room-do-http.ts evaluateRoomMember               (closed room, stale attempt, active unsealed seat, generation)
 *   worker/src/sfu/provider.ts    proxyCloudflareRealtime          (path allowlist, CF bearer, no-body sessions/new)
 * The upstream Cloudflare fetch is a recording fake; every assertion about "never proxied" is an assertion on that
 * recorder. All time is an injected clock, so nothing here waits on a real timer.
 */

const SIGN_SECRET = 'sfu-proxy-signing-secret-at-least-32-bytes!!';
const OTHER_SECRET = 'sfu-proxy-some-other-secret-at-least-32-bytes!!';
const IP_SALT = 'sfu-proxy-ip-hash-salt-at-least-32-bytes!!!!!';
const ADMIN_KEY = 'sfu-proxy-admin-secret-key-2026';
const SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const CF_ENDPOINT = 'https://rtc.live.cloudflare.com/v1';
const CF_APP_ID = 'cf-app-proxy-test';
const CF_API_TOKEN = 'cf-api-token-that-browsers-must-never-see';
const CF_BASE = `${CF_ENDPOINT}/apps/${CF_APP_ID}`;
const START_MS = 1_700_000_000_000;
const ROOM_ID = 'SFUM1';
const DENIED_PATH = 'Forbidden Cloudflare Realtime proxy path';
const NO_ACTIVE_SEAT = 'Authenticated player does not hold an active seat';

const JoinReplySchema = z.object({ reconnectToken: z.string().min(1) });
const ErrorBodySchema = z.object({ error: z.string() });

interface UpstreamCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: BodyInit | null | undefined;
}

/** What the recording fake answers; tests mutate it to make Cloudflare reply with something other than 200. */
interface UpstreamReply {
  status: number;
  contentType: string;
  body: string;
}

/** Which Cloudflare credentials the broker is configured with: both, neither, or exactly one of the two. */
type CfCredentials = 'full' | 'none' | 'app-id-only' | 'token-only';

interface Env {
  readonly clock: { ms: number };
  readonly app: ReturnType<typeof createWorkerApp>;
  readonly harness: ReturnType<typeof createLocalWorkerHarness>;
  readonly calls: UpstreamCall[];
  readonly upstream: UpstreamReply;
}

function createEnv(credentials: CfCredentials = 'full'): Env {
  const clock = { ms: START_MS };
  const calls: UpstreamCall[] = [];
  const upstream: UpstreamReply = {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ sessionId: 'sess-from-upstream' }),
  };
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clock.ms });
  const brokerBase = {
    primaryProvider: 'cloudflare-realtime' as const,
    cfRealtimeEndpoint: CF_ENDPOINT,
    nowSec: () => Math.floor(clock.ms / 1000),
    fetchFn: async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
      calls.push({
        url: String(input),
        method: init?.method,
        headers: new Headers(init?.headers),
        body: init?.body,
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { 'content-type': upstream.contentType },
      });
    },
  };
  const appId = credentials === 'full' || credentials === 'app-id-only' ? { cfRealtimeAppId: CF_APP_ID } : {};
  const apiToken = credentials === 'full' || credentials === 'token-only' ? { cfRealtimeApiToken: CF_API_TOKEN } : {};
  const sfuBroker = new SfuCredentialBroker({ ...brokerBase, ...appId, ...apiToken });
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
    nowMs: () => clock.ms,
  });
  return { clock, app, harness, calls, upstream };
}

async function createRoom(env: Env): Promise<void> {
  const res = await env.app.request('https://worker.test/api/v2/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: ROOM_ID, roomName: 'SFU Proxy Room', mode: 'streaming', captureAllowed: false }),
  });
  assert.equal(res.status, 201);
}

function controller(env: Env) {
  const ctrl = env.harness.rooms.get(ROOM_ID);
  assert.ok(ctrl, 'room controller must exist after POST /api/v2/rooms');
  return ctrl;
}

/** Joins a player over the real RoomDOController and returns the reconnect token the server minted. */
async function join(env: Env, connectionId: string, pid: string): Promise<string> {
  const out = await controller(env).handleWsMessage(
    connectionId,
    {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid,
      name: pid,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
    },
    env.clock.ms,
  );
  assert.equal(out.ok, true, `join ${pid} must succeed (${out.error})`);
  return JoinReplySchema.parse(out.reply).reconnectToken;
}

async function startAttempt(env: Env, connectionId: string): Promise<void> {
  const ready = await controller(env).handleWsMessage(
    connectionId,
    { type: 'rom-ready', ready: true, sha256: SHA },
    env.clock.ms,
  );
  assert.equal(ready.ok, true, `rom-ready must succeed (${ready.error})`);
  const out = await controller(env).handleWsMessage(
    connectionId,
    { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: SHA, sessionSaveHash: null },
    env.clock.ms,
  );
  assert.equal(out.ok, true, `start-attempt must succeed (${out.error})`);
}

async function proxy(env: Env, subpath: string, authorization: string | null, body: string = ''): Promise<Response> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (authorization !== null) headers.set('Authorization', authorization);
  return await env.app.request(`https://worker.test/api/v2/sfu/cf/${subpath}`, { method: 'POST', headers, body });
}

async function registerSession(env: Env, sessionId: string, pid: string = 'p1'): Promise<void> {
  env.clock.ms += 31_000;
  await controller(env).registerSfuSession({ sessionId, slot: 0, pid, seatGeneration: 1, attemptId: 0 }, env.clock.ms);
}

function bearer(token: string): string {
  return `Bearer ${token}`;
}

async function errorOf(res: Response): Promise<string> {
  return ErrorBodySchema.parse(await res.json()).error;
}

function onlyCall(env: Env): UpstreamCall {
  assert.equal(env.calls.length, 1, `exactly one upstream call expected, saw ${env.calls.length}`);
  const call = env.calls[0];
  assert.ok(call);
  return call;
}

async function assertDenied(env: Env, res: Response, status: number, message: string): Promise<void> {
  assert.equal(res.status, status);
  assert.equal(await errorOf(res), message);
  assert.equal(env.calls.length, 0, 'a denied request must never reach the Cloudflare Realtime API');
}

/** Every allowlisted signalling path shape (provider.ts): the gates must hold on all of them, not only on sessions/new. */
const SIGNALLING_PATHS = [
  'sessions/new',
  'sessions/abcd/tracks/new',
  'sessions/abcd/renegotiate',
  'sessions/abcd/datachannels/new',
  'sessions/abcd/datachannels/establish',
] as const;

/** `token` must be refused with `status`/`message` on EVERY signalling path, and nothing may reach upstream. */
async function assertDeniedOnEverySignallingPath(
  env: Env,
  token: string,
  status: number,
  message: string,
): Promise<void> {
  for (const path of SIGNALLING_PATHS) {
    const res = await proxy(env, path, bearer(token), '{"sessionDescription":{"type":"offer"}}');
    assert.equal(res.status, status, `${path}: status`);
    assert.equal(await errorOf(res), message, `${path}: error`);
    assert.equal(env.calls.length, 0, `${path}: a denied token must never reach the Cloudflare Realtime API`);
  }
}

describe('POST /api/v2/sfu/cf/* bearer gate (index.ts:450-453)', () => {
  it('rejects a missing, malformed, foreign, expired, tampered or wrong-kind bearer with 401 and never calls upstream', async () => {
    const env = createEnv();
    await createRoom(env);
    const good = await join(env, 'c1', 'p1');
    const nowSec = Math.floor(env.clock.ms / 1000);
    const claims = { kind: 'reconnect' as const, roomId: ROOM_ID, pid: 'p1', seatGeneration: 1, attemptId: 0 };
    const foreign = await issueReconnectToken({ ...claims, exp: nowSec + 600 }, OTHER_SECRET);
    const expired = await issueReconnectToken({ ...claims, exp: nowSec - 1 }, SIGN_SECRET);
    const uploadKind = await issueUploadToken(
      {
        kind: 'upload',
        roomId: ROOM_ID,
        matchId: 'm-1',
        attemptId: 0,
        slot: 0,
        artifactKind: 'diagnostics',
        idempotencyKey: 'idem-sfu-proxy-1',
        maxBytes: 1024,
        exp: nowSec + 600,
      },
      SIGN_SECRET,
    );
    const lastChar = good.endsWith('A') ? 'B' : 'A';
    const tampered = `${good.slice(0, -1)}${lastChar}`;

    const attempts: ReadonlyArray<readonly [string, string | null]> = [
      ['no Authorization header', null],
      ['empty bearer', 'Bearer '],
      ['garbage bearer', bearer('not-a-token')],
      ['non-Bearer scheme', `Basic ${good}`],
      ['token signed with another secret', bearer(foreign)],
      ['expired token', bearer(expired)],
      ['upload-kind token', bearer(uploadKind)],
      ['tampered signature', bearer(tampered)],
    ];
    for (const [label, authorization] of attempts) {
      const res = await proxy(env, 'sessions/new', authorization);
      assert.equal(res.status, 401, label);
      assert.equal(await errorOf(res), 'Valid reconnectToken required', label);
    }
    for (const path of SIGNALLING_PATHS.slice(1)) {
      for (const [label, authorization] of attempts) {
        const res = await proxy(env, path, authorization);
        assert.equal(res.status, 401, `${label} on ${path}`);
        assert.equal(await errorOf(res), 'Valid reconnectToken required', `${label} on ${path}`);
      }
    }
    assert.equal(env.calls.length, 0, 'no unauthenticated request may reach upstream');

    const ok = await proxy(env, 'sessions/new', bearer(good));
    assert.equal(ok.status, 200, 'control: the untampered token is accepted');
    assert.equal(env.calls.length, 1);
  });
});

describe('POST /api/v2/sfu/cf/* seat holders are proxied with the server-side Cloudflare credential', () => {
  it('forwards a seated host and a seated guest exactly once each, with the CF bearer and never the browser token', async () => {
    const env = createEnv();
    await createRoom(env);
    const hostToken = await join(env, 'c1', 'p1');
    const guestToken = await join(env, 'c2', 'p2');

    const guestRes = await proxy(env, 'sessions/new', bearer(guestToken));
    assert.equal(guestRes.status, 200);
    assert.deepEqual(await guestRes.json(), { sessionId: 'sess-from-upstream' }, 'upstream body is relayed');
    const guestCall = onlyCall(env);
    assert.equal(guestCall.url, `${CF_BASE}/sessions/new`);
    assert.equal(guestCall.method, 'POST');
    assert.equal(guestCall.headers.get('authorization'), bearer(CF_API_TOKEN));

    const hostRes = await proxy(env, 'sessions/new', bearer(hostToken));
    assert.equal(hostRes.status, 200);
    assert.equal(env.calls.length, 2, 'the host is a member too: one more upstream call, no more');

    for (const call of env.calls) {
      for (const [, value] of call.headers) {
        assert.ok(!value.includes(guestToken) && !value.includes(hostToken), 'a browser token was forwarded upstream');
      }
      assert.ok(!call.url.includes(guestToken) && !call.url.includes(hostToken));
      assert.ok(call.url.startsWith(`${CF_BASE}/`), `upstream URL stays inside the configured app: ${call.url}`);
    }
  });

  it('keeps proxying through a running attempt: lobby-minted (attemptId 0) tokens stay valid, a current-attempt token is valid', async () => {
    const env = createEnv();
    await createRoom(env);
    const hostToken = await join(env, 'c1', 'p1');
    const guestToken = await join(env, 'c2', 'p2');
    await startAttempt(env, 'c1');
    const lateToken = await join(env, 'c3', 'p3'); // minted while attempt 1 runs, so it carries attemptId 1

    for (const token of [hostToken, guestToken, lateToken]) {
      const res = await proxy(env, 'sessions/new', bearer(token));
      assert.equal(res.status, 200);
    }
    assert.equal(env.calls.length, 3);
  });

  it('forwards allowlisted signalling paths verbatim, with a trimmed JSON body and Content-Type', async () => {
    const env = createEnv();
    await createRoom(env);
    const token = await join(env, 'c1', 'p1');
    const longestId = 'a'.repeat(128);
    const paths = [
      'sessions/abcd/datachannels/new',
      'sessions/abcd/datachannels/establish',
      'sessions/abcd/tracks/new',
      'sessions/abcd/renegotiate',
      `sessions/${longestId}/tracks/new`,
      'sessions/Ab_-9z12/renegotiate',
    ];
    for (const path of paths) {
      env.calls.length = 0;
      const sid = path.split('/')[1];
      if (sid) await registerSession(env, sid);
      const res = await proxy(env, path, bearer(token), '  {"sessionDescription":{"type":"offer"}}\n');
      assert.equal(res.status, 200, path);
      const call = onlyCall(env);
      assert.equal(call.url, `${CF_BASE}/${path}`);
      assert.equal(call.headers.get('authorization'), bearer(CF_API_TOKEN));
      assert.equal(call.headers.get('content-type'), 'application/json');
      assert.equal(call.body, '{"sessionDescription":{"type":"offer"}}', 'body is forwarded trimmed');
    }
  });

  it('sessions/new with an empty or {} body sends no body and no Content-Type; a real body is forwarded', async () => {
    const env = createEnv();
    await createRoom(env);
    const token = await join(env, 'c1', 'p1');

    for (const body of ['', '   ', '{}', ' {} \n']) {
      env.calls.length = 0;
      env.clock.ms += 31_000;
      const res = await proxy(env, 'sessions/new', bearer(token), body);
      assert.equal(res.status, 200, JSON.stringify(body));
      const call = onlyCall(env);
      assert.equal(call.body, undefined, `no body for ${JSON.stringify(body)}`);
      assert.equal(call.headers.has('content-type'), false, `no Content-Type for ${JSON.stringify(body)}`);
      assert.equal(call.headers.get('authorization'), bearer(CF_API_TOKEN));
    }

    env.calls.length = 0;
    env.clock.ms += 31_000;
    const withBody = await proxy(env, 'sessions/new', bearer(token), '{"thirdParty":true}');
    assert.equal(withBody.status, 200);
    const call = onlyCall(env);
    assert.equal(call.body, '{"thirdParty":true}', 'a non-empty sessions/new body is not dropped');
    assert.equal(call.headers.get('content-type'), 'application/json');
  });

  it('answers 503 and does not call upstream when the Cloudflare credential is not configured, even for a member', async () => {
    const env = createEnv('none');
    await createRoom(env);
    const token = await join(env, 'c1', 'p1');
    await assertDenied(
      env,
      await proxy(env, 'sessions/new', bearer(token)),
      503,
      'Cloudflare Realtime SFU not configured',
    );
  });

  it('answers 503 with no upstream call on a PARTIAL credential config (app id without token, token without app id)', async () => {
    for (const credentials of ['app-id-only', 'token-only'] as const) {
      const env = createEnv(credentials);
      await createRoom(env);
      const token = await join(env, 'c1', 'p1');
      await registerSession(env, 'abcd');
      for (const path of SIGNALLING_PATHS) {
        if (path === 'sessions/new') env.clock.ms += 31_000;
        const res = await proxy(env, path, bearer(token), '{}');
        assert.equal(res.status, 503, `${credentials} ${path}`);
        assert.equal(await errorOf(res), 'Cloudflare Realtime SFU not configured', `${credentials} ${path}`);
        assert.equal(env.calls.length, 0, `${credentials} ${path}: never forward "Bearer undefined" upstream`);
      }
    }
  });

  it('relays a non-200 upstream answer: the status and the content-type come back unchanged', async () => {
    const replies: ReadonlyArray<readonly [number, string, string]> = [
      [429, 'application/json', '{"errorCode":"rate_limited","errorDescription":"slow down"}'],
      [502, 'text/plain; charset=utf-8', 'upstream said no'],
      [404, 'application/problem+json', '{"title":"no such session"}'],
    ];
    const env = createEnv();
    await createRoom(env);
    const token = await join(env, 'c1', 'p1');
    await registerSession(env, 'abcd');
    for (const [status, contentType, body] of replies) {
      Object.assign(env.upstream, { status, contentType, body });
      for (const path of ['sessions/new', 'sessions/abcd/tracks/new']) {
        if (path === 'sessions/new') env.clock.ms += 31_000;
        const res = await proxy(env, path, bearer(token), '{"a":1}');
        assert.equal(res.status, status, `${path}: upstream ${status} is relayed, not turned into 200`);
        assert.equal(res.headers.get('content-type'), contentType, `${path}: upstream content-type is relayed`);
        assert.equal(await res.text(), body, `${path}: upstream body is relayed`);
      }
    }
    assert.equal(env.calls.length, replies.length * 2, 'each request reached upstream exactly once');
  });
});

describe('POST /api/v2/sfu/cf/* membership (index.ts:454-459 -> evaluateRoomMember)', () => {
  it('denies a token minted at an older attempt (stale attempt token) and never proxies it', async () => {
    const env = createEnv();
    await createRoom(env);
    const hostToken = await join(env, 'c1', 'p1');
    const guestToken = await join(env, 'c2', 'p2');
    await startAttempt(env, 'c1'); // attempt 1
    const lateToken = await join(env, 'c3', 'p3'); // attemptId 1 in the claims

    assert.equal((await proxy(env, 'sessions/new', bearer(lateToken))).status, 200, 'control: valid during attempt 1');
    assert.equal(env.calls.length, 1);

    assert.equal(
      (await controller(env).handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, env.clock.ms)).ok,
      true,
    );
    await startAttempt(env, 'c1'); // attempt 2
    env.calls.length = 0;
    await assertDenied(env, await proxy(env, 'sessions/new', bearer(lateToken)), 403, 'Stale attempt token');
    await assertDeniedOnEverySignallingPath(env, lateToken, 403, 'Stale attempt token');
    // attemptId 0 is the lobby-minted wildcard and is not stale.
    for (const token of [hostToken, guestToken]) {
      assert.equal((await proxy(env, 'sessions/new', bearer(token))).status, 200);
    }
    assert.equal(env.calls.length, 2);
  });

  it('denies a sealed seat after a seal-report finalises it at a non-zero frame', async () => {
    const env = createEnv();
    await createRoom(env);
    const hostToken = await join(env, 'c1', 'p1');
    const guestToken = await join(env, 'c2', 'p2');
    await startAttempt(env, 'c1');
    assert.equal((await proxy(env, 'sessions/new', bearer(guestToken))).status, 200, 'control: seated before seal');
    env.calls.length = 0;

    await controller(env).handleSocketClose('c2', env.clock.ms);
    env.clock.ms += (DISCONNECT_GRACE_S + 1) * 1000;
    const sealed = await controller(env).handleWsMessage(
      'c1',
      { type: 'seal-report', attemptId: 1, departedSlot: 1, highestContiguousFrame: 10 },
      env.clock.ms,
    );
    assert.equal(sealed.ok, true);
    const view = await controller(env).getView(env.clock.ms);
    assert.equal(view?.seats[1]?.sealedAtFrame, 11, 'precondition: the guest seat is sealed at frame 11');

    await assertDenied(env, await proxy(env, 'sessions/new', bearer(guestToken)), 403, NO_ACTIVE_SEAT);
    await assertDeniedOnEverySignallingPath(env, guestToken, 403, NO_ACTIVE_SEAT);
    assert.equal((await proxy(env, 'sessions/new', bearer(hostToken))).status, 200, 'the unsealed host is unaffected');
    assert.equal(env.calls.length, 1);
  });

  it('denies a seat sealed at frame 0 (a seal frame of 0 is still sealed, not "falsy")', async () => {
    const env = createEnv();
    await createRoom(env);
    await join(env, 'c1', 'p1');
    const guestToken = await join(env, 'c2', 'p2');
    await startAttempt(env, 'c1');

    await controller(env).handleSocketClose('c2', env.clock.ms);
    env.clock.ms += (DISCONNECT_GRACE_S + 1) * 1000;
    await controller(env).handleAlarm(env.clock.ms); // grace expired: opens the 3 s seal collection
    env.clock.ms += 4000;
    await controller(env).handleAlarm(env.clock.ms); // deadline passed with no reports: seals at frame 0
    const view = await controller(env).getView(env.clock.ms);
    assert.equal(view?.seats[1]?.sealedAtFrame, 0, 'precondition: sealed at frame 0');

    await assertDenied(env, await proxy(env, 'sessions/new', bearer(guestToken)), 403, NO_ACTIVE_SEAT);
    await assertDeniedOnEverySignallingPath(env, guestToken, 403, NO_ACTIVE_SEAT);
  });

  it('denies a previous holder of a reassigned seat: same pid re-admitted at a new seatGeneration', async () => {
    const env = createEnv();
    await createRoom(env);
    await join(env, 'c1', 'p1');
    const oldToken = await join(env, 'c2', 'p2'); // slot 1, seatGeneration 1
    await controller(env).handleSocketClose('c2', env.clock.ms);
    env.clock.ms += (DISCONNECT_GRACE_S + 1) * 1000; // lobby grace expires, the seat is freed on the next wake
    const newToken = await join(env, 'c2b', 'p2'); // same pid, fresh admission
    const view = await controller(env).getView(env.clock.ms);
    assert.equal(view?.seats[1]?.pid, 'p2');
    assert.equal(view?.seats[1]?.seatGeneration, 2, 'precondition: the seat generation was bumped');

    await assertDenied(env, await proxy(env, 'sessions/new', bearer(oldToken)), 403, NO_ACTIVE_SEAT);
    await assertDeniedOnEverySignallingPath(env, oldToken, 403, NO_ACTIVE_SEAT);
    assert.equal(
      (await proxy(env, 'sessions/new', bearer(newToken))).status,
      200,
      'the re-admitted holder is a member',
    );
    assert.equal(env.calls.length, 1);
  });

  it('denies a previous holder of a reassigned seat: the seat now belongs to another pid', async () => {
    const env = createEnv();
    await createRoom(env);
    await join(env, 'c1', 'p1');
    const oldToken = await join(env, 'c2', 'p2');
    await controller(env).handleSocketClose('c2', env.clock.ms);
    env.clock.ms += (DISCONNECT_GRACE_S + 1) * 1000;
    const takerToken = await join(env, 'c3', 'p3');
    const view = await controller(env).getView(env.clock.ms);
    assert.equal(view?.seats[1]?.pid, 'p3', 'precondition: p3 took slot 1');

    await assertDenied(env, await proxy(env, 'sessions/new', bearer(oldToken)), 403, NO_ACTIVE_SEAT);
    await assertDeniedOnEverySignallingPath(env, oldToken, 403, NO_ACTIVE_SEAT);
    assert.equal((await proxy(env, 'sessions/new', bearer(takerToken))).status, 200);
    assert.equal(env.calls.length, 1);
  });

  it('denies every member of a closed room', async () => {
    const env = createEnv();
    await createRoom(env);
    const token = await join(env, 'c1', 'p1');
    assert.equal((await proxy(env, 'sessions/new', bearer(token))).status, 200, 'control: open room');
    env.calls.length = 0;

    await controller(env).handleSocketClose('c1', env.clock.ms);
    env.clock.ms += (SILENT_ROOM_GRACE_S + 1) * 1000; // zero participants for the silent-room grace; the token (1 h) is still valid
    await assertDenied(env, await proxy(env, 'sessions/new', bearer(token)), 403, 'Room is closed');
    await assertDeniedOnEverySignallingPath(env, token, 403, 'Room is closed');
  });

  it('denies a correctly signed token whose room does not exist', async () => {
    const env = createEnv();
    const nowSec = Math.floor(env.clock.ms / 1000);
    const token = await issueReconnectToken(
      { kind: 'reconnect', roomId: 'NOROOM', pid: 'p1', seatGeneration: 1, attemptId: 0, exp: nowSec + 600 },
      SIGN_SECRET,
    );
    await assertDenied(env, await proxy(env, 'sessions/new', bearer(token)), 403, 'Room not found');
    await assertDeniedOnEverySignallingPath(env, token, 403, 'Room not found');
  });
});

describe('POST /api/v2/sfu/cf/* path allowlist (provider.ts proxyCloudflareRealtime)', () => {
  it('refuses a member on any path outside the signalling allowlist and never calls upstream', async () => {
    const env = createEnv();
    await createRoom(env);
    const token = await join(env, 'c1', 'p1');
    const denied = [
      'sessions/abc/../../x', // the URL parser collapses the dot segments; the remainder is not allowlisted either way
      'sessions/abcd1234%2F..%2F..%2Fx/tracks/new', // encoded traversal decodes into extra segments
      'sessions/abc/tracks/new', // session id shorter than 4
      `sessions/${'a'.repeat(129)}/tracks/new`, // session id longer than 128
      'sessions/abcd/tracks/close',
      'sessions/abcd/tracks/new/extra',
      'sessions/abcd/datachannels/close',
      'sessions/new/extra',
      'sessions/abcd',
      'apps/other-app/sessions/new',
      'apps/x/sessions/abcd/tracks/new', // an app prefix in front of an otherwise allowlisted path (regex must be anchored)
      'x/sessions/abcd/tracks/new', // any other prefix, same
      '/apps/x/sessions/new', // leading slashes are stripped first, the prefix remains and is refused
      'sessions/ab.cd/tracks/new', // `.` is not in the session id alphabet [A-Za-z0-9_-]
      'x',
    ];
    for (const path of denied) {
      const res = await proxy(env, path, bearer(token), '{}');
      assert.equal(res.status, 403, path);
      assert.equal(await errorOf(res), DENIED_PATH, path);
    }
    assert.equal(env.calls.length, 0, 'no disallowed path may be proxied');
  });

  it('strips leading slashes before the allowlist check and forwards the clean path (no "//" upstream)', async () => {
    // Real behaviour: Hono hands `/sessions/new` / `//sessions/new` to the handler as the subpath and provider.ts removes
    // the leading slashes, so these are the SAME allowlisted paths as without them, not an escape from the app base.
    const env = createEnv();
    await createRoom(env);
    const token = await join(env, 'c1', 'p1');
    await registerSession(env, 'abcd');
    for (const [path, forwarded] of [
      ['/sessions/abcd/tracks/new', 'sessions/abcd/tracks/new'],
      ['/sessions/new', 'sessions/new'],
      ['//sessions/new', 'sessions/new'],
    ] as const) {
      env.calls.length = 0;
      if (forwarded === 'sessions/new') env.clock.ms += 31_000;
      const res = await proxy(env, path, bearer(token), '{}');
      assert.equal(res.status, 200, path);
      assert.equal(onlyCall(env).url, `${CF_BASE}/${forwarded}`, `${path}: forwarded without the leading slash`);
    }
  });
});
describe('evaluateRoomMember (worker/src/do/room-do-http.ts:146-171)', () => {
  function newRoom(): RoomDomain {
    return new RoomDomain({
      roomId: 'UNIT1',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });
  }

  function seatedRoom(): RoomDomain {
    const room = newRoom();
    assert.equal(room.joinPlayer('p1', 'Host', 'c1', false, 1000).ok, true);
    assert.equal(room.joinPlayer('p2', 'Guest', 'c2', false, 1000).ok, true);
    return room;
  }

  it('closed room: denied before any credential is looked at', () => {
    const room = seatedRoom();
    room.joinSpectator('s1', 'cs1', 1000);
    room.state = 'closed';
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p1', seatGeneration: 1 }), {
      ok: false,
      reason: 'Room is closed',
    });
    assert.deepEqual(evaluateRoomMember(room, { spectatorPid: 's1' }), { ok: false, reason: 'Room is closed' });
  });

  it('seat holder: host and player roles, slot and attemptId come from the authoritative room', () => {
    const room = seatedRoom();
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p1', seatGeneration: 1 }), {
      ok: true,
      reason: null,
      role: 'host',
      slot: 0,
      attemptId: 0,
    });
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p2', seatGeneration: 1 }), {
      ok: true,
      reason: null,
      role: 'player',
      slot: 1,
      attemptId: 0,
    });
  });

  it('stale attempt: only a token for the current attempt, or attemptId 0 / absent, is accepted', () => {
    const room = seatedRoom();
    room.setRomReady('p1', true, { sha256: SHA }, 1500);
    room.setRomReady('p2', true, { sha256: SHA }, 1500);
    assert.equal(room.startAttempt('p1', 'rollback', 2, SHA, null, 2000).ok, true);
    assert.equal(room.endAttempt('p1', 1, 2500).ok, true);
    assert.equal(room.startAttempt('p1', 'rollback', 2, SHA, null, 3000).ok, true);
    assert.equal(room.attemptId, 2);
    const base = { pid: 'p2', seatGeneration: 1 };
    assert.deepEqual(evaluateRoomMember(room, { ...base, tokenAttemptId: 1 }), {
      ok: false,
      reason: 'Stale attempt token',
    });
    assert.deepEqual(evaluateRoomMember(room, { ...base, tokenAttemptId: 3 }), {
      ok: false,
      reason: 'Stale attempt token',
    });
    for (const tokenAttemptId of [2, 0]) {
      const verdict = evaluateRoomMember(room, { ...base, tokenAttemptId });
      assert.equal(verdict.ok, true, `tokenAttemptId ${tokenAttemptId}`);
      assert.equal(verdict.attemptId, 2);
    }
    assert.equal(evaluateRoomMember(room, base).ok, true, 'a missing tokenAttemptId is not stale');
  });

  it('no active seat: unknown pid, wrong seatGeneration, and sealed seats (including frame 0) are all denied', () => {
    const room = seatedRoom();
    const denied = { ok: false, reason: NO_ACTIVE_SEAT };
    assert.deepEqual(evaluateRoomMember(room, { pid: 'nobody', seatGeneration: 1 }), denied);
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p2', seatGeneration: 2 }), denied, 'right pid, newer generation');
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p2', seatGeneration: 99 }), denied);
    const p2Seat = room.seats[1];
    assert.ok(p2Seat);
    p2Seat.sealedAtFrame = 0;
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p2', seatGeneration: 1 }), denied, 'sealed at frame 0');
    p2Seat.sealedAtFrame = 42;
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p2', seatGeneration: 1 }), denied, 'sealed at frame 42');
    assert.equal(evaluateRoomMember(room, { pid: 'p1', seatGeneration: 1 }).ok, true, 'the other seat is untouched');
  });

  it('seat credentials never fall through to the spectator branch', () => {
    const room = seatedRoom();
    room.joinSpectator('s1', 'cs1', 1000);
    const verdict = evaluateRoomMember(room, { pid: 'nobody', seatGeneration: 1, spectatorPid: 's1' });
    assert.deepEqual(verdict, { ok: false, reason: NO_ACTIVE_SEAT });
  });

  it('spectators: a joined spectator is a member (role spectator, slot 0); anyone else is not', () => {
    const room = seatedRoom();
    room.joinSpectator('s1', 'cs1', 1000);
    assert.deepEqual(evaluateRoomMember(room, { spectatorPid: 's1' }), {
      ok: true,
      reason: null,
      role: 'spectator',
      slot: 0,
      attemptId: 0,
    });
    assert.deepEqual(evaluateRoomMember(room, { spectatorPid: 'stranger' }), {
      ok: false,
      reason: 'Not a member of this room',
    });
  });

  it('missing credentials: an empty input, a pid without seatGeneration, or a seatGeneration without pid is denied', () => {
    const room = seatedRoom();
    const denied = { ok: false, reason: 'Membership credentials required' };
    assert.deepEqual(evaluateRoomMember(room, {}), denied);
    assert.deepEqual(evaluateRoomMember(room, { pid: 'p1' }), denied);
    assert.deepEqual(evaluateRoomMember(room, { seatGeneration: 1 }), denied);
    assert.deepEqual(evaluateRoomMember(room, { tokenAttemptId: 0 }), denied);
  });
});
