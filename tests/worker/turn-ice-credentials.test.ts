import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { z } from '../../shared/zod-jitless.ts';
import {
  createCloudflareDeps,
  createLocalWorkerHarness,
  isolateSfuCredentialLimiter,
  resetIsolateCachesForTest,
} from '../../worker/src/http/worker-bindings.ts';
import { createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';
import {
  DEFAULT_TURN_CACHE_MAX_TTL_SEC,
  DEFAULT_TURN_TTL_SEC,
  MAX_TURN_CACHE_ENTRIES,
  SfuCredentialLimiter,
  TurnCredentialBroker,
  type IceServerConfig,
} from '../../worker/src/sfu/turn.ts';

const SIGN_SECRET = 'turn-ice-creds-signing-secret-32-bytes!';
const IP_SALT = 'turn-ice-creds-ip-hash-salt-32-bytes!!';
const ADMIN_KEY = 'turn-ice-creds-admin-key-2026';
const TEST_SHA = 'a'.repeat(64);

const TurnReqBodySchema = z.object({
  ttl: z.number(),
  customIdentifier: z.string(),
});

const GrantBodySchema = z.object({
  token: z.string(),
  iceServers: z.array(z.object({ urls: z.union([z.string(), z.array(z.string())]) })).optional(),
});

function makeTurnResponse(servers: readonly IceServerConfig[]): Response {
  return new Response(JSON.stringify({ iceServers: servers }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  resetIsolateCachesForTest();
});

describe('TurnCredentialBroker & SfuCredentialBroker ICE minting', () => {
  it('mints Cloudflare TURN credentials with 600s TTL, cache hit/expiry, and LRU eviction', async () => {
    assert.equal(DEFAULT_TURN_TTL_SEC, 600);
    let nowMs = 1_700_000_000_000;
    const requests: Array<{ url: string; auth: string | null; body: { ttl: number; customIdentifier: string } }> = [];
    let seq = 0;

    const turnBroker = new TurnCredentialBroker({
      cfTurnEndpoint: 'https://rtc.live.cloudflare.com/v1/',
      cfTurnKeyId: 'turn-key-1',
      cfTurnApiToken: 'turn-secret-token',
      nowMs: () => nowMs,
      fetchFn: async (input, init) => {
        seq += 1;
        const headers = new Headers(init?.headers);
        requests.push({
          url: String(input),
          auth: headers.get('authorization'),
          body: TurnReqBodySchema.parse(JSON.parse(String(init?.body ?? '{}'))),
        });
        return makeTurnResponse([
          {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
            username: `user-${seq}`,
            credential: `pass-${seq}`,
          },
        ]);
      },
    });

    const first = await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, 1);
    assert.equal(
      requests[0]?.url,
      'https://rtc.live.cloudflare.com/v1/turn/keys/turn-key-1/credentials/generate-ice-servers',
    );
    assert.equal(requests[0]?.auth, 'Bearer turn-secret-token');
    assert.deepEqual(requests[0]?.body, { ttl: 600, customIdentifier: 'room-alpha:0' });
    assert.equal(first[0]?.username, 'user-1');

    nowMs += (DEFAULT_TURN_CACHE_MAX_TTL_SEC - 1) * 1000;
    assert.deepEqual(await turnBroker.getIceServers('room-alpha:0'), first);
    assert.equal(requests.length, 1);

    nowMs += 1000;
    const refreshed = await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, 2);
    assert.equal(refreshed[0]?.username, 'user-2');

    for (let i = 1; i < MAX_TURN_CACHE_ENTRIES; i += 1) {
      await turnBroker.getIceServers(`room-lru:${i}`);
    }
    assert.equal(turnBroker.getCacheSize(), MAX_TURN_CACHE_ENTRIES);
    const beforeOverflowCount = requests.length;
    await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, beforeOverflowCount);

    await turnBroker.getIceServers('room-lru:overflow');
    assert.equal(turnBroker.getCacheSize(), MAX_TURN_CACHE_ENTRIES);

    await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, beforeOverflowCount + 1);
    await turnBroker.getIceServers('room-lru:1');
    assert.equal(requests.length, beforeOverflowCount + 2);
  });

  it('coalesces concurrent cache-miss mints into a single upstream TURN fetch', async () => {
    let fetchCount = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const turnBroker = new TurnCredentialBroker({
      cfTurnKeyId: 'k-coalesce',
      cfTurnApiToken: 't-coalesce',
      fetchFn: async () => {
        fetchCount += 1;
        await gate;
        return makeTurnResponse([{ urls: 'turn:coalesce.example:3478', username: 'u-co', credential: 'p-co' }]);
      },
    });

    const pending = Promise.all([
      turnBroker.getIceServers('room-co:0'),
      turnBroker.getIceServers('room-co:0'),
      turnBroker.getIceServers('room-co:0'),
    ]);
    await Promise.resolve();
    assert.equal(fetchCount, 1);
    releaseFetch();
    const [a, b, c] = await pending;
    assert.equal(fetchCount, 1);
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
  });

  it('caps cache TTL at floor(ttlSec / 2) and skips TURN when allowTurnMint is not true or role is spectator', async () => {
    let nowMs = 1_700_000_000_000;
    let calls = 0;
    const shortBroker = new TurnCredentialBroker({
      cfTurnKeyId: 'k-short',
      cfTurnApiToken: 'tok-short',
      ttlSec: 100,
      nowMs: () => nowMs,
      fetchFn: async () => {
        calls += 1;
        return makeTurnResponse([{ urls: 'turn:short.example:3478', username: `u-${calls}`, credential: 'c' }]);
      },
    });
    await shortBroker.getIceServers('short:0');
    nowMs += 49_000;
    await shortBroker.getIceServers('short:0');
    assert.equal(calls, 1);
    nowMs += 1_000;
    await shortBroker.getIceServers('short:0');
    assert.equal(calls, 2);

    const customIdentifiers: string[] = [];
    const sfuBroker = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-id',
      cfRealtimeApiToken: 'app-token',
      cfTurnEndpoint: 'https://turn.cloudflare.test/v1',
      cfTurnKeyId: 'turn-key',
      cfTurnApiToken: 'turn-token',
      nowSec: () => 1_700_000_000,
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.includes('/credentials/generate-ice-servers')) {
          const parsed = TurnReqBodySchema.parse(JSON.parse(String(init?.body ?? '{}')));
          customIdentifiers.push(parsed.customIdentifier);
          return makeTurnResponse([{ urls: 'turns:edge.test:5349?transport=tcp', username: 'p0', credential: 'sec' }]);
        }
        return new Response(JSON.stringify({ sessionId: 'cf-sess-1' }), { status: 200 });
      },
    });

    const spectatorGrant = await sfuBroker.issueGrant(
      { roomId: 'r-ice', attemptId: 2, slot: 3, role: 'spectator' },
      { allowTurnMint: true },
    );
    assert.equal(spectatorGrant.iceServers, undefined);

    const ineligiblePlayerGrant = await sfuBroker.issueGrant({
      roomId: 'r-ice',
      attemptId: 2,
      slot: 1,
      role: 'player',
    });
    assert.equal(ineligiblePlayerGrant.iceServers, undefined);
    assert.deepEqual(customIdentifiers, []);

    const eligibleGrant = await sfuBroker.issueGrant(
      { roomId: 'r-ice', attemptId: 2, slot: 1, role: 'player' },
      { allowTurnMint: true },
    );
    assert.deepEqual(customIdentifiers, ['r-ice:1']);
    assert.equal(eligibleGrant.iceServers?.[0]?.urls, 'turns:edge.test:5349?transport=tcp');
  });

  it('fails open on TURN HTTP 500/timeout, rejects invalid schemes, and supports stun-only fallback', async () => {
    const http500Turn = new TurnCredentialBroker({
      cfTurnKeyId: 'k-500',
      cfTurnApiToken: 't-500',
      fetchFn: async () => new Response('upstream failure', { status: 500 }),
    });
    const broker500 = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-500',
      cfRealtimeApiToken: 'tok-500',
      turnBroker: http500Turn,
      fetchFn: async () => new Response(JSON.stringify({ sessionId: 'sfu-ok-500' }), { status: 200 }),
    });
    const grant500 = await broker500.issueGrant(
      { roomId: 'r-500', attemptId: 1, slot: 0, role: 'host' },
      { allowTurnMint: true },
    );
    assert.equal(grant500.token, 'sfu-ok-500');
    assert.equal(grant500.iceServers, undefined);

    const slowTurn = new TurnCredentialBroker({
      cfTurnKeyId: 'k-slow',
      cfTurnApiToken: 't-slow',
      timeoutMs: 25,
      fetchFn: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });
    const brokerTimeout = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-slow',
      cfRealtimeApiToken: 'tok-slow',
      turnBroker: slowTurn,
      fetchFn: async () => new Response(JSON.stringify({ sessionId: 'sfu-ok-timeout' }), { status: 200 }),
    });
    const grantTimeout = await brokerTimeout.issueGrant(
      { roomId: 'r-slow', attemptId: 1, slot: 0, role: 'player' },
      { allowTurnMint: true },
    );
    assert.equal(grantTimeout.token, 'sfu-ok-timeout');
    assert.equal(grantTimeout.iceServers, undefined);

    for (const badUrl of ['http://evil.example/ice', 'https://evil.example/ice', 'javascript:alert(1)']) {
      const badTurn = new TurnCredentialBroker({
        cfTurnKeyId: 'k-bad',
        cfTurnApiToken: 't-bad',
        fetchFn: async () => makeTurnResponse([{ urls: badUrl }]),
      });
      await assert.rejects(() => badTurn.getIceServers('r-bad:0'), /validation/);
      assert.equal(badTurn.getCacheSize(), 0);
    }

    const deps = createCloudflareDeps({
      PRIMARY_SFU_PROVIDER: 'livekit',
      LIVEKIT_ENDPOINT: 'wss://livekit.test',
      LIVEKIT_API_KEY: 'lk-key',
      LIVEKIT_API_SECRET: 'lk-secret-32-bytes-minimum-test!!',
      STUN_URLS: 'stun:stun.cloudflare.com:3478, http://evil.example, turn:not-stun.example:3478',
    });
    const stunGrant = await deps.sfuBroker.issueGrant({ roomId: 'r-stun', attemptId: 3, slot: 0, role: 'player' });
    assert.deepEqual(stunGrant.iceServers, [{ urls: 'stun:stun.cloudflare.com:3478' }]);
  });

  it('reuses isolate TurnCredentialBroker across createCloudflareDeps calls and isolates distinct TURN configs', async () => {
    const origFetch = globalThis.fetch;
    let turnFetchCalls = 0;
    globalThis.fetch = async (input) => {
      assert.ok(String(input).includes('/credentials/generate-ice-servers'));
      turnFetchCalls += 1;
      return makeTurnResponse([{ urls: `turn:edge-${turnFetchCalls}.test:3478`, username: 'u', credential: 'p' }]);
    };
    try {
      const envA = {
        PRIMARY_SFU_PROVIDER: 'livekit',
        LIVEKIT_ENDPOINT: 'wss://livekit.test',
        LIVEKIT_API_KEY: 'lk-key',
        LIVEKIT_API_SECRET: 'lk-secret-32-bytes-minimum-test!!',
        CF_TURN_ENDPOINT: 'https://turn.test/v1',
        CF_TURN_KEY_ID: 'key-a',
        CF_TURN_API_TOKEN: 'tok-a',
      };
      const depsA1 = createCloudflareDeps(envA);
      const depsA2 = createCloudflareDeps(envA);
      const g1 = await depsA1.sfuBroker.issueGrant(
        { roomId: 'iso-room', attemptId: 1, slot: 0, role: 'player' },
        { allowTurnMint: true },
      );
      const g2 = await depsA2.sfuBroker.issueGrant(
        { roomId: 'iso-room', attemptId: 1, slot: 0, role: 'player' },
        { allowTurnMint: true },
      );
      assert.equal(turnFetchCalls, 1);
      assert.deepEqual(g1.iceServers, g2.iceServers);

      const depsB = createCloudflareDeps({ ...envA, CF_TURN_KEY_ID: 'key-b', CF_TURN_API_TOKEN: 'tok-b' });
      const g3 = await depsB.sfuBroker.issueGrant(
        { roomId: 'iso-room', attemptId: 1, slot: 0, role: 'player' },
        { allowTurnMint: true },
      );
      assert.equal(turnFetchCalls, 2);
      assert.notDeepEqual(g3.iceServers, g1.iceServers);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Worker /api/v2/sfu/credentials eligibility & rate limiting', () => {
  async function setupApp(clock: { ms: number }, limiter = new SfuCredentialLimiter()) {
    let sfuCalls = 0;
    let turnCalls = 0;
    const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clock.ms });
    const turnBroker = new TurnCredentialBroker({
      cfTurnKeyId: 'k-worker',
      cfTurnApiToken: 't-worker',
      nowMs: () => clock.ms,
      ipLimiter: limiter,
      fetchFn: async () => {
        turnCalls += 1;
        return makeTurnResponse([{ urls: 'turn:worker.test:3478', username: `u-${turnCalls}`, credential: 'c' }]);
      },
    });
    const sfuBroker = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'cf-app',
      cfRealtimeApiToken: 'cf-tok',
      turnBroker,
      nowSec: () => Math.floor(clock.ms / 1000),
      fetchFn: async () => {
        sfuCalls += 1;
        return new Response(JSON.stringify({ sessionId: `sfu-${sfuCalls}` }), { status: 200 });
      },
    });
    const app = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker,
      sfuCredentialLimiter: limiter,
      allowedWsOrigins: ['https://kaillera.test'],
      nowMs: () => clock.ms,
    });
    return { app, harness, getCounts: () => ({ sfuCalls, turnCalls }) };
  }

  async function allocateAndJoin(
    env: Awaited<ReturnType<typeof setupApp>>,
    roomId: string,
    pid: string,
    connId: string,
    sfuOnlyPreferred: boolean,
    clock: { ms: number },
  ): Promise<string> {
    if (!env.harness.rooms.has(roomId)) {
      const res = await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId, roomName: roomId, mode: 'streaming', captureAllowed: false }),
      });
      assert.equal(res.status, 201);
    }
    const ctrl = env.harness.rooms.get(roomId);
    assert.ok(ctrl);
    const out = await ctrl.handleWsMessage(
      connId,
      { type: 'join', wireVersion: WIRE_VERSION, pid, name: pid, role: 'player', sfuOnlyPreferred, capabilities: [] },
      clock.ms,
    );
    assert.equal(out.ok, true);
    if (out.reply.type === 'joined' && out.reply.slot === 0) {
      await ctrl.handleWsMessage(connId, { type: 'rom-ready', ready: true, sha256: TEST_SHA }, clock.ms);
    }
    return String(out.reply.reconnectToken);
  }

  async function reqCreds(
    app: ReturnType<typeof createWorkerApp>,
    roomId: string,
    reconnectToken: string,
    ip: string,
  ): Promise<Response> {
    return app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ roomId, reconnectToken, preferredProvider: 'cloudflare-realtime' }),
    });
  }

  it('mints TURN only for active 2P+ non-sfuOnly matches and enforces seat/IP/TURN rate limits', async () => {
    const clock = { ms: 1_700_000_000_000 };
    const env = await setupApp(clock, isolateSfuCredentialLimiter);

    // (i) 1P lobby creator -> 200 with 0 upstream TURN calls.
    const tok0 = await allocateAndJoin(env, 'RM1P01', 'p0', 'c0', false, clock);
    const r1 = await reqCreds(env.app, 'RM1P01', tok0, '10.0.0.1');
    assert.equal(r1.status, 200);
    assert.equal(GrantBodySchema.parse(await r1.json()).iceServers, undefined);
    assert.equal(env.getCounts().turnCalls, 0);

    // (ii) 2P active match (playing, !sfuOnlyPreferred) -> 200 with minted TURN iceServers.
    const tokA = await allocateAndJoin(env, 'RM2P01', 'pa', 'ca', false, clock);
    await allocateAndJoin(env, 'RM2P01', 'pb', 'cb', false, clock);
    const startOk = await env.harness.rooms
      .get('RM2P01')!
      .handleWsMessage(
        'ca',
        { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: TEST_SHA, sessionSaveHash: null },
        clock.ms,
      );
    assert.equal(startOk.ok, true);

    const r2 = await reqCreds(env.app, 'RM2P01', tokA, '10.0.0.2');
    assert.equal(r2.status, 200);
    assert.equal(GrantBodySchema.parse(await r2.json()).iceServers?.[0]?.urls, 'turn:worker.test:3478');
    assert.equal(env.getCounts().turnCalls, 1);

    // (iii) 2P active match with sfuOnlyPreferred: true -> 0 upstream TURN calls.
    const tokS0 = await allocateAndJoin(env, 'RMSFU1', 'ps0', 'cs0', false, clock);
    await allocateAndJoin(env, 'RMSFU1', 'ps1', 'cs1', true, clock);
    await env.harness.rooms
      .get('RMSFU1')!
      .handleWsMessage(
        'cs0',
        { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: TEST_SHA, sessionSaveHash: null },
        clock.ms,
      );
    const r3 = await reqCreds(env.app, 'RMSFU1', tokS0, '10.0.0.3');
    assert.equal(r3.status, 200);
    assert.equal(GrantBodySchema.parse(await r3.json()).iceServers, undefined);
    assert.equal(env.getCounts().turnCalls, 1);

    // (iv-a) > 6/60s per seat (r2 was 1st, 5 more = 6 allowed, 7th returns 429 with 0 upstream calls).
    for (let i = 0; i < 5; i += 1) {
      const ok = await reqCreds(env.app, 'RM2P01', tokA, `10.1.0.${i}`);
      assert.equal(ok.status, 200);
    }
    const beforeSeatLimit = env.getCounts();
    const seatLimited = await reqCreds(env.app, 'RM2P01', tokA, '10.1.0.99');
    assert.equal(seatLimited.status, 429);
    assert.deepEqual(env.getCounts(), beforeSeatLimit);

    // (iv-b) > 12/60s per IP -> 429 with 0 upstream calls.
    const tokIp = await allocateAndJoin(env, 'RMIP01', 'pip', 'cip', false, clock);
    for (let i = 0; i < 12; i += 1) {
      await reqCreds(env.app, 'RMIP01', tokIp, '10.9.9.9');
    }
    const beforeIpLimit = env.getCounts();
    const ipLimited = await reqCreds(env.app, 'RMIP01', tokIp, '10.9.9.9');
    assert.equal(ipLimited.status, 429);
    assert.deepEqual(env.getCounts(), beforeIpLimit);

    // (v) > 4/60s metered TURN mints per IP across distinct active rooms -> 5th returns 200 without iceServers and 0 TURN call.
    const sharedIp = '10.20.20.20';
    for (let r = 0; r < 5; r += 1) {
      const rid = `RMCAP${r}`;
      const ta = await allocateAndJoin(env, rid, 'pa', 'ca', false, clock);
      await allocateAndJoin(env, rid, 'pb', 'cb', false, clock);
      await env.harness.rooms
        .get(rid)!
        .handleWsMessage(
          'ca',
          { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: TEST_SHA, sessionSaveHash: null },
          clock.ms,
        );
      const beforeTurn = env.getCounts().turnCalls;
      const resp = await reqCreds(env.app, rid, ta, sharedIp);
      assert.equal(resp.status, 200);
      const body = GrantBodySchema.parse(await resp.json());
      if (r < 4) {
        assert.equal(body.iceServers?.[0]?.urls, 'turn:worker.test:3478');
        assert.equal(env.getCounts().turnCalls, beforeTurn + 1);
      } else {
        assert.equal(body.iceServers, undefined);
        assert.equal(env.getCounts().turnCalls, beforeTurn);
      }
    }
  });

  it('POST /api/v2/sfu/ice refreshes TURN ICE without SFU calls and respects eligibility & rate limits', async () => {
    const clock = { ms: 1_700_000_000_000 };
    const env = await setupApp(clock);
    const reqIce = (roomId: string, token: string | null, ip: string) =>
      env.app.request('https://worker.test/api/v2/sfu/ice', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify(token !== null ? { roomId, reconnectToken: token } : { roomId }),
      });

    const IceOnlySchema = z.object({
      iceServers: z.array(z.object({ urls: z.string() })),
      ttlSec: z.number().int().optional(),
    });

    // Unauthenticated rejected (401).
    assert.equal((await reqIce('RMICE1', null, '10.30.0.1')).status, 401);

    // Lobby returns { iceServers: [] } with 0 TURN calls, 0 SFU calls, and omits ttlSec.
    const tok0 = await allocateAndJoin(env, 'RMICE1', 'p0', 'c0', false, clock);
    const rLobby = await reqIce('RMICE1', tok0, '10.30.0.2');
    assert.equal(rLobby.status, 200);
    const lobbyBody = IceOnlySchema.parse(await rLobby.json());
    assert.deepEqual(lobbyBody.iceServers, []);
    assert.equal(lobbyBody.ttlSec, undefined);
    assert.deepEqual(env.getCounts(), { sfuCalls: 0, turnCalls: 0 });

    // Playing 2P !sfuOnly mints TURN iceServers with ttlSec=600 and decrements ttlSec cleanly on cache hits.
    await allocateAndJoin(env, 'RMICE1', 'p1', 'c1', false, clock);
    await env.harness.rooms
      .get('RMICE1')!
      .handleWsMessage(
        'c0',
        { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: TEST_SHA, sessionSaveHash: null },
        clock.ms,
      );
    const rPlay = await reqIce('RMICE1', tok0, '10.30.0.3');
    assert.equal(rPlay.status, 200);
    const playBody = IceOnlySchema.parse(await rPlay.json());
    assert.equal(playBody.iceServers[0]?.urls, 'turn:worker.test:3478');
    assert.equal(playBody.ttlSec, 600);
    assert.deepEqual(env.getCounts(), { sfuCalls: 0, turnCalls: 1 });

    clock.ms += 120_000;
    const rCached = await reqIce('RMICE1', tok0, '10.30.0.5');
    assert.equal(rCached.status, 200);
    assert.equal(IceOnlySchema.parse(await rCached.json()).ttlSec, 480);
    assert.deepEqual(env.getCounts(), { sfuCalls: 0, turnCalls: 1 });

    // sfuOnlyPreferred skips TURN minting with 0 additional TURN/SFU calls.
    const tokS0 = await allocateAndJoin(env, 'RMICE2', 'ps0', 'cs0', false, clock);
    await allocateAndJoin(env, 'RMICE2', 'ps1', 'cs1', true, clock);
    await env.harness.rooms
      .get('RMICE2')!
      .handleWsMessage(
        'cs0',
        { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: TEST_SHA, sessionSaveHash: null },
        clock.ms,
      );
    const rSfuOnly = await reqIce('RMICE2', tokS0, '10.30.0.4');
    assert.equal(rSfuOnly.status, 200);
    assert.deepEqual(IceOnlySchema.parse(await rSfuOnly.json()).iceServers, []);
    assert.deepEqual(env.getCounts(), { sfuCalls: 0, turnCalls: 1 });

    // > 6/60s per seat (clock jumped +120s so rCached is #1 in current window; 5 more = 6; 7th returns 429).
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await reqIce('RMICE1', tok0, `10.30.1.${i}`)).status, 200);
    }
    assert.equal((await reqIce('RMICE1', tok0, '10.30.1.99')).status, 429);

    // > 12/60s per IP returns 429.
    const tokIp = await allocateAndJoin(env, 'RMICE3', 'pip', 'cip', false, clock);
    for (let i = 0; i < 12; i += 1) {
      await reqIce('RMICE3', tokIp, '10.40.0.1');
    }
    assert.equal((await reqIce('RMICE3', tokIp, '10.40.0.1')).status, 429);
    assert.deepEqual(env.getCounts(), { sfuCalls: 0, turnCalls: 1 });
  });

  it('proxyCloudflareRealtime forwards upstream PUT for sessions/*/renegotiate and POST for other paths', async () => {
    const upstreamCalls: Array<{ url: string; method: string | undefined; body: string }> = [];
    const broker = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'cf-app-reneg',
      cfRealtimeApiToken: 'cf-tok-reneg',
      fetchFn: async (input, init) => {
        upstreamCalls.push({ url: String(input), method: init?.method, body: String(init?.body ?? '') });
        return new Response(JSON.stringify({ sessionDescription: { type: 'answer', sdp: 'v=0-ans' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const offerBody = JSON.stringify({ sessionDescription: { type: 'offer', sdp: 'v=0-off' } });
    const renegResp = await broker.proxyCloudflareRealtime('sessions/abcd1234/renegotiate', offerBody);
    assert.equal(renegResp.status, 200);
    const dcResp = await broker.proxyCloudflareRealtime('sessions/abcd1234/datachannels/new', '{"dataChannels":[]}');
    assert.equal(dcResp.status, 200);

    assert.equal(upstreamCalls[0]?.method, 'PUT');
    assert.equal(
      upstreamCalls[0]?.url,
      'https://rtc.live.cloudflare.com/v1/apps/cf-app-reneg/sessions/abcd1234/renegotiate',
    );
    assert.equal(upstreamCalls[0]?.body, offerBody);
    assert.equal(upstreamCalls[1]?.method, 'POST');
  });

  it('POST /api/v2/sfu/ice sets turnDegraded on transient TURN failure/timeout/quota and omits it when unconfigured', async () => {
    const IceResSchema = z.object({
      iceServers: z.array(z.object({ urls: z.string() })),
      ttlSec: z.number().int().optional(),
      turnDegraded: z.boolean().optional(),
    });
    const clock = { ms: 1_700_000_000_000 };

    const makeCustomApp = async (turnBroker: TurnCredentialBroker, limiter = new SfuCredentialLimiter()) => {
      const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clock.ms });
      const sfuBroker = new SfuCredentialBroker({
        primaryProvider: 'cloudflare-realtime',
        cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
        cfRealtimeAppId: 'app-deg',
        cfRealtimeApiToken: 'tok-deg',
        turnBroker,
        nowSec: () => Math.floor(clock.ms / 1000),
        fetchFn: async () => new Response(JSON.stringify({ sessionId: 'sfu-deg' }), { status: 200 }),
      });
      const app = createWorkerApp({
        tokenSigningSecret: SIGN_SECRET,
        ipHashSalt: IP_SALT,
        adminKey: ADMIN_KEY,
        isProd: true,
        rooms: harness.roomAdapter,
        lobby: harness.lobbyAdapter,
        sfuBroker,
        sfuCredentialLimiter: limiter,
        allowedWsOrigins: ['https://kaillera.test'],
        nowMs: () => clock.ms,
      });
      const res = await app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId: 'RMDEG1', roomName: 'RMDEG1', mode: 'streaming', captureAllowed: false }),
      });
      assert.equal(res.status, 201);
      const ctrl = harness.rooms.get('RMDEG1')!;
      const j0 = await ctrl.handleWsMessage(
        'c0',
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'p0',
          name: 'p0',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
        },
        clock.ms,
      );
      await ctrl.handleWsMessage(
        'c1',
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'p1',
          name: 'p1',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
        },
        clock.ms,
      );
      await ctrl.handleWsMessage('c0', { type: 'rom-ready', ready: true, sha256: TEST_SHA }, clock.ms);
      await ctrl.handleWsMessage(
        'c0',
        { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: TEST_SHA, sessionSaveHash: null },
        clock.ms,
      );
      return { app, tok0: String(j0.reply.reconnectToken) };
    };

    const callIce = async (app: ReturnType<typeof createWorkerApp>, tok: string, ip = '10.50.0.1') =>
      IceResSchema.parse(
        await (
          await app.request('https://worker.test/api/v2/sfu/ice', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
            body: JSON.stringify({ roomId: 'RMDEG1', reconnectToken: tok }),
          })
        ).json(),
      );

    // HTTP 500 -> turnDegraded: true (with STUN fallback).
    const http500 = await makeCustomApp(
      new TurnCredentialBroker({
        cfTurnKeyId: 'k-deg',
        cfTurnApiToken: 't-deg',
        stunUrls: ['stun:stun.fallback.test:3478'],
        fetchFn: async () => new Response('err', { status: 500 }),
      }),
    );
    const b500 = await callIce(http500.app, http500.tok0);
    assert.equal(b500.turnDegraded, true);
    assert.deepEqual(b500.iceServers, [{ urls: 'stun:stun.fallback.test:3478' }]);

    // Timeout -> turnDegraded: true.
    const timeoutApp = await makeCustomApp(
      new TurnCredentialBroker({
        cfTurnKeyId: 'k-to',
        cfTurnApiToken: 't-to',
        timeoutMs: 15,
        fetchFn: async (_u, init) =>
          new Promise<Response>((_r, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('abort'))),
          ),
      }),
    );
    const bTo = await callIce(timeoutApp.app, timeoutApp.tok0);
    assert.equal(bTo.turnDegraded, true);
    assert.deepEqual(bTo.iceServers, []);

    // TURN IP quota exceeded -> turnDegraded: true.
    const quotaLimiter = new SfuCredentialLimiter();
    for (let i = 0; i < 4; i += 1) assert.equal(quotaLimiter.allowTurnMint('10.60.0.1', clock.ms), true);
    const quotaApp = await makeCustomApp(
      new TurnCredentialBroker({
        cfTurnKeyId: 'k-q',
        cfTurnApiToken: 't-q',
        ipLimiter: quotaLimiter,
        nowMs: () => clock.ms,
        fetchFn: async () => makeTurnResponse([{ urls: 'turn:unused.test:3478' }]),
      }),
      quotaLimiter,
    );
    const bQuota = await callIce(quotaApp.app, quotaApp.tok0, '10.60.0.1');
    assert.equal(bQuota.turnDegraded, true);
    assert.deepEqual(bQuota.iceServers, []);

    // Genuinely unconfigured TURN -> omits turnDegraded.
    const unconf = await makeCustomApp(new TurnCredentialBroker({ stunUrls: ['stun:only.test:3478'] }));
    const bUnconf = await callIce(unconf.app, unconf.tok0);
    assert.equal(bUnconf.turnDegraded, undefined);
    assert.deepEqual(bUnconf.iceServers, [{ urls: 'stun:only.test:3478' }]);
  });
});
