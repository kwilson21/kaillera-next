import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { LobbyListResponseSchema } from '../../shared/protocol/room-schemas.ts';
import { createLocalWorkerHarness, createWorkerApp, resetIsolateCachesForTest } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SECRET = 'cutover-drain-revert-secret-0123456789abcdef';

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function startMockV1Server(lobby) {
  const v1Rooms = new Map();
  let seq = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const bodyBuf = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : undefined;

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, engine: 'v1' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/rooms') {
      const payload = bodyBuf ? JSON.parse(bodyBuf.toString('utf8')) : {};
      const roomId = payload.roomId ?? `V1R${String(++seq).padStart(3, '0')}`;
      const room = {
        roomId,
        roomName: payload.roomName ?? roomId,
        hostName: payload.hostName ?? 'V1Host',
        mode: payload.mode ?? 'rollback',
        listed: payload.listed ?? true,
        hasPassword: Boolean(payload.hasPassword),
        playerCount: 1,
        state: 'lobby',
        roomVersion: 1,
      };
      v1Rooms.set(roomId, room);
      lobby.upsertRoom({
        view: {
          roomId,
          roomVersion: 1,
          engineVersion: 'v1',
          mode: room.mode,
          listed: room.listed,
          hasPassword: room.hasPassword,
          captureAllowed: false,
          roomOwnerId: 'v1-host',
          matchHostSlot: 0,
          attemptId: 0,
          delay: 2,
          gameId: 'ssb64',
          romSha256: null,
          sessionSaveHash: null,
          seats: [
            {
              slot: 0,
              pid: 'v1-host',
              name: room.hostName,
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
          spectatorCount: 0,
          state: 'lobby',
        },
        roomName: room.roomName,
        gameTitle: 'Super Smash Bros.',
        nowMs: Date.now(),
      });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ roomId, engineVersion: 'v1' }));
      return;
    }

    const roomMatch = /^\/room\/([A-Za-z0-9]+)$/.exec(url.pathname);
    if (req.method === 'GET' && roomMatch) {
      const room = v1Rooms.get(roomMatch[1]);
      if (!room) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Room not found on v1' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          room_name: room.roomName,
          status: room.state,
          player_count: room.playerCount,
          max_players: 4,
          host_name: room.hostName,
          game_id: 'ssb64',
          closed: false,
          engineVersion: 'v1',
        }),
      );
      return;
    }

    const closeMatch = /^\/api\/rooms\/([A-Za-z0-9]+)\/close$/.exec(url.pathname);
    if (req.method === 'POST' && closeMatch) {
      const roomId = closeMatch[1];
      const existed = v1Rooms.delete(roomId);
      if (existed) {
        lobby.removeRoom(roomId);
      }
      res.writeHead(existed ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ closed: existed, activeV1Rooms: v1Rooms.size }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found on v1' }));
  });

  return {
    server,
    getActiveCount: () => v1Rooms.size,
    hasRoom: (roomId) => v1Rooms.has(roomId),
  };
}

function startV2Server(harness, nowFn) {
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'app-cutover',
    cfRealtimeApiToken: 'tok-cutover',
    nowSec: () => Math.floor(nowFn() / 1000),
    cfRealtimeIssuer: async (r) => ({
      endpointUrl: 'https://rtc.live.cloudflare.com/v1/apps/app-cutover/sessions/new',
      token: `cf-${r.roomId}-${r.slot}`,
    }),
  });
  const app = createWorkerApp({
    tokenSigningSecret: SECRET,
    ipHashSalt: `${SECRET}salt`,
    adminKey: SECRET,
    isProd: false,
    nowMs: nowFn,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    krecBucket: harness.krecBucket,
    sfuBroker,
  });
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = req.method !== 'GET' && req.method !== 'HEAD' ? await readBody(req) : undefined;
    const response = await app.fetch(
      new Request(reqUrl.toString(), { method: req.method, headers: req.headers, body }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  return { server, app };
}

function startCutoverRouter({ v1Url, v2Url, v1State, harness }) {
  let defaultEngine = 'v1';
  let zeroV1RoomsSince = null;
  const roomAffinity = new Map();

  const resolveEngineForCreation = (url, headers) => {
    const queryEngine = url.searchParams.get('engine');
    const headerEngine = headers['x-kn-engine'];
    if (queryEngine === 'v1' || queryEngine === 'v2') return queryEngine;
    if (headerEngine === 'v1' || headerEngine === 'v2') return headerEngine;
    return defaultEngine;
  };

  const forward = async (targetBase, pathname, search, method, headers, body) => {
    const upstream = await fetch(`${targetBase}${pathname}${search}`, {
      method,
      headers,
      body,
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    return { status: upstream.status, headers: upstream.headers, body: buf };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = req.method !== 'GET' && req.method !== 'HEAD' ? await readBody(req) : undefined;

    if (req.method === 'GET' && url.pathname === '/_cutover/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          defaultEngine,
          activeV1Rooms: v1State.getActiveCount(),
          zeroV1RoomsSince,
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/_cutover/flag') {
      const parsed = JSON.parse((body ?? Buffer.from('{}')).toString('utf8'));
      if (parsed.defaultEngine !== 'v1' && parsed.defaultEngine !== 'v2') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid defaultEngine' }));
        return;
      }
      defaultEngine = parsed.defaultEngine;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ defaultEngine, activeV1Rooms: v1State.getActiveCount() }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/rooms/create') {
      const targetEngine = resolveEngineForCreation(url, req.headers);
      const upstreamPath = targetEngine === 'v2' ? '/api/v2/rooms' : '/api/rooms';
      const targetBase = targetEngine === 'v2' ? v2Url : v1Url;
      const proxied = await forward(targetBase, upstreamPath, '', 'POST', { 'content-type': 'application/json' }, body);
      if (proxied.status === 201) {
        const created = JSON.parse(proxied.body.toString('utf8'));
        roomAffinity.set(created.roomId, targetEngine);
        if (targetEngine === 'v1') zeroV1RoomsSince = null;
      }
      res.writeHead(proxied.status, {
        'Content-Type': 'application/json',
        'X-Routed-Engine': targetEngine,
      });
      res.end(proxied.body);
      return;
    }

    const roomLookup = /^\/room\/([A-Za-z0-9]+)$/.exec(url.pathname);
    if (req.method === 'GET' && roomLookup) {
      const roomId = roomLookup[1];
      const engine = roomAffinity.get(roomId) ?? (v1State.hasRoom(roomId) ? 'v1' : 'v2');
      const targetBase = engine === 'v1' ? v1Url : v2Url;
      const proxied = await forward(targetBase, url.pathname, url.search, 'GET', {}, undefined);
      res.writeHead(proxied.status, {
        'Content-Type': 'application/json',
        'X-Routed-Engine': engine,
      });
      res.end(proxied.body);
      return;
    }

    const v1Close = /^\/api\/rooms\/([A-Za-z0-9]+)\/close$/.exec(url.pathname);
    if (req.method === 'POST' && v1Close) {
      const roomId = v1Close[1];
      const proxied = await forward(v1Url, url.pathname, '', 'POST', {}, undefined);
      if (proxied.status === 200) {
        roomAffinity.delete(roomId);
        if (v1State.getActiveCount() === 0) zeroV1RoomsSince = Date.now();
      }
      res.writeHead(proxied.status, { 'Content-Type': 'application/json' });
      res.end(proxied.body);
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/list' || url.pathname === '/api/stats')) {
      const proxied = await forward(v2Url, url.pathname, url.search, 'GET', {}, undefined);
      res.writeHead(proxied.status, { 'Content-Type': 'application/json' });
      res.end(proxied.body);
      return;
    }

    if (url.pathname.startsWith('/api/v2/')) {
      const roomMatch = /^\/api\/v2\/rooms\/([A-Za-z0-9]+)/.exec(url.pathname);
      if (roomMatch && roomAffinity.get(roomMatch[1]) === 'v1') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Room belongs to v1 engine' }));
        return;
      }
      const proxied = await forward(v2Url, url.pathname, url.search, req.method ?? 'GET', req.headers, body);
      res.writeHead(proxied.status, {
        'Content-Type': proxied.headers.get('content-type') ?? 'application/json',
        'X-Routed-Engine': 'v2',
      });
      res.end(proxied.body);
      return;
    }

    void harness;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return server;
}

async function main() {
  resetIsolateCachesForTest();
  let now = 1_750_000_000_000;
  const harness = createLocalWorkerHarness(SECRET, { nowMs: () => now });
  const v1State = startMockV1Server(harness.lobby);
  const v2State = startV2Server(harness, () => now);
  const v1Url = await listenServer(v1State.server);
  const v2Url = await listenServer(v2State.server);
  const router = startCutoverRouter({ v1Url, v2Url, v1State, harness });
  const routerUrl = await listenServer(router);

  try {
    // 1. Default flag = 'v1': new room routes to v1; explicit ?engine=v2 creates a v2 room.
    const v1Create = await fetch(`${routerUrl}/api/rooms/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Classic Arena', mode: 'rollback', listed: true }),
    });
    assert.equal(v1Create.status, 201);
    assert.equal(v1Create.headers.get('x-routed-engine'), 'v1');
    const v1Room = await v1Create.json();

    const v2OptIn = await fetch(`${routerUrl}/api/rooms/create?engine=v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'V2OPT1', roomName: 'Beta V2 Room', mode: 'rollback', listed: true }),
    });
    assert.equal(v2OptIn.status, 201);
    assert.equal(v2OptIn.headers.get('x-routed-engine'), 'v2');
    const v2Room1 = await v2OptIn.json();

    // Seat a host in V2OPT1 via RoomDOController so GET /list includes live connected room.
    const v2Ctrl1 = harness.rooms.get(v2Room1.roomId);
    assert.ok(v2Ctrl1);
    await v2Ctrl1.handleWsMessage(
      'c-v2-1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p-v2-1',
        name: 'V2Host1',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
      },
      (now += 100),
    );

    const mixedListRes = await fetch(`${routerUrl}/list`);
    assert.equal(mixedListRes.status, 200);
    const mixedList = LobbyListResponseSchema.parse(await mixedListRes.json());
    assert.deepEqual(
      mixedList.map((r) => r.room_code),
      ['V1R001', 'V2OPT1'],
    );

    // 2. Flip default routing flag to 'v2' and run live v1 drain drill.
    const flipToV2 = await fetch(`${routerUrl}/_cutover/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultEngine: 'v2' }),
    });
    assert.equal(flipToV2.status, 200);

    const v2DefaultCreate = await fetch(`${routerUrl}/api/rooms/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'V2DEF2', roomName: 'Cutover V2 Room', mode: 'rollback', listed: true }),
    });
    assert.equal(v2DefaultCreate.status, 201);
    assert.equal(v2DefaultCreate.headers.get('x-routed-engine'), 'v2');
    await harness.rooms.get('V2DEF2')?.handleWsMessage(
      'c-v2-2',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p-v2-2',
        name: 'V2Host2',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: ['rollback-v2'],
      },
      (now += 100),
    );

    // Active v1 room still resolves on v1 while draining.
    const v1WhileDraining = await fetch(`${routerUrl}/room/${v1Room.roomId}`);
    assert.equal(v1WhileDraining.status, 200);
    assert.equal(v1WhileDraining.headers.get('x-routed-engine'), 'v1');

    // Negative control: v1 room must never be misrouted to /api/v2/rooms/:id.
    const affinityGuard = await fetch(`${routerUrl}/api/v2/rooms/${v1Room.roomId}`);
    assert.equal(affinityGuard.status, 409);

    // Drain v1 room to zero (activeV1Rooms -> 0).
    const drainClose = await fetch(`${routerUrl}/api/rooms/${v1Room.roomId}/close`, { method: 'POST' });
    assert.equal(drainClose.status, 200);
    const statusAfterDrain = await (await fetch(`${routerUrl}/_cutover/status`)).json();
    assert.equal(statusAfterDrain.defaultEngine, 'v2');
    assert.equal(statusAfterDrain.activeV1Rooms, 0);
    assert.equal(typeof statusAfterDrain.zeroV1RoomsSince, 'number');

    const drainedList = LobbyListResponseSchema.parse(await (await fetch(`${routerUrl}/list`)).json());
    assert.deepEqual(
      drainedList.map((r) => r.room_code),
      ['V2DEF2', 'V2OPT1'],
    );

    // 3. Instant revert-routing drill: flip default back to 'v1' while active v2 rooms stay preserved!
    const revertToV1 = await fetch(`${routerUrl}/_cutover/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultEngine: 'v1' }),
    });
    assert.equal(revertToV1.status, 200);

    const v1AfterRevert = await fetch(`${routerUrl}/api/rooms/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Reverted V1 Room', mode: 'rollback', listed: true }),
    });
    assert.equal(v1AfterRevert.status, 201);
    assert.equal(v1AfterRevert.headers.get('x-routed-engine'), 'v1');
    const v1Room2 = await v1AfterRevert.json();

    // Active v2 rooms remain intact & routed to v2 after revert.
    for (const activeV2Id of ['V2OPT1', 'V2DEF2']) {
      const lookup = await fetch(`${routerUrl}/room/${activeV2Id}`);
      assert.equal(lookup.status, 200);
      assert.equal(lookup.headers.get('x-routed-engine'), 'v2');
      const v2Api = await fetch(`${routerUrl}/api/v2/rooms/${activeV2Id}`);
      assert.equal(v2Api.status, 200);
    }

    const revertedList = LobbyListResponseSchema.parse(await (await fetch(`${routerUrl}/list`)).json());
    assert.deepEqual(
      revertedList.map((r) => r.room_code),
      [v1Room2.roomId, 'V2DEF2', 'V2OPT1'].sort(),
    );

    // Negative control: LobbyListResponseSchema rejects invalid legacy payload shape.
    assert.equal(LobbyListResponseSchema.safeParse([{ room_name: 123 }]).success, false);

    console.log(
      '[v2-cutover-drain-revert] PASS: flag routing, v1 drain (activeV1Rooms -> 0), instant v2->v1 revert preserving v2 rooms, and GET /list schema compatibility verified.',
    );
  } finally {
    await Promise.all([closeServer(router), closeServer(v1State.server), closeServer(v2State.server)]);
    resetIsolateCachesForTest();
  }
}

main().catch((err) => {
  console.error('[v2-cutover-drain-revert] FAILED:', err);
  process.exit(1);
});
