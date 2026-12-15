import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { DISCONNECT_GRACE_S, WIRE_VERSION } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { RoomDO, RoomDOController } from '../../worker/src/do/room-do.ts';
import type { RoomDirectoryAdapter } from '../../worker/src/http/api-schemas.ts';
import { createCloudflareDeps, createLocalWorkerHarness } from '../../worker/src/http/worker-bindings.ts';
import type { SfuSessionRecord } from '../../worker/src/do/room-do-storage.ts';
import {
  MAX_SFU_RATE_LOG_KEYS,
  SFU_PROXY_MAX_PER_WINDOW,
  SFU_PROXY_WINDOW_MS,
  SFU_SESSION_REPLACE_COOLDOWN_MS,
  SFU_SESSION_WINDOW_MS,
  applySfuVerifyRateLimit,
  checkSfuSessionRateLimit,
  evictSpectatorSfuSessions,
} from '../../worker/src/do/room-sfu-sessions.ts';
import { createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker, type CfRealtimeSessionCloser } from '../../worker/src/sfu/provider.ts';
import { SFU_PROXY_IP_MAX_PER_WINDOW, SfuCredentialLimiter } from '../../worker/src/sfu/turn.ts';

const SIGN_SECRET = 'sfu-remote-sub-signing-secret-32-bytes!!';
const IP_SALT = 'sfu-remote-sub-ip-hash-salt-32-bytes!!!!';
const ADMIN_KEY = 'sfu-remote-sub-admin-key-2026';

function makeEnv(
  opts: {
    readonly cfTurnConfigured?: boolean;
    readonly tracksNewMids?: readonly string[];
    readonly cfRealtimeSessionCloser?: CfRealtimeSessionCloser;
    readonly registerOverride?: RoomDirectoryAdapter['registerSfuSession'];
  } = {},
) {
  const clock = { ms: 1_700_000_000_000 };
  const calls: string[] = [];
  const upstreamCalls: Array<{ readonly url: string; readonly method: string | undefined; readonly body: string }> = [];
  const broadcasts: Array<{ roomId: string; view: RoomView }> = [];
  const evictedBatches: Array<readonly string[]> = [];
  let seq = 0;
  let brokerRef: SfuCredentialBroker | undefined;
  const harness = createLocalWorkerHarness(SIGN_SECRET, {
    nowMs: () => clock.ms,
    onRoomBroadcast: (roomId, ev) => {
      if (ev.type === 'room-view') broadcasts.push({ roomId, view: ev.view });
    },
    onSfuSessionsEvicted: (evicted) => {
      evictedBatches.push(evicted.map((e) => e.sessionId));
      void brokerRef?.closeCloudflareRealtimeSessions(evicted);
    },
  });
  const brokerCfg: ConstructorParameters<typeof SfuCredentialBroker>[0] = {
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'cf-app-remote',
    cfRealtimeApiToken: 'cf-token-remote',
    nowSec: () => Math.floor(clock.ms / 1000),
    fetchFn: async (input, init) => {
      const url = String(input);
      calls.push(url);
      upstreamCalls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : '' });
      if (url.endsWith('/sessions/new')) return Response.json({ sessionId: `cf-sess-${++seq}` }, { status: 200 });
      if (url.endsWith('/tracks/new') && opts.tracksNewMids?.length) {
        return Response.json({ tracks: opts.tracksNewMids.map((mid) => ({ mid })) }, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    },
  };
  if (opts.cfTurnConfigured) Object.assign(brokerCfg, { cfTurnKeyId: 'turn-key', cfTurnApiToken: 'turn-tok' });
  if (opts.cfRealtimeSessionCloser) Object.assign(brokerCfg, { cfRealtimeSessionCloser: opts.cfRealtimeSessionCloser });
  const sfuBroker = (brokerRef = new SfuCredentialBroker(brokerCfg));
  const rooms = opts.registerOverride
    ? { ...harness.roomAdapter, registerSfuSession: opts.registerOverride }
    : harness.roomAdapter;
  const app = createWorkerApp({
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: true,
    rooms,
    lobby: harness.lobbyAdapter,
    sfuBroker,
    krecBucket: harness.krecBucket,
    allowedWsOrigins: ['https://kaillera.test'],
    nowMs: () => clock.ms,
  });
  return { clock, calls, upstreamCalls, broadcasts, evictedBatches, harness, sfuBroker, app };
}

async function createAndJoin(
  env: ReturnType<typeof makeEnv>,
  roomId: string,
  pid: string,
  connId: string,
  role: 'player' | 'spectator' = 'player',
) {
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
      role,
      sfuOnlyPreferred: false,
      capabilities: [],
    },
    env.clock.ms,
  );
  assert.equal(out.ok, true);
  return String(role === 'spectator' ? out.reply.spectatorToken : out.reply.reconnectToken);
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

  it('validates remoteSessionIds on /tracks/new, supports PUT /renegotiate only on renegotiate paths, and scopes spectator read-only SFU sessions', async () => {
    const env = makeEnv({ cfTurnConfigured: true });
    const hostTok = await createAndJoin(env, 'STRM01', 'p-host', 'c-host');
    const guestTok = await createAndJoin(env, 'STRM01', 'p-guest', 'c-guest');
    const otherRoomTok = await createAndJoin(env, 'OTHR01', 'p-other', 'c-other');
    const ctrl = env.harness.rooms.get('STRM01')!;

    assert.equal(
      (await ctrl.handleWsMessage('c-host', { type: 'rom-ready', ready: true, sha256: 'a'.repeat(64) }, env.clock.ms))
        .ok,
      true,
    );
    assert.equal(
      (
        await ctrl.handleWsMessage(
          'c-host',
          { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: 'a'.repeat(64), sessionSaveHash: null },
          env.clock.ms,
        )
      ).ok,
      true,
    );
    const specJoin = await ctrl.handleWsMessage(
      'c-spec',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'spec-1',
        name: 'Watcher',
        role: 'spectator',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      env.clock.ms,
    );
    assert.equal(specJoin.ok, true);
    const specWsToken = String(specJoin.reply.spectatorToken);

    // Host, guest, and foreign room create SFU sessions.
    assert.equal((await postCf(env, 'sessions/new', hostTok, {})).status, 200); // cf-sess-1
    env.clock.ms += 10;
    assert.equal((await postCf(env, 'sessions/new', guestTok, {})).status, 200); // cf-sess-2
    env.clock.ms += 10;
    assert.equal((await postCf(env, 'sessions/new', otherRoomTok, {})).status, 200); // cf-sess-3

    // Spectator obtains CF credentials with role:'spectator' (no publish, no inputs, no TURN minting).
    env.calls.length = 0;
    const specCredRes = await env.app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'STRM01', spectatorToken: specWsToken, preferredProvider: 'cloudflare-realtime' }),
    });
    assert.equal(specCredRes.status, 200);
    const specGrant = z
      .object({
        provider: z.string(),
        canPublishMedia: z.boolean(),
        canSendInputs: z.boolean(),
        token: z.string(),
        iceServers: z.unknown().optional(),
      })
      .parse(await specCredRes.json());
    assert.equal(specGrant.provider, 'cloudflare-realtime');
    assert.equal(specGrant.canPublishMedia, false);
    assert.equal(specGrant.canSendInputs, false);
    assert.equal(specGrant.iceServers, undefined);

    // Spectator token cannot be reused on player-only routes (/api/v2/sfu/ice or /api/v2/sfu/credentials).
    assert.equal(
      (
        await env.app.request('https://worker.test/api/v2/sfu/ice', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ roomId: 'STRM01', reconnectToken: specGrant.token }),
        })
      ).status,
      401,
    );

    // Spectator allocates its own SFU session (cf-sess-5: note issueGrant consumed cf-sess-4 upstream) without evicting host cf-sess-1.
    env.calls.length = 0;
    env.upstreamCalls.length = 0;
    const specSessRes = await postCf(env, 'sessions/new', specGrant.token, {});
    assert.equal(specSessRes.status, 200);
    const specSessJson = z.object({ sessionId: z.string() }).parse(await specSessRes.json());
    const viewAfterSpec = await ctrl.getView(env.clock.ms);
    assert.deepEqual(viewAfterSpec?.sfuPeers, [
      { slot: 0, sessionId: 'cf-sess-1' },
      { slot: 1, sessionId: 'cf-sess-2' },
    ]);

    // Spectator can subscribe to same-room host video/audio tracks via /tracks/new and renegotiate via PUT.
    env.calls.length = 0;
    env.upstreamCalls.length = 0;
    const specTrackOk = await env.app.request(
      `https://worker.test/api/v2/sfu/cf/sessions/${specSessJson.sessionId}/tracks/new`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${specGrant.token}` },
        body: JSON.stringify({
          tracks: [
            { location: 'remote', sessionId: 'cf-sess-1', trackName: 'video' },
            { location: 'remote', sessionId: 'cf-sess-1', trackName: 'audio' },
          ],
        }),
      },
    );
    assert.equal(specTrackOk.status, 200);
    const putRenegOk = await env.app.request(
      `https://worker.test/api/v2/sfu/cf/sessions/${specSessJson.sessionId}/renegotiate`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${specGrant.token}` },
        body: JSON.stringify({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n' },
        }),
      },
    );
    assert.equal(putRenegOk.status, 200);
    assert.equal(env.upstreamCalls.at(-1)?.method, 'PUT');
    const sessionDirOk = await env.app.request(
      `https://worker.test/api/v2/sfu/cf/sessions/${specSessJson.sessionId}/renegotiate`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${specGrant.token}` },
        body: JSON.stringify({
          sessionDescription: {
            type: 'answer',
            sdp: 'v=0\r\na=recvonly\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=inactive\r\n',
          },
        }),
      },
    );
    assert.equal(sessionDirOk.status, 200);

    // PUT on non-renegotiate paths is rejected 403 with 0 upstream calls (for both players and spectators).
    env.calls.length = 0;
    for (const badPutPath of [
      'sessions/new',
      `sessions/${specSessJson.sessionId}/tracks/new`,
      'sessions/cf-sess-1/datachannels/new',
    ]) {
      const badPut = await env.app.request(`https://worker.test/api/v2/sfu/cf/${badPutPath}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${hostTok}` },
        body: '{}',
      });
      assert.equal(badPut.status, 403, badPutPath);
    }
    assert.equal(env.calls.length, 0);

    // Advance past 2s session replace cooldown from spectator session allocation before probing sessions/new SDP guard.
    env.clock.ms += 2_500;

    // Spectator write/publish paths are blocked with 403 and 0 upstream calls (including SDP offer on /sessions/new).
    for (const [subpath, body] of [
      ['sessions/new', { sessionDescription: { type: 'offer', sdp: 'v=0' } }],
      [
        `sessions/${specSessJson.sessionId}/datachannels/new`,
        { dataChannels: [{ location: 'local', dataChannelName: 'inputs' }] },
      ],
      [
        `sessions/${specSessJson.sessionId}/datachannels/establish`,
        { sessionDescription: { type: 'offer', sdp: 'v=0' } },
      ],
      [
        `sessions/${specSessJson.sessionId}/tracks/new`,
        {
          sessionDescription: { type: 'offer', sdp: 'v=0' },
          tracks: [{ location: 'local', trackName: 'v', mid: '0' }],
        },
      ],
      [
        `sessions/${specSessJson.sessionId}/tracks/new`,
        {
          sessionDescription: { type: 'offer', sdp: 'v=0\r\na=recvonly' },
          tracks: [{ location: 'remote', sessionId: 'cf-sess-1', trackName: 'video' }],
        },
      ],
      [`sessions/${specSessJson.sessionId}/tracks/new`, { tracks: [] }],
      [`sessions/${specSessJson.sessionId}/tracks/new`, { tracks: [{ trackName: 'v', mid: '0' }] }],
      [`sessions/${specSessJson.sessionId}/tracks/new`, { sessionDescription: { type: 'offer', sdp: 'v=0' } }],
    ] as const) {
      const denied = await env.app.request(`https://worker.test/api/v2/sfu/cf/${subpath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${specGrant.token}` },
        body: JSON.stringify(body),
      });
      assert.equal(denied.status, 403, `${subpath}: ${JSON.stringify(body)}`);
    }

    // Advance past proxy rate-limit window accumulated by invalid SDP probes before renegotiate checks.
    env.clock.ms += SFU_PROXY_WINDOW_MS + 1;

    // Spectator /renegotiate (PUT and POST) rejects send-capable or malformed SDP with 403 and 0 upstream calls.
    for (const method of ['PUT', 'POST'] as const) {
      for (const badSdpBody of [
        { sessionDescription: { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n' } },
        { sessionDescription: { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendrecv\r\n' } },
        { sessionDescription: { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' } },
        {
          sessionDescription: {
            type: 'answer',
            sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
          },
        },
        { sessionDescription: { type: 'answer', sdp: 'v=0' } },
        { sessionDescription: { type: 'pranswer', sdp: 'v=0' } },
        { sessionDescription: { type: 'answer', sdp: '   ' } },
        {},
        '{bad-json',
      ]) {
        const badSdp = await env.app.request(
          `https://worker.test/api/v2/sfu/cf/sessions/${specSessJson.sessionId}/renegotiate`,
          {
            method,
            headers: { 'content-type': 'application/json', Authorization: `Bearer ${specGrant.token}` },
            body: typeof badSdpBody === 'string' ? badSdpBody : JSON.stringify(badSdpBody),
          },
        );
        assert.equal(badSdp.status, 403, `${method} renegotiate: ${JSON.stringify(badSdpBody)}`);
      }
    }
    assert.equal(env.calls.length, 0);

    // /tracks/new validates remoteSessionIds against active members of the same room (blocks cross-room, unknown, spectator).
    for (const [tok, sessId, remoteId] of [
      [specGrant.token, specSessJson.sessionId, 'cf-sess-3'],
      [specGrant.token, specSessJson.sessionId, 'cf-sess-missing'],
      [hostTok, 'cf-sess-1', specSessJson.sessionId],
      [guestTok, 'cf-sess-2', 'cf-sess-3'],
    ] as const) {
      const badRemoteTrack = await env.app.request(`https://worker.test/api/v2/sfu/cf/sessions/${sessId}/tracks/new`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ tracks: [{ location: 'remote', sessionId: remoteId, trackName: 'video' }] }),
      });
      assert.equal(badRemoteTrack.status, 403, `remote=${remoteId}`);
    }
    assert.equal(env.calls.length, 0);

    // Attempt 2+: player CF sessions created in Attempt 1 remain valid remote targets; old attempt-1 spectator token is stale.
    env.clock.ms += 2_500;
    const attempt1HostRes = await postCf(env, 'sessions/new', hostTok, {}); // cf-sess-6 with attemptId 1
    assert.equal(attempt1HostRes.status, 200);
    const attempt1HostSess = z.object({ sessionId: z.string() }).parse(await attempt1HostRes.json()).sessionId;

    assert.equal(
      (await ctrl.handleWsMessage('c-host', { type: 'end-attempt', attemptId: 1 }, env.clock.ms + 50)).ok,
      true,
    );
    assert.equal(
      (
        await ctrl.handleWsMessage(
          'c-host',
          { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: 'a'.repeat(64), sessionSaveHash: null },
          env.clock.ms + 100,
        )
      ).ok,
      true,
    );
    env.calls.length = 0;
    const staleSpecRes = await env.app.request(
      `https://worker.test/api/v2/sfu/cf/sessions/${specSessJson.sessionId}/renegotiate`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${specGrant.token}` },
        body: JSON.stringify({ sessionDescription: { type: 'answer', sdp: 'v=0' } }),
      },
    );
    assert.equal(staleSpecRes.status, 403);
    assert.equal(env.calls.length, 0);

    // Fresh Attempt 2 spectator can subscribe to Attempt 1 host session (cf-sess-6).
    const freshSpecCredRes = await env.app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'STRM01', spectatorToken: specWsToken, preferredProvider: 'cloudflare-realtime' }),
    });
    assert.equal(freshSpecCredRes.status, 200);
    const freshSpecTok = z.object({ token: z.string() }).parse(await freshSpecCredRes.json()).token;
    const reuseTrackOk = await env.app.request(
      `https://worker.test/api/v2/sfu/cf/sessions/${specSessJson.sessionId}/tracks/new`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${freshSpecTok}` },
        body: JSON.stringify({ tracks: [{ location: 'remote', sessionId: attempt1HostSess, trackName: 'video' }] }),
      },
    );
    assert.equal(reuseTrackOk.status, 200);

    // Spectator disconnect revokes SFU proxy access and evicts spectator sfuSession from DO memory/verification.
    await ctrl.handleSocketClose('c-spec', env.clock.ms + 200);
    const freshSpecCredDenied = await env.app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'STRM01', spectatorToken: specWsToken }),
    });
    assert.equal(freshSpecCredDenied.status, 403);
    const evictedSpecVerify = await ctrl.verifySfuSessionOwner(
      { sessionId: specSessJson.sessionId, pid: 'spec-1', slot: -1, seatGeneration: 0 },
      env.clock.ms + 250,
    );
    assert.equal(evictedSpecVerify.ok, false);
    assert.equal(evictedSpecVerify.reason, 'Unknown SFU session');

    // DO HTTP /sfu-session/register returns 409 when registration fails (non-rate-limited, e.g. closed room).
    const closedCtrl = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, nowMs: () => env.clock.ms });
    const regFailResp = await closedCtrl.handleFetch(
      new Request('https://do.internal/sfu-session/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'cf-closed-1', slot: 0, pid: 'p1', seatGeneration: 1, attemptId: 0 }),
      }),
    );
    assert.equal(regFailResp.status, 409);
  });

  it('preserves spectator rateLog across WS disconnects, enforces cooldown/LRU, and throttles proxy calls (#639)', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(
      'CREATE TABLE sfu_sessions (session_id TEXT PRIMARY KEY, slot INTEGER NOT NULL, pid TEXT NOT NULL, seat_generation INTEGER NOT NULL, attempt_id INTEGER NOT NULL, created_at_ms INTEGER NOT NULL); CREATE TABLE sfu_session_mids (session_id TEXT PRIMARY KEY, mids_json TEXT NOT NULL)',
    );
    const sql: PortableSqlStorage = {
      exec: <T extends SqlRow = SqlRow>(q: string, ...b: SqlValue[]) => {
        // SAFETY: node:sqlite synchronous test adapter returns plain SQLite row objects matching T extends SqlRow.
        const rows = (b.length ? db.prepare(q).all(...b) : db.prepare(q).all()) as T[];
        return { toArray: () => rows };
      },
    };
    const sessions = new Map<string, SfuSessionRecord>([
      ['spec-s1', { sessionId: 'spec-s1', slot: -1, pid: 'sp1', seatGeneration: 0, attemptId: 0, createdAtMs: 10_000 }],
    ]);
    sql.exec('INSERT INTO sfu_sessions VALUES (?, ?, ?, ?, ?, ?)', 'spec-s1', -1, 'sp1', 0, 0, 10_000);
    sql.exec('INSERT INTO sfu_session_mids VALUES (?, ?)', 'spec-s1', JSON.stringify(['m-ev-1']));
    const rateLog = new Map<string, number[]>([
      ['spec:sp1', [10_000]],
      ['spec-cred:sp1', [10_000]],
      ['spec-proxy:sp1', [10_000]],
    ]);

    assert.deepEqual(evictSpectatorSfuSessions(sessions, rateLog, sql, 'sp1'), [
      { sessionId: 'spec-s1', mids: ['m-ev-1'] },
    ]);
    assert.equal(
      sessions.size +
        sql.exec('SELECT session_id FROM sfu_sessions').toArray().length +
        sql.exec('SELECT session_id FROM sfu_session_mids').toArray().length,
      0,
    );
    assert.deepEqual(
      [rateLog.get('spec:sp1'), rateLog.get('spec-cred:sp1'), rateLog.get('spec-proxy:sp1')],
      [[10_000], [10_000], [10_000]],
    );
    const spScope = { slot: -1, pid: 'sp1', seatGeneration: 0 };
    assert.equal(
      checkSfuSessionRateLimit(sessions, rateLog, spScope, 10_000 + SFU_SESSION_REPLACE_COOLDOWN_MS - 1).rateLimited,
      true,
    );
    assert.equal(
      checkSfuSessionRateLimit(sessions, rateLog, spScope, 10_000 + SFU_SESSION_REPLACE_COOLDOWN_MS).ok,
      true,
    );

    const sv = { ok: true, reason: null, role: 'spectator' as const, slot: -1 };
    for (let i = 0; i < MAX_SFU_RATE_LOG_KEYS; i++)
      applySfuVerifyRateLimit(sessions, rateLog, sv, { spectatorPid: `old-${i}`, forSfuProxy: true }, 1_000);
    assert.equal(rateLog.size, MAX_SFU_RATE_LOG_KEYS);
    applySfuVerifyRateLimit(sessions, rateLog, sv, { spectatorPid: 'live-new', forSfuProxy: true }, 1_500);
    assert.ok(rateLog.size === MAX_SFU_RATE_LOG_KEYS && rateLog.has('spec-proxy:live-new'));
    applySfuVerifyRateLimit(sessions, rateLog, sv, { spectatorPid: 'fresh', forSfuProxy: true }, 100_000);
    assert.ok(rateLog.has('spec-proxy:fresh') && rateLog.size <= MAX_SFU_RATE_LOG_KEYS);

    const Sess = z.object({ sessionId: z.string() });
    const env = makeEnv({ tracksNewMids: ['mid-spec-1'] });
    const hostTok = await createAndJoin(env, 'RSPEC1', 'p-host', 'c-host', 'player');
    const hostSess = Sess.parse(await (await postCf(env, 'sessions/new', hostTok, {})).json());
    const ctrl = env.harness.rooms.get('RSPEC1')!;
    const cfCall = (path: string, tok: string, method: 'POST' | 'PUT', body: string, ip?: string) =>
      env.app.request(`https://worker.test/api/v2/sfu/cf/${path}`, {
        method,
        headers: new Headers(
          ip
            ? { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'cf-connecting-ip': ip }
            : { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
        ),
        body,
      });
    const joinMint = async (pid: string, connId: string) => {
      const spectatorToken = await createAndJoin(env, 'RSPEC1', pid, connId, 'spectator');
      const r = await env.app.request('https://worker.test/api/v2/sfu/credentials', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId: 'RSPEC1', spectatorToken, preferredProvider: 'cloudflare-realtime' }),
      });
      return z.object({ token: z.string() }).parse(await r.json()).token;
    };

    const specTok = await joinMint('sp-churn', 'c-sp-1');
    const spS1 = Sess.parse(await (await cfCall('sessions/new', specTok, 'POST', '{}')).json());
    await ctrl.handleSocketClose('c-sp-1', env.clock.ms);
    assert.deepEqual(env.evictedBatches.at(-1), [spS1.sessionId]);
    await createAndJoin(env, 'RSPEC1', 'sp-churn', 'c-sp-2', 'spectator');
    const beforeBlocked = env.calls.length;
    assert.equal((await cfCall('sessions/new', specTok, 'POST', '{}')).status, 429);
    assert.equal(env.calls.length, beforeBlocked);

    for (let i = 0; i < 3; i++) {
      env.clock.ms += SFU_SESSION_REPLACE_COOLDOWN_MS + 1;
      assert.equal((await cfCall('sessions/new', specTok, 'POST', '{}')).status, 200);
      await ctrl.handleSocketClose(`c-sp-${i + 2}`, env.clock.ms);
      await createAndJoin(env, 'RSPEC1', 'sp-churn', `c-sp-${i + 3}`, 'spectator');
    }
    env.clock.ms += SFU_SESSION_REPLACE_COOLDOWN_MS + 1;
    assert.equal((await cfCall('sessions/new', specTok, 'POST', '{}')).status, 429);

    env.clock.ms += SFU_SESSION_WINDOW_MS + 1;
    const sess = Sess.parse(await (await cfCall('sessions/new', specTok, 'POST', '{}')).json());
    const subBody = JSON.stringify({
      tracks: [{ location: 'remote', sessionId: hostSess.sessionId, trackName: 'audio' }],
    });
    const renegBody = JSON.stringify({
      sessionDescription: { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n' },
    });
    const putReneg = (sid: string, tok: string, ip?: string) =>
      cfCall(`sessions/${sid}/renegotiate`, tok, 'PUT', renegBody, ip);
    assert.equal((await cfCall(`sessions/${sess.sessionId}/tracks/new`, specTok, 'POST', subBody)).status, 200);
    for (let i = 1; i < SFU_PROXY_MAX_PER_WINDOW; i++)
      assert.equal((await putReneg(sess.sessionId, specTok)).status, 200);
    await ctrl.handleSocketClose('c-sp-5', env.clock.ms);
    await createAndJoin(env, 'RSPEC1', 'sp-churn', 'c-sp-6', 'spectator');
    assert.equal((await putReneg(sess.sessionId, specTok)).status, 429);

    const limiter = new SfuCredentialLimiter();
    for (let i = 0; i < SFU_PROXY_IP_MAX_PER_WINDOW; i++)
      assert.equal(limiter.allowSfuProxy('203.0.113.99', 50_000), true);
    assert.equal(limiter.allowSfuProxy('203.0.113.99', 50_000), false);
    env.clock.ms += SFU_PROXY_WINDOW_MS + 1;
    for (let s = 0; s < 3; s++) {
      const ipTok = await joinMint(`sp-ip-${s}`, `c-ip-${s}`);
      env.clock.ms += SFU_SESSION_REPLACE_COOLDOWN_MS + 1;
      const ipSess = Sess.parse(await (await cfCall('sessions/new', ipTok, 'POST', '{}')).json());
      for (let i = 0; i < 20; i++) assert.equal((await putReneg(ipSess.sessionId, ipTok, '203.0.113.99')).status, 200);
      if (s === 2) assert.equal((await putReneg(ipSess.sessionId, ipTok, '203.0.113.99')).status, 429);
    }
  });

  it('triggers upstream session teardown on disconnect, alarm close, post-register 429/409, and caches broker (#639)', async () => {
    const fetchEnv = makeEnv({ tracksNewMids: ['mid-pub-1', 'mid-sub-2'] });
    const hostTok = await createAndJoin(fetchEnv, 'RTEAR0', 'p1', 'c1');
    const newSess = async () =>
      z.object({ sessionId: z.string() }).parse(await (await postCf(fetchEnv, 'sessions/new', hostTok, {})).json())
        .sessionId;
    const s1 = await newSess();
    const offerBody = JSON.stringify({ sessionDescription: { type: 'offer', sdp: 'v=0\r\n' } });
    await postCf(fetchEnv, `sessions/${s1}/tracks/new`, hostTok, offerBody);
    fetchEnv.clock.ms += SFU_SESSION_REPLACE_COOLDOWN_MS + 1;
    const s2 = await newSess();
    await postCf(fetchEnv, `sessions/${s2}/tracks/new`, hostTok, offerBody);
    await fetchEnv.harness.rooms.get('RTEAR0')!.handleSocketClose('c1', fetchEnv.clock.ms);
    fetchEnv.clock.ms += (DISCONNECT_GRACE_S + 5) * 1000;
    await fetchEnv.harness.rooms.get('RTEAR0')!.handleAlarm(fetchEnv.clock.ms);
    await Promise.resolve();
    for (const sid of [s1, s2]) {
      const c = fetchEnv.upstreamCalls.find(
        (u) => u.method === 'PUT' && u.url.endsWith(`/sessions/${sid}/tracks/close`),
      );
      assert.ok(c?.body.includes('mid-pub-1') && c.body.includes('mid-sub-2'));
    }

    for (const [roomId, rateLimited, expected] of [
      ['RTEAR2', true, 429],
      ['RTEAR3', false, 409],
    ] as const) {
      const closed: string[] = [];
      const regEnv = makeEnv({
        cfRealtimeSessionCloser: (id) => {
          closed.push(id);
        },
        registerOverride: async () => ({
          ok: false,
          changed: false,
          rateLimited,
          reason: rateLimited ? 'rate_limited' : 'room_closed',
        }),
      });
      const tok = await createAndJoin(regEnv, roomId, 'p1', 'c1');
      assert.equal((await postCf(regEnv, 'sessions/new', tok, {})).status, expected);
      assert.deepEqual(closed, ['cf-sess-1']);
    }

    const doNs = {
      idFromName: () => ({ toString: () => 'id' }),
      get: () => ({ fetch: async () => new Response('not found', { status: 404 }) }),
    };
    const cfEnv = {
      TOKEN_SIGNING_SECRET: SIGN_SECRET,
      IP_HASH_SALT: IP_SALT,
      ADMIN_KEY,
      CF_REALTIME_APP_ID: 'app-c1',
      CF_REALTIME_API_TOKEN: 'tok-c1',
      ROOM_DO: doNs,
      LOBBY_DO: doNs,
    };
    assert.equal(createCloudflareDeps(cfEnv).sfuBroker, createCloudflareDeps(cfEnv).sfuBroker);
  });

  it('persists sfu_session_mids across RoomDO cold wake and triggers waitUntil PUT /tracks/close on alarm()', async () => {
    const db = new DatabaseSync(':memory:');
    const sql: PortableSqlStorage = {
      exec: <T extends SqlRow = SqlRow>(q: string, ...b: SqlValue[]) => {
        // SAFETY: node:sqlite synchronous test adapter returns plain SQLite row objects matching T extends SqlRow.
        const rows = (b.length ? db.prepare(q).all(...b) : db.prepare(q).all()) as T[];
        return { toArray: () => rows };
      },
    };
    const waitUntilPromises: Promise<void>[] = [];
    const doState: ConstructorParameters<typeof RoomDO>[0] = {
      blockConcurrencyWhile: async <T>(cb: () => Promise<T>) => cb(),
      waitUntil: (p: Promise<void>) => {
        waitUntilPromises.push(p);
      },
      storage: {
        sql,
        setAlarm: async () => undefined,
        deleteAlarm: async () => undefined,
      },
    };
    const doEnv = {
      TOKEN_SIGNING_SECRET: SIGN_SECRET,
      CF_REALTIME_ENDPOINT: 'https://rtc.live.cloudflare.com/v1',
      CF_REALTIME_APP_ID: 'do-app-1',
      CF_REALTIME_API_TOKEN: 'do-tok-1',
    };
    const do1 = new RoomDO(doState, doEnv);
    const postDo = (path: string, body: Record<string, string | number | boolean | readonly string[]>) =>
      do1.fetch(
        new Request(`https://room.internal${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    assert.equal(
      (
        await postDo('/allocate', {
          roomId: 'RDO1',
          roomName: 'ColdWake',
          mode: 'rollback',
          listed: false,
          hasPassword: false,
          captureAllowed: false,
        })
      ).status,
      201,
    );
    type WsAttach = Parameters<NonNullable<Parameters<RoomDO['webSocketMessage']>[0]['serializeAttachment']>>[0];
    let attachment: WsAttach = {
      connectionId: 'ws-do-1',
      pid: '',
      role: 'player',
      slot: null,
      seatGeneration: 0,
      joined: false,
    };
    const ws: Parameters<RoomDO['webSocketMessage']>[0] = {
      send: () => undefined,
      close: () => undefined,
      serializeAttachment: (data) => {
        attachment = data;
      },
      deserializeAttachment: () => attachment,
    };
    await do1.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p-do',
        name: 'p-do',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      }),
    );
    assert.equal(
      (
        await postDo('/sfu-session/register', {
          sessionId: 'cf-do-1',
          slot: 0,
          pid: 'p-do',
          seatGeneration: 1,
          attemptId: 0,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await postDo('/sfu-session/mids', {
          sessionId: 'cf-do-1',
          pid: 'p-do',
          slot: 0,
          seatGeneration: 1,
          mids: ['mid-cold-1', 'mid-cold-2'],
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await postDo('/sfu-session/mids', {
          sessionId: 'cf-do-1',
          pid: 'other-p',
          slot: 1,
          seatGeneration: 1,
          mids: ['mid-evil'],
        })
      ).status,
      403,
    );
    assert.equal(sql.exec('SELECT session_id FROM sfu_session_mids').toArray().length, 1);

    await do1.webSocketClose(ws, 1000, 'bye', false);
    sql.exec(
      'UPDATE room_seats SET disconnected_at_ms = ? WHERE slot = 0',
      Date.now() - (DISCONNECT_GRACE_S + 10) * 1000,
    );

    const fetchCalls: Array<{ readonly url: string; readonly method: string | undefined; readonly body: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return Response.json({ ok: true }, { status: 200 });
    };
    try {
      const do2 = new RoomDO(doState, doEnv);
      await do2.alarm();
      await Promise.all(waitUntilPromises);
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.ok(waitUntilPromises.length >= 1);
    const closeReq = fetchCalls.find((c) => c.method === 'PUT' && c.url.endsWith('/sessions/cf-do-1/tracks/close'));
    assert.ok(closeReq?.body.includes('mid-cold-1') && closeReq.body.includes('mid-cold-2'));
    assert.equal(sql.exec('SELECT session_id FROM sfu_session_mids').toArray().length, 0);
  });
});
