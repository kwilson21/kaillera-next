import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { LobbyClient } from '../../web/lobby/index.ts';
import { fetchSfuCredentials } from '../../web/play/index.ts';
import { RoomWsClient, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const TEST_SIGNING_SECRET = 'test-signing-secret-0123456789abcdef0123456789abcdef';
const TEST_IP_SALT = 'test-ip-salt-0123456789abcdef0123456789abcdef012345';

describe('V2 Browser Client <-> Worker Hono/RoomDO end-to-end wire contract', () => {
  it('creates a room via LobbyClient, joins via RoomWsClient, receives reconnectToken + seal-request, and fetches SFU credentials', async () => {
    const nowMs = 1_750_000_000_000;
    const harness = createLocalWorkerHarness(TEST_SIGNING_SECRET, { nowMs: () => nowMs });
    const sfuBroker = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      livekitEndpoint: 'wss://livekit.example.test',
      livekitApiKey: 'devkey-test',
      livekitApiSecret: 'devsecret-test-0123456789abcdef',
      cfRealtimeIssuer: async (req) => ({
        endpointUrl: 'https://rtc.live.cloudflare.com/v1/apps/app-1/sessions/new',
        token: `cf-tok-${req.roomId}-${req.slot}-${req.role}`,
      }),
      nowSec: () => Math.floor(nowMs / 1000),
    });

    const app = createWorkerApp({
      tokenSigningSecret: TEST_SIGNING_SECRET,
      ipHashSalt: TEST_IP_SALT,
      adminKey: 'admin-key-0123456789abcdef012345',
      isProd: false,
      nowMs: () => nowMs,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker,
      krecBucket: harness.krecBucket,
    });

    const appFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const fullUrl = url.startsWith('http') ? url : `https://play.example.test${url}`;
      return app.fetch(new Request(fullUrl, init));
    };

    // 1. LobbyClient allocates a real v2 RoomDO via POST /api/v2/rooms
    const lobbyClient = new LobbyClient({ baseUrl: 'https://play.example.test', fetchImpl: appFetch });
    const created = await lobbyClient.createRoom(
      {
        roomName: 'E2E Contract Arena',
        hostName: 'Alice',
        mode: 'rollback',
        engineVersion: 'v2',
        listed: true,
        captureAllowed: false,
      },
      'p-alice',
    );
    assert.equal(created.engineVersion, 'v2');
    assert.equal(created.roomVersion, 1);

    // 2. RoomWsClient joins the live RoomDOController and receives `joined` + `room-view`
    const roomDo = harness.rooms.get(created.roomId);
    assert.ok(roomDo, 'RoomDOController should be allocated');

    const receivedViews: RoomView[] = [];
    const sealRequests: Array<{ attemptId: number; departedSlot: number; deadlineMs: number }> = [];
    const sockets: MinimalWebSocket[] = [];
    const pendingMsgs: Promise<void>[] = [];

    const wsClient = new RoomWsClient({
      url: `wss://play.example.test/api/v2/rooms/${created.roomId}/ws`,
      pid: 'p-alice',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: () => {
        const sock: MinimalWebSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: (data: string) => {
            const p = roomDo.handleWsMessage('conn-alice', data, nowMs).then((outcome) => {
              sock.onmessage?.({ data: JSON.stringify(outcome.reply) });
              for (const ev of outcome.broadcasts) {
                sock.onmessage?.({ data: JSON.stringify(ev) });
              }
            });
            pendingMsgs.push(p);
          },
          close: () => {},
        };
        sockets.push(sock);
        return sock;
      },
      scheduleReconnect: () => {},
      onRoomView: (v) => receivedViews.push(v),
      onSealRequest: (req) => sealRequests.push(req),
    });

    wsClient.connect();
    const sock = sockets[0];
    assert.ok(sock);
    sock.onopen?.();
    await Promise.all(pendingMsgs);

    const token = wsClient.getReconnectToken();
    assert.ok(token && token.length > 20, 'RoomWsClient must capture HMAC reconnectToken from RoomDO joined reply');
    assert.equal(receivedViews.length, 1, 'Duplicate roomVersion broadcast after joined should not double-fire');
    assert.equal(receivedViews[0]?.seats[0]?.pid, 'p-alice');

    // 3. GET /list via LobbyClient returns the active room
    const listed = await lobbyClient.listRooms();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.room_code, created.roomId);

    // 4. fetchSfuCredentials authenticates with reconnectToken against real Worker POST /api/v2/sfu/credentials
    const playerCreds = await fetchSfuCredentials(appFetch, {
      roomId: created.roomId,
      reconnectToken: token,
      provider: 'cloudflare-realtime',
    });
    assert.equal(playerCreds.provider, 'cloudflare-realtime');
    assert.equal(playerCreds.role, 'player');
    assert.equal(playerCreds.sessionId, `${created.roomId}:0`);

    // 5. Spectator authenticates with signed spectatorToken against real Worker POST /api/v2/sfu/credentials
    const specJoin = await roomDo.handleWsMessage(
      'conn-spec',
      {
        type: 'join',
        wireVersion: 2,
        pid: 'spec-1',
        name: 'Watcher',
        role: 'spectator',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      nowMs,
    );
    const rawSpecTok = specJoin.reply.type === 'joined' ? specJoin.reply.spectatorToken : undefined;
    assert.ok(
      typeof rawSpecTok === 'string' && rawSpecTok.length > 20,
      'spectator join must return signed spectatorToken',
    );
    const spectatorToken = rawSpecTok;
    const watcherCreds = await fetchSfuCredentials(appFetch, {
      roomId: created.roomId,
      spectatorToken,
      provider: 'livekit',
    });
    assert.equal(watcherCreds.provider, 'livekit');
    assert.equal(watcherCreds.role, 'watcher');

    // 6. Real RoomDO `seal-request` with `deadlineAtMs` is accepted by RoomWsClient
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'seal-request',
        attemptId: 1,
        departedSlot: 1,
        deadlineAtMs: nowMs + 15_000,
      }),
    });
    assert.equal(sealRequests.length, 1);
    assert.equal(sealRequests[0]?.deadlineMs, nowMs + 15_000);

    wsClient.close();
  });
});
