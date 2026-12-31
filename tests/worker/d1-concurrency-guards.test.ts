import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { z } from '../../shared/zod-jitless.ts';
import { createCloudflareCronDeps, type D1DatabaseLike, type R2BucketLike } from '../../worker/src/cron/cf-adapters.ts';
import { OG_PREVIEW_TTL_MS } from '../../worker/src/cron/handlers.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { createD1FeedbackSink } from '../../worker/src/http/d1-feedback-stats.ts';
import { registerOgPreviewRoutes } from '../../worker/src/http/og-preview-routes.ts';
import { SlidingWindowLimiter } from '../../worker/src/http/rate-limit.ts';
import { enforceTrainingRateLimit } from '../../worker/src/http/training-routes.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const readSql = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');
const WindowRow = z.object({ window_id: z.number(), hit_count: z.number() });
const RetentionRow = z.object({ tier: z.string(), flag_reasons: z.string() });
const Reasons = z.array(z.object({ feedback_id: z.string().optional() }));
const OgRow = z.object({ updated_at: z.string() });

function toRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function wrapD1(sqlite: DatabaseSync, hook?: (q: string) => Promise<void>): D1DatabaseLike {
  return {
    prepare(query: string) {
      let binds: ReadonlyArray<SqlValue> = [];
      const stmt = {
        bind: (...values: ReadonlyArray<SqlValue>) => ((binds = values), stmt),
        async all() {
          const results = sqlite
            .prepare(query)
            .all(...binds)
            .map(toRow);
          await hook?.(query);
          return { results };
        },
        async run() {
          sqlite.prepare(query).run(...binds);
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

describe('Worker D1 concurrency guards (BUG-013)', () => {
  it('preserves both flag reasons on concurrent feedback writes via CAS retry', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(readSql('worker/migrations/0002_v2_feedback.sql') + readSql('server/migrations/0004_match_retention.sql'));
    db.exec("INSERT INTO match_retention (match_id,room,tier,flag_reasons) VALUES ('M-CAS','RCAS1','normal','[]')");
    let reads = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));
    const sink = createD1FeedbackSink(
      wrapD1(db, async (q) => {
        if (!q.startsWith('SELECT flag_reasons')) return;
        if (++reads === 2) release();
        if (reads <= 2) await barrier;
      }),
    );
    const base = {
      category: 'bug' as const,
      message: 'desync',
      email: null,
      page: '/play',
      context: null,
      roomCode: 'RCAS1',
      matchId: 'M-CAS',
      userAgent: 'ua',
      ipHash: 'h',
      receivedAtMs: Date.UTC(2026, 11, 12),
    };
    await Promise.all([sink({ ...base, id: 'fb-1' }), sink({ ...base, id: 'fb-2' })]);
    const row = RetentionRow.parse(
      db.prepare("SELECT tier, flag_reasons FROM match_retention WHERE match_id='M-CAS'").get(),
    );
    assert.equal(row.tier, 'flagged');
    assert.deepEqual(
      Reasons.parse(JSON.parse(row.flag_reasons))
        .map((r) => r.feedback_id)
        .sort(),
      ['fb-1', 'fb-2'],
    );
    db.close();
  });

  it('keeps rate-limit window_id monotonic and preserves hit_count on backward window_id', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(
      readSql('worker/migrations/0004_v2_training_consent.sql') +
        readSql('worker/migrations/0005_v2_og_preview_quota.sql'),
    );
    const d1 = wrapD1(db);
    const [nowNew, nowStale] = [120 * 60_000, 119 * 60_000];
    const trDeps = { db: d1, ipHashSalt: 's' };
    const limiter = new SlidingWindowLimiter(100, 60_000);
    for (const ts of [nowNew, nowNew, nowStale]) {
      assert.equal((await enforceTrainingRateLimit('1.2.3.4', limiter, trDeps, ts)).allowed, true);
    }
    const qTr = 'SELECT window_id, hit_count FROM training_rate_limits';
    assert.deepEqual(WindowRow.parse(db.prepare(qTr).get()), { window_id: 120, hit_count: 3 });

    let clock = nowNew;
    const app = new Hono();
    const rooms = { getRoomView: async () => null, validateUploadScope: async () => ({ ok: false, reason: 'no' }) };
    registerOgPreviewRoutes(app, { db: d1, ipHashSalt: 's', tokenSigningSecret: 'sec', rooms }, () => clock);
    for (const ts of [nowNew, nowNew, nowStale]) {
      clock = ts;
      await app.request('/api/v2/rooms/ROOM1/frame', { method: 'PUT' });
    }
    const qOg = 'SELECT window_id, hit_count FROM og_preview_rate_limits';
    assert.deepEqual(WindowRow.parse(db.prepare(qOg).get()), { window_id: 120, hit_count: 3 });
    db.close();
  });

  it('preserves a fresh OG preview uploaded concurrently during cron sweep', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(readSql('worker/migrations/0001_v2_expand.sql'));
    const nowMs = Date.UTC(2026, 11, 12, 12);
    const expiredIso = new Date(nowMs - OG_PREVIEW_TTL_MS - 60_000).toISOString();
    const freshIso = new Date(nowMs - 5_000).toISOString();
    const ins =
      'INSERT INTO og_previews (room_id,object_key,listed,has_password,capture_allowed,updated_at) VALUES (?,?,1,0,1,?)';
    db.prepare(ins).run('RACE01', 'og-previews/RACE01.jpg', expiredIso);
    const objects = new Map<string, Uint8Array>([['og-previews/RACE01.jpg', new Uint8Array([1, 2])]]);
    const bucket: R2BucketLike = {
      get: async () => null,
      put: async (k, v) => void objects.set(k, v instanceof Uint8Array ? v : new Uint8Array()),
      delete: async (k) => void (Array.isArray(k) ? k.forEach((x) => objects.delete(x)) : objects.delete(k)),
      list: async () => ({
        objects: [...objects.keys()].map((key) => ({ key, uploaded: new Date(nowMs) })),
        truncated: false,
      }),
    };
    let injected = false;
    const d1 = wrapD1(db, async (q) => {
      if (injected || !q.startsWith('SELECT room_id, object_key FROM og_previews')) return;
      injected = true;
      db.prepare("UPDATE og_previews SET updated_at=? WHERE room_id='RACE01'").run(freshIso);
      objects.set('og-previews/RACE01.jpg', new Uint8Array([9, 9, 9]));
    });
    const res = await createCloudflareCronDeps({ DB: d1, OG_PREVIEWS_BUCKET: bucket }, nowMs).r2OrphanSweep?.();
    assert.equal(res?.ok, true);
    assert.equal(res?.ogPreviewsDeleted, 0);
    assert.deepEqual(objects.get('og-previews/RACE01.jpg'), new Uint8Array([9, 9, 9]));
    const row = OgRow.parse(db.prepare("SELECT updated_at FROM og_previews WHERE room_id='RACE01'").get());
    assert.equal(row.updated_at, freshIso);
    db.close();
  });
});
