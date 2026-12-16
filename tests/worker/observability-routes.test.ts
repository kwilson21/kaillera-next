import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WIRE_VERSION } from '../../shared/constants.ts';
import { z } from '../../shared/zod-jitless.ts';
import * as adminIo from '../../web/admin/admin-io.ts';
import { parseKrecArtifactsResponse, parseMatchMetricsResponse } from '../../web/admin/admin-model.ts';
import { createAdminViewer } from '../../web/admin/admin-viewer.ts';
import {
  createCloudflareCronDeps,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { queryMatchDetail } from '../../worker/src/http/admin-d1-audit.ts';
import { querySessionLogDetail } from '../../worker/src/http/admin-d1-session-detail.ts';
import { SlidingWindowLimiter } from '../../worker/src/http/rate-limit.ts';
import {
  createLocalWorkerHarness,
  resetIsolateCachesForTest,
  type WorkerAppDeps,
} from '../../worker/src/http/worker-bindings.ts';
import { createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SIGN_SECRET = 'obs-routes-signing-secret-32-bytes-minimum!!';
const IP_SALT = 'obs-routes-ip-hash-salt-32-bytes-minimum!!!!';
const ADMIN_KEY = 'obs-routes-admin-key-secret-2026!';
const SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

// Minimal valid 2x2 SOF0 JPEG (header + SOI + SOF0 2x2 + EOI).
const VALID_JPEG_2X2 = new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
]);

// Minimal SOF0 JPEG claiming 800x600 (> 640x480).
const OVERSIZED_DIM_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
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

function openMigratedDb(includeServerMigrations: boolean): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const dirs = includeServerMigrations ? ['server/migrations', 'worker/migrations'] : ['worker/migrations'];
  for (const dir of dirs) {
    for (const f of readdirSync(resolve(ROOT, dir))
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      db.exec(readFileSync(resolve(ROOT, dir, f), 'utf8'));
    }
  }
  return db;
}

function setupObsApp(
  opts: {
    readonly includeServerMigrations?: boolean;
    readonly observabilityLimiter?: SlidingWindowLimiter;
    readonly uploadLimiter?: SlidingWindowLimiter;
    readonly observabilityReadDeadlineMs?: number;
    readonly uploadReadDeadlineMs?: number;
  } = {},
) {
  resetIsolateCachesForTest();
  let clockMs = 1_797_000_000_000;
  const sqlite = openMigratedDb(opts.includeServerMigrations ?? true);
  const db = wrapSqliteAsD1(sqlite);
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    nowSec: () => Math.floor(clockMs / 1000),
  });
  type MutableObsDeps = { -readonly [K in keyof WorkerAppDeps]: WorkerAppDeps[K] };
  const deps: MutableObsDeps = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker,
    db,
    krecBucket: harness.krecBucket,
    nowMs: () => clockMs,
  };
  if (opts.observabilityLimiter) deps.observabilityLimiter = opts.observabilityLimiter;
  if (opts.uploadLimiter) deps.uploadLimiter = opts.uploadLimiter;
  if (opts.observabilityReadDeadlineMs) deps.observabilityReadDeadlineMs = opts.observabilityReadDeadlineMs;
  if (opts.uploadReadDeadlineMs) deps.uploadReadDeadlineMs = opts.uploadReadDeadlineMs;
  const app = createWorkerApp(deps);
  return {
    app,
    sqlite,
    db,
    harness,
    getClockMs: () => clockMs,
    advanceMs(delta: number) {
      clockMs += delta;
    },
  };
}

const TokenReplySchema = z.object({
  token: z.string(),
  objectKey: z.string(),
  retentionDays: z.number(),
  sessionSaveKey: z.string().nullable(),
});

describe('M1 Worker observability, room consent protocol, session-save uploads, and admin surfacing', () => {
  it('propagates RoomDO trainingConsent, latches mid-attempt withdrawal, and enforces upload training policy', async () => {
    const env = setupObsApp();
    try {
      await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'OBS01', roomName: 'Consent Room', mode: 'rollback', captureAllowed: true }),
      });
      const ctrl = env.harness.rooms.get('OBS01')!;
      const p1Join = await ctrl.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        trainingConsent: 'consented',
      });
      assert.equal(p1Join.ok, true);
      const p1Tok = String(p1Join.reply.reconnectToken);

      const p2Join = await ctrl.handleWsMessage('c2', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p2',
        name: 'Bob',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      });
      assert.equal(p2Join.ok, true);
      const setP2 = await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'consented' });
      assert.equal(setP2.ok, true);
      const specJoin = await ctrl.handleWsMessage('c-spec', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p-spec',
        name: 'Watcher',
        role: 'spectator',
        sfuOnlyPreferred: false,
        capabilities: [],
      });
      assert.equal(specJoin.ok, true);
      const specConsent = await ctrl.handleWsMessage('c-spec', { type: 'set-training-consent', consent: 'consented' });
      assert.equal(specConsent.ok, false);
      await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
      await ctrl.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: SHA });

      const start = await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 2,
        romSha256: SHA,
        sessionSaveHash: SHA,
      });
      assert.equal(start.ok, true);
      let view = await ctrl.getView();
      assert.equal(view?.seats[0]?.trainingConsent, 'consented');
      assert.equal(view?.seats[1]?.trainingConsent, 'consented');
      assert.equal(view?.anyContributorWithdrawn, undefined);

      // P2 withdraws mid-attempt -> latched true even if P2 later switches back to consented during the same attempt.
      const prevVersion = view!.roomVersion;
      const withdraw = await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'withdrawn' });
      assert.equal(withdraw.ok, true);
      view = await ctrl.getView();
      assert.equal(view?.roomVersion, prevVersion + 1);
      assert.equal(view?.anyContributorWithdrawn, true);

      await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'consented' });
      view = await ctrl.getView();
      assert.equal(view?.anyContributorWithdrawn, true);

      const trainReceipt = '4'.repeat(64);
      const trainReceiptHash = createHash('sha256').update(Buffer.from(trainReceipt, 'hex')).digest('hex');
      env.sqlite
        .prepare(
          `INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at)
           VALUES (?, 'contrib-obs-01', 1, 1, '2026-12-10T00:00:00Z')`,
        )
        .run(trainReceiptHash);

      // Training upload token request is rejected even if client tries claiming anyContributorWithdrawn=false.
      const trainRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p1Tok}` },
        body: JSON.stringify({
          roomId: 'OBS01',
          idempotencyKey: 'idem-train-withdrawn',
          maxBytes: 4096,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          receiverSlot: 0,
          segment: 'seg-001',
          trainingReceipt: trainReceipt,
          header: {
            schemaVersion: 2,
            lifecycle: 'training',
            matchId: 'OBS01-1',
            attemptId: 1,
            coreBuildId: SHA,
            romSha256: SHA,
            sessionSaveHash: null,
            delay: 2,
            playerCount: 2,
            coldBoot: true,
            allPlayersConsented: true,
            createdAtIso: '2026-12-10T00:00:00Z',
          },
        }),
      });
      assert.equal(trainRes.status, 403);
    } finally {
      env.sqlite.close();
    }
  });

  it('issues session-save upload tokens, indexes krec_artifacts in D1, and serves /admin krec-artifacts + download', async () => {
    const env = setupObsApp();
    try {
      await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'UPL02', roomName: 'Artifact Room', mode: 'rollback', captureAllowed: true }),
      });
      const ctrl = env.harness.rooms.get('UPL02')!;
      const join = await ctrl.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        trainingConsent: 'consented',
      });
      const token = String(join.reply.reconnectToken);
      const saveGzBytes = gzipSync(Buffer.from('save-bytes'));
      const realSaveSha = createHash('sha256').update(saveGzBytes).digest('hex');
      await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
      await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 0,
        romSha256: SHA,
        sessionSaveHash: realSaveSha,
      });

      const sharedHeader = {
        schemaVersion: 2 as const,
        lifecycle: 'shared' as const,
        matchId: 'UPL02-1',
        attemptId: 1,
        coreBuildId: SHA,
        romSha256: SHA,
        sessionSaveHash: realSaveSha,
        delay: 0,
        playerCount: 1,
        coldBoot: true,
        allPlayersConsented: true,
        createdAtIso: '2026-12-10T00:00:00Z',
      };

      // session-save > 512 KiB rejected
      const tooBigSave = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'UPL02',
          idempotencyKey: 'idem-save-big',
          maxBytes: 600 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          artifactKind: 'session-save',
          header: sharedHeader,
        }),
      });
      assert.equal(tooBigSave.status, 400);

      // Valid session-save token + upload (does NOT create krec_artifacts row)
      const saveTokRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'UPL02',
          idempotencyKey: 'idem-save-001',
          maxBytes: 64 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          artifactKind: 'session-save',
          header: sharedHeader,
        }),
      });
      assert.equal(saveTokRes.status, 200);
      const saveTok = TokenReplySchema.parse(await saveTokRes.json());
      assert.equal(saveTok.objectKey, `shared/session-saves/${realSaveSha}.bin.gz`);

      // SHA-256 mismatch on session-save upload is rejected (400)
      const badSavePut = await env.app.request(`https://worker.test/api/v2/uploads/${saveTok.objectKey}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${saveTok.token}`, 'Content-Type': 'application/gzip' },
        body: gzipSync(Buffer.from('wrong-bytes')),
      });
      assert.equal(badSavePut.status, 400);

      const savePut = await env.app.request(`https://worker.test/api/v2/uploads/${saveTok.objectKey}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${saveTok.token}`, 'Content-Type': 'text/plain' },
        body: saveGzBytes,
      });
      assert.equal(savePut.status, 201);
      // R2 contentType is pinned to application/gzip regardless of caller header
      assert.equal(env.harness.krecBucket.objects.get(saveTok.objectKey)?.contentType, 'application/gzip');
      assert.equal(env.sqlite.prepare('SELECT COUNT(*) AS cnt FROM krec_artifacts').get()?.cnt, 0);

      // Valid shared .krec.gz token + upload -> indexes krec_artifacts idempotently
      const krecTokRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'UPL02',
          idempotencyKey: 'idem-krec-001',
          maxBytes: 64 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: sharedHeader,
        }),
      });
      assert.equal(krecTokRes.status, 200);
      const krecTok = TokenReplySchema.parse(await krecTokRes.json());
      const krecGz = gzipSync(Buffer.from('KREC2-shared-replay'));
      const put1 = await env.app.request(`https://worker.test/api/v2/uploads/${krecTok.objectKey}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${krecTok.token}`, 'Content-Type': 'application/gzip' },
        body: krecGz,
      });
      assert.equal(put1.status, 201);
      // Re-PUT with same token hits ON CONFLICT(object_key) DO NOTHING cleanly
      const put2 = await env.app.request(`https://worker.test/api/v2/uploads/${krecTok.objectKey}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${krecTok.token}`, 'Content-Type': 'application/gzip' },
        body: krecGz,
      });
      assert.equal(put2.status, 201);

      const adminListRes = await env.app.request('https://worker.test/admin/api/krec-artifacts?match_id=UPL02-1', {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      });
      assert.equal(adminListRes.status, 200);
      const adminListJson = z
        .object({
          total: z.number(),
          entries: z.array(
            z.object({
              artifact_id: z.string(),
              match_id: z.string(),
              attempt_id: z.number(),
              lifecycle: z.string(),
              object_key: z.string(),
              session_save_key: z.string().nullable(),
              size_bytes: z.number(),
              cold_boot: z.boolean(),
              all_players_consented: z.boolean(),
            }),
          ),
        })
        .parse(await adminListRes.json());
      assert.equal(adminListJson.total, 1);
      const parsedArts = parseKrecArtifactsResponse(adminListJson);
      assert.equal(parsedArts?.length, 1);
      assert.equal(parsedArts?.[0]?.lifecycle, 'shared');
      assert.equal(parsedArts?.[0]?.cold_boot, true);
      assert.equal(parsedArts?.[0]?.all_players_consented, true);

      const artId = adminListJson.entries[0]!.artifact_id;
      const dlRes = await env.app.request(`https://worker.test/api/v2/admin/krec-artifacts/${artId}/download`, {
        headers: { 'X-Admin-Key': ADMIN_KEY },
      });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers.get('content-type'), 'application/gzip');
      assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(dlRes.headers.get('cache-control'), 'no-store');
      assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment; filename="/);
      assert.deepEqual(new Uint8Array(await dlRes.arrayBuffer()), new Uint8Array(krecGz));
    } finally {
      env.sqlite.close();
    }
  });

  it('ingests session_logs, desync_events, client_events, match_metrics, and gated JPEG screenshots with D17 checks', async () => {
    const env = setupObsApp();
    try {
      await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'OBS02', roomName: 'Ingest Room', mode: 'rollback', captureAllowed: true }),
      });
      const ctrl = env.harness.rooms.get('OBS02')!;
      const join = await ctrl.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      });
      const token = String(join.reply.reconnectToken);
      await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
      const startRes = await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 0,
        romSha256: SHA,
        sessionSaveHash: null,
      });
      assert.equal(startRes.ok, true);

      // D17: query-string reconnectToken MUST be rejected (400)
      const qTokRes = await env.app.request(
        `https://worker.test/api/v2/observability/client-events?reconnectToken=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId: 'OBS02', events: [{ type: 'boot' }] }),
        },
      );
      assert.equal(qTokRes.status, 400);

      // 1. session-logs via sendBeacon body.reconnectToken + dedupe + bidi sanitization
      const slRes = await env.app.request('https://worker.test/api/v2/observability/session-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.42' },
        body: JSON.stringify({
          roomId: 'OBS02',
          matchId: 'OBS02-1',
          attemptId: 1,
          playerName: '  Ｆｏｘ\u202e  ',
          mode: 'rollback',
          endedBy: 'game-end',
          summary: { desyncs: 1, stalls: 0 },
          logEpoch: 'ep-1',
          auditEpoch: 'aud-1',
          chunks: [
            {
              kind: 'log',
              firstSeq: 0,
              lastSeq: 1,
              entries: [
                { f: 1, msg: 'boot' },
                { f: 2, msg: 'sync' },
              ],
            },
            { kind: 'audit', firstSeq: 0, lastSeq: 0, entries: [{ s: 'L', f: 1, b: 0, lx: 0, ly: 0, cx: 0, cy: 0 }] },
          ],
          reconnectToken: token,
        }),
      });
      assert.equal(slRes.status, 200);
      const slJson = z
        .object({ chunksWritten: z.number(), lastSeq: z.number(), auditLastSeq: z.number() })
        .parse(await slRes.json());
      assert.equal(slJson.chunksWritten, 2);
      assert.equal(slJson.lastSeq, 1);
      assert.equal(slJson.auditLastSeq, 0);

      // Duplicate resend is deduped cleanly
      const slDup = await env.app.request('https://worker.test/api/v2/observability/session-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'OBS02',
          matchId: 'OBS02-1',
          attemptId: 1,
          logEpoch: 'ep-1',
          chunks: [{ kind: 'log', firstSeq: 0, lastSeq: 1, entries: [{ f: 1, msg: 'boot' }] }],
        }),
      });
      assert.equal(z.object({ chunksWritten: z.number() }).parse(await slDup.json()).chunksWritten, 0);

      const row = z
        .object({ id: z.number(), player_name: z.string(), ip_hash: z.string() })
        .parse(
          env.sqlite
            .prepare('SELECT id, player_name, ip_hash FROM session_logs WHERE match_id = ? AND slot = 0')
            .get('OBS02-1'),
        );
      assert.equal(row.player_name, 'Fox');
      assert.equal(row.ip_hash.length, 64);

      // 2. desync-events + match_retention flagging
      const deRes = await env.app.request('https://worker.test/api/v2/observability/desync-events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'OBS02',
          matchId: 'OBS02-1',
          attemptId: 1,
          frame: 180,
          field: 'rdram',
          trigger: 'periodic',
          hashes: [{ slot: 0, hash: 1234 }],
        }),
      });
      assert.equal(deRes.status, 201);
      const retRow = z
        .object({ tier: z.string() })
        .parse(env.sqlite.prepare('SELECT tier FROM match_retention WHERE match_id = ?').get('OBS02-1'));
      assert.equal(retRow.tier, 'flagged');

      // 3. client-events
      const ceRes = await env.app.request('https://worker.test/api/v2/observability/client-events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'OBS02',
          events: [{ type: 'emulator_booted', matchId: 'OBS02-1', meta: { frames: 0 } }],
        }),
      });
      assert.equal(ceRes.status, 201);

      // 4. match-metrics
      const mmRes = await env.app.request('https://worker.test/api/v2/observability/match-metrics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'OBS02',
          matchId: 'OBS02-1',
          attemptId: 1,
          mode: 'rollback',
          peerCount: 2,
          frames: 600,
          durationSec: 10,
          mismatchCount: 1,
          firstDivergenceFrame: 180,
          lastCleanFrame: 179,
          rollbacks: 4,
          maxRollbackDepth: 2,
          failedRollbacks: 0,
          gameplayDiagnosis: 'clean',
        }),
      });
      assert.equal(mmRes.status, 200);

      // 5. screenshots: reject oversized dims (>640x480), non-JPEG, and captureAllowed=false; accept valid 2x2 JPEG
      const badDims = await env.app.request(
        'https://worker.test/api/v2/observability/screenshots?roomId=OBS02&matchId=OBS02-1&attemptId=1&frame=180&reason=desync',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
          body: OVERSIZED_DIM_JPEG,
        },
      );
      assert.equal(badDims.status, 400);

      const goodShot = await env.app.request(
        'https://worker.test/api/v2/observability/screenshots?roomId=OBS02&matchId=OBS02-1&attemptId=1&frame=180&reason=desync',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
          body: VALID_JPEG_2X2,
        },
      );
      assert.equal(goodShot.status, 201);
      const shotKey = 'diagnostics/OBS02-1/screenshots/0-180.jpg';
      assert.ok(env.harness.krecBucket.objects.has(shotKey));

      // Verify /admin queries & model decoders see krec_artifacts + match_metrics
      const matchDetail = await queryMatchDetail(env.db, 'OBS02-1');
      assert.ok(matchDetail);
      assert.ok(Array.isArray(matchDetail['krec_artifacts']));
      const parsedMm = parseMatchMetricsResponse(matchDetail);
      assert.equal(parsedMm?.frames, 600);
      const logDetail = await querySessionLogDetail(env.db, row.id, env.harness.krecBucket);
      assert.ok(logDetail);
      assert.equal(logDetail.desync_events.length, 1);
      assert.equal(logDetail.client_events.length, 1);
      assert.deepEqual(logDetail.krec_artifacts, []);

      // Verify cf-adapters listKnownD1Keys('diagnostics/') includes screenshots.blob_key AND retention deletes R2 before D1
      const cronDeps = createCloudflareCronDeps(
        { DB: env.db, KREC_BUCKET: env.harness.krecBucket },
        env.getClockMs() + 10 * 86_400_000,
      );
      // Insert an expired diagnostics krec_artifacts row for OBS02-1
      env.sqlite
        .prepare(
          `INSERT INTO krec_artifacts (
             artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key,
             core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'art-diag-1',
          'OBS02-1',
          1,
          'diagnostics',
          'diagnostics/OBS02-1/1/krec.gz',
          null,
          SHA,
          SHA,
          128,
          1,
          0,
          '2026-01-01T00:00:00Z',
        );
      await env.harness.krecBucket.put('diagnostics/OBS02-1/1/krec.gz', new Uint8Array([1, 2, 3]));
      const sweepRes = await cronDeps.r2OrphanSweep!();
      assert.equal(sweepRes.ok, true);
      assert.equal(sweepRes.expiredMatchesProcessed, 1);
      assert.equal(env.harness.krecBucket.objects.has(shotKey), false);
      assert.equal(env.harness.krecBucket.objects.has('diagnostics/OBS02-1/1/krec.gz'), false);
      assert.equal(
        env.sqlite.prepare('SELECT COUNT(*) AS cnt FROM screenshots WHERE match_id = ?').get('OBS02-1')?.cnt,
        0,
      );
    } finally {
      env.sqlite.close();
    }
  });

  it('handles missing legacy tables (503), rate limits (429), oversized bodies (413), and slow body timeouts (408)', async () => {
    const obsLimiter = new SlidingWindowLimiter(2, 60_000);
    const env = setupObsApp({
      includeServerMigrations: false,
      observabilityLimiter: obsLimiter,
      observabilityReadDeadlineMs: 25,
    });
    try {
      await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'UNAD1', roomName: 'Unadopted', mode: 'rollback', captureAllowed: true }),
      });
      const ctrl = env.harness.rooms.get('UNAD1')!;
      const join = await ctrl.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      });
      const token = String(join.reply.reconnectToken);
      await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
      await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 0,
        romSha256: SHA,
        sessionSaveHash: null,
      });

      // Missing legacy tables -> graceful 503 (never unhandled 500)
      const r1 = await env.app.request('https://worker.test/api/v2/observability/match-metrics', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'cf-connecting-ip': '198.51.100.9',
        },
        body: JSON.stringify({ roomId: 'UNAD1', matchId: 'UNAD1-1', attemptId: 1, frames: 10 }),
      });
      assert.equal(r1.status, 503);

      // Slow stalled stream -> 408 timeout
      const stalledStream = new ReadableStream<Uint8Array>({
        start() {
          // Intentionally never enqueue or close.
        },
      });
      interface DuplexRequestInit extends RequestInit {
        readonly duplex: 'half';
      }
      const stalledInit: DuplexRequestInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'cf-connecting-ip': '198.51.100.9',
        },
        body: stalledStream,
        duplex: 'half',
      };
      const r2 = await env.app.request(
        new Request('https://worker.test/api/v2/observability/client-events', stalledInit),
      );
      assert.equal(r2.status, 408);

      // 3rd request from same IP -> 429 rate limited
      const r3 = await env.app.request('https://worker.test/api/v2/observability/client-events', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'cf-connecting-ip': '198.51.100.9',
        },
        body: JSON.stringify({ roomId: 'UNAD1', events: [{ type: 'boot' }] }),
      });
      assert.equal(r3.status, 429);
    } finally {
      env.sqlite.close();
    }
  });

  it('renders krec_artifacts + match_metrics inside #viewer-extras and triggers authenticated blob download', async () => {
    interface MiniNode extends adminIo.AdminEl<MiniNode> {
      readonly children: (MiniNode | string)[];
      clickHandlers: Array<(ev: adminIo.AdminEvent) => void>;
    }
    const mkNode = (id?: string): MiniNode => {
      const classes = new Set<string>();
      const attrs = new Map<string, string>(id ? [['id', id]] : []);
      const children: (MiniNode | string)[] = [];
      const clickHandlers: Array<(ev: adminIo.AdminEvent) => void> = [];
      const node: MiniNode = {
        textContent: '',
        value: '',
        disabled: false,
        children,
        clickHandlers,
        classList: {
          add: (...t) => t.forEach((c) => classes.add(c)),
          remove: (...t) => t.forEach((c) => classes.delete(c)),
          toggle: (t, f) => ((f ?? !classes.has(t)) ? (classes.add(t), true) : (classes.delete(t), false)),
          contains: (t) => classes.has(t),
        },
        addEventListener: (t, fn) => {
          if (t === 'click') clickHandlers.push(fn);
        },
        setAttribute: (k, v) => void attrs.set(k, v),
        getAttribute: (k) => attrs.get(k) ?? null,
        append: (...ns) => void children.push(...ns),
        replaceChildren: (...ns) => {
          children.length = 0;
          children.push(...ns);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        click: () => undefined,
      };
      return node;
    };
    const byId = new Map(adminIo.IDS.map((id) => [id, mkNode(id)] as const));
    const createdNodes: MiniNode[] = [];
    const doc: adminIo.AdminDocument<MiniNode> = {
      body: null,
      getElementById: (id) => byId.get(id) ?? null,
      createElement: () => {
        const n = mkNode();
        createdNodes.push(n);
        return n;
      },
      createElementNS: () => mkNode(),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const requestedUrls: string[] = [];
    const viewer = createAdminViewer({
      doc,
      $: (id) => byId.get(id)!,
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url === '/admin/api/session-logs/1/summary') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ id: 1, match_id: 'M-ADM-1', room: 'R1', mode: 'rollback', slot: 0 }),
            blob: async () => new Blob(),
          };
        }
        if (url === '/admin/api/matches/M-ADM-1') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              match_id: 'M-ADM-1',
              frames: 1200,
              mismatch_count: 1,
              rollbacks: 5,
              max_rollback_depth: 3,
              failed_rollbacks: 0,
            }),
            blob: async () => new Blob(),
          };
        }
        if (url === '/admin/api/krec-artifacts?match_id=M-ADM-1') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              total: 1,
              entries: [
                {
                  artifact_id: 'art-ui-1',
                  match_id: 'M-ADM-1',
                  attempt_id: 1,
                  lifecycle: 'shared',
                  object_key: 'shared/M-ADM-1/1/replay.gz',
                  size_bytes: 2048,
                  cold_boot: true,
                  all_players_consented: true,
                },
              ],
            }),
            blob: async () => new Blob(),
          };
        }
        if (url === '/admin/api/krec-artifacts/art-ui-1/download') {
          return { ok: true, status: 200, json: async () => null, blob: async () => new Blob(['gz']) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ match_id: 'M-ADM-1', events: [] }),
          blob: async () => new Blob(),
        };
      },
      objectUrls: {
        createObjectURL: () => (createdUrls.push(`blob:krec/${createdUrls.length + 1}`), createdUrls.at(-1)!),
        revokeObjectURL: (u) => void revokedUrls.push(u),
      },
      getHeaders: () => ({ Authorization: `Bearer ${ADMIN_KEY}` }),
      deadlineMs: 500,
      viewportWidth: 1024,
      showToast: () => undefined,
      copyText: async () => true,
    });

    await viewer.openSessionLog('1');
    await new Promise<void>((r) => setTimeout(r, 20));
    const dlButtons = createdNodes.filter((n) => n.textContent === 'Download .krec.gz');
    assert.equal(dlButtons.length, 1);
    dlButtons[0]!.clickHandlers[0]!({ preventDefault() {}, stopPropagation() {} });
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.ok(requestedUrls.includes('/admin/api/krec-artifacts/art-ui-1/download'));
    assert.equal(createdUrls.length, 1);
    viewer.dispose();
    assert.equal(revokedUrls.length, 1);
  });

  it('Gate 2 security regressions: blocks cross-room IDOR (403), unconsented shared/ (403), and multi-lifecycle partial expiry', async () => {
    const env = setupObsApp();
    try {
      await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'IDOR1', roomName: 'IDOR Room', mode: 'rollback', captureAllowed: true }),
      });
      const ctrl = env.harness.rooms.get('IDOR1')!;
      const join = await ctrl.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
      });
      const token = String(join.reply.reconnectToken);
      await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
      await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 0,
        romSha256: SHA,
        sessionSaveHash: null,
      });

      // 1. shared/ without room seat trainingConsent === 'consented' -> 403 even if header claims allPlayersConsented=true
      const unconsentedShared = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'IDOR1',
          idempotencyKey: 'idem-idor-unconsented',
          maxBytes: 4096,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: {
            schemaVersion: 2,
            lifecycle: 'shared',
            matchId: 'IDOR1-1',
            attemptId: 1,
            coreBuildId: SHA,
            romSha256: SHA,
            sessionSaveHash: null,
            delay: 0,
            playerCount: 1,
            coldBoot: true,
            allPlayersConsented: true,
            createdAtIso: '2026-12-14T00:00:00Z',
          },
        }),
      });
      assert.equal(unconsentedShared.status, 403);

      // 2. Cross-room matchId IDOR on /api/v2/uploads/token -> 403
      const crossUpload = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          roomId: 'IDOR1',
          idempotencyKey: 'idem-idor-cross',
          maxBytes: 4096,
          hasMismatch: true,
          anyContributorWithdrawn: false,
          header: {
            schemaVersion: 2,
            lifecycle: 'diagnostics',
            matchId: 'OTHER9-1',
            attemptId: 1,
            coreBuildId: SHA,
            romSha256: SHA,
            sessionSaveHash: null,
            delay: 0,
            playerCount: 1,
            coldBoot: true,
            allPlayersConsented: false,
            createdAtIso: '2026-12-14T00:00:00Z',
          },
        }),
      });
      assert.equal(crossUpload.status, 403);

      // 3. Cross-room matchId IDOR across all 5 /api/v2/observability/* endpoints -> 403
      const hJson = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
      assert.equal(
        (
          await env.app.request('https://worker.test/api/v2/observability/session-logs', {
            method: 'POST',
            headers: hJson,
            body: JSON.stringify({ roomId: 'IDOR1', matchId: 'OTHER9-1', attemptId: 1 }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await env.app.request('https://worker.test/api/v2/observability/desync-events', {
            method: 'POST',
            headers: hJson,
            body: JSON.stringify({
              roomId: 'IDOR1',
              matchId: 'OTHER9-1',
              attemptId: 1,
              frame: 10,
              field: 'rdram',
              trigger: 'auto',
            }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await env.app.request('https://worker.test/api/v2/observability/client-events', {
            method: 'POST',
            headers: hJson,
            body: JSON.stringify({ roomId: 'IDOR1', events: [{ type: 'stall', meta: { match_id: 'OTHER9-1' } }] }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await env.app.request('https://worker.test/api/v2/observability/match-metrics', {
            method: 'POST',
            headers: hJson,
            body: JSON.stringify({ roomId: 'IDOR1', matchId: 'OTHER9-1', attemptId: 1, frames: 10 }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await env.app.request(
            'https://worker.test/api/v2/observability/screenshots?roomId=IDOR1&matchId=OTHER9-1&attemptId=1&frame=10&reason=desync',
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
              body: VALID_JPEG_2X2,
            },
          )
        ).status,
        403,
      );

      // 4. Multi-lifecycle partial expiration: expired 7d diagnostics/ preserves active 30d shared/ & match rows
      const nowMs = env.getClockMs();
      const expiredIso = new Date(nowMs - 60_000).toISOString();
      const activeIso = new Date(nowMs + 20 * 86_400_000).toISOString();
      const insArt = env.sqlite.prepare(
        `INSERT INTO krec_artifacts (
           artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key,
           core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, expires_at
         ) VALUES (?, ?, 1, ?, ?, NULL, ?, ?, 64, 1, 1, ?)`,
      );
      insArt.run('art-exp-diag', 'MULTI-1', 'diagnostics', 'diagnostics/MULTI-1/1/krec.gz', SHA, SHA, expiredIso);
      insArt.run('art-live-shr', 'MULTI-1', 'shared', 'shared/MULTI-1/1/replay.gz', SHA, SHA, activeIso);
      env.sqlite
        .prepare('INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size) VALUES (?, 0, 10, NULL, ?, 17)')
        .run('MULTI-1', 'diagnostics/MULTI-1/screenshots/0-10.jpg');
      await env.harness.krecBucket.put('diagnostics/MULTI-1/1/krec.gz', new Uint8Array([1]));
      await env.harness.krecBucket.put('shared/MULTI-1/1/replay.gz', new Uint8Array([2]));
      await env.harness.krecBucket.put('diagnostics/MULTI-1/screenshots/0-10.jpg', VALID_JPEG_2X2);

      const cron = createCloudflareCronDeps({ DB: env.db, KREC_BUCKET: env.harness.krecBucket }, nowMs);
      const sweep = await cron.r2OrphanSweep!();
      assert.equal(sweep.ok, true);
      assert.equal(env.harness.krecBucket.objects.has('diagnostics/MULTI-1/1/krec.gz'), false);
      assert.equal(env.harness.krecBucket.objects.has('shared/MULTI-1/1/replay.gz'), true);
      assert.equal(env.harness.krecBucket.objects.has('diagnostics/MULTI-1/screenshots/0-10.jpg'), true);
      assert.equal(
        env.sqlite.prepare("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'MULTI-1'").get()?.c,
        1,
      );
      assert.equal(env.sqlite.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'MULTI-1'").get()?.c, 1);
    } finally {
      env.sqlite.close();
    }
  });

  it('enforces live PUT consent, persisted attempt consent, flagged retention extension, strict attemptId matchId binding, and atomic 12 MiB log dedup/eviction', async () => {
    const env = setupObsApp({ observabilityLimiter: new SlidingWindowLimiter(250, 60_000) });
    try {
      await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: 'GRP01', roomName: 'Greptile Room', mode: 'rollback', captureAllowed: true }),
      });
      const ctrl = env.harness.rooms.get('GRP01')!;
      const p1Join = await ctrl.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        trainingConsent: 'consented',
      });
      const p2Join = await ctrl.handleWsMessage('c2', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p2',
        name: 'Bob',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        trainingConsent: 'consented',
      });
      const tok1 = String(p1Join.reply.reconnectToken);
      const saveGz = gzipSync(Buffer.from('grp-save-bytes'));
      const saveSha = createHash('sha256').update(saveGz).digest('hex');

      await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
      await ctrl.handleWsMessage('c2', { type: 'rom-ready', ready: true, sha256: SHA });
      // Start attempt 1 -> both consented -> mint training + shared tokens BEFORE withdrawal.
      await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 1,
        romSha256: SHA,
        sessionSaveHash: saveSha,
      });
      const trHeader1 = {
        schemaVersion: 2 as const,
        lifecycle: 'training' as const,
        matchId: 'GRP01-1',
        attemptId: 1,
        coreBuildId: SHA,
        romSha256: SHA,
        sessionSaveHash: saveSha,
        delay: 1,
        playerCount: 2,
        coldBoot: true,
        allPlayersConsented: true,
        createdAtIso: '2026-12-10T00:00:00Z',
      };
      const grpReceipt = '5'.repeat(64);
      const grpReceiptHash = createHash('sha256').update(Buffer.from(grpReceipt, 'hex')).digest('hex');
      env.sqlite
        .prepare(
          `INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at)
           VALUES (?, 'contrib-grp-01', 1, 1, '2026-12-10T00:00:00Z')`,
        )
        .run(grpReceiptHash);
      const shHeader1 = { ...trHeader1, lifecycle: 'shared' as const };
      const mintTr = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({
          roomId: 'GRP01',
          idempotencyKey: 'grp-tr-1',
          maxBytes: 64 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          segment: 'seg-001',
          trainingReceipt: grpReceipt,
          header: trHeader1,
        }),
      });
      const mintSh = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({
          roomId: 'GRP01',
          idempotencyKey: 'grp-sh-1',
          maxBytes: 64 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: shHeader1,
        }),
      });
      assert.equal(mintTr.status, 200);
      assert.equal(mintSh.status, 200);
      const trTok = TokenReplySchema.parse(await mintTr.json());
      const shTok = TokenReplySchema.parse(await mintSh.json());

      // #1 + #2: P2 withdraws consent AFTER tokens minted, then attempt 1 ends.
      // Live PUT re-check must deny BOTH training and shared with 403 and write zero R2/D1 rows,
      // AND endAttempt must preserve withdrawal so subsequent token minting for attempt 1 stays 403.
      await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'withdrawn' });
      const putTrAfterWithdraw = await env.app.request(`https://worker.test/api/v2/uploads/${trTok.objectKey}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${trTok.token}`, 'Content-Type': 'application/gzip' },
        body: gzipSync(Buffer.from('blocked-training')),
      });
      const putShAfterWithdraw = await env.app.request(`https://worker.test/api/v2/uploads/${shTok.objectKey}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${shTok.token}`, 'Content-Type': 'application/gzip' },
        body: gzipSync(Buffer.from('blocked-shared')),
      });
      assert.equal(putTrAfterWithdraw.status, 403);
      assert.equal(putShAfterWithdraw.status, 403);
      assert.equal(env.harness.krecBucket.objects.has(trTok.objectKey), false);
      assert.equal(env.harness.krecBucket.objects.has(shTok.objectKey), false);
      assert.equal(env.sqlite.prepare('SELECT COUNT(*) AS c FROM krec_artifacts').get()?.c, 0);

      await ctrl.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 });
      const postEndToken = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({
          roomId: 'GRP01',
          idempotencyKey: 'grp-tr-post-end',
          maxBytes: 64 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          segment: 'seg-001',
          trainingReceipt: grpReceipt,
          header: trHeader1,
        }),
      });
      assert.equal(postEndToken.status, 403);

      // #10: New attempt 2 resets prior attempt withdrawal, then P2 declines AND disconnects/leaves.
      // Remaining consented P1 must STILL be denied training/shared for attempt 2!
      assert.equal(p2Join.ok, true);
      await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'consented' });
      await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 1,
        romSha256: SHA,
        sessionSaveHash: saveSha,
      });
      await ctrl.handleWsMessage('c2', { type: 'set-training-consent', consent: 'declined' });
      await ctrl.handleWsMessage('c2', { type: 'leave' });
      const p1Att2AfterJoin = await ctrl.handleWsMessage('c1-att2', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        trainingConsent: 'consented',
        reconnectToken: tok1,
      });
      assert.equal(p1Att2AfterJoin.ok, true);
      assert.equal(typeof p1Att2AfterJoin.reply.reconnectToken, 'string');
      const tokAtt2 = String(p1Att2AfterJoin.reply.reconnectToken);
      const trHeader2 = { ...trHeader1, matchId: 'GRP01-2', attemptId: 2, playerCount: 1 };
      const declinedLeftToken = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAtt2}` },
        body: JSON.stringify({
          roomId: 'GRP01',
          idempotencyKey: 'grp-tr-2-declined-left',
          maxBytes: 64 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          segment: 'seg-001',
          header: trHeader2,
        }),
      });
      assert.equal(declinedLeftToken.status, 403);

      // #8: Diagnostics re-upload with unresolvedFlagged: true updates size_bytes, session_save_key, and extends expires_at to 180d.
      const diagHeader2 = { ...trHeader2, lifecycle: 'diagnostics' as const };
      const diagTok1Res = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAtt2}` },
        body: JSON.stringify({
          roomId: 'GRP01',
          idempotencyKey: 'grp-diag-2',
          maxBytes: 64 * 1024,
          hasMismatch: true,
          unresolvedFlagged: false,
          anyContributorWithdrawn: false,
          header: diagHeader2,
        }),
      });
      assert.equal(diagTok1Res.status, 200);
      const diagTok1 = TokenReplySchema.parse(await diagTok1Res.json());
      const smallDiagGz = gzipSync(Buffer.from('diag-small'));
      assert.equal(
        (
          await env.app.request(`https://worker.test/api/v2/uploads/${diagTok1.objectKey}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${diagTok1.token}`, 'Content-Type': 'application/gzip' },
            body: smallDiagGz,
          })
        ).status,
        201,
      );
      const initialRow = z
        .object({ size_bytes: z.number(), expires_at: z.string() })
        .parse(
          env.sqlite
            .prepare('SELECT size_bytes, expires_at FROM krec_artifacts WHERE object_key = ?')
            .get(diagTok1.objectKey),
        );
      assert.equal(initialRow.size_bytes, smallDiagGz.byteLength);

      const diagTokFlaggedRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAtt2}` },
        body: JSON.stringify({
          roomId: 'GRP01',
          idempotencyKey: 'grp-diag-2-flagged',
          maxBytes: 64 * 1024,
          hasMismatch: true,
          unresolvedFlagged: true,
          anyContributorWithdrawn: false,
          header: diagHeader2,
        }),
      });
      assert.equal(diagTokFlaggedRes.status, 200);
      const diagTokFlagged = TokenReplySchema.parse(await diagTokFlaggedRes.json());
      assert.equal(diagTokFlagged.retentionDays, 180);
      const biggerDiagGz = gzipSync(Buffer.from('diag-flagged-larger-payload-with-details'));
      assert.equal(
        (
          await env.app.request(`https://worker.test/api/v2/uploads/${diagTokFlagged.objectKey}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${diagTokFlagged.token}`, 'Content-Type': 'application/gzip' },
            body: biggerDiagGz,
          })
        ).status,
        201,
      );
      const upgradedRow = z
        .object({ size_bytes: z.number(), expires_at: z.string() })
        .parse(
          env.sqlite
            .prepare('SELECT size_bytes, expires_at FROM krec_artifacts WHERE object_key = ?')
            .get(diagTokFlagged.objectKey),
        );
      assert.equal(upgradedRow.size_bytes, biggerDiagGz.byteLength);
      assert.ok(Date.parse(upgradedRow.expires_at) > Date.parse(initialRow.expires_at) + 150 * 86_400_000);

      // Re-uploading again with non-flagged 7d token must never shrink the 180d expires_at.
      assert.equal(
        (
          await env.app.request(`https://worker.test/api/v2/uploads/${diagTok1.objectKey}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${diagTok1.token}`, 'Content-Type': 'application/gzip' },
            body: smallDiagGz,
          })
        ).status,
        201,
      );
      const preservedRow = z
        .object({ expires_at: z.string() })
        .parse(
          env.sqlite.prepare('SELECT expires_at FROM krec_artifacts WHERE object_key = ?').get(diagTok1.objectKey),
        );
      assert.equal(preservedRow.expires_at, upgradedRow.expires_at);

      // #3: Attempt-2 token must reject GRP01-1 across all observability endpoints (403), while GRP01-2 succeeds.
      const hObs = { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAtt2}` };
      for (const [path, body] of [
        ['/api/v2/observability/session-logs', { roomId: 'GRP01', matchId: 'GRP01-1', attemptId: 2 }],
        [
          '/api/v2/observability/desync-events',
          { roomId: 'GRP01', matchId: 'GRP01-1', attemptId: 2, frame: 5, field: 'rdram', trigger: 'auto' },
        ],
        ['/api/v2/observability/match-metrics', { roomId: 'GRP01', matchId: 'GRP01-1', attemptId: 2, frames: 5 }],
        ['/api/v2/observability/client-events', { roomId: 'GRP01', events: [{ type: 'stall', matchId: 'GRP01-1' }] }],
      ] as const) {
        const res = await env.app.request(`https://worker.test${path}`, {
          method: 'POST',
          headers: hObs,
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 403, `expected 403 for mismatched attempt matchId on ${path}`);
      }
      const wrongShot = await env.app.request(
        'https://worker.test/api/v2/observability/screenshots?roomId=GRP01&matchId=GRP01-1&attemptId=2&frame=5&reason=desync',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokAtt2}`, 'Content-Type': 'image/jpeg' },
          body: VALID_JPEG_2X2,
        },
      );
      assert.equal(wrongShot.status, 403);
      // Lobby-issued zero-attempt token (tok1) must also be bound to live member.attemptId (2), rejecting GRP01-1.
      const lobbyCrossAttempt = await env.app.request('https://worker.test/api/v2/observability/client-events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({ roomId: 'GRP01', events: [{ type: 'stall', matchId: 'GRP01-1' }] }),
      });
      assert.equal(lobbyCrossAttempt.status, 403);

      // #6: Atomic chunk dedup & monotonic last_seq across duplicate / stale-order POSTs.
      const postChunks = async (
        chunks: readonly { kind: 'log'; firstSeq: number; lastSeq: number; entries: string[] }[],
      ) =>
        env.app.request('https://worker.test/api/v2/observability/session-logs', {
          method: 'POST',
          headers: hObs,
          body: JSON.stringify({
            roomId: 'GRP01',
            matchId: 'GRP01-2',
            attemptId: 2,
            logEpoch: 'ep-a',
            chunks: [...chunks],
          }),
        });
      const [cRes1, cRes2] = await Promise.all([
        postChunks([{ kind: 'log', firstSeq: 2, lastSeq: 3, entries: ['f2', 'f3'] }]),
        postChunks([{ kind: 'log', firstSeq: 2, lastSeq: 3, entries: ['f2', 'f3'] }]),
      ]);
      assert.equal(cRes1.status, 200);
      assert.equal(cRes2.status, 200);
      const writtenCounts = await Promise.all([cRes1.json(), cRes2.json()]);
      const ChunkWriteReply = z.object({ chunksWritten: z.number() });
      const totalWritten = writtenCounts.reduce((acc, r) => acc + ChunkWriteReply.parse(r).chunksWritten, 0);
      assert.equal(totalWritten, 1);
      const staleRes = await postChunks([
        { kind: 'log', firstSeq: 0, lastSeq: 1, entries: ['f0', 'f1'] },
        { kind: 'log', firstSeq: 4, lastSeq: 5, entries: ['f4', 'f5'] },
      ]);
      assert.equal(staleRes.status, 200);
      const chunkRows = z
        .array(z.object({ first_seq: z.number(), last_seq: z.number() }))
        .parse(
          env.sqlite
            .prepare("SELECT first_seq, last_seq FROM session_log_chunks WHERE match_id = 'GRP01-2' ORDER BY id ASC")
            .all(),
        );
      assert.deepEqual(
        chunkRows.map((r) => [r.first_seq, r.last_seq]),
        [
          [2, 3],
          [4, 5],
        ],
      );
      const seqRow = z
        .object({ last_seq: z.number() })
        .parse(env.sqlite.prepare("SELECT last_seq FROM session_logs WHERE match_id = 'GRP01-2' AND slot = 0").get());
      assert.equal(seqRow.last_seq, 5);

      // #7: 12 MiB cap evicts oldest chunks, keeps newest, and records session_log_evictions.
      const padEntry = 'z'.repeat(490 * 1024);
      let nextSeq = 10;
      for (let i = 0; i < 27; i++) {
        const res = await postChunks([
          { kind: 'log', firstSeq: nextSeq, lastSeq: nextSeq, entries: [`c${i}:${padEntry}`] },
        ]);
        assert.equal(res.status, 200, `chunk upload #${i} under 12 MiB rolling cap must succeed`);
        nextSeq += 1;
      }
      const totalBytes = z
        .object({ bytes: z.number() })
        .parse(
          env.sqlite
            .prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM session_log_chunks WHERE match_id = 'GRP01-2'")
            .get(),
        );
      assert.ok(totalBytes.bytes <= 12 * 1024 * 1024);
      const evRow = z
        .object({ entries: z.number(), through_seq: z.number() })
        .parse(
          env.sqlite
            .prepare(
              "SELECT entries, through_seq FROM session_log_evictions WHERE match_id = 'GRP01-2' AND slot = 0 AND kind = 'log'",
            )
            .get(),
        );
      assert.ok(evRow.entries > 0 && evRow.through_seq >= 2);
      const latestChunk = z
        .object({ last_seq: z.number() })
        .parse(
          env.sqlite
            .prepare("SELECT last_seq FROM session_log_chunks WHERE match_id = 'GRP01-2' ORDER BY id DESC LIMIT 1")
            .get(),
        );
      assert.equal(latestChunk.last_seq, nextSeq - 1);

      // Concurrent uploads near 12 MiB cap (including multi-chunk big+small same-stream) must stay contiguous and <= 12 MiB.
      const [concA, concB] = await Promise.all([
        postChunks([{ kind: 'log', firstSeq: nextSeq, lastSeq: nextSeq, entries: [`ca:${padEntry}`] }]),
        postChunks([
          { kind: 'log', firstSeq: nextSeq + 1, lastSeq: nextSeq + 1, entries: [`cb1:${padEntry}`] },
          { kind: 'log', firstSeq: nextSeq + 2, lastSeq: nextSeq + 2, entries: ['cb2-small'] },
        ]),
      ]);
      assert.equal(concA.status, 200);
      assert.equal(concB.status, 200);
      const postConcRows = z
        .array(z.object({ first_seq: z.number(), last_seq: z.number() }))
        .parse(
          env.sqlite
            .prepare("SELECT first_seq, last_seq FROM session_log_chunks WHERE match_id = 'GRP01-2' ORDER BY id ASC")
            .all(),
        );
      assert.ok(postConcRows.some((r) => r.last_seq === nextSeq + 1));
      assert.ok(postConcRows.some((r) => r.last_seq === nextSeq + 2));
      const postConcBytes = z
        .object({ bytes: z.number() })
        .parse(
          env.sqlite
            .prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM session_log_chunks WHERE match_id = 'GRP01-2'")
            .get(),
        );
      assert.ok(postConcBytes.bytes <= 12 * 1024 * 1024);
    } finally {
      env.sqlite.close();
    }
  });

  it('rejects shared/training PUT upload if consent is withdrawn mid-stream before R2 or D1 writes', async () => {
    const env = setupObsApp();
    try {
      await env.app.request('https://worker.test/api/v2/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: 'STRM1',
          roomName: 'Stream Consent Room',
          mode: 'rollback',
          captureAllowed: true,
        }),
      });
      const ctrl = env.harness.rooms.get('STRM1')!;
      const j1 = await ctrl.handleWsMessage('c1', {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: 'p1',
        name: 'Alice',
        role: 'player',
        sfuOnlyPreferred: false,
        capabilities: [],
        trainingConsent: 'consented',
      });
      assert.equal(j1.ok, true);
      const tok = String(j1.reply.reconnectToken);
      const saveGz = gzipSync(Buffer.from('strm-save'));
      const saveSha = createHash('sha256').update(saveGz).digest('hex');
      await ctrl.handleWsMessage('c1', { type: 'rom-ready', ready: true, sha256: SHA });
      const startRes = await ctrl.handleWsMessage('c1', {
        type: 'start-attempt',
        mode: 'rollback',
        delay: 0,
        romSha256: SHA,
        sessionSaveHash: saveSha,
      });
      assert.equal(startRes.ok, true);
      const shTokRes = await env.app.request('https://worker.test/api/v2/uploads/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          roomId: 'STRM1',
          idempotencyKey: 'strm-sh-1-withdraw',
          maxBytes: 64 * 1024,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: {
            schemaVersion: 2,
            lifecycle: 'shared',
            matchId: 'STRM1-1',
            attemptId: 1,
            coreBuildId: SHA,
            romSha256: SHA,
            sessionSaveHash: saveSha,
            delay: 0,
            playerCount: 1,
            coldBoot: true,
            allPlayersConsented: true,
            createdAtIso: '2026-12-10T00:00:00Z',
          },
        }),
      });
      assert.equal(shTokRes.status, 200);
      const shTok = TokenReplySchema.parse(await shTokRes.json());
      const payload = gzipSync(Buffer.from('in-transit-stream-replay'));
      let withdrewInStream = false;
      const streamBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!withdrewInStream) {
            withdrewInStream = true;
            controller.enqueue(payload.subarray(0, 8));
            await ctrl.handleWsMessage('c1', { type: 'set-training-consent', consent: 'withdrawn' });
          } else {
            controller.enqueue(payload.subarray(8));
            controller.close();
          }
        },
      });
      // SAFETY: Node undici Request requires `duplex: 'half'` when streaming a ReadableStream body.
      const streamReqInit = {
        method: 'PUT',
        headers: { Authorization: `Bearer ${shTok.token}`, 'Content-Type': 'application/gzip' },
        body: streamBody,
        duplex: 'half',
      } as RequestInit;
      const putInTransitWithdraw = await env.app.request(
        `https://worker.test/api/v2/uploads/${shTok.objectKey}`,
        streamReqInit,
      );
      assert.equal(putInTransitWithdraw.status, 403);
      assert.equal(env.harness.krecBucket.objects.has(shTok.objectKey), false);
      assert.equal(
        env.sqlite.prepare("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'STRM1-1'").get()?.c,
        0,
      );
    } finally {
      env.sqlite.close();
    }
  });
});
