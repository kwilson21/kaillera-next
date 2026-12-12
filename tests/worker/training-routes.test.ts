import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getTableName } from 'drizzle-orm';
import { z } from '../../shared/zod-jitless.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import { trainingConsent, v2Schema } from '../../worker/src/db/schema.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { SlidingWindowLimiter, TRAINING_CONSENT_MAX_PER_MINUTE } from '../../worker/src/http/rate-limit.ts';
import {
  TRAINING_CONSENT_MAX_BODY_BYTES,
  TRAINING_NOTICE_VERSION,
  TRAINING_TOMBSTONE_MAX_PER_MINUTE,
} from '../../worker/src/http/training-routes.ts';
import workerEntry, {
  createLocalWorkerHarness,
  createWorkerApp,
  resetIsolateCachesForTest,
  type CloudflareWorkerEnv,
} from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SIGN_SECRET = 'training-routes-signing-secret-32b!!';
const IP_SALT = 'training-routes-ip-hash-salt-32b!!!!';
const RECEIPT_A = 'a1'.repeat(32);
const RECEIPT_B = 'b2'.repeat(32);
const NOW_MS = 1_796_600_000_000;

const ConsentViewSchema = z.object({
  enabled: z.boolean(),
  noticeVersion: z.number().int(),
  acceptedNoticeVersion: z.number().int().nullable(),
  revision: z.number().int(),
});

function toSqlRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) {
      out[k] = v;
    }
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
          const rows = db
            .prepare(query)
            .all(...bound)
            .map((r) => toSqlRow(r));
          return { results: rows };
        },
        async run() {
          db.prepare(query).run(...bound);
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function createTrainingDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(resolve(ROOT, 'worker/migrations/0004_v2_training_consent.sql'), 'utf8'));
  return db;
}

function setupApp(opts: { readonly enabled?: boolean; readonly withDb?: boolean } = {}) {
  let clockMs = NOW_MS;
  const sqlite = createTrainingDb();
  const d1 = wrapSqliteAsD1(sqlite);
  const harness = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });
  const baseDeps = {
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: 'training-admin-key-2026',
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
    nowMs: () => clockMs,
    inputTrainingEnabled: opts.enabled ?? false,
    trainingConsentReadDeadlineMs: 40,
  };
  const app = createWorkerApp(opts.withDb === false ? baseDeps : { ...baseDeps, db: d1 });
  return {
    app,
    sqlite,
    d1,
    advanceMs(delta: number) {
      clockMs += delta;
    },
  };
}

describe('Stage 7 E2-D1 /api/input-training/consent & /withdraw routes', () => {
  it('GET /api/input-training/consent validates Bearer receipt, matches Drizzle schema, and reports default/stored state', async () => {
    assert.equal(getTableName(trainingConsent), 'training_consent');
    assert.equal(v2Schema.trainingConsent, trainingConsent);

    const env = setupApp({ enabled: false });
    const path = 'https://worker.test/api/input-training/consent';

    // Missing, wrong-scheme, empty, non-64-hex, and uppercase hex receipts fail 401
    for (const auth of [undefined, 'Basic abc', 'Bearer ', 'Bearer not-hex', `Bearer ${RECEIPT_A.toUpperCase()}`]) {
      const headers = new Headers({ 'cf-connecting-ip': '198.51.100.1' });
      if (auth !== undefined) headers.set('authorization', auth);
      const bad = await env.app.request(path, { headers });
      assert.equal(bad.status, 401, `auth=${auth}`);
    }

    // Case-insensitive "bearer" prefix works on unknown receipt
    const initial = await env.app.request(path, {
      headers: { authorization: `bearer ${RECEIPT_A}`, 'cf-connecting-ip': '198.51.100.1' },
    });
    assert.equal(initial.status, 200);
    assert.match(initial.headers.get('cache-control') ?? '', /no-store/);
    assert.deepEqual(ConsentViewSchema.parse(await initial.json()), {
      enabled: false,
      noticeVersion: TRAINING_NOTICE_VERSION,
      acceptedNoticeVersion: null,
      revision: 0,
    });
    env.sqlite.close();

    // Missing DB returns 503
    const noDb = setupApp({ enabled: true, withDb: false });
    const noDbRes = await noDb.app.request(path, {
      headers: { authorization: `Bearer ${RECEIPT_A}` },
    });
    assert.equal(noDbRes.status, 503);
    noDb.sqlite.close();
  });

  it('POST /api/input-training/consent enforces 401-before-404, bounded body, noticeVersion, raw-hex SHA-256, and CAS revisions', async () => {
    const disabled = setupApp({ enabled: false });
    const url = 'https://worker.test/api/input-training/consent';
    const choice = { noticeVersion: TRAINING_NOTICE_VERSION, expectedRevision: 0 };

    // Bad Bearer still returns 401 even when training is disabled
    assert.equal(
      (
        await disabled.app.request(url, {
          method: 'POST',
          headers: { authorization: 'Bearer bad', 'content-type': 'application/json' },
          body: JSON.stringify(choice),
        })
      ).status,
      401,
    );
    // Valid Bearer returns 404 when disabled
    assert.equal(
      (
        await disabled.app.request(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${RECEIPT_A}`, 'content-type': 'application/json' },
          body: JSON.stringify(choice),
        })
      ).status,
      404,
    );
    disabled.sqlite.close();

    const env = setupApp({ enabled: true });
    const authHeaders = { authorization: `Bearer ${RECEIPT_A}`, 'content-type': 'application/json' };

    // Invalid JSON, extra key, negative revision, oversized body -> 400; stalled body -> 408
    for (const badBody of [
      '{not-json',
      JSON.stringify({ ...choice, extra: true }),
      JSON.stringify({ noticeVersion: 1, expectedRevision: -1 }),
      JSON.stringify({ noticeVersion: 0, expectedRevision: 0 }),
      'x'.repeat(TRAINING_CONSENT_MAX_BODY_BYTES + 1),
    ]) {
      const bad = await env.app.request(url, { method: 'POST', headers: authHeaders, body: badBody });
      assert.equal(bad.status, 400);
    }

    const oversizedHeader = await env.app.request(url, {
      method: 'POST',
      headers: { ...authHeaders, 'content-length': String(TRAINING_CONSENT_MAX_BODY_BYTES + 1) },
      body: JSON.stringify(choice),
    });
    assert.equal(oversizedHeader.status, 400);

    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"noticeVersion":1'));
      },
    });
    const stalledInit: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: authHeaders,
      body: stalled,
      duplex: 'half',
    };
    const stalledReq = new Request(url, stalledInit);
    assert.equal((await env.app.request(stalledReq)).status, 408);

    // Stale noticeVersion -> 409
    assert.equal(
      (
        await env.app.request(url, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ noticeVersion: TRAINING_NOTICE_VERSION + 1, expectedRevision: 0 }),
        })
      ).status,
      409,
    );

    // Initial grant at expectedRevision: 0 -> 204
    const firstGrant = await env.app.request(url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(choice),
    });
    assert.equal(firstGrant.status, 204);
    assert.equal(await firstGrant.text(), '');

    // Verify receipt_hash is SHA-256 of raw hex bytes (bytes.fromhex), NOT UTF-8 hex string
    const expectedRawHash = createHash('sha256').update(Buffer.from(RECEIPT_A, 'hex')).digest('hex');
    const utf8HexHash = createHash('sha256').update(RECEIPT_A, 'utf8').digest('hex');
    assert.notEqual(expectedRawHash, utf8HexHash);

    const row = env.sqlite
      .prepare('SELECT receipt_hash, contributor_id, revision, notice_version, updated_at FROM training_consent')
      .get();
    assert.ok(row);
    assert.equal(row.receipt_hash, expectedRawHash);
    assert.match(String(row.contributor_id), /^[a-f0-9]{32}$/);
    assert.equal(row.revision, 1);
    assert.equal(row.notice_version, 1);
    assert.equal(row.updated_at, new Date(NOW_MS).toISOString());

    // Duplicate expectedRevision: 0 -> 409
    assert.equal(
      (await env.app.request(url, { method: 'POST', headers: authHeaders, body: JSON.stringify(choice) })).status,
      409,
    );

    // Optimistic concurrency bump: expectedRevision: 1 -> revision 2; stale expectedRevision: 1 -> 409
    assert.equal(
      (
        await env.app.request(url, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ noticeVersion: TRAINING_NOTICE_VERSION, expectedRevision: 1 }),
        })
      ).status,
      204,
    );
    assert.equal(
      (
        await env.app.request(url, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ noticeVersion: TRAINING_NOTICE_VERSION, expectedRevision: 1 }),
        })
      ).status,
      409,
    );

    const stateRes = await env.app.request(url, { headers: { authorization: `Bearer ${RECEIPT_A}` } });
    assert.deepEqual(ConsentViewSchema.parse(await stateRes.json()), {
      enabled: true,
      noticeVersion: TRAINING_NOTICE_VERSION,
      acceptedNoticeVersion: TRAINING_NOTICE_VERSION,
      revision: 2,
    });
    env.sqlite.close();
  });

  it('POST /api/input-training/withdraw creates tombstones only when enabled, preserves contributor_id, and bumps revision', async () => {
    const consentUrl = 'https://worker.test/api/input-training/consent';
    const withdrawUrl = 'https://worker.test/api/input-training/withdraw';

    // When disabled: unknown receipt returns 204 and does NOT insert a tombstone
    const disabled = setupApp({ enabled: false });
    assert.equal((await disabled.app.request(withdrawUrl, { method: 'POST' })).status, 401);
    const noTomb = await disabled.app.request(withdrawUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${RECEIPT_A}` },
    });
    assert.equal(noTomb.status, 204);
    assert.equal(disabled.sqlite.prepare('SELECT COUNT(*) AS cnt FROM training_consent').get()?.cnt, 0);

    // Pre-existing row IS revoked when training is disabled
    const rawHashA = createHash('sha256').update(Buffer.from(RECEIPT_A, 'hex')).digest('hex');
    disabled.sqlite
      .prepare(
        'INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(rawHashA, 'contrib-a', 1, 1, '2026-12-10T00:00:00Z');
    assert.equal(
      (
        await disabled.app.request(withdrawUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${RECEIPT_A}` },
        })
      ).status,
      204,
    );
    const revoked = await disabled.app.request(consentUrl, { headers: { authorization: `Bearer ${RECEIPT_A}` } });
    assert.deepEqual(ConsentViewSchema.parse(await revoked.json()), {
      enabled: false,
      noticeVersion: TRAINING_NOTICE_VERSION,
      acceptedNoticeVersion: null,
      revision: 2,
    });
    disabled.sqlite.close();

    // When enabled: unknown receipt creates tombstone, fencing stale expectedRevision: 0 grants
    const env = setupApp({ enabled: true });
    assert.equal(
      (
        await env.app.request(withdrawUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${RECEIPT_B}` },
        })
      ).status,
      204,
    );
    const tombRow = env.sqlite.prepare('SELECT contributor_id, revision, notice_version FROM training_consent').get();
    assert.ok(tombRow);
    assert.equal(tombRow.revision, 1);
    assert.equal(tombRow.notice_version, null);

    // Stale expectedRevision: 0 fails 409; re-grant at expectedRevision: 1 succeeds and preserves contributor_id
    assert.equal(
      (
        await env.app.request(consentUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${RECEIPT_B}`, 'content-type': 'application/json' },
          body: JSON.stringify({ noticeVersion: TRAINING_NOTICE_VERSION, expectedRevision: 0 }),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await env.app.request(consentUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${RECEIPT_B}`, 'content-type': 'application/json' },
          body: JSON.stringify({ noticeVersion: TRAINING_NOTICE_VERSION, expectedRevision: 1 }),
        })
      ).status,
      204,
    );
    const regranted = env.sqlite.prepare('SELECT contributor_id, revision, notice_version FROM training_consent').get();
    assert.equal(regranted?.contributor_id, tombRow.contributor_id);
    assert.equal(regranted?.revision, 2);
    assert.equal(regranted?.notice_version, TRAINING_NOTICE_VERSION);
    env.sqlite.close();
  });

  it('rate-limits /api/input-training/* at 30/min per IP and wires CloudflareWorkerEnv DB + KN_INPUT_TRAINING_ENABLED', async () => {
    resetIsolateCachesForTest();
    const db = createTrainingDb();
    try {
      const wenv: CloudflareWorkerEnv = {
        TOKEN_SIGNING_SECRET: SIGN_SECRET,
        IP_HASH_SALT: IP_SALT,
        ADMIN_KEY: 'training-admin-key-2026',
        ENVIRONMENT: 'test',
        KN_INPUT_TRAINING_ENABLED: '1',
        DB: wrapSqliteAsD1(db),
      };
      const headers = { authorization: `Bearer ${RECEIPT_A}`, 'cf-connecting-ip': '203.0.113.77' };
      const statuses: number[] = [];
      for (let i = 0; i <= TRAINING_CONSENT_MAX_PER_MINUTE; i += 1) {
        const res = await workerEntry.fetch(
          new Request('https://worker.test/api/input-training/consent', { headers }),
          wenv,
        );
        statuses.push(res.status);
      }
      assert.deepEqual(statuses, [...Array(TRAINING_CONSENT_MAX_PER_MINUTE).fill(200), 429]);

      // Other IP is unaffected
      const otherIp = await workerEntry.fetch(
        new Request('https://worker.test/api/input-training/consent', {
          headers: { authorization: `Bearer ${RECEIPT_A}`, 'cf-connecting-ip': '203.0.113.78' },
        }),
        wenv,
      );
      assert.equal(otherIp.status, 200);
      const parsed = ConsentViewSchema.parse(await otherIp.json());
      assert.equal(parsed.enabled, true);

      // Clock advance recovers rate limit
      const env = setupApp({ enabled: true });
      for (let i = 0; i < TRAINING_CONSENT_MAX_PER_MINUTE; i += 1) {
        assert.equal(
          (
            await env.app.request('https://worker.test/api/input-training/consent', {
              headers: { authorization: `Bearer ${RECEIPT_A}`, 'cf-connecting-ip': '203.0.113.99' },
            })
          ).status,
          200,
        );
      }
      assert.equal(
        (
          await env.app.request('https://worker.test/api/input-training/consent', {
            headers: { authorization: `Bearer ${RECEIPT_A}`, 'cf-connecting-ip': '203.0.113.99' },
          })
        ).status,
        429,
      );
      env.advanceMs(60_001);
      assert.equal(
        (
          await env.app.request('https://worker.test/api/input-training/consent', {
            headers: { authorization: `Bearer ${RECEIPT_A}`, 'cf-connecting-ip': '203.0.113.99' },
          })
        ).status,
        200,
      );
      env.sqlite.close();
    } finally {
      resetIsolateCachesForTest();
      db.close();
    }
  });

  it('enforces shared cross-isolate D1 rate limit (30/min) and caps unknown-receipt tombstones (10/min) across isolates', async () => {
    let clockMs = NOW_MS;
    const sqlite = createTrainingDb();
    const d1 = wrapSqliteAsD1(sqlite);
    const makeIsolate = () => {
      const h = createLocalWorkerHarness(SIGN_SECRET, { nowMs: () => clockMs });
      return createWorkerApp({
        tokenSigningSecret: SIGN_SECRET,
        ipHashSalt: IP_SALT,
        adminKey: 'training-admin-key-2026',
        isProd: true,
        rooms: h.roomAdapter,
        lobby: h.lobbyAdapter,
        sfuBroker: new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1' }),
        db: d1,
        nowMs: () => clockMs,
        inputTrainingEnabled: true,
        trainingConsentLimiter: new SlidingWindowLimiter(TRAINING_CONSENT_MAX_PER_MINUTE, 60_000),
      });
    };
    const [isolateA, isolateB] = [makeIsolate(), makeIsolate()];
    const mkReceipt = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
    const call = (
      app: ReturnType<typeof makeIsolate>,
      path: string,
      ip: string,
      receipt: string,
      method = 'GET',
      body?: string,
    ) => {
      const headers = new Headers({ authorization: `Bearer ${receipt}`, 'cf-connecting-ip': ip });
      if (body === undefined) return app.request(`https://worker.test/api/input-training/${path}`, { method, headers });
      headers.set('content-type', 'application/json');
      return app.request(`https://worker.test/api/input-training/${path}`, { method, headers, body });
    };

    try {
      for (let i = 0; i < 20; i += 1) {
        assert.equal((await call(isolateA, 'consent', '198.51.100.50', RECEIPT_A)).status, 200);
      }
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await call(isolateB, 'consent', '198.51.100.50', RECEIPT_A)).status, 200);
      }
      // 31st request (withdraw with fresh receipt on isolateB) -> 429 and 0 tombstones written.
      assert.equal((await call(isolateB, 'withdraw', '198.51.100.50', mkReceipt(99), 'POST')).status, 429);
      assert.equal(sqlite.prepare('SELECT COUNT(*) AS cnt FROM training_consent').get()?.cnt, 0);

      // Fresh IP with 1 existing consented receipt: cap unknown-receipt tombstones at 10/min across isolates.
      const grantBody = JSON.stringify({ noticeVersion: TRAINING_NOTICE_VERSION, expectedRevision: 0 });
      assert.equal((await call(isolateA, 'consent', '198.51.100.51', RECEIPT_A, 'POST', grantBody)).status, 204);
      for (let i = 1; i <= TRAINING_TOMBSTONE_MAX_PER_MINUTE; i += 1) {
        const target = i <= 6 ? isolateA : isolateB;
        assert.equal((await call(target, 'withdraw', '198.51.100.51', mkReceipt(i), 'POST')).status, 204);
      }
      assert.equal((await call(isolateB, 'withdraw', '198.51.100.51', mkReceipt(98), 'POST')).status, 429);
      assert.equal(sqlite.prepare('SELECT COUNT(*) AS cnt FROM training_consent').get()?.cnt, 11);

      // Existing receipt withdrawal still works cleanly up to 30/min even after tombstone cap is reached.
      assert.equal((await call(isolateA, 'withdraw', '198.51.100.51', RECEIPT_A, 'POST')).status, 204);

      // Advancing past 2 windows prunes expired training_rate_limits buckets and restores quota.
      clockMs += 180_000;
      assert.equal((await call(isolateB, 'consent', '198.51.100.50', RECEIPT_A)).status, 200);
      const stale = sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM training_rate_limits WHERE window_id < ?')
        .get(Math.floor(clockMs / 60_000) - 1);
      assert.equal(stale?.cnt, 0);
    } finally {
      sqlite.close();
    }
  });
});
