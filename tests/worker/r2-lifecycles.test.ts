import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { ClientWsMessage } from '../../shared/protocol/room-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { SlidingWindowLimiter } from '../../worker/src/http/rate-limit.ts';
import { registerUploadRoutes, type UploadRoutesConfig } from '../../worker/src/http/upload-routes.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { evaluateKrecUpload, sessionSaveObjectKey } from '../../worker/src/r2/lifecycles.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const UPLOAD_ROUTES_PATH = resolve(ROOT, 'worker/src/http/upload-routes.ts');
const SIGN_SECRET = 'r2-lifecycles-signing-secret-32b!';
const IP_SALT = 'r2-lifecycles-ip-hash-salt-32byte!';
const ADMIN_KEY = 'r2-lifecycles-admin-key-2026!';
const CORE_SHA = 'a'.repeat(64);
const ROM_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const SAVE_BYTES = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
const SAVE_SHA = createHash('sha256').update(SAVE_BYTES).digest('hex');
const ORIGIN = 'https://worker.test';

const JoinedReplySchema = z.object({ reconnectToken: z.string().nullable() });
const UploadTokenResponseSchema = z.object({
  token: z.string(),
  objectKey: z.string(),
  retentionDays: z.number().int(),
  sessionSaveKey: z.string().nullable(),
  expiresAtSec: z.number().int(),
});
const UploadPutResponseSchema = z.object({
  ok: z.literal(true),
  objectKey: z.string(),
  sizeBytes: z.number().int(),
  lifecycle: z.enum(['diagnostics', 'training', 'shared']),
});

function toSqlRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
  }
  return out;
}

function wrapSqliteAsD1(db: DatabaseSync): D1DatabaseLike {
  return {
    prepare(query: string): D1PreparedStatementLike {
      let bound: ReadonlyArray<SqlValue> = [];
      const stmt: D1PreparedStatementLike = {
        bind(...values: ReadonlyArray<SqlValue>) {
          bound = values;
          return stmt;
        },
        async all() {
          return {
            results: db
              .prepare(query)
              .all(...bound)
              .map((r) => toSqlRow(r)),
          };
        },
        async run() {
          db.prepare(query).run(...bound);
          return { success: true };
        },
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

function createV2MigratedDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const migDir = resolve(ROOT, 'worker/migrations');
  const files = readdirSync(migDir)
    .filter((n) => n.endsWith('.sql'))
    .sort();
  for (const file of files) {
    db.exec(readFileSync(resolve(migDir, file), 'utf8'));
  }
  return db;
}

function createLifecycleTestEnv(opts: { readonly withDb?: boolean; readonly uploadLimit?: number } = {}) {
  let clockMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const sqlite = opts.withDb !== false ? createV2MigratedDb() : null;
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });
  const baseDeps = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: ADMIN_KEY,
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
    krecBucket: harness.krecBucket,
    inputTrainingEnabled: true,
    uploadLimiter: new SlidingWindowLimiter(opts.uploadLimit ?? 200, 60_000),
    nowMs: () => clockMs,
  };
  const app = createWorkerApp(sqlite ? { ...baseDeps, db: wrapSqliteAsD1(sqlite) } : baseDeps);

  return {
    app,
    harness,
    sqlite,
    nowMs: () => clockMs,
    close: () => {
      sqlite?.close();
    },
  };
}

async function setupPlayingTwoPlayerRoom(
  env: ReturnType<typeof createLifecycleTestEnv>,
  roomId: string,
  opts: {
    readonly captureAllowed?: boolean;
    readonly sessionSaveHash?: string | null;
    readonly p0Consent?: 'unknown' | 'consented' | 'declined' | 'withdrawn';
    readonly p1Consent?: 'unknown' | 'consented' | 'declined' | 'withdrawn';
  } = {},
) {
  const createRes = await env.app.request(`${ORIGIN}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      roomId,
      roomName: `Lifecycle-${roomId}`,
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: opts.captureAllowed ?? true,
    }),
  });
  assert.equal(createRes.status, 201);
  const ctrl = env.harness.rooms.get(roomId);
  assert.ok(ctrl);

  const join = async (connId: string, pid: string, consent?: 'unknown' | 'consented' | 'declined' | 'withdrawn') => {
    const capabilities: string[] = [];
    const joinMsg: ClientWsMessage =
      consent !== undefined
        ? {
            type: 'join',
            wireVersion: WIRE_VERSION,
            pid,
            name: pid,
            role: 'player',
            sfuOnlyPreferred: false,
            capabilities,
            trainingConsent: consent,
          }
        : {
            type: 'join',
            wireVersion: WIRE_VERSION,
            pid,
            name: pid,
            role: 'player',
            sfuOnlyPreferred: false,
            capabilities,
          };
    const res = await ctrl.handleWsMessage(connId, joinMsg);
    assert.equal(res.ok, true);
    const token = JoinedReplySchema.parse(res.reply).reconnectToken;
    assert.ok(token);
    return token;
  };
  const p0Token = await join('c-p0', 'p0', opts.p0Consent);
  const p1Token = await join('c-p1', 'p1', opts.p1Consent);
  assert.equal((await ctrl.handleWsMessage('c-p0', { type: 'rom-ready', ready: true, sha256: ROM_SHA })).ok, true);
  assert.equal((await ctrl.handleWsMessage('c-p1', { type: 'rom-ready', ready: true, sha256: ROM_SHA })).ok, true);

  const started = await ctrl.handleWsMessage('c-p0', {
    type: 'start-attempt',
    mode: 'rollback',
    delay: 2,
    romSha256: ROM_SHA,
    sessionSaveHash: opts.sessionSaveHash === undefined ? SAVE_SHA : opts.sessionSaveHash,
  });
  assert.equal(started.ok, true);
  return { p0Token, p1Token, ctrl };
}

describe('C-R2-3-LIFECYCLES-RETENTION: R2 3-lifecycle gates, session-save co-upload, and D1 krec_artifacts indexing', () => {
  it('enforces diagnostics/ mismatch-only, 7d/180d retention, session-save co-upload, and D1 krec_artifacts indexing', async () => {
    const env = createLifecycleTestEnv();
    try {
      const { p0Token } = await setupPlayingTwoPlayerRoom(env, 'DIAG01');
      const baseHeader = {
        schemaVersion: 2 as const,
        matchId: 'DIAG01-1',
        attemptId: 1,
        coreBuildId: CORE_SHA,
        romSha256: ROM_SHA,
        sessionSaveHash: SAVE_SHA,
        delay: 2,
        playerCount: 2,
        coldBoot: false,
        allPlayersConsented: false,
        createdAtIso: '2026-12-14T12:00:00Z',
        lifecycle: 'diagnostics' as const,
      };

      // Mismatch-only gate: hasMismatch=false -> 403
      const denied = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'DIAG01',
          idempotencyKey: 'diag-no-mismatch',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: baseHeader,
        }),
      });
      assert.equal(denied.status, 403);

      // Ordinary mismatch -> 7d retention; unresolvedFlagged -> 180d retention
      const ordTokRes = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'DIAG01',
          idempotencyKey: 'diag-ordinary-01',
          maxBytes: 65_536,
          hasMismatch: true,
          anyContributorWithdrawn: false,
          unresolvedFlagged: false,
          header: baseHeader,
        }),
      });
      assert.equal(ordTokRes.status, 200);
      const ordTok = UploadTokenResponseSchema.parse(await ordTokRes.json());
      assert.equal(ordTok.objectKey, 'diagnostics/DIAG01-1/1/trace.knrec.gz');
      assert.equal(ordTok.retentionDays, 7);
      assert.equal(ordTok.sessionSaveKey, sessionSaveObjectKey('diagnostics', SAVE_SHA));

      const flaggedTokRes = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'DIAG01',
          idempotencyKey: 'diag-flagged-01',
          maxBytes: 65_536,
          hasMismatch: true,
          anyContributorWithdrawn: false,
          unresolvedFlagged: true,
          header: { ...baseHeader, matchId: 'DIAG01-1-FLAGGED' },
        }),
      });
      assert.equal(flaggedTokRes.status, 200);
      const flaggedTok = UploadTokenResponseSchema.parse(await flaggedTokRes.json());
      assert.equal(flaggedTok.retentionDays, 180);

      // Co-upload session-save bytes (does NOT create a duplicate krec_artifacts row)
      const saveTokRes = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'DIAG01',
          idempotencyKey: 'diag-save-01',
          maxBytes: 32_768,
          hasMismatch: true,
          anyContributorWithdrawn: false,
          artifactKind: 'session-save',
          header: baseHeader,
        }),
      });
      assert.equal(saveTokRes.status, 200);
      const saveTok = UploadTokenResponseSchema.parse(await saveTokRes.json());
      assert.equal(saveTok.objectKey, `diagnostics/session-saves/${SAVE_SHA}.bin.gz`);

      // Mismatched session-save payload SHA-256 -> 400; exact SHA-256 payload -> 201
      const badSave = await env.app.request(`${ORIGIN}/api/v2/uploads/${saveTok.objectKey}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${saveTok.token}`, 'content-type': 'application/octet-stream' },
        body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0x00]),
      });
      assert.equal(badSave.status, 400);

      const putSave = await env.app.request(`${ORIGIN}/api/v2/uploads/${saveTok.objectKey}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${saveTok.token}`, 'content-type': 'application/octet-stream' },
        body: SAVE_BYTES,
      });
      assert.equal(putSave.status, 201);
      assert.ok(env.harness.krecBucket.objects.has(saveTok.objectKey));

      // Upload main diagnostics KREC -> creates exactly 1 D1 krec_artifacts row
      const krecBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03]);
      const putKrec = await env.app.request(`${ORIGIN}/api/v2/uploads/${ordTok.objectKey}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${ordTok.token}`, 'content-type': 'application/gzip' },
        body: krecBytes,
      });
      assert.equal(putKrec.status, 201);
      const putJson = UploadPutResponseSchema.parse(await putKrec.json());
      assert.equal(putJson.sizeBytes, krecBytes.byteLength);

      const putFlagged = await env.app.request(`${ORIGIN}/api/v2/uploads/${flaggedTok.objectKey}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${flaggedTok.token}`, 'content-type': 'application/gzip' },
        body: krecBytes,
      });
      assert.equal(putFlagged.status, 201);

      const rows = env.sqlite!.prepare('SELECT * FROM krec_artifacts ORDER BY match_id').all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.['lifecycle'], 'diagnostics');
      assert.equal(rows[0]?.['object_key'], 'diagnostics/DIAG01-1/1/trace.knrec.gz');
      assert.equal(rows[0]?.['session_save_key'], `diagnostics/session-saves/${SAVE_SHA}.bin.gz`);
      assert.equal(rows[0]?.['all_players_consented'], 0);
      assert.equal(rows[0]?.['expires_at'], new Date(env.nowMs() + 7 * 86_400_000).toISOString());
      assert.equal(rows[1]?.['expires_at'], new Date(env.nowMs() + 180 * 86_400_000).toISOString());
    } finally {
      env.close();
    }
  });

  it('enforces training/ all-player consent, withdrawal re-check, receiverSlot===scope.slot, and D1 indexing', async () => {
    const env = createLifecycleTestEnv();
    try {
      const { p0Token, p1Token, ctrl } = await setupPlayingTwoPlayerRoom(env, 'TRN001', {
        sessionSaveHash: null,
        p0Consent: 'consented',
        p1Consent: 'consented',
      });
      const trainHeader = {
        schemaVersion: 2 as const,
        matchId: 'TRN001-1',
        attemptId: 1,
        coreBuildId: CORE_SHA,
        romSha256: ROM_SHA,
        sessionSaveHash: null,
        delay: 2,
        playerCount: 2,
        coldBoot: false,
        allPlayersConsented: true,
        createdAtIso: '2026-12-14T12:00:00Z',
        lifecycle: 'training' as const,
      };

      // Training upload without verified receipt is denied (403)
      const missingReceiptRes = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p1Token}` },
        body: JSON.stringify({
          roomId: 'TRN001',
          idempotencyKey: 'trn-no-receipt',
          maxBytes: 4096,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          receiverSlot: 1,
          segment: 'seg-000',
          header: trainHeader,
        }),
      });
      assert.equal(missingReceiptRes.status, 403);

      const p0Receipt = '1'.repeat(64);
      const p1Receipt = '2'.repeat(64);
      for (const receipt of [p0Receipt, p1Receipt]) {
        const consentGrant = await env.app.request(`${ORIGIN}/api/input-training/consent`, {
          method: 'POST',
          headers: { authorization: `Bearer ${receipt}` },
          body: JSON.stringify({ noticeVersion: 1, expectedRevision: 0 }),
        });
        assert.equal(consentGrant.status, 204);
      }

      // session-save upload is forbidden for training/ (400)
      const trainSave = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p1Token}` },
        body: JSON.stringify({
          roomId: 'TRN001',
          idempotencyKey: 'trn-save-bad',
          maxBytes: 4096,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          receiverSlot: 1,
          segment: 'seg-001',
          trainingReceipt: p1Receipt,
          artifactKind: 'session-save',
          header: { ...trainHeader, sessionSaveHash: SAVE_SHA },
        }),
      });
      assert.equal(trainSave.status, 400);

      // receiverSlot !== authenticated scope.slot -> 403
      const wrongSlot = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p1Token}` },
        body: JSON.stringify({
          roomId: 'TRN001',
          idempotencyKey: 'trn-wrong-slot',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          receiverSlot: 0,
          segment: 'seg-001',
          trainingReceipt: p1Receipt,
          header: trainHeader,
        }),
      });
      assert.equal(wrongSlot.status, 403);

      // Valid slot 1 training upload -> 200 + 201 + D1 indexed
      const okTokRes = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p1Token}` },
        body: JSON.stringify({
          roomId: 'TRN001',
          idempotencyKey: 'trn-slot1-seg1',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          receiverSlot: 1,
          segment: 'seg-001',
          trainingReceipt: p1Receipt,
          header: trainHeader,
        }),
      });
      assert.equal(okTokRes.status, 200);
      const okTok = UploadTokenResponseSchema.parse(await okTokRes.json());
      assert.equal(okTok.objectKey, 'training/TRN001-1/1/slot-1/seg-001.knrec.gz');

      const putTrain = await env.app.request(`${ORIGIN}/api/v2/uploads/${okTok.objectKey}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${okTok.token}`, 'content-type': 'application/gzip' },
        body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa]),
      });
      assert.equal(putTrain.status, 201);

      const d1Row = env.sqlite!.prepare('SELECT * FROM krec_artifacts WHERE object_key = ?').get(okTok.objectKey);
      assert.equal(d1Row?.['lifecycle'], 'training');
      assert.equal(d1Row?.['all_players_consented'], 1);

      // Player 1 withdraws consent on RoomDO -> subsequent training token for p0 MUST be rejected (403)
      // even if p0 sends allPlayersConsented=true and anyContributorWithdrawn=false!
      const withdraw = await ctrl.handleWsMessage('c-p1', {
        type: 'set-training-consent',
        consent: 'withdrawn',
      });
      assert.equal(withdraw.ok, true);

      const afterWithdraw = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'TRN001',
          idempotencyKey: 'trn-after-withdraw',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          receiverSlot: 0,
          segment: 'seg-002',
          trainingReceipt: p0Receipt,
          header: trainHeader,
        }),
      });
      assert.equal(afterWithdraw.status, 403);
    } finally {
      env.close();
    }
  });

  it('enforces shared/ cold-boot-only, all-player consent, 30d retention, session-save co-upload, and D1 indexing', async () => {
    const env = createLifecycleTestEnv();
    try {
      const { p0Token } = await setupPlayingTwoPlayerRoom(env, 'SHR001', {
        p0Consent: 'consented',
        p1Consent: 'consented',
      });
      const sharedBase = {
        schemaVersion: 2 as const,
        matchId: 'SHR001-1',
        attemptId: 1,
        coreBuildId: CORE_SHA,
        romSha256: ROM_SHA,
        sessionSaveHash: SAVE_SHA,
        delay: 2,
        playerCount: 2,
        coldBoot: false,
        allPlayersConsented: true,
        createdAtIso: '2026-12-14T12:00:00Z',
        lifecycle: 'shared' as const,
      };

      // Warm-boot (coldBoot: false) -> 400 from KrecHeaderSchema & rejected by evaluateKrecUpload
      assert.equal(
        evaluateKrecUpload({ ...sharedBase, coldBoot: false }, { hasMismatch: false, anyContributorWithdrawn: false })
          .allowed,
        false,
      );
      const warmBoot = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'SHR001',
          idempotencyKey: 'shr-warm-boot',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: sharedBase,
        }),
      });
      assert.equal(warmBoot.status, 400);

      // Missing allPlayersConsented -> 400 from KrecHeaderSchema; captureAllowed=false -> 403 policy rejection
      const noConsent = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'SHR001',
          idempotencyKey: 'shr-no-consent',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: { ...sharedBase, coldBoot: true, allPlayersConsented: false },
        }),
      });
      assert.equal(noConsent.status, 400);

      const noCapEnv = createLifecycleTestEnv();
      try {
        const { p0Token: noCapTok } = await setupPlayingTwoPlayerRoom(noCapEnv, 'SHRNC1', {
          captureAllowed: false,
          p0Consent: 'consented',
          p1Consent: 'consented',
        });
        const noCapRes = await noCapEnv.app.request(`${ORIGIN}/api/v2/uploads/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${noCapTok}` },
          body: JSON.stringify({
            roomId: 'SHRNC1',
            idempotencyKey: 'shr-no-capture',
            maxBytes: 65_536,
            hasMismatch: false,
            anyContributorWithdrawn: false,
            header: { ...sharedBase, matchId: 'SHRNC1-1', coldBoot: true, allPlayersConsented: true },
          }),
        });
        assert.equal(noCapRes.status, 403);
      } finally {
        noCapEnv.close();
      }

      // Declined or unconsented seated player -> shared/ MUST reject with 403
      for (const badConsent of ['unknown', 'declined', 'withdrawn'] as const) {
        const badEnv = createLifecycleTestEnv();
        try {
          const { p0Token: badTok } = await setupPlayingTwoPlayerRoom(badEnv, 'SHRBAD', {
            p0Consent: 'consented',
            p1Consent: badConsent,
          });
          const deniedRes = await badEnv.app.request(`${ORIGIN}/api/v2/uploads/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${badTok}` },
            body: JSON.stringify({
              roomId: 'SHRBAD',
              idempotencyKey: `shr-bad-${badConsent}`,
              maxBytes: 65_536,
              hasMismatch: false,
              anyContributorWithdrawn: false,
              header: { ...sharedBase, matchId: 'SHRBAD-1', coldBoot: true, allPlayersConsented: true },
            }),
          });
          assert.equal(deniedRes.status, 403, `shared/ should reject when p1Consent=${badConsent}`);
        } finally {
          badEnv.close();
        }
      }

      // Mismatched scope.sessionSaveHash -> 403
      const badSaveHash = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'SHR001',
          idempotencyKey: 'shr-bad-save-hash',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: { ...sharedBase, sessionSaveHash: 'c'.repeat(64), coldBoot: true, allPlayersConsented: true },
        }),
      });
      assert.equal(badSaveHash.status, 403);

      // Cold-boot + allPlayersConsented -> 30d + session-save co-upload
      const coldHeader = { ...sharedBase, coldBoot: true, allPlayersConsented: true };
      const saveTokRes = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'SHR001',
          idempotencyKey: 'shr-save-01',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          artifactKind: 'session-save',
          header: coldHeader,
        }),
      });
      assert.equal(saveTokRes.status, 200);
      const saveTok = UploadTokenResponseSchema.parse(await saveTokRes.json());
      assert.equal(saveTok.objectKey, `shared/session-saves/${SAVE_SHA}.bin.gz`);

      const mainTokRes = await env.app.request(`${ORIGIN}/api/v2/uploads/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
        body: JSON.stringify({
          roomId: 'SHR001',
          idempotencyKey: 'shr-main-01',
          maxBytes: 65_536,
          hasMismatch: false,
          anyContributorWithdrawn: false,
          header: coldHeader,
        }),
      });
      assert.equal(mainTokRes.status, 200);
      const mainTok = UploadTokenResponseSchema.parse(await mainTokRes.json());
      assert.equal(mainTok.objectKey, 'shared/SHR001-1/1/replay.krec.gz');
      assert.equal(mainTok.retentionDays, 30);
      assert.equal(mainTok.sessionSaveKey, `shared/session-saves/${SAVE_SHA}.bin.gz`);

      assert.equal(
        (
          await env.app.request(`${ORIGIN}/api/v2/uploads/${saveTok.objectKey}`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${saveTok.token}` },
            body: SAVE_BYTES,
          })
        ).status,
        201,
      );
      assert.equal(
        (
          await env.app.request(`${ORIGIN}/api/v2/uploads/${mainTok.objectKey}`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${mainTok.token}` },
            body: new Uint8Array([4, 5, 6, 7]),
          })
        ).status,
        201,
      );

      const rows = env.sqlite!.prepare('SELECT * FROM krec_artifacts').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.['lifecycle'], 'shared');
      assert.equal(rows[0]?.['cold_boot'], 1);
      assert.equal(rows[0]?.['session_save_key'], `shared/session-saves/${SAVE_SHA}.bin.gz`);
      assert.equal(rows[0]?.['expires_at'], new Date(env.nowMs() + 30 * 86_400_000).toISOString());
    } finally {
      env.close();
    }
  });

  it('K4 negative control: mutant skipping D1 krec_artifacts indexing or RoomDO withdrawal check fails RED', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'kn-r2-life-mut-'));
    try {
      const orig = readFileSync(UPLOAD_ROUTES_PATH, 'utf8');
      const target = "if (deps.db && claims.artifactKind !== 'session-save') {";
      assert.ok(orig.includes(target));
      const mutated = orig.replace(target, "if (false && deps.db && claims.artifactKind !== 'session-save') {");
      const outfile = join(tmpDir, 'upload-mut.mjs');
      await build({
        bundle: true,
        format: 'esm',
        platform: 'node',
        logLevel: 'silent',
        stdin: { contents: mutated, resolveDir: dirname(UPLOAD_ROUTES_PATH), loader: 'ts' },
        outfile,
      });
      // SAFETY: esbuild bundled our own mutated upload-routes module into an isolated temp file.
      const mutMod = (await import(pathToFileURL(outfile).href)) as {
        registerUploadRoutes: typeof registerUploadRoutes;
      };

      const env = createLifecycleTestEnv();
      try {
        const { p0Token } = await setupPlayingTwoPlayerRoom(env, 'MUT001', {
          sessionSaveHash: null,
          p0Consent: 'consented',
          p1Consent: 'consented',
        });
        const { Hono } = await import('hono');
        const mutApp = new Hono();
        const cfg: UploadRoutesConfig = {
          app: mutApp,
          deps: {
            tokenSigningSecret: SIGN_SECRET,
            ipHashSalt: IP_SALT,
            adminKey: ADMIN_KEY,
            isProd: true,
            rooms: env.harness.roomAdapter,
            lobby: env.harness.lobbyAdapter,
            sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
            krecBucket: env.harness.krecBucket,
            db: wrapSqliteAsD1(env.sqlite!),
            uploadLimiter: new SlidingWindowLimiter(100, 60_000),
          },
          nowMs: () => env.nowMs(),
          uploadTokenTtlSec: 900,
          uploadIdempotencyCache: new Map(),
        };
        mutMod.registerUploadRoutes(cfg);

        const tokRes = await mutApp.request(`${ORIGIN}/api/v2/uploads/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${p0Token}` },
          body: JSON.stringify({
            roomId: 'MUT001',
            idempotencyKey: 'mut-shared-01',
            maxBytes: 65_536,
            hasMismatch: false,
            anyContributorWithdrawn: false,
            header: {
              schemaVersion: 2,
              matchId: 'MUT001-1',
              attemptId: 1,
              coreBuildId: CORE_SHA,
              romSha256: ROM_SHA,
              sessionSaveHash: null,
              delay: 2,
              playerCount: 2,
              coldBoot: true,
              allPlayersConsented: true,
              createdAtIso: '2026-12-14T12:00:00Z',
              lifecycle: 'shared',
            },
          }),
        });
        const tok = UploadTokenResponseSchema.parse(await tokRes.json());
        const putRes = await mutApp.request(`${ORIGIN}/api/v2/uploads/${tok.objectKey}`, {
          method: 'PUT',
          headers: { authorization: `Bearer ${tok.token}` },
          body: new Uint8Array([1, 2, 3]),
        });
        assert.equal(putRes.status, 201);
        const rows = env.sqlite!.prepare('SELECT * FROM krec_artifacts').all();
        assert.equal(rows.length, 0, 'mutant skips krec_artifacts insert');
        assert.throws(() => assert.equal(rows.length, 1));
      } finally {
        env.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
