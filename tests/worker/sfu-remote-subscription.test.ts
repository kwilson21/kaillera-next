import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'sfu-remote-sub-signing-secret-32-bytes!!';
const IP_SALT = 'sfu-remote-sub-ip-hash-salt-32-bytes!!!!';
const ADMIN_KEY = 'sfu-remote-sub-admin-key-2026';

function makeEnv() {
  const clock = { ms: 1_700_000_000_000 };
  const calls: string[] = [];
  const broadcasts: Array<{ roomId: string; view: RoomView }> = [];
  let seq = 0;
  const harness = createLocalWorkerHarness(SIGN_SECRET, {
    nowMs: () => clock.ms,
    onRoomBroadcast: (roomId, ev) => {
      if (ev.type === 'room-view') broadcasts.push({ roomId, view: ev.view });
    },
  });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'cf-app-remote',
    cfRealtimeApiToken: 'cf-token-remote',
    nowSec: () => Math.floor(clock.ms / 1000),
    fetchFn: async (input) => {
      const url = String(input);
      calls.push(url);
      const body = url.endsWith('/sessions/new') ? { sessionId: `cf-sess-${++seq}` } : { ok: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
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
    krecBucket: harness.krecBucket,
    allowedWsOrigins: ['https://kaillera.test'],
    nowMs: () => clock.ms,
  });
  return { clock, calls, broadcasts, harness, app };
}

async function createAndJoin(env: ReturnType<typeof makeEnv>, roomId: string, pid: string, connId: string) {
  if (!env.harness.rooms.has(roomId)) {
    const res = await env.app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId, roomName: `Room ${roomId}`, mode: 'rollback', captureAllowed: false }),
    });
    assert.equal(res.status, 201);
  }
  const ctrl = env.harness.rooms.get(roomId);
  assert.ok(ctrl);
  const out = await ctrl.handleWsMessage(
    connId,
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
  assert.equal(out.ok, true);
  return String(out.reply.reconnectToken);
}

async function postCf(
  env: ReturnType<typeof makeEnv>,
  subpath: string,
  token: string,
  body:
    | string
    | {
        readonly dataChannels?: readonly {
          readonly location: string;
          readonly sessionId?: string;
          readonly dataChannelName: string;
        }[];
      },
) {
  return env.app.request(`https://worker.test/api/v2/sfu/cf/${subpath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('RoomView.sfuPeers broadcast + cross-room CF remote-subscription guard', () => {
  it('broadcasts sorted sfuPeers on /sessions/new, allows same-room remote subscribe, and blocks cross-room / unknown / malformed with 403', async () => {
    const env = makeEnv();
    const tokA1 = await createAndJoin(env, 'ROOMA1', 'p-a1', 'c-a1');
    const tokA2 = await createAndJoin(env, 'ROOMA1', 'p-a2', 'c-a2');
    const tokB1 = await createAndJoin(env, 'ROOMB1', 'p-b1', 'c-b1');

    assert.equal((await postCf(env, 'sessions/new', tokA1, {})).status, 200);
    env.clock.ms += 10;
    assert.equal((await postCf(env, 'sessions/new', tokA2, {})).status, 200);
    env.clock.ms += 10;
    assert.equal((await postCf(env, 'sessions/new', tokB1, {})).status, 200);

    const roomAView = await env.harness.rooms.get('ROOMA1')!.getView(env.clock.ms);
    assert.deepEqual(roomAView?.sfuPeers, [
      { slot: 0, sessionId: 'cf-sess-1' },
      { slot: 1, sessionId: 'cf-sess-2' },
    ]);
    const roomABroadcasts = env.broadcasts.filter((b) => b.roomId === 'ROOMA1');
    assert.equal(roomABroadcasts.length, 2);
    assert.deepEqual(roomABroadcasts[1]?.view.sfuPeers, [
      { slot: 0, sessionId: 'cf-sess-1' },
      { slot: 1, sessionId: 'cf-sess-2' },
    ]);
    assert.ok(roomABroadcasts[1]!.view.roomVersion > roomABroadcasts[0]!.view.roomVersion);

    env.calls.length = 0;

    // Same-room peer subscription allowed (1 upstream call).
    const okRemote = await postCf(env, 'sessions/cf-sess-1/datachannels/new', tokA1, {
      dataChannels: [
        { location: 'remote', sessionId: 'cf-sess-2', dataChannelName: 'inputs' },
        { location: 'remote', sessionId: 'cf-sess-2', dataChannelName: 'control' },
      ],
    });
    assert.equal(okRemote.status, 200);
    assert.equal(env.calls.length, 1);

    env.calls.length = 0;

    // Cross-room session (cf-sess-3 in ROOMB1) rejected with 403 and 0 upstream calls.
    const crossRoom = await postCf(env, 'sessions/cf-sess-1/datachannels/new', tokA1, {
      dataChannels: [{ location: 'remote', sessionId: 'cf-sess-3', dataChannelName: 'inputs' }],
    });
    assert.equal(crossRoom.status, 403);
    assert.equal(env.calls.length, 0);

    // Unknown session rejected with 403 and 0 upstream calls.
    const unknown = await postCf(env, 'sessions/cf-sess-1/datachannels/new', tokA1, {
      dataChannels: [{ location: 'remote', sessionId: 'cf-sess-does-not-exist', dataChannelName: 'inputs' }],
    });
    assert.equal(unknown.status, 403);
    assert.equal(env.calls.length, 0);

    // Malformed location:remote payloads (missing sessionId, bad regex, malformed JSON) fail closed with 403 + 0 upstream.
    for (const badBody of [
      { dataChannels: [{ location: 'remote', dataChannelName: 'inputs' }] },
      { dataChannels: [{ location: 'remote', sessionId: 'bad', dataChannelName: 'inputs' }] },
      '{not-json',
    ]) {
      const bad = await postCf(env, 'sessions/cf-sess-1/datachannels/new', tokA1, badBody);
      assert.equal(bad.status, 403);
      assert.equal(env.calls.length, 0);
    }

    // After 30s disconnect grace expires, seat 1 clears -> drops out of sfuPeers and rejects new remote subscriptions.
    await env.harness.rooms.get('ROOMA1')!.handleSocketClose('c-a2', env.clock.ms + 20);
    env.clock.ms += 31_000;
    const afterGrace = await env.harness.rooms.get('ROOMA1')!.getView(env.clock.ms);
    assert.deepEqual(afterGrace?.sfuPeers, [{ slot: 0, sessionId: 'cf-sess-1' }]);
    const staleRemote = await postCf(env, 'sessions/cf-sess-1/datachannels/new', tokA1, {
      dataChannels: [{ location: 'remote', sessionId: 'cf-sess-2', dataChannelName: 'inputs' }],
    });
    assert.equal(staleRemote.status, 403);
    assert.equal(env.calls.length, 0);
  });
});
