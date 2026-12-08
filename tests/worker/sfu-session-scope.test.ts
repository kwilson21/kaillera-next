import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'sfu-session-scope-signing-secret-32-bytes!';
const IP_SALT = 'sfu-session-scope-ip-hash-salt-32-bytes!';
const ADMIN_KEY = 'sfu-session-scope-admin-key-2026';

function wrapSqlite(db: DatabaseSync): PortableSqlStorage {
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const stmt = db.prepare(query);
      const upper = query.trim().toUpperCase();
      if (!upper.startsWith('SELECT') && !upper.startsWith('PRAGMA')) {
        stmt.run(...bindings);
        return { toArray: () => [] };
      }
      const rows = stmt.all(...bindings).map((raw: Record<string, SQLOutputValue>) => {
        const out: SqlRow = {};
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
        }
        return out;
      });
      return { toArray: () => rows };
    },
  };
}

function makeEnv() {
  const clock = { ms: 1_700_000_000_000 };
  const calls: string[] = [];
  let seq = 0;
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clock.ms });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'cf-app-scope',
    cfRealtimeApiToken: 'cf-token-scope',
    livekitEndpoint: 'wss://livekit.kaillera.test',
    livekitApiKey: 'lk-key-test',
    livekitApiSecret: 'lk-secret-test-at-least-32-bytes-long!!',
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
  return { clock, calls, harness, app };
}

async function createAndJoin(env: ReturnType<typeof makeEnv>, roomId: string, pid: string, connId: string) {
  if (!env.harness.rooms.has(roomId)) {
    const res = await env.app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId, roomName: `Room ${roomId}`, mode: 'streaming', captureAllowed: false }),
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
  assert.equal(typeof out.reply.reconnectToken, 'string');
  return String(out.reply.reconnectToken);
}

async function postCf(env: ReturnType<typeof makeEnv>, subpath: string, token: string, body = '{}') {
  return env.app.request(`https://worker.test/api/v2/sfu/cf/${subpath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body,
  });
}

describe('CF SFU session-id room & seat scoping (#565)', () => {
  it('allows creator on their own session and rejects cross-room, cross-player, and unknown sessionIds with 403 and 0 upstream calls', async () => {
    const env = makeEnv();
    const roomAP1 = await createAndJoin(env, 'ROOMA1', 'p1-a', 'c-a1');
    const roomAP2 = await createAndJoin(env, 'ROOMA1', 'p2-a', 'c-a2');
    const roomBP1 = await createAndJoin(env, 'ROOMB1', 'p1-b', 'c-b1');

    const createA = await postCf(env, 'sessions/new', roomAP1, '');
    assert.equal(createA.status, 200);
    assert.deepEqual(await createA.json(), { sessionId: 'cf-sess-1' });
    const createB = await postCf(env, 'sessions/new', roomBP1, '');
    assert.equal(createB.status, 200);
    assert.deepEqual(await createB.json(), { sessionId: 'cf-sess-2' });

    env.calls.length = 0;
    for (const p of ['tracks/new', 'renegotiate', 'datachannels/new', 'datachannels/establish']) {
      assert.equal((await postCf(env, `sessions/cf-sess-1/${p}`, roomAP1)).status, 200);
    }
    assert.equal(env.calls.length, 4);

    env.calls.length = 0;
    assert.equal((await postCf(env, 'sessions/cf-sess-2/tracks/new', roomAP1)).status, 403);
    assert.equal((await postCf(env, 'sessions/cf-sess-1/datachannels/new', roomAP2)).status, 403);
    assert.equal((await postCf(env, 'sessions/unknown-sess-99/renegotiate', roomAP1)).status, 403);
    assert.equal(env.calls.length, 0);
  });

  it('persists sfu_sessions in DO v3 SQLite across cold DO wake and enforces ownership', async () => {
    const db = new DatabaseSync(':memory:');
    const now = 1_700_000_000_000;
    const first = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: wrapSqlite(db), nowMs: () => now });
    await first.allocateRoom({
      roomId: 'SQLSFU1',
      roomName: 'SQLite SFU',
      mode: 'streaming',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: now,
    });
    await first.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      now,
    );
    await first.registerSfuSession(
      { sessionId: 'persisted-cf-1', slot: 0, pid: 'p1', seatGeneration: 1, attemptId: 0 },
      now,
    );

    const wake = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql: wrapSqlite(db), nowMs: () => now + 500 });
    assert.equal(
      (await wake.verifySfuSessionOwner({ sessionId: 'persisted-cf-1', pid: 'p1', slot: 0, seatGeneration: 1 })).ok,
      true,
    );
    const cross = await wake.verifySfuSessionOwner({
      sessionId: 'persisted-cf-1',
      pid: 'p2',
      slot: 1,
      seatGeneration: 1,
    });
    assert.equal(cross.ok, false);
    assert.equal(cross.reason, 'SFU session does not belong to member');
    db.close();
  });

  it('enforces pinned room sfuProvider on POST /api/v2/sfu/credentials while unpinned rooms honor preferredProvider', async () => {
    const env = makeEnv();
    const resPin = await env.app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roomId: 'LKPIN1',
        roomName: 'Pinned LK',
        mode: 'streaming',
        captureAllowed: false,
        sfuProvider: 'livekit',
      }),
    });
    assert.equal(resPin.status, 201);
    const pinTok = await createAndJoin(env, 'LKPIN1', 'p1', 'c1');
    const overrideRes = await env.app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'LKPIN1', reconnectToken: pinTok, preferredProvider: 'cloudflare-realtime' }),
    });
    assert.equal(overrideRes.status, 200);
    assert.equal((await overrideRes.json()).provider, 'livekit');

    const unpinTok = await createAndJoin(env, 'UNPIN1', 'p1', 'c2');
    const unpinLk = await env.app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'UNPIN1', reconnectToken: unpinTok, preferredProvider: 'livekit' }),
    });
    assert.equal(unpinLk.status, 200);
    assert.equal((await unpinLk.json()).provider, 'livekit');
  });
});
