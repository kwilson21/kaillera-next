import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { z } from '../../shared/zod-jitless.ts';
import { parseSeatLookup } from '../../web/landing/landing-model.ts';
import { isHealthAnswer, isPublicStats, isRoomAnswer, isSeatAnswer } from '../../web/src/landing/wire.ts';
import { issueReconnectToken } from '../../worker/src/auth/tokens.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { createD1FeedbackSink } from '../../worker/src/http/d1-feedback-stats.ts';
import { createLocalWorkerHarness } from '../../worker/src/http/worker-bindings.ts';
import {
  FEEDBACK_MAX_BODY_BYTES,
  FEEDBACK_MAX_JSON_DEPTH,
  FEEDBACK_READ_DEADLINE_MS,
  FeedbackRateLimiter,
  projectRoomAnswer,
  type FeedbackSubmission,
  type VersionInfo,
} from '../../worker/src/http/site-routes.ts';
import { RoomDOController, type DurableObjectNamespaceLike } from '../../worker/src/do/room-do.ts';
import type { DurableObjectIdLike } from '../../worker/src/do/room-do-storage.ts';
import {
  FEEDBACK_MAX_PER_HOUR,
  ROOM_LOOKUP_MAX_PER_MINUTE,
  ROOM_LOOKUP_MISS_MAX_PER_MINUTE,
} from '../../worker/src/http/rate-limit.ts';
import workerEntry, {
  createWorkerApp,
  resetIsolateCachesForTest,
  type CloudflareWorkerEnv,
} from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'site-routes-signing-secret-32-bytes!!!';
const IP_SALT = 'site-routes-ip-hash-salt-32-bytes!!!!!';
const TEST_SHA = '73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface EnvOptions {
  readonly versionInfo?: VersionInfo;
  readonly withAssets?: boolean;
  readonly matchesThisWeek?: number | null;
  readonly feedbackReadDeadlineMs?: number;
  readonly feedbackSink?: (s: FeedbackSubmission) => Promise<void> | void;
}

function makeEnv(opts: EnvOptions = {}) {
  const clock = { ms: 1_700_000_000_000 };
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clock.ms });
  const assetRequests: string[] = [];
  const feedback: FeedbackSubmission[] = [];
  const base = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: 'site-routes-admin-key-2026',
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
    nowMs: () => clock.ms,
    feedbackSink:
      opts.feedbackSink ??
      ((s: FeedbackSubmission) => {
        feedback.push(s);
      }),
    statsProvider: () => ({ matches_this_week: opts.matchesThisWeek ?? null }),
    feedbackReadDeadlineMs: opts.feedbackReadDeadlineMs ?? FEEDBACK_READ_DEADLINE_MS,
  };
  const assetsFetcher = async (req: Request): Promise<Response> => {
    const pathname = new URL(req.url).pathname;
    assetRequests.push(pathname);
    if (pathname === '/static/version.json') return Response.json({ version: '9.9.9', commit: 'abc12345' });
    return new Response(`asset:${pathname}`, { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const withVersion = opts.versionInfo ? { ...base, versionInfo: opts.versionInfo } : base;
  const app = createWorkerApp(opts.withAssets === false ? withVersion : { ...withVersion, assetsFetcher });
  return { app, harness, clock, assetRequests, feedback };
}

type Env = ReturnType<typeof makeEnv>;

async function joinRoom(env: Env, roomId: string, roomName: string, pid: string, connId: string): Promise<void> {
  if (!env.harness.rooms.has(roomId)) {
    const res = await env.app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId, roomName, mode: 'streaming', captureAllowed: false }),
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
}

async function startMatch(env: Env, roomId: string, hostConnId: string): Promise<void> {
  const ctrl = env.harness.rooms.get(roomId);
  assert.ok(ctrl);
  assert.equal(
    (await ctrl.handleWsMessage(hostConnId, { type: 'rom-ready', ready: true, sha256: TEST_SHA }, env.clock.ms)).ok,
    true,
  );
  const out = await ctrl.handleWsMessage(
    hostConnId,
    { type: 'start-attempt', mode: 'streaming', delay: 2, romSha256: TEST_SHA, sessionSaveHash: null },
    env.clock.ms,
  );
  assert.equal(out.ok, true);
}

const postFeedback = (env: Env, body: string, ip = '10.0.0.1', extra: Record<string, string> = {}) =>
  env.app.request('https://worker.test/api/feedback', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...extra },
    body,
  });

const validFeedback = (message = 'Great game') =>
  JSON.stringify({
    category: 'general',
    message,
    email: null,
    company_fax: '',
    page: 'home',
    context: { page: 'home' },
  });

interface Nested {
  readonly n: Nested | null;
}
const nest = (levels: number): Nested => ({ n: levels <= 1 ? null : nest(levels - 1) });

describe('Worker public site endpoints', () => {
  it('GET /health satisfies isHealthAnswer', async () => {
    const env = makeEnv();
    const res = await env.app.request('https://worker.test/health');
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assert.equal(isHealthAnswer(body), true);
    assert.deepEqual(body, { ok: true, engine: 'v2', status: 'ok' });
  });

  it('GET /api/version serves injected info, bundled assets version.json, and a safe fallback', async () => {
    const injected = makeEnv({ versionInfo: { version: '1.2.3', commit: 'deadbeef' } });
    const a = await injected.app.request('https://worker.test/api/version');
    assert.equal(a.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await a.json(), { version: '1.2.3', commit: 'deadbeef', engine: 'v2' });

    const fromAssets = makeEnv();
    const b = await fromAssets.app.request('https://worker.test/api/version');
    assert.deepEqual(await b.json(), { version: '9.9.9', commit: 'abc12345', engine: 'v2' });
    await fromAssets.app.request('https://worker.test/api/version');
    assert.equal(fromAssets.assetRequests.filter((p) => p === '/static/version.json').length, 1);

    const bare = makeEnv({ withAssets: false });
    const c = await bare.app.request('https://worker.test/api/version');
    assert.deepEqual(await c.json(), { version: '0.0.0', engine: 'v2' });
  });

  it('GET /api/rom-hashes serves the verified catalog in the prod hash-keyed shape', async () => {
    const env = makeEnv();
    const res = await env.app.request('https://worker.test/api/rom-hashes');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
    const RomMapSchema = z.record(
      z.string(),
      z.object({ game: z.string(), game_id: z.string(), region: z.string(), format: z.string() }),
    );
    const map = RomMapSchema.parse(await res.json());
    assert.equal(Object.keys(map).length, 3);
    assert.deepEqual(map[TEST_SHA], { game: 'Smash Remix 2.0.0', game_id: 'smash-remix', region: 'US', format: 'z64' });
  });

  it('GET /api/stats and /api/stats/public count lobby rooms and satisfy isPublicStats', async () => {
    const env = makeEnv({ matchesThisWeek: 7 });
    await joinRoom(env, 'RMSTAT1', 'Stats One', 'pa', 'ca');
    await joinRoom(env, 'RMSTAT1', 'Stats One', 'pb', 'cb');
    await startMatch(env, 'RMSTAT1', 'ca');
    await joinRoom(env, 'RMSTAT2', 'Stats Two', 'pc', 'cc');

    for (const path of ['/api/stats', '/api/stats/public']) {
      const res = await env.app.request(`https://worker.test${path}`);
      assert.equal(res.status, 200);
      const body: unknown = await res.json();
      assert.equal(isPublicStats(body), true);
      assert.deepEqual(body, {
        rooms_active: 2,
        players_online: 3,
        spectators_online: 0,
        matches_this_week: 7,
        people_playing_now: 2,
        engine: 'v2',
      });
    }
    const unknownWeek = makeEnv();
    const empty: unknown = await (await unknownWeek.app.request('https://worker.test/api/stats/public')).json();
    assert.equal(isPublicStats(empty), true);
    assert.deepEqual(empty, {
      rooms_active: 0,
      players_online: 0,
      spectators_online: 0,
      matches_this_week: null,
      people_playing_now: 0,
      engine: 'v2',
    });
  });

  it('GET /room/:roomId projects RoomView to RoomAnswer for lobby, playing, and closed rooms', async () => {
    const env = makeEnv();
    await joinRoom(env, 'RMROOM1', 'Lobby Room', 'host1', 'c1');
    const lobby: unknown = await (await env.app.request('https://worker.test/room/RMROOM1')).json();
    assert.equal(isRoomAnswer(lobby), true);
    assert.deepEqual(lobby, {
      room_name: 'Lobby Room',
      status: 'lobby',
      player_count: 1,
      max_players: 4,
      host_name: 'host1',
      game_id: null,
      romName: null,
      hasPassword: false,
      closed: false,
      hostReturnDeadline: null,
      serverTime: env.clock.ms,
    });

    await joinRoom(env, 'RMROOM1', 'Lobby Room', 'guest1', 'c2');
    await startMatch(env, 'RMROOM1', 'c1');
    const playing: unknown = await (await env.app.request('https://worker.test/room/RMROOM1')).json();
    assert.equal(isRoomAnswer(playing), true);
    const playingFields = z
      .object({ status: z.string(), player_count: z.number(), romName: z.string().nullable() })
      .parse(playing);
    assert.deepEqual(playingFields, { status: 'playing', player_count: 2, romName: 'Smash Remix 2.0.0' });

    const view = await env.harness.roomAdapter.getRoomView('RMROOM1');
    assert.ok(view);
    const closedAnswer = projectRoomAnswer({ ...view, state: 'closed' }, null, null, env.clock.ms);
    assert.equal(closedAnswer.status, 'closed');
    assert.equal(closedAnswer.closed, true);
    assert.equal(isRoomAnswer(closedAnswer), true);
    const abandoned = projectRoomAnswer(
      { ...view, seats: view.seats.map((s) => ({ ...s, connected: false })) },
      null,
      null,
      env.clock.ms,
    );
    assert.equal(abandoned.closed, true);

    assert.equal((await env.app.request('https://worker.test/room/NOPE123')).status, 404);
    assert.equal((await env.app.request('https://worker.test/room/!!')).status, 400);
  });

  it('GET /room/:roomId verifies Bearer reconnectToken to return authenticated seat-return deadlines (#628)', async () => {
    const env = makeEnv();
    await joinRoom(env, 'RMSEAT1', 'Return Room', 'host1', 'c1');
    await joinRoom(env, 'RMSEAT1', 'Return Room', 'guest1', 'c2');
    const exp = Math.floor(env.clock.ms / 1000) + 300;
    const hostTok = await issueReconnectToken(
      { kind: 'reconnect', roomId: 'RMSEAT1', pid: 'host1', seatGeneration: 1, attemptId: 0, exp },
      SIGN_SECRET,
    );
    const guestTok = await issueReconnectToken(
      { kind: 'reconnect', roomId: 'RMSEAT1', pid: 'guest1', seatGeneration: 1, attemptId: 0, exp },
      SIGN_SECRET,
    );

    const publicRes = await env.app.request('https://worker.test/room/RMSEAT1');
    const publicJson: unknown = await publicRes.json();
    assert.equal(publicRes.headers.get('cache-control'), 'no-store');
    assert.equal(isRoomAnswer(publicJson), true);
    assert.equal(
      typeof publicJson === 'object' &&
        publicJson !== null &&
        !('role' in publicJson) &&
        !('returnDeadline' in publicJson),
      true,
    );

    const activeGuestRes = await env.app.request('https://worker.test/room/RMSEAT1', {
      headers: { Authorization: `Bearer ${guestTok}` },
    });
    const activeGuest: unknown = await activeGuestRes.json();
    assert.equal(isSeatAnswer(activeGuest), true);
    if (!isSeatAnswer(activeGuest)) throw new Error('expected SeatAnswer');
    const parsedActive = parseSeatLookup({
      role: activeGuest.role,
      room_name: activeGuest.room_name ?? null,
      returnDeadline: activeGuest.returnDeadline,
      serverTime: activeGuest.serverTime,
      player_name: activeGuest.player_name,
      slot: activeGuest.slot,
    });
    assert.deepEqual(parsedActive, {
      role: 'player',
      room_name: 'Return Room',
      returnDeadline: null,
      serverTime: env.clock.ms,
      player_name: 'guest1',
      slot: 1,
    });

    const ctrl = env.harness.rooms.get('RMSEAT1')!;
    await ctrl.handleSocketClose('c1', env.clock.ms);
    const hostAwayRes = await env.app.request('https://worker.test/room/RMSEAT1', {
      headers: { Authorization: `Bearer ${hostTok}` },
    });
    const hostAwayBody: unknown = await hostAwayRes.json();
    assert.equal(isSeatAnswer(hostAwayBody), true);
    if (!isSeatAnswer(hostAwayBody)) throw new Error('expected SeatAnswer');
    const hostAway = parseSeatLookup({
      role: hostAwayBody.role,
      room_name: hostAwayBody.room_name ?? null,
      returnDeadline: hostAwayBody.returnDeadline,
      serverTime: hostAwayBody.serverTime,
      player_name: hostAwayBody.player_name,
      slot: hostAwayBody.slot,
    });
    assert.ok(hostAway);
    assert.equal(hostAway.role, 'host');
    assert.equal(hostAway.slot, 0);
    assert.equal(hostAwayBody.hostReturnDeadline, env.clock.ms + 5_000);
    assert.equal(hostAway.returnDeadline, env.clock.ms + 30_000);

    await ctrl.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'host1',
        name: 'host1',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        reconnectToken: hostTok,
      },
      env.clock.ms,
    );
    await startMatch(env, 'RMSEAT1', 'c1');
    await ctrl.handleSocketClose('c2', env.clock.ms);
    const guestAwayRes = await env.app.request('https://worker.test/room/RMSEAT1', {
      headers: { Authorization: `Bearer ${guestTok}` },
    });
    const guestAwayBody: unknown = await guestAwayRes.json();
    assert.equal(isSeatAnswer(guestAwayBody), true);
    if (!isSeatAnswer(guestAwayBody)) throw new Error('expected SeatAnswer');
    const guestAway = parseSeatLookup({
      role: guestAwayBody.role,
      room_name: guestAwayBody.room_name ?? null,
      returnDeadline: guestAwayBody.returnDeadline,
      serverTime: guestAwayBody.serverTime,
      player_name: guestAwayBody.player_name,
      slot: guestAwayBody.slot,
    });
    assert.ok(guestAway);
    assert.equal(guestAway.returnDeadline, env.clock.ms + 30_000);

    const wrongRoomTok = await issueReconnectToken(
      { kind: 'reconnect', roomId: 'OTHER1', pid: 'guest1', seatGeneration: 1, attemptId: 0, exp },
      SIGN_SECRET,
    );
    const wrongRoomJson: unknown = await (
      await env.app.request('https://worker.test/room/RMSEAT1', {
        headers: { Authorization: `Bearer ${wrongRoomTok}` },
      })
    ).json();
    assert.equal(isRoomAnswer(wrongRoomJson), true);
    assert.equal(
      typeof wrongRoomJson === 'object' &&
        wrongRoomJson !== null &&
        !('role' in wrongRoomJson) &&
        !('returnDeadline' in wrongRoomJson),
      true,
    );

    const staleAttemptTok = await issueReconnectToken(
      { kind: 'reconnect', roomId: 'RMSEAT1', pid: 'guest1', seatGeneration: 1, attemptId: 99, exp },
      SIGN_SECRET,
    );
    const staleAttemptJson: unknown = await (
      await env.app.request('https://worker.test/room/RMSEAT1', {
        headers: { Authorization: `Bearer ${staleAttemptTok}` },
      })
    ).json();
    assert.equal(
      typeof staleAttemptJson === 'object' &&
        staleAttemptJson !== null &&
        !('role' in staleAttemptJson) &&
        !('returnDeadline' in staleAttemptJson),
      true,
    );
    const exactAttemptTok = await issueReconnectToken(
      { kind: 'reconnect', roomId: 'RMSEAT1', pid: 'guest1', seatGeneration: 1, attemptId: 1, exp },
      SIGN_SECRET,
    );
    const exactAttemptBody: unknown = await (
      await env.app.request('https://worker.test/room/RMSEAT1', {
        headers: { Authorization: `Bearer ${exactAttemptTok}` },
      })
    ).json();
    assert.equal(isSeatAnswer(exactAttemptBody), true);
  });

  it('POST /api/feedback accepts, sanitizes, honeypots, validates, size-limits, and rate-limits (5/hr/IP)', async () => {
    const env = makeEnv();
    const ok = await postFeedback(env, validFeedback('  \u202Egood\u0007 game  '));
    assert.equal(ok.status, 201);
    const okBody = z.object({ ok: z.literal(true), id: z.string().min(1) }).parse(await ok.json());
    assert.equal(env.feedback.length, 1);
    assert.equal(env.feedback[0]?.id, okBody.id);
    assert.equal(env.feedback[0]?.message, 'good game');
    assert.equal(env.feedback[0]?.ipHash.length, 32);
    assert.deepEqual(env.feedback[0]?.context, { page: 'home' });

    const trap = await postFeedback(
      env,
      JSON.stringify({ category: 'bug', message: 'spam', company_fax: 'bot' }),
      '10.0.0.2',
    );
    assert.equal(trap.status, 201);
    assert.equal(env.feedback.length, 1);

    assert.equal((await postFeedback(env, '{not json', '10.0.0.3')).status, 400);
    assert.equal((await postFeedback(env, JSON.stringify({ category: 'nope', message: 'x' }), '10.0.0.3')).status, 400);
    assert.equal((await postFeedback(env, JSON.stringify({ category: 'bug', message: '' }), '10.0.0.3')).status, 400);
    assert.equal(
      (await postFeedback(env, JSON.stringify({ category: 'bug', message: 'x'.repeat(2001) }), '10.0.0.3')).status,
      400,
    );

    const huge = JSON.stringify({
      category: 'bug',
      message: 'x',
      context: { blob: 'y'.repeat(FEEDBACK_MAX_BODY_BYTES) },
    });
    assert.equal((await postFeedback(env, huge, '10.0.0.4')).status, 400);
    const oversizedDeclared = await postFeedback(env, validFeedback(), '10.0.0.4', {
      'content-length': String(FEEDBACK_MAX_BODY_BYTES + 1),
    });
    assert.equal(oversizedDeclared.status, 400);

    const bigContext = JSON.stringify({ category: 'bug', message: 'ctx', context: { blob: 'z'.repeat(5000) } });
    assert.equal((await postFeedback(env, bigContext, '10.0.0.5')).status, 201);
    assert.equal(env.feedback.at(-1)?.context, null);

    // Real client payload shape (web/src/site/feedback.ts) with nested context is accepted.
    const clientPayload = JSON.stringify({
      category: 'bug',
      message: 'desync at frame 120',
      email: 'a@b.test',
      company_fax: '',
      page: 'game',
      context: {
        page: 'game',
        roomCode: 'ABC123',
        peerStates: { p1: 'connected' },
        sessionStats: { rtt: { p50: 12 } },
      },
    });
    assert.equal((await postFeedback(env, clientPayload, '10.0.0.6')).status, 201);

    // Unknown keys and hostile nesting are 400, never 500.
    const acceptedBefore = env.feedback.length;
    assert.equal(
      (await postFeedback(env, JSON.stringify({ category: 'bug', message: 'x', extra: 1 }), '10.0.0.7')).status,
      400,
    );
    const deepContext = JSON.stringify({
      category: 'bug',
      message: 'x',
      context: { a: nest(FEEDBACK_MAX_JSON_DEPTH + 2) },
    });
    assert.equal((await postFeedback(env, deepContext, '10.0.0.7')).status, 400);
    const hostile = `{"category":"bug","message":"x","context":{"a":${'['.repeat(7000)}${']'.repeat(7000)}}}`;
    assert.ok(hostile.length < FEEDBACK_MAX_BODY_BYTES);
    assert.equal((await postFeedback(env, hostile, '10.0.0.7')).status, 400);
    assert.equal(env.feedback.length, acceptedBefore);

    // Rate limit: FEEDBACK_MAX_PER_HOUR per IP, 429 afterwards with no sink call, recovers after the window.
    const limited = makeEnv();
    for (let i = 0; i < FEEDBACK_MAX_PER_HOUR; i += 1) {
      assert.equal((await postFeedback(limited, validFeedback(`m${i}`), '10.9.9.9')).status, 201);
    }
    const before = limited.feedback.length;
    assert.equal((await postFeedback(limited, validFeedback('over'), '10.9.9.9')).status, 429);
    assert.equal(limited.feedback.length, before);
    assert.equal((await postFeedback(limited, validFeedback('other ip'), '10.9.9.10')).status, 201);
    limited.clock.ms += 3_600_001;
    assert.equal((await postFeedback(limited, validFeedback('after window'), '10.9.9.9')).status, 201);
  });

  it('POST /api/feedback answers 408 and cancels the reader when the body stalls past the read deadline', async () => {
    const env = makeEnv({ feedbackReadDeadlineMs: 40 });
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"category":"bug",'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.7.7.7' },
      body: stalled,
      duplex: 'half',
    };
    const started = Date.now();
    const res = await env.app.request(new Request('https://worker.test/api/feedback', init));
    assert.equal(res.status, 408);
    assert.ok(Date.now() - started < 2_000, 'must answer promptly, not wait on the stalled body');
    await new Promise<void>((r) => globalThis.setTimeout(r, 10));
    assert.equal(cancelled, true);
    assert.equal(env.feedback.length, 0);
  });

  it('enforces feedback and room-lookup limits across separate workerEntry.fetch calls (isolate-scoped limiters)', async () => {
    resetIsolateCachesForTest();
    try {
      const wenv: CloudflareWorkerEnv = {
        TOKEN_SIGNING_SECRET: SIGN_SECRET,
        IP_HASH_SALT: IP_SALT,
        ADMIN_KEY: 'site-routes-admin-key-2026',
        ENVIRONMENT: 'test',
      };
      const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '10.8.8.8' };
      const feedbackStatuses: number[] = [];
      for (let i = 0; i <= FEEDBACK_MAX_PER_HOUR; i += 1) {
        const req = new Request('https://worker.test/api/feedback', {
          method: 'POST',
          headers,
          body: validFeedback(`m${i}`),
        });
        feedbackStatuses.push((await workerEntry.fetch(req, wenv)).status);
      }
      assert.deepEqual(feedbackStatuses, [...Array(FEEDBACK_MAX_PER_HOUR).fill(201), 429]);

      const existingRoom = new RoomDOController({ tokenSigningSecret: SIGN_SECRET });
      await existingRoom.allocateRoom({
        roomId: 'EXISTR',
        roomName: 'Existing',
        mode: 'streaming',
        listed: true,
        hasPassword: false,
        captureAllowed: false,
        nowMs: Date.now(),
      });
      await existingRoom.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Host',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      });
      const roomDoStub: DurableObjectNamespaceLike = {
        idFromName: (name: string) => name,
        get: (id: DurableObjectIdLike) => ({
          fetch: (req: Request) =>
            String(id) === 'EXISTR'
              ? existingRoom.handleFetch(req)
              : Promise.resolve(new Response('Not found', { status: 404 })),
        }),
      };
      const wenvWithRoom: CloudflareWorkerEnv = { ...wenv, ROOM_DO: roomDoStub };

      const missStatuses: number[] = [];
      for (let i = 0; i < ROOM_LOOKUP_MISS_MAX_PER_MINUTE; i += 1) {
        const req = new Request('https://worker.test/room/NOROOM1', { headers });
        missStatuses.push((await workerEntry.fetch(req, wenvWithRoom)).status);
      }
      assert.deepEqual(missStatuses, Array(ROOM_LOOKUP_MISS_MAX_PER_MINUTE).fill(404));
      const missOver = await workerEntry.fetch(
        new Request('https://worker.test/room/NOROOM1', { headers }),
        wenvWithRoom,
      );
      assert.equal(missOver.status, 429);
      assert.ok(Number(missOver.headers.get('retry-after')) >= 1);

      const hitHeaders = { ...headers, 'cf-connecting-ip': '10.9.9.9' };
      const hitStatuses = new Set<number>();
      for (let i = 0; i < ROOM_LOOKUP_MAX_PER_MINUTE; i += 1) {
        const req = new Request('https://worker.test/room/EXISTR', { headers: hitHeaders });
        hitStatuses.add((await workerEntry.fetch(req, wenvWithRoom)).status);
      }
      assert.deepEqual([...hitStatuses], [200]);
      const hitOver = await workerEntry.fetch(
        new Request('https://worker.test/room/EXISTR', { headers: hitHeaders }),
        wenvWithRoom,
      );
      assert.equal(hitOver.status, 429);
    } finally {
      resetIsolateCachesForTest();
    }
  });

  it('FeedbackRateLimiter bounds tracked keys', () => {
    const limiter = new FeedbackRateLimiter(1, 1_000, 4);
    for (let i = 0; i < 20; i += 1) limiter.allow(`ip-${i}`, 1_000 + i);
    assert.ok(limiter.size() <= 4);
    assert.equal(limiter.allow('ip-19', 1_100), false);
  });

  it('/privacy and /privacy/ serve privacy.html without COEP', async () => {
    const env = makeEnv();
    for (const path of ['/privacy', '/privacy/']) {
      const res = await env.app.request(`https://worker.test${path}`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'asset:/privacy.html');
      assert.equal(res.headers.get('cross-origin-embedder-policy'), null);
    }
    for (const path of ['/', '/index.html']) {
      const root = await env.app.request(`https://worker.test${path}`);
      assert.equal(root.status, 200, path);
      assert.equal(await root.text(), 'asset:/landing/landing-v2.html', path);
      assert.equal(root.headers.get('cross-origin-embedder-policy'), null, path);
      const csp = root.headers.get('content-security-policy') ?? '';
      assert.doesNotMatch(csp, /'unsafe-inline'|'unsafe-eval'/, path);
    }
  });

  it('/join and /join/ serve join.html without COEP and keep the landing CSP script-src strict', async () => {
    const env = makeEnv();
    for (const path of ['/join', '/join/', '/join?room=ABC123&sfu=livekit']) {
      const res = await env.app.request(`https://worker.test${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(await res.text(), 'asset:/join.html', path);
      assert.equal(res.headers.get('cross-origin-embedder-policy'), null, path);
      const csp = res.headers.get('content-security-policy') ?? '';
      const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src')) ?? '';
      assert.match(scriptSrc, /'self'/, path);
      assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval/, path);
    }
  });

  it('build-web.mjs stages version.json, changelog.json, og/, privacy.html, join.html and gates core only when KN_REQUIRE_CORE=1', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'kn-dist-'));
    const emptyCore = mkdtempSync(join(tmpdir(), 'kn-core-'));
    try {
      const { KN_REQUIRE_CORE: _ignored, ...inherited } = process.env;
      const baseEnv = { ...inherited, KN_WORKER_ASSETS_DIR: outDir, KN_CORE_DIST: emptyCore };
      execFileSync(process.execPath, ['scripts/build-web.mjs'], { cwd: REPO_ROOT, env: baseEnv, stdio: 'pipe' });
      for (const rel of [
        'static/version.json',
        'static/changelog.json',
        'static/og/home.png',
        'privacy.html',
        'join.html',
        'static/dist/v2-join.js',
        'landing/landing-v2.html',
        'landing/landing-v2.css',
        'static/dist/v2-landing.js',
        'static/shots/s1-room.webp',
      ]) {
        assert.equal(existsSync(join(outDir, rel)), true, `${rel} must be staged`);
      }
      assert.match(readFileSync(join(outDir, 'static/version.json'), 'utf8'), /"version"/);
      const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
      assert.match(dockerfile, /^COPY web\/join web\/join$/m);
      assert.match(dockerfile, /^COPY web\/landing web\/landing$/m);

      assert.throws(
        () =>
          execFileSync(process.execPath, ['scripts/build-web.mjs'], {
            cwd: REPO_ROOT,
            env: { ...baseEnv, KN_REQUIRE_CORE: '1' },
            stdio: 'pipe',
          }),
        /KN_REQUIRE_CORE=1|Command failed/,
      );
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(emptyCore, { recursive: true, force: true });
    }
  });

  it('POST /api/feedback extracts nested context >4096 chars and flags krec_artifacts + match_retention', async () => {
    const row = (r: Record<string, SQLOutputValue>): SqlRow => {
      const o: SqlRow = {};
      for (const [k, v] of Object.entries(r))
        if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) o[k] = v;
      return o;
    };
    const wrap = (d: DatabaseSync): D1DatabaseLike => ({
      prepare: (q) => {
        let b: readonly SqlValue[] = [];
        const run = async () => (d.prepare(q).run(...b), { success: true });
        const all = async () => ({
          results: d
            .prepare(q)
            .all(...b)
            .map((r) => row(r)),
        });
        const s: D1PreparedStatementLike = { bind: (...v) => ((b = v), s), all, run };
        return s;
      },
    });
    const sql = (p: string) => readFileSync(join(REPO_ROOT, p), 'utf8');
    const [db, isoDb] = [new DatabaseSync(':memory:'), new DatabaseSync(':memory:')];
    db.exec(sql('worker/migrations/0001_v2_expand.sql') + sql('worker/migrations/0002_v2_feedback.sql'));
    db.exec(sql('server/migrations/0004_match_retention.sql'));
    isoDb.exec(sql('worker/migrations/0002_v2_feedback.sql'));
    const cols =
      'artifact_id,match_id,attempt_id,lifecycle,object_key,core_build_id,rom_sha256,size_bytes,cold_boot,all_players_consented,expires_at';
    db.exec(`INSERT INTO krec_artifacts (${cols}) VALUES ('a1','M-FB-1',1,'diagnostics','k1','c1','s1',10,1,0,'2026-01-01T00:00:00.000Z');
      INSERT INTO match_retention (match_id,room,tier,flag_reasons) VALUES ('M-FB-1','RMFB1','normal','[{"signal":"desync","count":1}]')`);
    const env = makeEnv({ feedbackSink: createD1FeedbackSink(wrap(db)) });
    const ctx = { roomCode: ' RMFB1\u0007 ', matchId: 'M-FB-1', userAgent: 'UA\u202E/1', blob: 'z'.repeat(5000) };
    const b1 = JSON.stringify({ category: 'bug', message: 'ctx', context: ctx });
    assert.equal((await postFeedback(env, b1, '10.1.1.1')).status, 201);
    const R = z.record(z.string(), z.string().nullable());
    const fb = R.parse(db.prepare('SELECT id, context_json, room_code, match_id, user_agent FROM v2_feedback').get());
    const art = R.parse(db.prepare('SELECT expires_at FROM krec_artifacts WHERE artifact_id = ?').get('a1'));
    const ret = R.parse(
      db.prepare('SELECT tier, flag_reasons, last_touched_at FROM match_retention WHERE match_id = ?').get('M-FB-1'),
    );
    assert.deepEqual(
      [fb.context_json, fb.room_code, fb.match_id, fb.user_agent, ret.tier],
      [null, 'RMFB1', 'M-FB-1', 'UA/1', 'flagged'],
    );
    assert.ok((art.expires_at ?? '') >= new Date(env.clock.ms + 180 * 86_400_000).toISOString());
    assert.match(ret.last_touched_at ?? '', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const rs = z
      .array(z.object({ signal: z.string(), feedback_id: z.string().optional() }))
      .parse(JSON.parse(ret.flag_reasons ?? '[]'));
    assert.ok(
      rs.some((r) => r.signal === 'desync') && rs.some((r) => r.signal === 'feedback' && r.feedback_id === fb.id),
    );
    const b2 = JSON.stringify({ category: 'bug', message: 'iso', roomCode: 'RMFB2', matchId: 'M-FB-2' });
    assert.equal(
      (await postFeedback(makeEnv({ feedbackSink: createD1FeedbackSink(wrap(isoDb)) }), b2, '10.1.1.2')).status,
      201,
    );
  });
});
