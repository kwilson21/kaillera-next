import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import {
  createCloudflareCronDeps,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from '../../worker/src/cron/cf-adapters.ts';
import { LANDING_PAGE_CSP } from '../../worker/src/http/headers.ts';
import { ingestSessionLogsAtomic } from '../../worker/src/http/observability-logs.ts';
import { MAX_SCREENSHOTS_PER_MATCH, flagMatchRetention } from '../../worker/src/http/observability-schemas.ts';
import { createLocalWorkerHarness, createWorkerApp, resetIsolateCachesForTest } from '../../worker/src/index.ts';
import { createCloudflareDeps } from '../../worker/src/http/worker-bindings.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';
import { DEFAULT_PUBLIC_STUN_URLS, TurnCredentialBroker } from '../../worker/src/sfu/turn.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SIGN_SECRET = 'p2-parity-signing-secret-32-bytes-minimum!';
const IP_SALT = 'p2-parity-ip-hash-salt-32-bytes-minimum!!!';
const ADMIN_KEY = 'p2-parity-admin-key-2026!';
const CORE_SHA = 'a'.repeat(64);
const ROM_SHA = 'b'.repeat(64);
const RECEIPT = '1'.repeat(64);
const JPEG_2X2 = new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
]);

function wrapSqliteAsD1(db: DatabaseSync): D1DatabaseLike {
  const toRow = (raw: Record<string, SQLOutputValue>): SqlRow => {
    const out: SqlRow = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
    }
    return out;
  };
  return {
    prepare(query: string): D1PreparedStatementLike {
      let bound: ReadonlyArray<SqlValue> = [];
      const stmt: D1PreparedStatementLike = {
        bind: (...values: ReadonlyArray<SqlValue>) => ((bound = values), stmt),
        all: async () => ({
          results: db
            .prepare(query)
            .all(...bound)
            .map(toRow),
        }),
        run: async () => (db.prepare(query).run(...bound), { success: true }),
      };
      return stmt;
    },
    async batch(stmts) {
      const out: { readonly results: readonly SqlRow[] }[] = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) out.push(await s.all());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

interface FullParityDb {
  readonly raw: DatabaseSync;
  readonly d1: D1DatabaseLike;
}

function createFullParityDb(): FullParityDb {
  const raw = new DatabaseSync(':memory:');
  for (const dir of ['server/migrations', 'worker/migrations']) {
    const abs = resolve(ROOT, dir);
    for (const file of readdirSync(abs)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      raw.exec(readFileSync(resolve(abs, file), 'utf8'));
    }
  }
  return { raw, d1: wrapSqliteAsD1(raw) };
}

async function setupRoom(
  app: ReturnType<typeof createWorkerApp>,
  harness: ReturnType<typeof createLocalWorkerHarness>,
) {
  const createRes = await app.request('https://p2.test/api/v2/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'P2RM01', roomName: 'P2 Room', mode: 'rollback', listed: true }),
  });
  assert.equal(createRes.status, 201);
  const ctrl = harness.rooms.get('P2RM01');
  assert.ok(ctrl);
  const join = async (connId: string, pid: string, name: string) =>
    ctrl.handleWsMessage(connId, {
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid,
      name,
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
      trainingConsent: 'consented',
    });
  const j0 = await join('c0', 'p0', 'Host');
  await join('c1', 'p1', 'Guest');
  // SAFETY: WS join reply on a new rollback room returns object containing reconnectToken string.
  const reply = j0.reply as { readonly reconnectToken?: string };
  assert.ok(reply.reconnectToken);
  await ctrl.handleWsMessage('c0', { type: 'rom-ready', ready: true, sha256: ROM_SHA });
  await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: ROM_SHA });
  const start = await ctrl.handleWsMessage('c0', {
    type: 'start-attempt',
    mode: 'rollback',
    delay: 2,
    romSha256: ROM_SHA,
    sessionSaveHash: null,
  });
  assert.equal(start.ok, true);
  return { tok: reply.reconnectToken };
}

describe('P2 retention, observability, training withdrawal, TURN & ops parity', () => {
  it('flagMatchRetention preserves deleting_at and extends diagnostics KREC expires_at to 180d', async () => {
    const { raw, d1 } = createFullParityDb();
    const nowMs = Date.parse('2026-12-16T00:00:00Z');
    const nowSql = '2026-12-16 00:00:00';

    raw
      .prepare(
        `INSERT INTO krec_artifacts (
           artifact_id, match_id, attempt_id, lifecycle, object_key, core_build_id,
           rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at
         ) VALUES ('art-1', 'MFLAG1', 1, 'diagnostics', 'diagnostics/MFLAG1/1/krec.gz', ?, ?, 128, 0, 0, ?, ?)`,
      )
      .run(CORE_SHA, ROM_SHA, '2026-12-16T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
    await flagMatchRetention(d1, 'MFLAG1', 'RM1', nowSql, nowMs);

    const krecRow = raw.prepare("SELECT expires_at FROM krec_artifacts WHERE artifact_id = 'art-1'").get();
    const expected180d = new Date(nowMs + 180 * 86_400_000).toISOString();
    assert.equal(krecRow?.expires_at, expected180d);

    // Once claimed for deletion (deleting_at IS NOT NULL), flagMatchRetention must NOT resurrect it.
    raw
      .prepare(
        "UPDATE match_retention SET deleting_at = '2026-12-16 01:00:00', tier = 'normal' WHERE match_id = 'MFLAG1'",
      )
      .run();
    await flagMatchRetention(d1, 'MFLAG1', 'RM1', '2026-12-16 02:00:00', nowMs + 7_200_000);
    const retRow = raw.prepare("SELECT tier, deleting_at FROM match_retention WHERE match_id = 'MFLAG1'").get();
    assert.equal(retRow?.tier, 'normal');
    assert.equal(retRow?.deleting_at, '2026-12-16 01:00:00');
    raw.close();
  });

  it('cron sweeps matches/ orphans while keeping known screenshots and prunes 180d old v2_feedback', async () => {
    const { raw, d1 } = createFullParityDb();
    let nowMs = Date.parse('2026-12-16T12:00:00Z');
    const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => nowMs - 2 * 3_600_000 });
    await harness.krecBucket.put('matches/kept/screenshots/0-60.jpg', JPEG_2X2);
    await harness.krecBucket.put('matches/orphan/screenshots/0-90.jpg', JPEG_2X2);
    raw
      .prepare("INSERT INTO screenshots (match_id, slot, frame, blob_key, size) VALUES ('kept', 0, 60, ?, 17)")
      .run('matches/kept/screenshots/0-60.jpg');
    raw
      .prepare(
        "INSERT INTO v2_feedback (id, category, message, ip_hash, received_at_ms, created_at) VALUES (?, 'bug', ?, 'h', ?, ?)",
      )
      .run('fb-old', 'old', 1, '2026-06-01 00:00:00');
    raw
      .prepare(
        "INSERT INTO v2_feedback (id, category, message, ip_hash, received_at_ms, created_at) VALUES (?, 'bug', ?, 'h', ?, ?)",
      )
      .run('fb-new', 'new', 2, '2026-12-15 00:00:00');

    const cronDeps = createCloudflareCronDeps({ DB: d1, KREC_BUCKET: harness.krecBucket }, nowMs);
    const res = await cronDeps.r2OrphanSweep?.();
    assert.ok(res?.ok);
    assert.equal(await harness.krecBucket.get('matches/orphan/screenshots/0-90.jpg'), null);
    assert.notEqual(await harness.krecBucket.get('matches/kept/screenshots/0-60.jpg'), null);
    const fbs = raw.prepare('SELECT id FROM v2_feedback ORDER BY id').all();
    assert.deepEqual(
      fbs.map((r) => r.id),
      ['fb-new'],
    );
    raw.close();
  });

  it('verifies D1 training consent, indexes krec_artifact_subjects, and purges training R2 on withdrawal', async () => {
    resetIsolateCachesForTest();
    const { raw, d1 } = createFullParityDb();
    let nowMs = Date.parse('2026-12-16T04:00:00Z');
    const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => nowMs });
    const app = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: false,
      nowMs: () => nowMs,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      db: d1,
      krecBucket: harness.krecBucket,
      inputTrainingEnabled: true,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://sfu.test/v1', signingSecret: SIGN_SECRET }),
    });
    const { tok } = await setupRoom(app, harness);

    // Training token request without receipt MUST be denied (403)
    const missingRcptRes = await app.request('https://p2.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        idempotencyKey: 'train-p2-no-rcpt',
        maxBytes: 65_536,
        hasMismatch: false,
        anyContributorWithdrawn: false,
        receiverSlot: 0,
        segment: 'seg0',
        header: {
          schemaVersion: 2,
          matchId: 'P2RM01-1',
          attemptId: 1,
          coreBuildId: CORE_SHA,
          romSha256: ROM_SHA,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 1,
          coldBoot: true,
          allPlayersConsented: true,
          createdAtIso: '2026-12-16T04:00:00Z',
          lifecycle: 'training',
        },
      }),
    });
    assert.equal(missingRcptRes.status, 403);

    // Accept training consent via HTTP -> creates training_consent row
    const consentRes = await app.request('https://p2.test/api/input-training/consent', {
      method: 'POST',
      headers: { authorization: `Bearer ${RECEIPT}` },
      body: JSON.stringify({ noticeVersion: 1, expectedRevision: 0 }),
    });
    assert.equal(consentRes.status, 204);

    // Issue training upload token with receipt + upload compressed krec
    const tokRes = await app.request('https://p2.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        idempotencyKey: 'train-p2-001',
        maxBytes: 65_536,
        hasMismatch: false,
        anyContributorWithdrawn: false,
        receiverSlot: 0,
        segment: 'seg1',
        trainingReceipt: RECEIPT,
        header: {
          schemaVersion: 2,
          matchId: 'P2RM01-1',
          attemptId: 1,
          coreBuildId: CORE_SHA,
          romSha256: ROM_SHA,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 1,
          coldBoot: true,
          allPlayersConsented: true,
          createdAtIso: '2026-12-16T04:00:00Z',
          lifecycle: 'training',
        },
      }),
    });
    assert.equal(tokRes.status, 200);
    // SAFETY: upload token route returns validated JSON containing token and objectKey strings.
    const { token: upTok, objectKey } = (await tokRes.json()) as { token: string; objectKey: string };
    const putRes = await app.request('https://p2.test/api/v2/uploads', {
      method: 'PUT',
      headers: { authorization: `Bearer ${upTok}`, 'content-type': 'application/gzip' },
      body: gzipSync(Buffer.from('training-krec')),
    });
    assert.equal(putRes.status, 201);
    assert.notEqual(await harness.krecBucket.get(objectKey), null);
    assert.equal(raw.prepare('SELECT COUNT(*) AS cnt FROM krec_artifact_subjects').get()?.cnt, 1);

    // Withdraw -> must delete R2 object AND krec_artifacts + krec_artifact_subjects rows immediately
    const withdrawRes = await app.request('https://p2.test/api/input-training/withdraw', {
      method: 'POST',
      headers: { authorization: `Bearer ${RECEIPT}` },
    });
    assert.equal(withdrawRes.status, 204);
    assert.equal(await harness.krecBucket.get(objectKey), null);
    assert.equal(raw.prepare("SELECT COUNT(*) AS cnt FROM krec_artifacts WHERE lifecycle = 'training'").get()?.cnt, 0);
    assert.equal(raw.prepare('SELECT COUNT(*) AS cnt FROM krec_artifact_subjects').get()?.cnt, 0);

    // Re-requesting training token after D1 withdrawal must fail 403
    const deniedTokRes = await app.request('https://p2.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        idempotencyKey: 'train-p2-002',
        maxBytes: 65_536,
        hasMismatch: false,
        anyContributorWithdrawn: false,
        receiverSlot: 0,
        segment: 'seg2',
        trainingReceipt: RECEIPT,
        header: {
          schemaVersion: 2,
          matchId: 'P2RM01-1',
          attemptId: 1,
          coreBuildId: CORE_SHA,
          romSha256: ROM_SHA,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 1,
          coldBoot: true,
          allPlayersConsented: true,
          createdAtIso: '2026-12-16T04:00:00Z',
          lifecycle: 'training',
        },
      }),
    });
    assert.equal(deniedTokRes.status, 403);

    // If R2 deletion fails on withdrawal, row enters r2_delete_queue with match_id='withdrawal' and expires immediately
    const failR2: typeof harness.krecBucket = {
      ...harness.krecBucket,
      delete: async () => {
        throw new Error('transient r2 error');
      },
    };
    const appFailR2 = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: false,
      nowMs: () => nowMs,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      db: d1,
      krecBucket: failR2,
      inputTrainingEnabled: true,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://sfu.test/v1', signingSecret: SIGN_SECRET }),
    });
    const r2Receipt = '2'.repeat(64);
    await appFailR2.request('https://p2.test/api/input-training/consent', {
      method: 'POST',
      headers: { authorization: `Bearer ${r2Receipt}` },
      body: JSON.stringify({ noticeVersion: 1, expectedRevision: 0 }),
    });
    const tokRes2 = await appFailR2.request('https://p2.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        idempotencyKey: 'train-p2-003',
        maxBytes: 65_536,
        hasMismatch: false,
        anyContributorWithdrawn: false,
        receiverSlot: 0,
        segment: 'seg3',
        trainingReceipt: r2Receipt,
        header: {
          schemaVersion: 2,
          matchId: 'P2RM01-1',
          attemptId: 1,
          coreBuildId: CORE_SHA,
          romSha256: ROM_SHA,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 2,
          coldBoot: true,
          allPlayersConsented: true,
          createdAtIso: '2026-12-16T04:00:00Z',
          lifecycle: 'training',
        },
      }),
    });
    assert.equal(tokRes2.status, 200);
    // SAFETY: upload token route returns validated JSON containing token and objectKey strings.
    const parsedTok2 = (await tokRes2.json()) as { token: string; objectKey: string };
    await appFailR2.request('https://p2.test/api/v2/uploads', {
      method: 'PUT',
      headers: { authorization: `Bearer ${parsedTok2.token}`, 'content-type': 'application/gzip' },
      body: gzipSync(Buffer.from('retry-training-krec')),
    });
    const wd2 = await appFailR2.request('https://p2.test/api/input-training/withdraw', {
      method: 'POST',
      headers: { authorization: `Bearer ${r2Receipt}` },
    });
    assert.equal(wd2.status, 204);
    const qRow = raw.prepare('SELECT match_id FROM r2_delete_queue WHERE object_key = ?').get(parsedTok2.objectKey);
    assert.equal(qRow?.match_id, 'withdrawal');

    // Race test (Greptile P1): withdraw happens AFTER pre-PUT consent check while krecBucket.put is in flight.
    const r3Receipt = '3'.repeat(64);
    await app.request('https://p2.test/api/input-training/consent', {
      method: 'POST',
      headers: { authorization: `Bearer ${r3Receipt}` },
      body: JSON.stringify({ noticeVersion: 1, expectedRevision: 0 }),
    });
    let triggerRaceWithdraw = true;
    let appRaceRef: ReturnType<typeof createWorkerApp>;
    const raceBucket: typeof harness.krecBucket = {
      ...harness.krecBucket,
      put: async (key, value, opts) => {
        await harness.krecBucket.put(key, value, opts);
        if (triggerRaceWithdraw) {
          triggerRaceWithdraw = false;
          const raceWd = await appRaceRef.request('https://p2.test/api/input-training/withdraw', {
            method: 'POST',
            headers: { authorization: `Bearer ${r3Receipt}` },
          });
          assert.equal(raceWd.status, 204);
        }
      },
    };
    appRaceRef = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: false,
      nowMs: () => nowMs,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      db: d1,
      krecBucket: raceBucket,
      inputTrainingEnabled: true,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://sfu.test/v1', signingSecret: SIGN_SECRET }),
    });
    const raceTokRes = await appRaceRef.request('https://p2.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        idempotencyKey: 'train-p2-race-01',
        maxBytes: 65_536,
        hasMismatch: false,
        anyContributorWithdrawn: false,
        receiverSlot: 0,
        segment: 'seg-race',
        trainingReceipt: r3Receipt,
        header: {
          schemaVersion: 2,
          matchId: 'P2RM01-1',
          attemptId: 1,
          coreBuildId: CORE_SHA,
          romSha256: ROM_SHA,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 1,
          coldBoot: true,
          allPlayersConsented: true,
          createdAtIso: '2026-12-16T04:00:00Z',
          lifecycle: 'training',
        },
      }),
    });
    assert.equal(raceTokRes.status, 200);
    // SAFETY: upload token route returns validated JSON containing token and objectKey strings.
    const raceTok = (await raceTokRes.json()) as { token: string; objectKey: string };
    const racePutRes = await appRaceRef.request('https://p2.test/api/v2/uploads', {
      method: 'PUT',
      headers: { authorization: `Bearer ${raceTok.token}`, 'content-type': 'application/gzip' },
      body: gzipSync(Buffer.from('race-training-krec')),
    });
    assert.equal(racePutRes.status, 403);
    assert.equal(await harness.krecBucket.get(raceTok.objectKey), null);
    assert.equal(
      raw.prepare('SELECT COUNT(*) AS cnt FROM krec_artifacts WHERE object_key = ?').get(raceTok.objectKey)?.cnt,
      0,
    );

    // Flagged-before-upload diagnostics retention (Greptile P1):
    await flagMatchRetention(d1, 'P2RM01-1', 'P2RM01', '2026-12-16 04:00:00', nowMs);
    const diagFlaggedTokRes = await app.request('https://p2.test/api/v2/uploads/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        idempotencyKey: 'diag-flagged-first-01',
        maxBytes: 65_536,
        hasMismatch: true,
        anyContributorWithdrawn: false,
        header: {
          schemaVersion: 2,
          matchId: 'P2RM01-1',
          attemptId: 1,
          coreBuildId: CORE_SHA,
          romSha256: ROM_SHA,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 1,
          coldBoot: true,
          allPlayersConsented: true,
          createdAtIso: '2026-12-16T04:00:00Z',
          lifecycle: 'diagnostics',
        },
      }),
    });
    assert.equal(diagFlaggedTokRes.status, 200);
    // SAFETY: upload token route returns validated JSON containing token, objectKey, and retentionDays.
    const diagFlaggedTok = (await diagFlaggedTokRes.json()) as {
      token: string;
      objectKey: string;
      retentionDays: number;
    };
    assert.equal(diagFlaggedTok.retentionDays, 180);
    const diagPutRes = await app.request('https://p2.test/api/v2/uploads', {
      method: 'PUT',
      headers: { authorization: `Bearer ${diagFlaggedTok.token}`, 'content-type': 'application/gzip' },
      body: gzipSync(Buffer.from('flagged-diag-krec')),
    });
    assert.equal(diagPutRes.status, 201);
    assert.equal(
      raw.prepare('SELECT expires_at FROM krec_artifacts WHERE object_key = ?').get(diagFlaggedTok.objectKey)
        ?.expires_at,
      new Date(nowMs + 180 * 86_400_000).toISOString(),
    );
    raw.close();
  });

  it('TURN filters :53 URLs, enforces 60s failure backoff, and provides DEFAULT_PUBLIC_STUN_URLS', async () => {
    resetIsolateCachesForTest();
    let clockMs = 100_000;
    let fetches = 0;
    let failUpstream = false;
    const broker = new TurnCredentialBroker({
      cfTurnKeyId: 'kid',
      cfTurnApiToken: 'tok',
      stunUrls: ['stun:stun.fallback.test:3478'],
      nowMs: () => clockMs,
      fetchFn: async () => {
        fetches += 1;
        if (failUpstream) return new Response('err', { status: 500 });
        return Response.json({
          iceServers: [
            { urls: ['turn:blocked.test:53', 'turn:allowed.test:3478?transport=udp'], username: 'u', credential: 'p' },
            { urls: 'turns:only53.test:53', username: 'u', credential: 'p' },
          ],
        });
      },
    });
    const ok = await broker.getIceServers('m1');
    assert.deepEqual(ok, [{ urls: ['turn:allowed.test:3478?transport=udp'], username: 'u', credential: 'p' }]);

    // Trigger failure on uncached key -> enters 60s backoff
    failUpstream = true;
    await assert.rejects(() => broker.getIceServers('m2'), /HTTP 500/);
    assert.equal(fetches, 2);

    // During 60s backoff: returns STUN fallback + turnDegraded WITHOUT hitting upstream fetchFn
    clockMs += 30_000;
    const duringBackoff = await broker.getIceServersWithTtl('m2', clockMs);
    assert.equal(duringBackoff.turnDegraded, true);
    assert.deepEqual(duringBackoff.iceServers, [{ urls: 'stun:stun.fallback.test:3478' }]);
    assert.equal(fetches, 2);

    // After 60s expires: retries upstream fetchFn
    failUpstream = false;
    clockMs += 31_000;
    const recovered = await broker.getIceServers('m2', clockMs);
    assert.equal(fetches, 3);
    assert.equal(recovered.length, 1);

    const depsDefaultStun = createCloudflareDeps({
      PRIMARY_SFU_PROVIDER: 'livekit',
      LIVEKIT_ENDPOINT: 'wss://lk.test',
      LIVEKIT_API_KEY: 'k',
      LIVEKIT_API_SECRET: 'secret-32-bytes-minimum-for-test!',
    });
    const grant = await depsDefaultStun.sfuBroker.issueGrant({ roomId: 'R1', attemptId: 1, slot: 0, role: 'player' });
    assert.deepEqual(
      grant.iceServers,
      DEFAULT_PUBLIC_STUN_URLS.map((u) => ({ urls: u })),
    );
  });

  it('observability ignores unhandled auto-flagging, caps screenshots at 200, and evicts session logs per kind', async () => {
    resetIsolateCachesForTest();
    const { raw, d1 } = createFullParityDb();
    let nowMs = Date.parse('2026-12-16T05:00:00Z');
    const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => nowMs });
    const app = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: false,
      nowMs: () => nowMs,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      db: d1,
      krecBucket: harness.krecBucket,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://sfu.test/v1', signingSecret: SIGN_SECRET }),
    });
    const { tok } = await setupRoom(app, harness);

    // 'unhandled' client event upserts normal retention (must NOT flag); 'wasm-fail' MUST flag it
    const unhandledRes = await app.request('https://p2.test/api/v2/observability/client-events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        events: [{ type: 'unhandled', message: 'ResizeObserver loop', matchId: 'P2RM01-1' }],
      }),
    });
    assert.equal(unhandledRes.status, 201);
    assert.equal(raw.prepare("SELECT tier FROM match_retention WHERE match_id = 'P2RM01-1'").get()?.tier, 'normal');

    const wasmFailRes = await app.request('https://p2.test/api/v2/observability/client-events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        events: [{ type: 'wasm-fail', message: 'trap', matchId: 'P2RM01-1' }],
      }),
    });
    assert.equal(wasmFailRes.status, 201);
    assert.equal(raw.prepare("SELECT tier FROM match_retention WHERE match_id = 'P2RM01-1'").get()?.tier, 'flagged');

    // Control characters in summary/entries sanitized, and oversized context -> 413
    const ctxTooBig = await app.request('https://p2.test/api/v2/observability/session-logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        matchId: 'P2RM01-1',
        attemptId: 1,
        context: { blob: 'x'.repeat(33 * 1024) },
      }),
    });
    assert.equal(ctxTooBig.status, 413);

    // Control char strip check + per-kind isolation check (log persists even if clog/audit evicted/stored separately)
    const logRes = await app.request('https://p2.test/api/v2/observability/session-logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        matchId: 'P2RM01-1',
        attemptId: 1,
        summary: { note: 'hi\u0000\u0007there' },
        chunks: [{ kind: 'log', firstSeq: 0, lastSeq: 0, entries: ['line\u0001clean'] }],
      }),
    });
    assert.equal(logRes.status, 200);
    const savedSummary = String(
      raw.prepare("SELECT summary FROM session_logs WHERE match_id = 'P2RM01-1' AND slot = 0").get()?.summary ?? '',
    );
    assert.equal(savedSummary.includes('\u0000') || savedSummary.includes('\u0007'), false);

    // Screenshot 200 cap: concurrent race at 199 + R2 failure rollback (Greptile P2)
    const ins = raw.prepare(
      "INSERT INTO screenshots (match_id, slot, frame, blob_key, size) VALUES ('P2RM01-1', 0, ?, ?, 17)",
    );
    for (let i = 0; i < MAX_SCREENSHOTS_PER_MATCH - 1; i += 1) {
      ins.run(i, `diagnostics/P2RM01-1/screenshots/0-${i}.jpg`);
    }
    let failShotR2 = true;
    const asyncBucket: typeof harness.krecBucket = {
      ...harness.krecBucket,
      put: async (key, value, opts) => {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
        if (failShotR2) throw new Error('simulated screenshot R2 failure');
        await harness.krecBucket.put(key, value, opts);
      },
    };
    const appShotRace = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: false,
      nowMs: () => nowMs,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      db: d1,
      krecBucket: asyncBucket,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://sfu.test/v1', signingSecret: SIGN_SECRET }),
    });
    const failedShotRes = await appShotRace.request('https://p2.test/api/v2/observability/screenshots', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({
        roomId: 'P2RM01',
        matchId: 'P2RM01-1',
        attemptId: 1,
        frame: 997,
        reason: 'desync',
        jpegBase64: Buffer.from(JPEG_2X2).toString('base64'),
      }),
    });
    assert.equal(failedShotRes.status, 500);
    assert.equal(
      raw.prepare("SELECT COUNT(*) AS cnt FROM screenshots WHERE match_id = 'P2RM01-1'").get()?.cnt,
      MAX_SCREENSHOTS_PER_MATCH - 1,
    );

    failShotR2 = false;
    const makeShotReq = (frameNum: number) =>
      appShotRace.request('https://p2.test/api/v2/observability/screenshots', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          roomId: 'P2RM01',
          matchId: 'P2RM01-1',
          attemptId: 1,
          frame: frameNum,
          reason: 'desync',
          jpegBase64: Buffer.from(JPEG_2X2).toString('base64'),
        }),
      });
    const [rShot1, rShot2] = await Promise.all([makeShotReq(998), makeShotReq(999)]);
    const shotStatuses = [rShot1.status, rShot2.status].sort((a, b) => a - b);
    assert.deepEqual(shotStatuses, [201, 429]);
    assert.equal(
      raw.prepare("SELECT COUNT(*) AS cnt FROM screenshots WHERE match_id = 'P2RM01-1'").get()?.cnt,
      MAX_SCREENSHOTS_PER_MATCH,
    );

    // Per-kind session log caps: clog 8 MiB eviction never deletes log (12 MiB cap) chunks
    const sixMbJson = JSON.stringify(['c'.repeat(6 * 1024 * 1024)]);
    const threeMbJson = JSON.stringify(['d'.repeat(3 * 1024 * 1024)]);
    const sevenMbJson = JSON.stringify(['l'.repeat(7 * 1024 * 1024)]);
    const kindRes1 = await ingestSessionLogsAtomic({
      db: d1,
      matchId: 'P2KIND1',
      roomId: 'P2RM01',
      slot: 0,
      playerName: 'Host',
      mode: 'rollback',
      summaryJson: '{}',
      contextJson: null,
      endedBy: 'active',
      ipHash: 'h',
      nowSql: '2026-12-16 05:00:00',
      logEpoch: 'e1',
      auditEpoch: 'a1',
      chunks: [
        { kind: 'log', firstSeq: 0, lastSeq: 0, json: sevenMbJson, size: Buffer.byteLength(sevenMbJson) },
        { kind: 'clog', firstSeq: 1, lastSeq: 1, json: sixMbJson, size: Buffer.byteLength(sixMbJson) },
      ],
    });
    assert.equal(kindRes1.status, 200);
    const kindRes2 = await ingestSessionLogsAtomic({
      db: d1,
      matchId: 'P2KIND1',
      roomId: 'P2RM01',
      slot: 0,
      playerName: 'Host',
      mode: 'rollback',
      summaryJson: '{}',
      contextJson: null,
      endedBy: 'active',
      ipHash: 'h',
      nowSql: '2026-12-16 05:01:00',
      logEpoch: 'e1',
      auditEpoch: 'a1',
      chunks: [{ kind: 'clog', firstSeq: 2, lastSeq: 2, json: threeMbJson, size: Buffer.byteLength(threeMbJson) }],
    });
    assert.equal(kindRes2.status, 200);
    assert.equal(kindRes2.evictedChunks, 1);
    const survivingKinds = raw
      .prepare("SELECT kind, last_seq FROM session_log_chunks WHERE match_id = 'P2KIND1' ORDER BY last_seq")
      .all();
    assert.deepEqual(
      survivingKinds.map((r) => `${r.kind}:${r.last_seq}`),
      ['log:0', 'clog:2'],
    );
    raw.close();
  });

  it('sets YouTube frame-src CSP, X-Frame-Options, API no-store, CORS, X-Admin-Key on admin/rooms, and CSP-clean /error.html', async () => {
    resetIsolateCachesForTest();
    const harness = createLocalWorkerHarness(SIGN_SECRET);
    const app = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: ADMIN_KEY,
      isProd: true,
      allowedWsOrigins: ['https://play.kaillera.test'],
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://sfu.test/v1', signingSecret: SIGN_SECRET }),
      assetsFetcher: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/static/error-v2.html') {
          return new Response(readFileSync(resolve(ROOT, 'web/static/error-v2.html'), 'utf8'), {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('ok');
      },
    });

    assert.ok(LANDING_PAGE_CSP.includes('frame-src https://www.youtube-nocookie.com'));

    // X-Admin-Key on GET /api/v2/admin/rooms + API Cache-Control: no-store
    const adminRes = await app.request('https://kaillera.test/api/v2/admin/rooms', {
      headers: { 'x-admin-key': ADMIN_KEY, origin: 'https://play.kaillera.test' },
    });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.headers.get('cache-control'), 'no-store');
    assert.equal(adminRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(adminRes.headers.get('access-control-allow-origin'), 'https://play.kaillera.test');
    assert.ok((adminRes.headers.get('vary') ?? '').includes('Origin'));

    // CORS preflight allowed vs disallowed
    const preOk = await app.request('https://kaillera.test/api/v2/rooms', {
      method: 'OPTIONS',
      headers: { origin: 'https://play.kaillera.test' },
    });
    assert.equal(preOk.status, 204);
    assert.equal(preOk.headers.get('access-control-allow-origin'), 'https://play.kaillera.test');

    const preDenied = await app.request('https://kaillera.test/api/v2/rooms', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(preDenied.status, 403);

    // CSP-clean /error.html
    const errRes = await app.request('https://kaillera.test/error.html');
    assert.equal(errRes.status, 200);
    assert.equal(errRes.headers.get('content-security-policy'), LANDING_PAGE_CSP);
    assert.equal(errRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    const html = await errRes.text();
    assert.equal(/<script|<style/i.test(html), false);
  });
});
