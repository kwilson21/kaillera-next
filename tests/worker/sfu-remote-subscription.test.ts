import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';
import { SFU_SESSION_WINDOW_MS } from '../../worker/src/do/room-sfu-sessions.ts';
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

  it('rate-limits rapid /sessions/new fanout, isolates per seat, evicts old sessions, skips global-lobby upserts, and stays idempotent', async () => {
    const env = makeEnv();
    const tok0 = await createAndJoin(env, 'RATE1', 'p-0', 'c-0');
    const tok1 = await createAndJoin(env, 'RATE1', 'p-1', 'c-1');
    const lobbyVerBefore = env.harness.lobby.getEntry('RATE1')?.view.roomVersion ?? 0;

    // 1) Initial session for seat 0 succeeds; rapid repeat within <2s fails 429 with 0 upstream calls & 0 extra broadcasts.
    assert.equal((await postCf(env, 'sessions/new', tok0, {})).status, 200);
    const bCountAfterFirst = env.broadcasts.length;
    env.calls.length = 0;
    env.clock.ms += 500;
    const rapid = await postCf(env, 'sessions/new', tok0, {});
    assert.equal(rapid.status, 429);
    assert.deepEqual([env.calls.length, env.broadcasts.length], [0, bCountAfterFirst]);
    assert.equal(env.harness.lobby.getEntry('RATE1')?.view.roomVersion, lobbyVerBefore);

    // 2) Seat 1 allocates normally while seat 0 is rate-limited.
    assert.equal((await postCf(env, 'sessions/new', tok1, {})).status, 200);
    assert.equal(env.calls.length, 1);

    // 3) Replacement after >=2_000ms succeeds, evicts cf-sess-1 from sfuPeers & direct/remote access, 0 lobby upserts.
    env.calls.length = 0;
    env.clock.ms += 2_000;
    const replaceRes = await postCf(env, 'sessions/new', tok0, {});
    assert.equal(replaceRes.status, 200);
    assert.deepEqual(
      (await env.harness.rooms.get('RATE1')!.getView(env.clock.ms))?.sfuPeers,
      [
        { slot: 1, sessionId: 'cf-sess-2' },
        { slot: 0, sessionId: 'cf-sess-3' },
      ].sort((a, b) => a.slot - b.slot),
    );
    env.calls.length = 0;
    assert.equal((await postCf(env, 'sessions/cf-sess-1/tracks/new', tok0, {})).status, 403);
    const evictedRemote = await postCf(env, 'sessions/cf-sess-2/datachannels/new', tok1, {
      dataChannels: [{ location: 'remote', sessionId: 'cf-sess-1', dataChannelName: 'inputs' }],
    });
    assert.equal(evictedRemote.status, 403);
    assert.equal(env.calls.length, 0);
    assert.equal(env.harness.lobby.getEntry('RATE1')?.view.roomVersion, lobbyVerBefore);

    // 4) >4 allocations in 30s sliding window -> 5th returns 429 with 0 upstream calls.
    for (let i = 0; i < 2; i += 1) {
      env.clock.ms += 2_500;
      assert.equal((await postCf(env, 'sessions/new', tok0, {})).status, 200);
    }
    env.calls.length = 0;
    env.clock.ms += 2_500;
    assert.equal((await postCf(env, 'sessions/new', tok0, {})).status, 429);
    assert.equal(env.calls.length, 0);

    // After sliding window passes, seat 0 can allocate again.
    env.clock.ms += SFU_SESSION_WINDOW_MS + 1;
    assert.equal((await postCf(env, 'sessions/new', tok0, {})).status, 200);
  });

  it('idempotent registerSfuSession keeps version/broadcast unchanged and skips global-lobby upsert with SQLite spy', async () => {
    const db = new DatabaseSync(':memory:');
    const sql: PortableSqlStorage = {
      exec(query: string, ...bindings: SqlValue[]) {
        const stmt = db.prepare(query);
        const upper = query.trim().toUpperCase();
        if (!upper.startsWith('SELECT') && !upper.startsWith('PRAGMA')) {
          stmt.run(...bindings);
          return { toArray: () => [] };
        }
        return {
          toArray: () =>
            stmt.all(...bindings).map((raw: Record<string, SQLOutputValue>) => {
              const out: SqlRow = {};
              for (const [k, v] of Object.entries(raw)) {
                if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
              }
              return out;
            }),
        };
      },
    };
    let now = 1_700_000_000_000;
    let lobbyUpserts = 0;
    const broadcasts: RoomView[] = [];
    const ctrl = new RoomDOController({
      tokenSigningSecret: SIGN_SECRET,
      sql,
      nowMs: () => now,
      lobby: {
        upsertRoom: () => {
          lobbyUpserts += 1;
          return { accepted: true, reason: 'accepted' };
        },
      },
      onBroadcast: (ev) => {
        if (ev.type === 'room-view') broadcasts.push(ev.view);
      },
    });
    await ctrl.allocateRoom({
      roomId: 'SPY1',
      roomName: 'Spy',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: now,
    });
    await ctrl.handleWsMessage(
      'c0',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p0',
        name: 'A',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      now,
    );
    const upsertsBeforeReg = lobbyUpserts;
    const r1 = await ctrl.registerSfuSession(
      { sessionId: 'cf-dup-1', slot: 0, pid: 'p0', seatGeneration: 1, attemptId: 0 },
      now,
    );
    assert.deepEqual(r1, { ok: true, changed: true, rateLimited: false });
    const verAfterFirst = (await ctrl.getView(now))!.roomVersion;
    assert.deepEqual([lobbyUpserts, broadcasts.length], [upsertsBeforeReg, 1]);

    // Idempotent duplicate same sessionId returns changed:false without bumping roomVersion, broadcasting, or upserting lobby.
    const r2 = await ctrl.registerSfuSession(
      { sessionId: 'cf-dup-1', slot: 0, pid: 'p0', seatGeneration: 1, attemptId: 0 },
      now + 100,
    );
    assert.deepEqual(r2, { ok: true, changed: false, rateLimited: false });
    assert.equal((await ctrl.getView(now + 100))!.roomVersion, verAfterFirst);
    assert.deepEqual([lobbyUpserts, broadcasts.length], [upsertsBeforeReg, 1]);
    db.close();
  });
});
