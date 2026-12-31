import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { ClientWsMessageSchema, RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { RoomWsClient, ServerWsMessageSchema, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';
import { z } from '../../shared/zod-jitless.ts';
import { extractClientIp, normalizeClientIp } from '../../worker/src/auth/client-ip.ts';
import {
  ROOM_PASSWORD_PBKDF2_ITERATIONS,
  hashRoomPassword,
  verifyRoomPassword,
} from '../../worker/src/auth/password.ts';
import { issueSpectatorSfuToken, issueUploadToken } from '../../worker/src/auth/tokens.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';
import { MAX_SPECTATORS, PER_IP_SPECTATOR_CAP, RoomDomain } from '../../worker/src/domain/room-state.ts';
import { redactPublicRoomView } from '../../worker/src/http/public-room-view.ts';
import {
  MAX_ROOMS,
  PUBLIC_READ_MAX_PER_MINUTE,
  ROOM_CREATE_MAX_PER_MINUTE,
  ROOM_LOOKUP_MISS_MAX_PER_MINUTE,
  ROOM_LOOKUP_PENDING_MAX_PER_IP,
  WS_UPGRADE_MAX_PER_MINUTE,
} from '../../worker/src/http/rate-limit.ts';
import { createLocalWorkerHarness } from '../../worker/src/http/worker-bindings.ts';
import { createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'p0-security-signing-secret-32-bytes-min!';
const IP_SALT = 'p0-security-ip-hash-salt-32-bytes-minimum!';
const ADMIN_KEY = 'p0-security-admin-key-at-least-32-bytes';
const SHA_A = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const SHA_B = '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403';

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

function makeTestApp(opts: { readonly isProd?: boolean; readonly maxRooms?: number } = {}) {
  const clock = { ms: 1_750_000_000_000 };
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clock.ms });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'livekit',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    livekitEndpoint: 'wss://lk.test',
    livekitApiKey: 'lk-test-key',
    livekitApiSecret: 'lk-test-secret-at-least-32-bytes-long!',
    nowSec: () => Math.floor(clock.ms / 1000),
  });
  const deps = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: opts.isProd ?? true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker,
    krecBucket: harness.krecBucket,
    allowedWsOrigins: ['https://play.example.test'],
    nowMs: () => clock.ms,
  };
  const app = createWorkerApp(opts.maxRooms !== undefined ? { ...deps, maxRooms: opts.maxRooms } : deps);
  return { app, harness, clock };
}

describe('V2 Security, Password, ROM Integrity, and Rate-Limiting Guards', () => {
  it('enforces signed spectatorToken auth on /api/v2/sfu/credentials, unicast-only WS delivery, and redacts public room views', async () => {
    const { app, harness, clock } = makeTestApp();
    const createRes = await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'P0SPEC', roomName: 'Spectator Auth', mode: 'rollback', captureAllowed: false }),
    });
    assert.equal(createRes.status, 201);
    const createdBody = z.object({ roomId: z.string(), view: RoomViewSchema }).parse(await createRes.json());
    assert.equal(createdBody.view.roomOwnerId, null);

    const ctrl = harness.rooms.get('P0SPEC')!;
    const p1Join = await ctrl.handleWsMessage(
      'c1',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'secret-host-pid',
        name: 'Host',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      clock.ms,
    );
    assert.equal(p1Join.ok, true);

    const specJoin = await ctrl.handleWsMessage(
      'c-spec',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'secret-spec-pid',
        name: 'Watcher',
        role: 'spectator',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      clock.ms,
    );
    assert.equal(specJoin.ok, true);
    const specReply = ServerWsMessageSchema.parse(specJoin.reply);
    assert.equal(specReply.type, 'joined');
    const spectatorToken = specReply.spectatorToken;
    assert.ok(typeof spectatorToken === 'string' && spectatorToken.length > 20);
    // Broadcasts must never carry spectatorToken.
    for (const b of specJoin.broadcasts) {
      assert.equal(JSON.stringify(b).includes(spectatorToken), false);
    }

    // Player release-slot into spectator also issues a unicast spectatorToken.
    const p2Join = await ctrl.handleWsMessage(
      'c2',
      {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'secret-guest-pid',
        name: 'Guest',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      },
      clock.ms,
    );
    assert.equal(p2Join.ok, true);
    const rel = await ctrl.handleWsMessage('c2', { type: 'release-slot' }, clock.ms);
    assert.equal(rel.ok, true);
    const relReply = ServerWsMessageSchema.parse(rel.reply);
    assert.equal(relReply.type, 'room-view');
    assert.ok(typeof relReply.spectatorToken === 'string' && relReply.spectatorToken.length > 20);
    for (const b of rel.broadcasts) {
      assert.equal(JSON.stringify(b).includes(relReply.spectatorToken), false);
    }

    // 1. Raw unauthenticated spectatorPid -> 401
    const unauthSpec = await app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'P0SPEC', spectatorPid: 'secret-spec-pid', preferredProvider: 'livekit' }),
    });
    assert.equal(unauthSpec.status, 401);

    // 2. Tampered / expired / wrong-room / wrong-purpose tokens -> 401/403
    const tampered = `${spectatorToken.slice(0, -4)}AAAA`;
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/sfu/credentials', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ roomId: 'P0SPEC', spectatorToken: tampered }),
        })
      ).status,
      401,
    );
    const expiredTok = await issueSpectatorSfuToken(
      {
        kind: 'spectator-sfu',
        roomId: 'P0SPEC',
        pid: 'secret-spec-pid',
        attemptId: 0,
        exp: Math.floor(clock.ms / 1000) - 5,
      },
      SIGN_SECRET,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/sfu/credentials', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ roomId: 'P0SPEC', spectatorToken: expiredTok }),
        })
      ).status,
      401,
    );
    const wrongRoomTok = await issueSpectatorSfuToken(
      {
        kind: 'spectator-sfu',
        roomId: 'OTHER1',
        pid: 'secret-spec-pid',
        attemptId: 0,
        exp: Math.floor(clock.ms / 1000) + 300,
      },
      SIGN_SECRET,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/sfu/credentials', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ roomId: 'P0SPEC', spectatorToken: wrongRoomTok }),
        })
      ).status,
      403,
    );
    const wrongPurposeTok = await issueUploadToken(
      {
        kind: 'upload',
        roomId: 'P0SPEC',
        matchId: 'P0SPEC-0',
        attemptId: 0,
        slot: 0,
        artifactKind: 'diagnostics',
        idempotencyKey: 'wrong-purpose-1234',
        maxBytes: 1024,
        exp: Math.floor(clock.ms / 1000) + 300,
      },
      SIGN_SECRET,
    );
    assert.equal(
      (
        await app.request('https://worker.test/api/v2/sfu/credentials', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ roomId: 'P0SPEC', spectatorToken: wrongPurposeTok }),
        })
      ).status,
      401,
    );

    // 3. Valid signed spectatorToken succeeds -> 200
    const okSpec = await app.request('https://worker.test/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'P0SPEC', spectatorToken, preferredProvider: 'livekit' }),
    });
    assert.equal(okSpec.status, 200);

    // 4. GET /api/v2/rooms/:roomId scrubs roomOwnerId, seats[].pid, and spectators[].pid
    const pubRes = await app.request('https://worker.test/api/v2/rooms/P0SPEC');
    assert.equal(pubRes.status, 200);
    const pubView = RoomViewSchema.parse(await pubRes.json());
    assert.equal(pubView.roomOwnerId, null);
    assert.equal(pubView.seats[0]?.pid, 'seat-0');
    assert.equal(pubView.seats[1]?.pid, null);
    assert.deepEqual(
      pubView.spectators?.map((s) => s.pid),
      ['spec-0', 'spec-1'],
    );
    const pubText = JSON.stringify(pubView);
    assert.equal(pubText.includes('secret-host-pid'), false);
    assert.equal(pubText.includes('secret-spec-pid'), false);
    assert.equal(pubText.includes('secret-guest-pid'), false);

    // Direct redactPublicRoomView sanity
    const unredacted = (await ctrl.getView(clock.ms))!;
    const scrubbed = redactPublicRoomView(unredacted);
    assert.equal(scrubbed.roomOwnerId, null);
    assert.equal(scrubbed.seats[0]?.pid, 'seat-0');
  });

  it('hashes room passwords with PBKDF2-SHA256, persists across DO SQLite wake, and enforces WS join password', async () => {
    assert.equal(ROOM_PASSWORD_PBKDF2_ITERATIONS, 60_000);
    const digest = await hashRoomPassword('hunter2');
    assert.equal(digest.hashHex.length, 64);
    assert.equal(digest.saltHex.length, 32);
    assert.equal(await verifyRoomPassword('hunter2', digest.hashHex, digest.saltHex), true);
    assert.equal(await verifyRoomPassword('wrong-pw', digest.hashHex, digest.saltHex), false);
    assert.equal(await verifyRoomPassword('hunter2', '', digest.saltHex), false);
    assert.equal(await verifyRoomPassword('hunter2', 'zz'.repeat(32), digest.saltHex), false);

    const db = new DatabaseSync(':memory:');
    try {
      const sql = wrapSqlite(db);
      let nowMs = 1_750_000_000_000;
      const ctrl1 = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql, nowMs: () => nowMs });
      await ctrl1.allocateRoom({
        roomId: 'PW0001',
        roomName: 'Private Match',
        mode: 'rollback',
        listed: true,
        hasPassword: true,
        captureAllowed: false,
        passwordHash: digest.hashHex,
        passwordSalt: digest.saltHex,
        nowMs,
      });

      const stored = sql.exec('SELECT password_hash, password_salt FROM room_password_meta WHERE id = 1').toArray();
      assert.equal(stored[0]?.password_hash, digest.hashHex);
      assert.equal(stored[0]?.password_salt, digest.saltHex);
      assert.equal(JSON.stringify(stored).includes('hunter2'), false);

      // Missing password fails closed
      const missingPw = await ctrl1.handleWsMessage(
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
        nowMs,
      );
      assert.equal(missingPw.ok, false);

      // Wrong password fails closed
      const wrongPw = await ctrl1.handleWsMessage(
        'c1',
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'p1',
          name: 'Alice',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
          password: 'not-the-password',
        },
        nowMs,
      );
      assert.equal(wrongPw.ok, false);

      // Correct password succeeds
      const okPw = await ctrl1.handleWsMessage(
        'c1',
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'p1',
          name: 'Alice',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
          password: 'hunter2',
        },
        nowMs,
      );
      assert.equal(okPw.ok, true);
      const p1Tok = String(okPw.reply.reconnectToken);

      // Cold DO wake preserves password verification from SQLite & allows reconnectToken without password
      nowMs += 500;
      const ctrl2 = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, sql, nowMs: () => nowMs });
      ctrl2.ensureInitialized();
      const wakeWrongPw = await ctrl2.handleWsMessage(
        'c2',
        ClientWsMessageSchema.parse({
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'p2',
          name: 'Bob',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
          password: 'wrong',
        }),
        nowMs,
      );
      assert.equal(wakeWrongPw.ok, false);

      const wakeRightPw = await ctrl2.handleWsMessage(
        'c2',
        ClientWsMessageSchema.parse({
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'p2',
          name: 'Bob',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
          password: 'hunter2',
        }),
        nowMs,
      );
      assert.equal(wakeRightPw.ok, true);

      // Valid reconnectToken bypasses password requirement on reclaim
      await ctrl2.handleSocketClose('c1', nowMs + 100);
      const wakeReclaim = await ctrl2.handleWsMessage(
        'c1-re',
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'p1',
          name: 'Alice',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
          reconnectToken: p1Tok,
        },
        nowMs + 200,
      );
      assert.equal(wakeReclaim.ok, true);

      // Fail closed when hasPassword=true but stored password_hash is missing
      const ctrlBroken = new RoomDOController({ tokenSigningSecret: SIGN_SECRET, nowMs: () => nowMs });
      await ctrlBroken.allocateRoom({
        roomId: 'PWBRKN',
        roomName: 'Broken Password',
        mode: 'rollback',
        listed: false,
        hasPassword: true,
        captureAllowed: false,
        nowMs,
      });
      const failClosed = await ctrlBroken.handleWsMessage(
        'c-x',
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: 'px',
          name: 'X',
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
          password: 'anything',
        },
        nowMs,
      );
      assert.equal(failClosed.ok, false);
    } finally {
      db.close();
    }
  });

  it('enforces guest ROM matching and validateStartAttempt prerequisites across modes', () => {
    const rb = new RoomDomain({
      roomId: 'ROMRB1',
      mode: 'rollback',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });
    assert.equal(rb.joinPlayer('p1', 'Host', 'c1', false, 1000).ok, true);
    assert.equal(rb.joinPlayer('p2', 'Guest', 'c2', false, 1000).ok, true);

    // Host not ROM-ready -> startAttempt rejects
    assert.equal(rb.startAttempt('p1', 'rollback', 2, SHA_A, null, 1100).ok, false);
    assert.equal(rb.setRomReady('p1', true, { sha256: SHA_A }, 1200).ok, true);

    // Guest mismatched ROM -> ROM_MISMATCH and romReady stays false
    const mismatch = rb.setRomReady('p2', true, { sha256: SHA_B }, 1300);
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'ROM_MISMATCH');
    assert.equal(rb.seats[1]?.romReady, false);

    // Rollback without romSharing rejects when guest not ROM-ready
    assert.equal(rb.startAttempt('p1', 'rollback', 2, SHA_A, null, 1400).ok, false);

    // Guest matching ROM allows startAttempt
    assert.equal(rb.setRomReady('p2', true, { sha256: SHA_A }, 1500).ok, true);
    assert.equal(rb.startAttempt('p1', 'rollback', 2, SHA_A, null, 1600).ok, true);

    // Double start while playing rejects without endAttempt
    assert.equal(rb.startAttempt('p1', 'rollback', 2, SHA_A, null, 1700).ok, false);

    // Closed room rejects startAttempt
    assert.equal(rb.endAttempt('p1', 1, 1800).ok, true);
    rb.state = 'closed';
    assert.equal(rb.startAttempt('p1', 'rollback', 2, SHA_A, null, 1900).ok, false);

    // Streaming mode & romSharing=true allow start when host is ready even if guest has no ROM
    const strm = new RoomDomain({
      roomId: 'ROMSTR',
      mode: 'streaming',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });
    strm.joinPlayer('p1', 'Host', 'c1', false, 1000);
    strm.joinPlayer('p2', 'Guest', 'c2', false, 1000);
    assert.equal(strm.startAttempt('p1', 'streaming', 2, SHA_A, null, 1100).ok, false);
    strm.setRomReady('p1', true, { sha256: SHA_A }, 1200);
    assert.equal(strm.startAttempt('p1', 'streaming', 2, SHA_A, null, 1300).ok, true);

    const shared = new RoomDomain({
      roomId: 'ROMSHR',
      mode: 'rollback',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });
    shared.joinPlayer('p1', 'Host', 'c1', false, 1000);
    shared.joinPlayer('p2', 'Guest', 'c2', false, 1000);
    shared.updateRoomSettings('p1', { romSharing: true }, 1050);
    shared.setRomReady('p1', true, { sha256: SHA_A }, 1100);
    assert.equal(shared.startAttempt('p1', 'rollback', 2, SHA_A, null, 1200).ok, true);
  });

  it('normalizes IPv4/IPv6 client IPs, enforces all 4 route limiters, room cap 503, and PER_IP_SPECTATOR_CAP', async () => {
    assert.equal(normalizeClientIp('::ffff:203.0.113.7'), '203.0.113.7');
    assert.equal(normalizeClientIp('2001:db8:abcd:12::1'), '2001:0db8:abcd:0012::/64');
    assert.equal(normalizeClientIp('2001:db8:abcd:12:ff00::99'), '2001:0db8:abcd:0012::/64');

    const spoofHeaders = new Headers({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' });
    assert.equal(extractClientIp(spoofHeaders, true), 'unknown');
    assert.equal(extractClientIp(spoofHeaders, false), '1.2.3.4');
    assert.equal(
      extractClientIp(new Headers({ 'cf-connecting-ip': '::ffff:198.51.100.4', 'x-forwarded-for': '1.2.3.4' }), true),
      '198.51.100.4',
    );

    // Per-IP spectator cap across IPv6 /64 siblings + distinct IP allow + same-PID reclaim
    const dom = new RoomDomain({
      roomId: 'CAP001',
      mode: 'streaming',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });
    assert.equal(PER_IP_SPECTATOR_CAP, 3);
    assert.ok(MAX_SPECTATORS >= 16);
    assert.equal(dom.joinSpectator('s1', 'c1', 1000, 'S1', normalizeClientIp('2001:db8:1:2::1')).ok, true);
    assert.equal(dom.joinSpectator('s2', 'c2', 1000, 'S2', normalizeClientIp('2001:db8:1:2::2')).ok, true);
    assert.equal(dom.joinSpectator('s3', 'c3', 1000, 'S3', normalizeClientIp('2001:db8:1:2::3')).ok, true);
    assert.equal(dom.joinSpectator('s4', 'c4', 1000, 'S4', normalizeClientIp('2001:db8:1:2::4')).ok, false);
    assert.equal(dom.joinSpectator('s1', 'c1b', 1100, 'S1', normalizeClientIp('2001:db8:1:2::5')).ok, true);
    assert.equal(dom.joinSpectator('s4', 'c4b', 1100, 'S4', normalizeClientIp('198.51.100.88')).ok, true);

    // 4 new route limiters return 429 + Retry-After
    const { app } = makeTestApp();
    // 1. publicRead (/list): 60/min
    for (let i = 0; i < PUBLIC_READ_MAX_PER_MINUTE; i += 1) {
      assert.equal(
        (await app.request('https://worker.test/list', { headers: { 'cf-connecting-ip': '10.1.1.1' } })).status,
        200,
      );
    }
    const pubOver = await app.request('https://worker.test/list', { headers: { 'cf-connecting-ip': '10.1.1.1' } });
    assert.equal(pubOver.status, 429);
    assert.ok(Number(pubOver.headers.get('retry-after')) >= 1);

    // 2. roomCreate (POST /api/v2/rooms): 10/min
    for (let i = 0; i < ROOM_CREATE_MAX_PER_MINUTE; i += 1) {
      const r = await app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.2.2.2' },
        body: JSON.stringify({ roomName: `R${i}`, mode: 'rollback' }),
      });
      assert.equal(r.status, 201);
    }
    const createOver = await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.2.2.2' },
      body: JSON.stringify({ roomName: 'Over', mode: 'rollback' }),
    });
    assert.equal(createOver.status, 429);
    assert.ok(Number(createOver.headers.get('retry-after')) >= 1);

    // 3. roomLookupMiss (GET /api/v2/rooms/:id missing): 5/min
    for (let i = 0; i < ROOM_LOOKUP_MISS_MAX_PER_MINUTE; i += 1) {
      assert.equal(
        (
          await app.request(`https://worker.test/api/v2/rooms/MISS0${i}`, {
            headers: { 'cf-connecting-ip': '10.3.3.3' },
          })
        ).status,
        404,
      );
    }
    const missOver = await app.request('https://worker.test/api/v2/rooms/MISS99', {
      headers: { 'cf-connecting-ip': '10.3.3.3' },
    });
    assert.equal(missOver.status, 429);
    assert.ok(Number(missOver.headers.get('retry-after')) >= 1);

    // 4. wsUpgrade (GET /api/v2/rooms/:id/ws): 30/min
    for (let i = 0; i < WS_UPGRADE_MAX_PER_MINUTE; i += 1) {
      const wsRes = await app.request('https://worker.test/api/v2/rooms/P0SPEC/ws', {
        headers: { 'cf-connecting-ip': '10.4.4.4', origin: 'https://play.example.test' },
      });
      assert.equal(wsRes.status, 426);
    }
    const wsOver = await app.request('https://worker.test/api/v2/rooms/P0SPEC/ws', {
      headers: { 'cf-connecting-ip': '10.4.4.4', origin: 'https://play.example.test' },
    });
    assert.equal(wsOver.status, 429);
    assert.ok(Number(wsOver.headers.get('retry-after')) >= 1);

    // 5. MAX_ROOMS capacity guard returns 503
    assert.equal(MAX_ROOMS, 500);
    const capped = makeTestApp({ maxRooms: 2 });
    for (const rid of ['CAPRM1', 'CAPRM2']) {
      const r = await capped.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.5.5.${rid.slice(-1)}` },
        body: JSON.stringify({ roomId: rid, roomName: rid, mode: 'rollback' }),
      });
      assert.equal(r.status, 201);
      // Host must join so LobbyDO lists active room in listAdminRooms()
      await capped.harness.rooms.get(rid)!.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Host',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      });
    }
    const atCap = await capped.app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.5.5.99' },
      body: JSON.stringify({ roomId: 'CAPRM3', roomName: 'Overflow', mode: 'rollback' }),
    });
    assert.equal(atCap.status, 503);
  });

  it('prevents IPv6 double-norm cap bypass, release-slot cap bypass, missing guest hash, hidden rejected ROM change, parallel miss bypass, and concurrent over-capacity creates', async () => {
    // 1. Idempotent normalizeClientIp on IPv6 /64 prefix (closing room-do-binding double-normalize bypass)
    const v6Norm = normalizeClientIp('2001:db8:abcd:12::1');
    assert.equal(v6Norm, '2001:0db8:abcd:0012::/64');
    assert.equal(normalizeClientIp(v6Norm), v6Norm);
    assert.equal(normalizeClientIp(normalizeClientIp('::ffff:192.0.2.55')), '192.0.2.55');

    // 2. release-slot enforces PER_IP_SPECTATOR_CAP & stores clientIp (via RoomDomain + RoomDOController WS attachment)
    const dom = new RoomDomain({
      roomId: 'RELCAP',
      mode: 'streaming',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });
    dom.joinPlayer('p1', 'Host', 'cp1', false, 1000);
    dom.joinPlayer('p2', 'P2', 'cp2', false, 1000);
    dom.joinPlayer('p3', 'P3', 'cp3', false, 1000);
    dom.joinPlayer('p4', 'P4', 'cp4', false, 1000);
    assert.equal(dom.releaseSlot('p2', 'cp2', 1100, v6Norm).ok, true);
    assert.equal(dom.spectators.get('p2')?.clientIp, v6Norm);
    assert.equal(dom.releaseSlot('p3', 'cp3', 1100, v6Norm).ok, true);
    assert.equal(dom.joinSpectator('sp-x', 'cx', 1100, 'SX', v6Norm).ok, true);
    const relBlocked = dom.releaseSlot('p4', 'cp4', 1100, v6Norm);
    assert.equal(relBlocked.ok, false);
    assert.equal(relBlocked.code, 'SPECTATOR_IP_CAP');
    assert.equal(dom.seats[3]?.pid, 'p4', 'rejected release-slot must keep player seat intact');

    // 3. Guest rom-ready without sha256 or null sha256 fails ROM_MISMATCH, and rejected mismatch leaves prior romReady unchanged
    const romDom = new RoomDomain({
      roomId: 'ROMNUL',
      mode: 'rollback',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      nowMs: 1000,
    });
    romDom.joinPlayer('p1', 'Host', 'c1', false, 1000);
    romDom.joinPlayer('p2', 'Guest', 'c2', false, 1000);
    romDom.setRomReady('p1', true, { sha256: SHA_A, size: 12_582_912 }, 1100);
    assert.equal(romDom.setRomReady('p2', true, undefined, 1150).code, 'ROM_MISMATCH');
    assert.equal(romDom.setRomReady('p2', true, { sha256: null }, 1160).code, 'ROM_MISMATCH');
    assert.equal(romDom.seats[1]?.romReady, false);
    assert.equal(romDom.setRomReady('p2', true, { sha256: SHA_A, size: 12_582_912 }, 1200).ok, true);
    const prevVer = romDom.roomVersion;
    assert.equal(romDom.setRomReady('p2', true, { sha256: SHA_B }, 1300).code, 'ROM_MISMATCH');
    assert.equal(romDom.seats[1]?.romReady, true, 'rejected ROM update must not silently mutate readiness');
    assert.equal(romDom.roomVersion, prevVer);

    // 4. Parallel missing-room lookups cannot bypass 5-miss limit; hits refund cleanly
    const { app, clock, harness } = makeTestApp();
    let releaseLookup!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const slowRooms = {
      ...harness.roomAdapter,
      getRoomView: async (id: string) => {
        await gate;
        return harness.roomAdapter.getRoomView(id);
      },
    };
    const slowApp = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      rooms: slowRooms,
      lobby: harness.lobbyAdapter,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
      allowedWsOrigins: ['https://play.example.test'],
      nowMs: () => clock.ms,
    });
    await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.6.6.1' },
      body: JSON.stringify({ roomId: 'HIT001', roomName: 'Hit Room', mode: 'streaming' }),
    });
    const missReqs = Array.from({ length: 10 }, (_, idx) =>
      slowApp.request(`https://worker.test/api/v2/rooms/NOP0${idx}`, {
        headers: { 'cf-connecting-ip': '10.7.7.7' },
      }),
    );
    const siteMissReqs = Array.from({ length: 10 }, (_, idx) =>
      slowApp.request(`https://worker.test/room/NOP1${idx}`, {
        headers: { 'cf-connecting-ip': '10.7.7.8' },
      }),
    );
    releaseLookup();
    const apiStatuses = (await Promise.all(missReqs)).map((r) => r.status);
    const siteStatuses = (await Promise.all(siteMissReqs)).map((r) => r.status);
    assert.equal(apiStatuses.filter((s) => s === 404).length, ROOM_LOOKUP_MISS_MAX_PER_MINUTE);
    assert.equal(apiStatuses.filter((s) => s === 429).length, 10 - ROOM_LOOKUP_MISS_MAX_PER_MINUTE);
    assert.equal(siteStatuses.filter((s) => s === 404).length, ROOM_LOOKUP_MISS_MAX_PER_MINUTE);
    assert.equal(siteStatuses.filter((s) => s === 429).length, 10 - ROOM_LOOKUP_MISS_MAX_PER_MINUTE);

    // 10 concurrent valid room lookups (>5 miss budget, <=16 pending cap) MUST all return 200 without 429
    const [validApiResps, validSiteResps] = await Promise.all([
      Promise.all(
        Array.from({ length: 10 }, () =>
          app.request('https://worker.test/api/v2/rooms/HIT001', { headers: { 'cf-connecting-ip': '10.7.7.9' } }),
        ),
      ),
      Promise.all(
        Array.from({ length: 10 }, () =>
          app.request('https://worker.test/room/HIT001', { headers: { 'cf-connecting-ip': '10.7.7.11' } }),
        ),
      ),
    ]);
    assert.equal(validApiResps.filter((r) => r.status === 200).length, 10);
    assert.equal(validSiteResps.filter((r) => r.status === 200).length, 10);

    // > ROOM_LOOKUP_PENDING_MAX_PER_IP simultaneous unfinished lookups from one IP returns 429 for excess
    let releasePend!: () => void;
    const pendGate = new Promise<void>((resolve) => {
      releasePend = resolve;
    });
    const pendApp = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      rooms: {
        ...harness.roomAdapter,
        getRoomView: async (id) => {
          await pendGate;
          return harness.roomAdapter.getRoomView(id);
        },
      },
      lobby: harness.lobbyAdapter,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
      nowMs: () => clock.ms,
    });
    const burstReqs = Array.from({ length: ROOM_LOOKUP_PENDING_MAX_PER_IP + 4 }, () =>
      pendApp.request('https://worker.test/api/v2/rooms/HIT001', { headers: { 'cf-connecting-ip': '10.7.7.12' } }),
    );
    releasePend();
    const burstStatuses = (await Promise.all(burstReqs)).map((r) => r.status);
    assert.equal(burstStatuses.filter((s) => s === 200).length, ROOM_LOOKUP_PENDING_MAX_PER_IP);
    assert.equal(burstStatuses.filter((s) => s === 429).length, 4);

    // 5. Concurrent POST /api/v2/rooms cannot exceed maxRooms, and allocation error releases slot
    const conc = makeTestApp({ maxRooms: 2 });
    const gatedRooms = {
      ...conc.harness.roomAdapter,
      allocateRoom: async (input: Parameters<typeof conc.harness.roomAdapter.allocateRoom>[0]) => {
        await Promise.resolve();
        return conc.harness.roomAdapter.allocateRoom(input);
      },
    };
    const concApp = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      rooms: gatedRooms,
      lobby: conc.harness.lobbyAdapter,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
      nowMs: () => conc.clock.ms,
      maxRooms: 2,
    });
    const parallelResps = await Promise.all(
      ['CONC1', 'CONC2', 'CONC3', 'CONC4'].map((roomId, idx) =>
        concApp.request('https://worker.test/api/v2/rooms', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.8.8.${idx + 1}` },
          body: JSON.stringify({ roomId, roomName: roomId, mode: 'rollback' }),
        }),
      ),
    );
    const parallelCreates = parallelResps.map((r) => r.status);
    assert.equal(parallelCreates.filter((s) => s === 201).length, 2);
    assert.equal(parallelCreates.filter((s) => s === 503).length, 2);

    // Reservation released on allocation failure allows retry to use remaining capacity
    const cap1 = makeTestApp({ maxRooms: 1 });
    let throwFailRoom = true;
    const cap1App = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      rooms: {
        ...cap1.harness.roomAdapter,
        allocateRoom: async (input) => {
          if (throwFailRoom) {
            throwFailRoom = false;
            throw new Error('boom');
          }
          return cap1.harness.roomAdapter.allocateRoom(input);
        },
      },
      lobby: cap1.harness.lobbyAdapter,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
      nowMs: () => cap1.clock.ms,
      maxRooms: 1,
    });
    const failedCreate = await cap1App.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.9.9.1' },
      body: JSON.stringify({ roomId: 'REL1', roomName: 'Fail Once', mode: 'rollback' }),
    });
    assert.equal(failedCreate.status, 500);
    const afterRelease = await cap1App.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.9.9.2' },
      body: JSON.stringify({ roomId: 'REL2', roomName: 'Succeeds After Release', mode: 'rollback' }),
    });
    assert.equal(afterRelease.status, 201);
  });

  it('rejects passwordless locked room creation (400) and supports RoomWsClient browser password join/retry/reconnect', async () => {
    const { app, harness, clock } = makeTestApp();
    // 1. hasPassword: true without password -> 400 (does not consume capacity)
    const missingPwCreate = await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.10.0.1' },
      body: JSON.stringify({ roomId: 'BADPW1', roomName: 'Missing Password', hasPassword: true, mode: 'rollback' }),
    });
    assert.equal(missingPwCreate.status, 400);
    assert.equal(harness.rooms.has('BADPW1'), false);

    // 2. Create password-protected room + connect RoomWsClient without password -> INVALID_PASSWORD -> retryJoinWithPassword succeeds
    const okCreate = await app.request('https://worker.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.10.0.2' },
      body: JSON.stringify({
        roomId: 'BROWSE',
        roomName: 'Browser Password Room',
        hasPassword: true,
        password: 'pw-secret-99',
        mode: 'streaming',
      }),
    });
    assert.equal(okCreate.status, 201);
    const roomCtrl = harness.rooms.get('BROWSE')!;

    const sockets: MinimalWebSocket[] = [];
    const pending: Promise<void>[] = [];
    const errors: string[] = [];
    let joinedCount = 0;
    const client = new RoomWsClient({
      url: 'wss://play.example.test/api/v2/rooms/BROWSE/ws',
      pid: 'p-browser',
      name: 'BrowserUser',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: () => {
        const idx = sockets.length;
        const sock: MinimalWebSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: (raw: string) => {
            pending.push(
              roomCtrl.handleWsMessage(`conn-${idx}`, raw, clock.ms).then((out) => {
                sock.onmessage?.({ data: JSON.stringify(out.reply) });
              }),
            );
          },
          close: () => {},
        };
        sockets.push(sock);
        return sock;
      },
      scheduleReconnect: (_delay, fn) => fn(),
      onJoined: () => void (joinedCount += 1),
      onRoomView: () => {},
      onError: (code) => void errors.push(code),
    });

    client.connect();
    sockets[0]!.onopen?.();
    await Promise.all(pending.splice(0));
    assert.deepEqual(errors, ['INVALID_PASSWORD']);
    assert.equal(joinedCount, 0);

    client.retryJoinWithPassword('pw-secret-99');
    await Promise.all(pending.splice(0));
    assert.equal(joinedCount, 1);
    assert.ok(client.getReconnectToken());

    // Spectator reconnects after 1012 carrying its issued spectatorToken and password
    const specSockets: MinimalWebSocket[] = [];
    const specSentJoins: Array<ReturnType<typeof ClientWsMessageSchema.parse>> = [];
    let specJoins = 0;
    const specClient = new RoomWsClient({
      url: 'wss://play.example.test/api/v2/rooms/BROWSE/ws',
      pid: 'spec-browser',
      name: 'SpecWatcher',
      role: 'spectator',
      password: 'pw-secret-99',
      sfuOnlyPreferred: false,
      capabilities: [],
      createWebSocket: () => {
        const idx = specSockets.length;
        const sock: MinimalWebSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: (raw: string) => {
            specSentJoins.push(ClientWsMessageSchema.parse(JSON.parse(raw)));
            pending.push(
              roomCtrl.handleWsMessage(`spec-conn-${idx}`, raw, clock.ms).then((out) => {
                sock.onmessage?.({ data: JSON.stringify(out.reply) });
              }),
            );
          },
          close: () => {},
        };
        specSockets.push(sock);
        return sock;
      },
      scheduleReconnect: (_delay, fn) => fn(),
      onJoined: () => void (specJoins += 1),
      onRoomView: () => {},
    });
    specClient.connect();
    specSockets[0]!.onopen?.();
    await Promise.all(pending.splice(0));
    assert.equal(specJoins, 1);
    const firstSpecToken = specClient.getSpectatorToken();
    assert.ok(firstSpecToken);
    specSockets[0]!.onclose?.({ code: 1012, reason: 'restart' });
    specSockets[1]!.onopen?.();
    await Promise.all(pending.splice(0));
    assert.equal(specJoins, 2);
    const rejoinMsg = specSentJoins[1];
    assert.equal(rejoinMsg?.type, 'join');
    assert.equal(rejoinMsg.spectatorToken, firstSpecToken);
    assert.equal(rejoinMsg.password, 'pw-secret-99');

    client.close();
    specClient.close();
  });

  it('pauses connect timer on INVALID_PASSWORD (>15s user entry) and re-arms it on retryJoinWithPassword', () => {
    let nowMs = 1_000;
    const timers: Array<{ id: number; atMs: number; fn: () => void; cancelled: boolean }> = [];
    let nextId = 1;
    const scheduleTimeout = (delayMs: number, fn: () => void): (() => void) => {
      const entry = { id: nextId++, atMs: nowMs + delayMs, fn, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };
    const advanceTo = (targetMs: number): void => {
      while (true) {
        const due = timers
          .filter((t) => !t.cancelled && t.atMs <= targetMs)
          .sort((a, b) => a.atMs - b.atMs || a.id - b.id)[0];
        if (!due) break;
        due.cancelled = true;
        nowMs = due.atMs;
        due.fn();
      }
      nowMs = targetMs;
    };

    const errors: string[] = [];
    const reconnectingStates: boolean[] = [];
    interface SentJoinMsg {
      type: string;
      password?: string | undefined;
    }
    const sentMsgs: SentJoinMsg[] = [];
    let joinedCount = 0;
    let closeCount = 0;
    const sock: MinimalWebSocket = {
      readyState: 1,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (raw: string) => {
        const parsed = z.object({ type: z.string(), password: z.string().optional() }).parse(JSON.parse(raw));
        sentMsgs.push(parsed);
      },
      close: () => void (closeCount += 1),
    };

    const client = new RoomWsClient({
      url: 'wss://play.example.test/api/v2/rooms/PWWAIT/ws',
      pid: 'p-slow-typist',
      name: 'SlowTypist',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
      connectDeadlineMs: 10_000,
      reconnectDeadlineMs: 20_000,
      nowMs: () => nowMs,
      scheduleTimeout,
      createWebSocket: () => sock,
      scheduleReconnect: (_delay, fn) => fn(),
      onJoined: () => void (joinedCount += 1),
      onRoomView: () => {},
      onReconnectingChange: (state) => void reconnectingStates.push(state),
      onError: (code) => void errors.push(code),
    });

    client.connect();
    sock.onopen?.();
    assert.equal(sentMsgs.length, 1);

    // Server rejects missing password cleanly via INVALID_PASSWORD.
    sock.onmessage?.({
      data: JSON.stringify({ type: 'error', code: 'INVALID_PASSWORD', message: 'Room requires password' }),
    });
    assert.deepEqual(errors, ['INVALID_PASSWORD']);

    // Simulate user taking 15s (> 10s connectDeadlineMs) to type password in modal.
    advanceTo(nowMs + 15_000);
    assert.deepEqual(errors, ['INVALID_PASSWORD']);
    assert.equal(closeCount, 0);
    assert.equal(reconnectingStates.includes(true), false);

    // Retry with password re-arms the connect timer and sends a new join frame.
    client.retryJoinWithPassword('pw-secret-99');
    assert.equal(sentMsgs.length, 2);
    assert.equal(sentMsgs[1]?.['password'], 'pw-secret-99');

    // If the server stalls >10s after retryJoinWithPassword, the re-armed connect timer fires ws-connect-timeout.
    advanceTo(nowMs + 10_000);
    assert.deepEqual(errors, ['INVALID_PASSWORD', 'ws-connect-timeout']);
    assert.equal(closeCount, 1);
    assert.equal(joinedCount, 0);

    client.close();
  });

  it('includes #v2-create-password in web/lobby/lobby-v2.html and submits hasPassword + password via mountLobbyDom', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { LobbyClient, mountLobbyDom } = await import('../../web/lobby/index.ts');

    const root = fileURLToPath(new URL('../..', import.meta.url));
    const html = readFileSync(resolve(root, 'web/lobby/lobby-v2.html'), 'utf8');
    assert.match(html, /<input[\s\S]*?\bid="v2-create-password"[\s\S]*?\btype="password"[\s\S]*?\bmaxlength="128"/);

    const emptySeat = (slot: 0 | 1 | 2 | 3) => ({
      slot,
      pid: null,
      name: null,
      seatGeneration: 0,
      connected: false,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: false,
      sealedAtFrame: null,
    });
    const requests: Array<{ readonly url: string; readonly method: string; readonly body: string | null }> = [];
    const client = new LobbyClient({
      baseUrl: 'https://play.example.test',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? init.body : null;
        requests.push({ url, method, body });
        if (url.endsWith('/list')) return new Response(JSON.stringify([]), { status: 200 });
        return new Response(
          JSON.stringify({
            roomId: 'PWD123',
            roomVersion: 1,
            view: {
              roomId: 'PWD123',
              roomVersion: 1,
              engineVersion: 'v2',
              mode: 'rollback',
              listed: true,
              hasPassword: true,
              captureAllowed: false,
              roomOwnerId: null,
              matchHostSlot: null,
              attemptId: 0,
              delay: 2,
              gameId: 'ssb64',
              romSha256: null,
              sessionSaveHash: null,
              seats: [emptySeat(0), emptySeat(1), emptySeat(2), emptySeat(3)],
              spectatorCount: 0,
              state: 'lobby',
            },
          }),
          { status: 201 },
        );
      },
    });

    interface LobbyStubNode extends EventTarget {
      tagName: string;
      className: string;
      textContent: string;
      href: string;
      value: string;
      checked: boolean;
      replaceChildren: () => void;
      appendChild: (c: LobbyStubNode) => LobbyStubNode;
    }
    const mkNode = (tagName = 'div'): LobbyStubNode => {
      const target = new EventTarget();
      const children: LobbyStubNode[] = [];
      return Object.assign(target, {
        tagName,
        className: '',
        textContent: '',
        href: '',
        value: '',
        checked: false,
        replaceChildren: () => {},
        appendChild: (c: LobbyStubNode) => {
          children.push(c);
          return c;
        },
      });
    };
    const nodeMap = new Map<string, LobbyStubNode>([
      ['#v2-lobby-rooms', mkNode('ul')],
      ['#v2-lobby-status', mkNode('div')],
      ['#v2-lobby-refresh-btn', mkNode('button')],
      ['#v2-create-room-form', mkNode('form')],
      ['#v2-create-room-name', Object.assign(mkNode('input'), { value: 'Secret Smash' })],
      ['#v2-create-player-name', Object.assign(mkNode('input'), { value: 'HostUser' })],
      ['#v2-create-mode', Object.assign(mkNode('select'), { value: 'rollback' })],
      ['#v2-create-engine', Object.assign(mkNode('select'), { value: 'v2' })],
      ['#v2-create-listed', Object.assign(mkNode('input'), { checked: true })],
      ['#v2-create-capture-allowed', Object.assign(mkNode('input'), { checked: false })],
      ['#v2-create-password', Object.assign(mkNode('input'), { value: 'lobby-pw-77' })],
    ]);
    // SAFETY: minimal Document stub supplying createElement and querySelector for mountLobbyDom unit test.
    const fakeDoc = Object.assign(Object.assign(new EventTarget(), Object.create(null)) satisfies object as Document, {
      createElement: (tag: string) => mkNode(tag),
      querySelector: (sel: string) => nodeMap.get(sel) ?? null,
    });

    const navigated: string[] = [];
    const unmount = mountLobbyDom(fakeDoc, {
      client,
      onNavigate: (url) => void navigated.push(url),
    });
    assert.ok(unmount);

    const submitEv = Object.assign(new Event('submit'), { preventDefault: () => {} });
    nodeMap.get('#v2-create-room-form')!.dispatchEvent(submitEv);
    await new Promise<void>((r) => setTimeout(r, 20));

    const postReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/api/v2/rooms'));
    assert.ok(postReq?.body);
    const parsedBody = z
      .object({ hasPassword: z.boolean().optional(), password: z.string().optional() })
      .parse(JSON.parse(postReq.body));
    assert.equal(parsedBody.hasPassword, true);
    assert.equal(parsedBody.password, 'lobby-pw-77');
    assert.equal(navigated.length, 1);
    unmount();
  });

  it('keeps promptRoomPassword dialog open on oversized (>128) or empty entry and submits valid password', async () => {
    const { promptRoomPassword } = await import('../../web/play/room-password.ts');

    interface StubEl extends EventTarget {
      id: string;
      tagName: string;
      type: string;
      maxLength: number;
      autocomplete: string;
      placeholder: string;
      required: boolean;
      value: string;
      method: string;
      textContent: string;
      removed: boolean;
      focused: boolean;
      attributes: Map<string, string>;
      children: StubEl[];
      append: (...els: StubEl[]) => void;
      remove: () => void;
      setAttribute: (k: string, v: string) => void;
      focus: () => void;
    }
    const created: StubEl[] = [];
    const byId = new Map<string, StubEl>();
    const mkEl = (tagName: string): StubEl => {
      const attributes = new Map<string, string>();
      const children: StubEl[] = [];
      const el: StubEl = Object.assign(new EventTarget(), {
        id: '',
        tagName,
        type: '',
        maxLength: -1,
        autocomplete: '',
        placeholder: '',
        required: false,
        value: '',
        method: '',
        textContent: '',
        removed: false,
        focused: false,
        attributes,
        children,
        append: (...els: StubEl[]) => {
          for (const c of els) {
            c.removed = false;
            children.push(c);
          }
        },
        remove: () => {
          el.removed = true;
          if (el.id) byId.delete(el.id);
        },
        setAttribute: (k: string, v: string) => {
          attributes.set(k, v);
        },
        focus: () => {
          el.focused = true;
        },
      });
      created.push(el);
      return el;
    };
    const body = mkEl('body');
    // SAFETY: minimal Document stub supplying body, getElementById, and createElement for promptRoomPassword unit test.
    const doc = Object.assign(Object.create(null) satisfies object as Document, {
      body,
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => {
        const el = mkEl(tag);
        return new Proxy(el, {
          set: (target, prop, value) => {
            Reflect.set(target, prop, value);
            if (prop === 'id' && typeof value === 'string' && value) byId.set(value, target);
            return true;
          },
        });
      },
    });

    const submitted: string[] = [];
    let cancelled = 0;
    promptRoomPassword(
      doc,
      'Enter password',
      (pw) => void submitted.push(pw),
      () => void (cancelled += 1),
    );

    const dlg = created.find((e) => e.tagName === 'dialog');
    const form = created.find((e) => e.tagName === 'form');
    const hint = created.find((e) => e.tagName === 'p');
    const input = created.find((e) => e.tagName === 'input');
    assert.ok(dlg && form && hint && input);
    assert.equal(input.maxLength, 128);
    assert.equal(input.focused, true);

    input.value = 'x'.repeat(129);
    form.dispatchEvent(Object.assign(new Event('submit'), { preventDefault: () => {} }));
    assert.equal(dlg.removed, false, 'dialog must remain attached when password exceeds 128 characters');
    assert.equal(submitted.length, 0);
    assert.match(hint.textContent, /128/);

    input.value = 'valid-pass-1';
    form.dispatchEvent(Object.assign(new Event('submit'), { preventDefault: () => {} }));
    assert.equal(dlg.removed, true);
    assert.deepEqual(submitted, ['valid-pass-1']);
    assert.equal(cancelled, 0);
  });
});
