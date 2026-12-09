import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from '../../shared/zod-jitless.ts';
import { createCloudflareDeps } from '../../worker/src/http/worker-bindings.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';
import {
  DEFAULT_TURN_CACHE_MAX_TTL_SEC,
  DEFAULT_TURN_TTL_SEC,
  MAX_TURN_CACHE_ENTRIES,
  TurnCredentialBroker,
  type IceServerConfig,
} from '../../worker/src/sfu/turn.ts';

const TurnReqBodySchema = z.object({
  ttl: z.number(),
  customIdentifier: z.string(),
});

function makeTurnResponse(servers: readonly IceServerConfig[]): Response {
  return new Response(JSON.stringify({ iceServers: servers }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TurnCredentialBroker & SfuCredentialBroker ICE minting', () => {
  it('mints Cloudflare TURN credentials with expected request shape, TTL cache hit/expiry, and LRU eviction', async () => {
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
    assert.deepEqual(requests[0]?.body, { ttl: DEFAULT_TURN_TTL_SEC, customIdentifier: 'room-alpha:0' });
    assert.equal(first[0]?.username, 'user-1');

    // Cache hit before max TTL (300s).
    nowMs += (DEFAULT_TURN_CACHE_MAX_TTL_SEC - 1) * 1000;
    const cached = await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, 1);
    assert.deepEqual(cached, first);

    // Cache expiry at max TTL (300s).
    nowMs += 1000;
    const refreshed = await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, 2);
    assert.equal(refreshed[0]?.username, 'user-2');

    // Fill cache to MAX_TURN_CACHE_ENTRIES (256), touch 'room-alpha:0', then overflow by 1 to verify LRU eviction.
    for (let i = 1; i < MAX_TURN_CACHE_ENTRIES; i += 1) {
      await turnBroker.getIceServers(`room-lru:${i}`);
    }
    assert.equal(turnBroker.getCacheSize(), MAX_TURN_CACHE_ENTRIES);
    const beforeOverflowCount = requests.length;
    await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, beforeOverflowCount);

    await turnBroker.getIceServers('room-lru:overflow');
    assert.equal(turnBroker.getCacheSize(), MAX_TURN_CACHE_ENTRIES);

    // 'room-alpha:0' stayed MRU, while 'room-lru:1' (oldest unused) was evicted.
    await turnBroker.getIceServers('room-alpha:0');
    assert.equal(requests.length, beforeOverflowCount + 1);
    await turnBroker.getIceServers('room-lru:1');
    assert.equal(requests.length, beforeOverflowCount + 2);
  });

  it('caps cache TTL at floor(ttlSec / 2) for short TTL values', async () => {
    let nowMs = 1_700_000_000_000;
    let calls = 0;
    const broker = new TurnCredentialBroker({
      cfTurnKeyId: 'k-short',
      cfTurnApiToken: 'tok-short',
      ttlSec: 100,
      nowMs: () => nowMs,
      fetchFn: async () => {
        calls += 1;
        return makeTurnResponse([{ urls: 'turn:short.example:3478', username: `u-${calls}`, credential: 'c' }]);
      },
    });

    await broker.getIceServers('short:0');
    nowMs += 49_000;
    await broker.getIceServers('short:0');
    assert.equal(calls, 1);

    nowMs += 1_000;
    await broker.getIceServers('short:0');
    assert.equal(calls, 2);
  });

  it('attaches iceServers for players/hosts and omits TURN calls completely for spectators', async () => {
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
        return new Response(JSON.stringify({ sessionId: 'cf-sess-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const spectatorGrant = await sfuBroker.issueGrant({ roomId: 'r-ice', attemptId: 2, slot: 3, role: 'spectator' });
    assert.equal(spectatorGrant.iceServers, undefined);
    assert.deepEqual(customIdentifiers, []);

    const playerGrant = await sfuBroker.issueGrant({ roomId: 'r-ice', attemptId: 2, slot: 1, role: 'player' });
    assert.deepEqual(customIdentifiers, ['r-ice:1']);
    assert.equal(playerGrant.iceServers?.length, 1);
    assert.equal(playerGrant.iceServers?.[0]?.urls, 'turns:edge.test:5349?transport=tcp');
  });

  it('fails open on TURN HTTP 500 and timeout without blocking SFU grant issuance', async () => {
    const http500Turn = new TurnCredentialBroker({
      cfTurnKeyId: 'k-500',
      cfTurnApiToken: 't-500',
      fetchFn: async () => new Response('upstream failure', { status: 500 }),
    });
    await assert.rejects(() => http500Turn.getIceServers('r-500:0'), /HTTP 500/);

    const broker500 = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-500',
      cfRealtimeApiToken: 'tok-500',
      turnBroker: http500Turn,
      fetchFn: async () =>
        new Response(JSON.stringify({ sessionId: 'sfu-ok-500' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    const grant500 = await broker500.issueGrant({ roomId: 'r-500', attemptId: 1, slot: 0, role: 'host' });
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
    await assert.rejects(() => slowTurn.getIceServers('r-slow:0'), /timed out after 25ms/);

    const brokerTimeout = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-slow',
      cfRealtimeApiToken: 'tok-slow',
      turnBroker: slowTurn,
      fetchFn: async () =>
        new Response(JSON.stringify({ sessionId: 'sfu-ok-timeout' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    const grantTimeout = await brokerTimeout.issueGrant({ roomId: 'r-slow', attemptId: 1, slot: 0, role: 'player' });
    assert.equal(grantTimeout.token, 'sfu-ok-timeout');
    assert.equal(grantTimeout.iceServers, undefined);
  });

  it('rejects non-stun/turn/turns URL schemes and supports stun-only fallback when TURN key is absent', async () => {
    for (const badUrl of ['http://evil.example/ice', 'https://evil.example/ice', 'javascript:alert(1)']) {
      const badTurn = new TurnCredentialBroker({
        cfTurnKeyId: 'k-bad',
        cfTurnApiToken: 't-bad',
        fetchFn: async () => makeTurnResponse([{ urls: badUrl }]),
      });
      await assert.rejects(() => badTurn.getIceServers('r-bad:0'), /validation/);
      assert.equal(badTurn.getCacheSize(), 0);

      const sfuWithBadTurn = new SfuCredentialBroker({
        primaryProvider: 'cloudflare-realtime',
        cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
        cfRealtimeAppId: 'app-bad',
        cfRealtimeApiToken: 'tok-bad',
        turnBroker: badTurn,
        fetchFn: async () => new Response(JSON.stringify({ sessionId: 'sfu-safe' }), { status: 200 }),
      });
      const grant = await sfuWithBadTurn.issueGrant({ roomId: 'r-bad', attemptId: 1, slot: 0, role: 'player' });
      assert.equal(grant.iceServers, undefined);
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
});
