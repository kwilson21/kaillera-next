import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCutoverRouter } from '../../worker/src/index.ts';

interface CapturedFetch {
  url: string;
  method: string;
  headers: Headers;
  bodyText: string | null;
}

function createStubCutoverEnv() {
  const v1Rooms = new Set<string>();
  const v2Rooms = new Set<string>();
  const calls: CapturedFetch[] = [];
  let seq = 0;
  let now = 1_750_000_000_000;

  const stubFetcher: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reqUrl = new URL(urlStr);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    let bodyText: string | null = null;
    if (init?.body instanceof Uint8Array) {
      bodyText = new TextDecoder().decode(init.body);
    } else if (typeof init?.body === 'string') {
      bodyText = init.body;
    }
    calls.push({ url: urlStr, method, headers, bodyText });

    if (urlStr.startsWith('https://v1.internal/')) {
      if (method === 'POST' && reqUrl.pathname === '/api/rooms') {
        const roomId = `V1_${++seq}`;
        v1Rooms.add(roomId);
        return new Response(JSON.stringify({ roomId, engineVersion: 'v1' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const closeMatch = /^\/api\/rooms\/([A-Za-z0-9_]+)\/close$/.exec(reqUrl.pathname);
      if (method === 'POST' && closeMatch) {
        const roomId = closeMatch[1] ?? '';
        const existed = v1Rooms.delete(roomId);
        return new Response(JSON.stringify({ closed: existed }), {
          status: existed ? 200 : 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const roomMatch = /^\/room\/([A-Za-z0-9_]+)$/.exec(reqUrl.pathname);
      if (method === 'GET' && roomMatch && v1Rooms.has(roomMatch[1] ?? '')) {
        return new Response(JSON.stringify({ roomId: roomMatch[1], engineVersion: 'v1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'Not found on v1' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (urlStr.startsWith('https://v2.internal/')) {
      if (method === 'POST' && reqUrl.pathname === '/api/v2/rooms') {
        const roomId = `V2_${++seq}`;
        v2Rooms.add(roomId);
        return new Response(JSON.stringify({ roomId, engineVersion: 'v2' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const roomMatch = /^\/room\/([A-Za-z0-9_]+)$/.exec(reqUrl.pathname);
      if (method === 'GET' && roomMatch && v2Rooms.has(roomMatch[1] ?? '')) {
        return new Response(JSON.stringify({ roomId: roomMatch[1], engineVersion: 'v2' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const apiV2Match = /^\/api\/v2\/rooms\/([A-Za-z0-9_]+)$/.exec(reqUrl.pathname);
      if (method === 'GET' && apiV2Match && v2Rooms.has(apiV2Match[1] ?? '')) {
        return new Response(JSON.stringify({ roomId: apiV2Match[1], engineVersion: 'v2' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'GET' && (reqUrl.pathname === '/list' || reqUrl.pathname === '/api/stats')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  return {
    v1Rooms,
    v2Rooms,
    calls,
    advanceTime: (ms: number) => {
      now += ms;
      return now;
    },
    routerOpts: {
      v1Url: 'https://v1.internal/',
      v2Url: 'https://v2.internal/',
      v1State: {
        getActiveCount: () => v1Rooms.size,
        hasRoom: (id: string) => v1Rooms.has(id),
      },
      nowMs: () => now,
      fetcher: stubFetcher,
    },
  };
}

describe('worker/src/http/cutover-router', () => {
  it('routes room creation via default engine and query/header overrides with affinity', async () => {
    const env = createStubCutoverEnv();
    const router = createCutoverRouter(env.routerOpts);

    // Default v1
    const r1 = await router.fetch(
      new Request('https://edge.test/api/rooms/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomName: 'Classic' }),
      }),
    );
    assert.equal(r1.status, 201);
    assert.equal(r1.headers.get('X-Routed-Engine'), 'v1');
    assert.equal(router.getRoomEngine('V1_1'), 'v1');

    // Query override ?engine=v2 (takes precedence over x-kn-engine: v1)
    const r2 = await router.fetch(
      new Request('https://edge.test/api/rooms/create?engine=v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-kn-engine': 'v1' },
        body: JSON.stringify({ roomName: 'OptInQuery' }),
      }),
    );
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('X-Routed-Engine'), 'v2');
    assert.equal(router.getRoomEngine('V2_2'), 'v2');

    // Header override x-kn-engine: v2
    const r3 = await router.fetch(
      new Request('https://edge.test/api/rooms/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-kn-engine': 'v2' },
        body: JSON.stringify({ roomName: 'OptInHeader' }),
      }),
    );
    assert.equal(r3.status, 201);
    assert.equal(r3.headers.get('X-Routed-Engine'), 'v2');
    assert.equal(router.getRoomEngine('V2_3'), 'v2');

    // GET /room/:id resolves affinity
    const lookupV1 = await router.fetch(new Request('https://edge.test/room/V1_1'));
    assert.equal(lookupV1.status, 200);
    assert.equal(lookupV1.headers.get('X-Routed-Engine'), 'v1');

    const lookupV2 = await router.fetch(new Request('https://edge.test/room/V2_2'));
    assert.equal(lookupV2.status, 200);
    assert.equal(lookupV2.headers.get('X-Routed-Engine'), 'v2');
  });

  it('rejects /api/v2/rooms/:id with 409 for v1-owned rooms and strips hop-by-hop headers', async () => {
    const env = createStubCutoverEnv();
    env.v1Rooms.add('LEGACY1');
    const router = createCutoverRouter(env.routerOpts);

    const createV1 = await router.fetch(
      new Request('https://edge.test/api/rooms/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomName: 'OwnedV1' }),
      }),
    );
    assert.equal(createV1.status, 201);

    const conflictOwned = await router.fetch(new Request('https://edge.test/api/v2/rooms/V1_1'));
    assert.equal(conflictOwned.status, 409);

    const conflictPreexisting = await router.fetch(new Request('https://edge.test/api/v2/rooms/LEGACY1'));
    assert.equal(conflictPreexisting.status, 409);

    const createV2 = await router.fetch(
      new Request('https://edge.test/api/rooms/create?engine=v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomName: 'OwnedV2' }),
      }),
    );
    assert.equal(createV2.status, 201);

    const okV2 = await router.fetch(
      new Request('https://edge.test/api/v2/rooms/V2_2', {
        headers: { connection: 'keep-alive', 'x-custom': 'preserved' },
      }),
    );
    assert.equal(okV2.status, 200);
    assert.equal(okV2.headers.get('X-Routed-Engine'), 'v2');
    const lastCall = env.calls.at(-1);
    assert.ok(lastCall);
    assert.equal(lastCall.headers.get('connection'), null);
    assert.equal(lastCall.headers.get('x-custom'), 'preserved');
  });

  it('enforces admin auth and strict schema validation on POST /_cutover/flag', async () => {
    const env = createStubCutoverEnv();
    const router = createCutoverRouter({
      ...env.routerOpts,
      isAuthorizedAdmin: (req) => req.headers.get('x-admin-key') === 'secret',
    });

    const unauth = await router.fetch(
      new Request('https://edge.test/_cutover/flag', {
        method: 'POST',
        body: JSON.stringify({ defaultEngine: 'v2' }),
      }),
    );
    assert.equal(unauth.status, 401);

    const badJson = await router.fetch(
      new Request('https://edge.test/_cutover/flag', {
        method: 'POST',
        headers: { 'x-admin-key': 'secret' },
        body: '{not-json',
      }),
    );
    assert.equal(badJson.status, 400);

    const badEngine = await router.fetch(
      new Request('https://edge.test/_cutover/flag', {
        method: 'POST',
        headers: { 'x-admin-key': 'secret' },
        body: JSON.stringify({ defaultEngine: 'v3' }),
      }),
    );
    assert.equal(badEngine.status, 400);

    const ok = await router.fetch(
      new Request('https://edge.test/_cutover/flag', {
        method: 'POST',
        headers: { 'x-admin-key': 'secret' },
        body: JSON.stringify({ defaultEngine: 'v2' }),
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal(router.getStatus().defaultEngine, 'v2');
  });

  it('fails closed on POST /_cutover/flag when isAuthorizedAdmin is omitted', async () => {
    const env = createStubCutoverEnv();
    const router = createCutoverRouter(env.routerOpts);

    const denied = await router.fetch(
      new Request('https://edge.test/_cutover/flag', {
        method: 'POST',
        body: JSON.stringify({ defaultEngine: 'v2' }),
      }),
    );
    assert.equal(denied.status, 401);
    assert.equal(router.getStatus().defaultEngine, 'v1');
  });

  it('tracks v1 drain zeroV1RoomsSince timestamp and preserves v2 rooms across instant revert', async () => {
    const env = createStubCutoverEnv();
    const router = createCutoverRouter({ ...env.routerOpts, isAuthorizedAdmin: () => true });

    // Create a v1 room, flip default to v2, create a v2 room.
    await router.fetch(
      new Request('https://edge.test/api/rooms/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    await router.fetch(
      new Request('https://edge.test/_cutover/flag', {
        method: 'POST',
        body: JSON.stringify({ defaultEngine: 'v2' }),
      }),
    );
    await router.fetch(
      new Request('https://edge.test/api/rooms/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(router.getStatus().activeV1Rooms, 1);
    assert.equal(router.getStatus().zeroV1RoomsSince, null);

    // Close v1 room -> activeV1Rooms reaches 0 -> zeroV1RoomsSince recorded.
    const drainAt = env.advanceTime(5_000);
    const closed = await router.fetch(new Request('https://edge.test/api/rooms/V1_1/close', { method: 'POST' }));
    assert.equal(closed.status, 200);
    assert.deepEqual(router.getStatus(), {
      defaultEngine: 'v2',
      activeV1Rooms: 0,
      zeroV1RoomsSince: drainAt,
    });
    assert.equal(router.getRoomEngine('V1_1'), null);

    // Instant revert to v1 clears zeroV1RoomsSince once a new v1 room opens, while V2_2 stays on v2.
    await router.fetch(
      new Request('https://edge.test/_cutover/flag', {
        method: 'POST',
        body: JSON.stringify({ defaultEngine: 'v1' }),
      }),
    );
    await router.fetch(
      new Request('https://edge.test/api/rooms/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(router.getStatus().defaultEngine, 'v1');
    assert.equal(router.getStatus().activeV1Rooms, 1);
    assert.equal(router.getStatus().zeroV1RoomsSince, null);

    const v2RoomLookup = await router.fetch(new Request('https://edge.test/room/V2_2'));
    assert.equal(v2RoomLookup.status, 200);
    assert.equal(v2RoomLookup.headers.get('X-Routed-Engine'), 'v2');
  });

  it('preserves WebSocket upgrade headers and raw Response while blocking v1 room upgrades with 409', async () => {
    const env = createStubCutoverEnv();
    env.v1Rooms.add('V1_ONLY');
    const sentinelWsResponse = new Response('upgraded', { status: 200 });
    const baseFetcher = env.routerOpts.fetcher;
    const router = createCutoverRouter({
      ...env.routerOpts,
      fetcher: async (input, init) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (new URL(urlStr).pathname === '/api/v2/rooms/V2_ROOM/ws') {
          const headers = new Headers(init?.headers);
          env.calls.push({ url: urlStr, method: init?.method ?? 'GET', headers, bodyText: null });
          return sentinelWsResponse;
        }
        return baseFetcher(input, init);
      },
    });

    const v1WsAttempt = await router.fetch(
      new Request('https://edge.test/api/v2/rooms/V1_ONLY/ws', {
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      }),
    );
    assert.equal(v1WsAttempt.status, 409);

    const v2WsAttempt = await router.fetch(
      new Request('https://edge.test/api/v2/rooms/V2_ROOM/ws?seat=0', {
        headers: {
          Host: 'edge.test',
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          Origin: 'https://edge.test',
        },
      }),
    );
    assert.strictEqual(v2WsAttempt, sentinelWsResponse);
    const wsCall = env.calls.at(-1);
    assert.ok(wsCall);
    assert.equal(wsCall.url, 'https://v2.internal/api/v2/rooms/V2_ROOM/ws?seat=0');
    assert.equal(wsCall.headers.get('upgrade'), 'websocket');
    assert.equal(wsCall.headers.get('connection'), 'Upgrade');
    assert.equal(wsCall.headers.get('sec-websocket-key'), 'dGhlIHNhbXBsZSBub25jZQ==');
    assert.equal(wsCall.headers.get('host'), null);
  });
});
