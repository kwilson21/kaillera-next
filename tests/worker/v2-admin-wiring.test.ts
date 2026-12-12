import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from '../../shared/zod-jitless.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { createD1StatsProvider } from '../../worker/src/http/d1-feedback-stats.ts';
import { LANDING_PAGE_CSP } from '../../worker/src/http/headers.ts';
import { createCloudflareDeps, createLocalWorkerHarness } from '../../worker/src/http/worker-bindings.ts';
import { createWorkerApp } from '../../worker/src/index.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ADMIN_KEY = 'wiring-admin-secret-key-2026!';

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
  };
}

function openMigratedDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const dir of ['server/migrations', 'worker/migrations']) {
    for (const f of readdirSync(resolve(ROOT, dir))
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      db.exec(readFileSync(resolve(ROOT, dir, f), 'utf8'));
    }
  }
  return db;
}

describe('v2 /admin worker wiring and D1 adapters', () => {
  it('rewrites /admin and /admin/ with LANDING_PAGE_CSP, no-store, no COEP, and mounts /admin/api/* + /api/feedback -> D1', async () => {
    const sqlite = openMigratedDb();
    try {
      const d1 = wrapSqliteAsD1(sqlite);
      const harness = createLocalWorkerHarness('secret-signing-key-32-chars-minimum');
      const seenAssetPaths: string[] = [];
      const cfDeps = createCloudflareDeps({
        DB: d1,
        ADMIN_KEY,
        TOKEN_SIGNING_SECRET: 'secret-signing-key-32-chars-minimum',
        IP_HASH_SALT: 'salt',
        ENVIRONMENT: 'test',
        ASSETS: {
          fetch: async (req: Request) => {
            seenAssetPaths.push(new URL(req.url).pathname);
            return new Response('<!doctype html><html>admin-v2</html>', {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            });
          },
        },
      });
      assert.equal(cfDeps.db, d1);
      assert.ok(cfDeps.feedbackSink);
      assert.ok(cfDeps.statsProvider);

      const app = createWorkerApp({
        ...cfDeps,
        rooms: harness.roomAdapter,
        lobby: harness.lobbyAdapter,
      });

      for (const path of ['/admin', '/admin/']) {
        const res = await app.request(`https://example.test${path}`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-security-policy'), LANDING_PAGE_CSP);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('cross-origin-embedder-policy'), null);
      }
      assert.deepEqual(seenAssetPaths, ['/admin/admin-v2.html', '/admin/admin-v2.html']);

      const fbPost = await app.request('https://example.test/api/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
        body: JSON.stringify({
          category: 'bug',
          message: 'Controller drift after pause',
          email: 'p1@example.test',
          page: '/play',
          context: { frame: 120 },
        }),
      });
      assert.equal(fbPost.status, 201);

      const authHeaders = { 'x-admin-key': ADMIN_KEY };
      const statsRes = await app.request('https://example.test/admin/api/stats', { headers: authHeaders });
      assert.equal(statsRes.status, 200);
      const stats = z
        .object({ feedback_count: z.number(), session_log_count: z.number() })
        .parse(await statsRes.json());
      assert.equal(stats.feedback_count, 1);
      assert.equal(stats.session_log_count, 0);

      const logsRes = await app.request('https://example.test/admin/api/session-logs', { headers: authHeaders });
      assert.equal(logsRes.status, 200);

      const fbList = z
        .object({
          entries: z.array(
            z.object({ category: z.string(), message: z.string(), context: z.object({ frame: z.number() }) }),
          ),
        })
        .parse(await (await app.request('https://example.test/admin/api/feedback', { headers: authHeaders })).json());
      assert.equal(fbList.entries.length, 1);
      assert.equal(fbList.entries[0]?.category, 'bug');
      assert.equal(fbList.entries[0]?.message, 'Controller drift after pause');
      assert.equal(fbList.entries[0]?.context.frame, 120);
    } finally {
      sqlite.close();
    }
  });

  it('computes matches_this_week with persistent v2_stats_meta marker surviving retention pruning', async () => {
    const emptySqlite = new DatabaseSync(':memory:');
    try {
      const missingProvider = createD1StatsProvider(wrapSqliteAsD1(emptySqlite));
      assert.deepEqual(await missingProvider(), { matches_this_week: null });
    } finally {
      emptySqlite.close();
    }

    // 1. Cold start with empty session_logs persists v2_stats_meta marker (<7d -> null, >=7d -> 0).
    const coldDb = openMigratedDb();
    try {
      let clockMs = Date.UTC(2026, 11, 1, 12, 0, 0);
      const coldProvider = createD1StatsProvider(wrapSqliteAsD1(coldDb), () => clockMs);
      assert.deepEqual(await coldProvider(), { matches_this_week: null });
      const marker = coldDb.prepare("SELECT value_ms FROM v2_stats_meta WHERE key = 'matches_since_ms'").get();
      assert.equal(marker?.value_ms, Date.UTC(2026, 11, 1, 12, 0, 0));

      clockMs += 6 * 86_400_000;
      assert.deepEqual(await coldProvider(), { matches_this_week: null });
      clockMs += 1 * 86_400_000;
      assert.deepEqual(await coldProvider(), { matches_this_week: 0 });
    } finally {
      coldDb.close();
    }

    // 2. Existing >7d history seeds v2_stats_meta marker, which survives pruning all >7d session_logs rows.
    const sqlite = openMigratedDb();
    try {
      const nowMs = Date.UTC(2026, 11, 12, 12, 0, 0);
      const provider = createD1StatsProvider(wrapSqliteAsD1(sqlite), () => nowMs);
      const ins = sqlite.prepare(
        'INSERT INTO session_logs (id, match_id, room, slot, player_name, mode, summary, log_data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const iso = (daysAgo: number) =>
        new Date(nowMs - daysAgo * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
      ins.run(1, 'm-young', 'R1', 0, 'A', 'rollback', '{}', '[]', iso(3), iso(3));
      ins.run(2, 'm-old', 'R1', 0, 'A', 'rollback', '{}', '[]', iso(10), iso(10));
      ins.run(3, 'm-young', 'R1', 1, 'B', 'rollback', '{}', '[]', iso(2), iso(2));
      ins.run(4, 'm-recent', 'R2', 0, 'C', 'rollback', '{}', '[]', iso(1), iso(1));
      assert.deepEqual(await provider(), { matches_this_week: 2 });

      // Retention prunes the >7d session_logs row: v2_stats_meta keeps exact matches_this_week=2.
      sqlite.prepare("DELETE FROM session_logs WHERE match_id = 'm-old'").run();
      assert.deepEqual(await provider(), { matches_this_week: 2 });
    } finally {
      sqlite.close();
    }
  });
});
