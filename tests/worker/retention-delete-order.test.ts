import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  createCloudflareCronDeps,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type R2BucketLike,
} from '../../worker/src/cron/cf-adapters.ts';
import { JobHealthStampSchema, OG_PREVIEW_TTL_MS } from '../../worker/src/cron/handlers.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { createInMemoryR2Bucket } from '../../worker/src/http/worker-bindings.ts';
import { deleteMatchArtifactsSafely } from '../../worker/src/r2/lifecycles.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const LIFECYCLES_PATH = resolve(ROOT, 'worker/src/r2/lifecycles.ts');
const SHA = 'a'.repeat(64);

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
  };
}

function openFullV1AndV2Db(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const dir of ['server/migrations', 'worker/migrations']) {
    const absDir = resolve(ROOT, dir);
    const files = readdirSync(absDir)
      .filter((n) => n.endsWith('.sql'))
      .sort();
    for (const file of files) {
      db.exec(readFileSync(resolve(absDir, file), 'utf8'));
    }
  }
  return db;
}

function seedArtifact(
  db: DatabaseSync,
  opts: {
    readonly id: string;
    readonly matchId: string;
    readonly lifecycle: 'diagnostics' | 'training' | 'shared';
    readonly objectKey: string;
    readonly sessionSaveKey?: string | null;
    readonly expiresAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO krec_artifacts (
       artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key,
       core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at
     ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 128, 1, 1, '2026-12-01T00:00:00Z', ?)`,
  ).run(opts.id, opts.matchId, opts.lifecycle, opts.objectKey, opts.sessionSaveKey ?? null, SHA, SHA, opts.expiresAt);
}

describe('C-R2-3-LIFECYCLES-RETENTION: delete-R2-before-D1 ordering, retry queue, and orphan sweep', () => {
  it('deletes R2 objects strictly BEFORE D1 rows and enqueues r2_delete_queue on failure', async () => {
    const db = openFullV1AndV2Db();
    let clockMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const krecBucket = createInMemoryR2Bucket(() => clockMs);
    const ogBucket = createInMemoryR2Bucket(() => clockMs);

    try {
      const expiredIso = new Date(clockMs - 60_000).toISOString();
      const activeIso = new Date(clockMs + 7 * 86_400_000).toISOString();

      // Match 1: expired diagnostics KREC + screenshot blob_key (R2 delete fails transiently first, then succeeds on retry)
      const k1 = 'diagnostics/m-fail/1/krec.gz';
      const shot1 = 'diagnostics/m-fail/screenshots/0-120.jpg';
      seedArtifact(db, {
        id: 'a-fail',
        matchId: 'm-fail',
        lifecycle: 'diagnostics',
        objectKey: k1,
        expiresAt: expiredIso,
      });
      db.prepare(
        `INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at)
         VALUES ('m-fail', 0, 120, NULL, ?, 512, ?)`,
      ).run(shot1, expiredIso);
      await krecBucket.put(k1, new Uint8Array([1, 2, 3]));
      await krecBucket.put(shot1, new Uint8Array([0xff, 0xd8, 0xff]));

      // Match 2: expired shared KREC (succeeds immediately; must delete R2 BEFORE D1)
      const k2 = 'shared/m-ok/1/replay.gz';
      seedArtifact(db, { id: 'a-ok', matchId: 'm-ok', lifecycle: 'shared', objectKey: k2, expiresAt: expiredIso });
      await krecBucket.put(k2, new Uint8Array([4, 5, 6]));

      // Match 3: active (unexpired) KREC + session-save + screenshot -> must NEVER be deleted
      const k3 = 'diagnostics/m-live/1/krec.gz';
      const save3 = `diagnostics/session-saves/${SHA}.bin.gz`;
      const shot3 = 'diagnostics/m-live/screenshots/1-200.jpg';
      seedArtifact(db, {
        id: 'a-live',
        matchId: 'm-live',
        lifecycle: 'diagnostics',
        objectKey: k3,
        sessionSaveKey: save3,
        expiresAt: activeIso,
      });
      db.prepare(
        `INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at)
         VALUES ('m-live', 1, 200, NULL, ?, 512, ?)`,
      ).run(shot3, new Date(clockMs - 3 * 3_600_000).toISOString());
      await krecBucket.put(k3, new Uint8Array([7]));
      await krecBucket.put(save3, new Uint8Array([8]));
      await krecBucket.put(shot3, new Uint8Array([9]));

      // Track exact R2 delete order and force transient failure on `k1`
      const opLog: string[] = [];
      let failK1 = true;
      const d1Base = wrapSqliteAsD1(db);
      const tracedD1: D1DatabaseLike = {
        prepare(query: string): D1PreparedStatementLike {
          const inner = d1Base.prepare(query);
          return {
            bind(...values: ReadonlyArray<SqlValue>) {
              inner.bind(...values);
              if (query.startsWith('DELETE FROM krec_artifacts WHERE match_id')) {
                opLog.push(`d1:krec:${String(values[0])}`);
              } else if (query.startsWith('DELETE FROM screenshots WHERE match_id')) {
                opLog.push(`d1:shot:${String(values[0])}`);
              }
              return this;
            },
            all: () => inner.all(),
            run: () => inner.run(),
          };
        },
      };
      const tracedKrecBucket: R2BucketLike = {
        ...krecBucket,
        async delete(keys) {
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            opLog.push(`r2:${key}`);
            if (failK1 && key === k1) throw new Error('R2 transient 503');
            await krecBucket.delete(key);
          }
        },
      };

      const cron1 = createCloudflareCronDeps(
        { DB: tracedD1, KREC_BUCKET: tracedKrecBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      const res1 = await cron1.r2OrphanSweep?.();
      assert.ok(res1);
      assert.equal(res1.expiredMatchesProcessed, 2);

      // Verify R2-before-D1 ordering for m-ok, and D1 rows preserved for m-fail!
      assert.equal(opLog.indexOf(`r2:${k2}`) < opLog.indexOf('d1:krec:m-ok'), true);
      assert.equal(opLog.includes('d1:krec:m-fail'), false);
      assert.equal(opLog.includes('d1:shot:m-fail'), false);

      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'm-ok'").get()?.['c'], 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'm-fail'").get()?.['c'], 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'm-fail'").get()?.['c'], 1);
      const queued = db.prepare('SELECT object_key, match_id, attempts FROM r2_delete_queue').all();
      assert.equal(queued.length, 1);
      assert.equal(queued[0]?.['object_key'], k1);
      assert.equal(queued[0]?.['match_id'], 'm-fail');
      assert.equal(queued[0]?.['attempts'], 1);

      // R2 heals and clock advances past 1h retry window -> retry queue drains AND expired m-fail D1 rows delete
      failK1 = false;
      clockMs += 2 * 3_600_000;
      const cron2 = createCloudflareCronDeps(
        { DB: tracedD1, KREC_BUCKET: tracedKrecBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      const res2 = await cron2.r2OrphanSweep?.();
      assert.ok(res2);
      assert.equal(res2.ok, true);
      assert.equal(res2.retriedDeleted, 1);
      assert.equal(res2.retriedFailed, 0);
      assert.equal(krecBucket.objects.has(k1), false);
      assert.equal(krecBucket.objects.has(shot1), false);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM r2_delete_queue').get()?.['c'], 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'm-fail'").get()?.['c'], 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'm-fail'").get()?.['c'], 0);

      // Active match artifacts (k3, save3, shot3) remain completely untouched!
      assert.equal(krecBucket.objects.has(k3), true);
      assert.equal(krecBucket.objects.has(save3), true);
      assert.equal(krecBucket.objects.has(shot3), true);
    } finally {
      db.close();
    }
  });

  it('sweeps aged orphans across diagnostics/, training/, shared/, and og-previews/ and emits K6 health stamp', async () => {
    const db = openFullV1AndV2Db();
    let clockMs = Date.UTC(2026, 11, 14, 0, 0, 0);
    const krecBucket = createInMemoryR2Bucket(() => clockMs);
    const ogBucket = createInMemoryR2Bucket(() => clockMs);
    try {
      // Seed D1-known keys (must be preserved even when aged > 2 hours)
      const knownDiag = 'diagnostics/live-1/1/krec.gz';
      const knownSave = `shared/session-saves/${SHA}.bin.gz`;
      const knownShared = 'shared/live-2/1/replay.gz';
      const knownShot = 'diagnostics/live-1/screenshots/0-50.jpg';
      const futureIso = new Date(clockMs + 30 * 86_400_000).toISOString();
      seedArtifact(db, {
        id: 'a1',
        matchId: 'live-1',
        lifecycle: 'diagnostics',
        objectKey: knownDiag,
        expiresAt: futureIso,
      });
      seedArtifact(db, {
        id: 'a2',
        matchId: 'live-2',
        lifecycle: 'shared',
        objectKey: knownShared,
        sessionSaveKey: knownSave,
        expiresAt: futureIso,
      });
      db.prepare(
        `INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at)
         VALUES ('live-1', 0, 50, NULL, ?, 256, ?)`,
      ).run(knownShot, new Date(clockMs).toISOString());

      for (const k of [knownDiag, knownSave, knownShared, knownShot]) {
        await krecBucket.put(k, new Uint8Array([1, 2]));
      }

      // Seed unreferenced orphans across all 3 prefixes + aged OG preview orphan
      const orphans = [
        'diagnostics/orphan-1/1/krec.gz',
        'training/orphan-2/1/slot-0/seg-001.gz',
        'shared/orphan-3/1/replay.gz',
      ];
      for (const k of orphans) await krecBucket.put(k, new Uint8Array([9]));
      await ogBucket.put('og-previews/ORPHAN.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
      await ogBucket.put('og-previews/LIVEOK.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
      db.prepare(
        `INSERT INTO og_previews (room_id, object_key, listed, has_password, capture_allowed, updated_at)
         VALUES ('LIVEOK', 'og-previews/LIVEOK.jpg', 1, 0, 1, ?)`,
      ).run(new Date(clockMs + OG_PREVIEW_TTL_MS).toISOString());

      // Advance > 24h so orphans exceed both 1h orphanGraceMs and 24h OG_PREVIEW_TTL_MS; put 1 fresh in-flight upload
      clockMs += OG_PREVIEW_TTL_MS + 60_000;
      const freshInFlight = 'training/inflight-4/1/slot-1/seg-000.gz';
      await krecBucket.put(freshInFlight, new Uint8Array([3]));

      const cron = createCloudflareCronDeps(
        { DB: wrapSqliteAsD1(db), KREC_BUCKET: krecBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      const res = await cron.r2OrphanSweep?.();
      assert.ok(res);
      assert.equal(res.ok, true);
      assert.equal(res.orphansDeleted, 3);
      assert.equal(res.orphansFailed, 0);
      assert.equal(res.ogPreviewsDeleted, 1);
      assert.equal(res.ogPreviewsFailed, 0);

      for (const k of orphans) assert.equal(krecBucket.objects.has(k), false);
      assert.equal(ogBucket.objects.has('og-previews/ORPHAN.jpg'), false);

      // Known D1 keys + fresh in-flight upload + live OG preview remain intact
      for (const k of [knownDiag, knownSave, knownShared, knownShot, freshInFlight]) {
        assert.equal(krecBucket.objects.has(k), true);
      }
      assert.equal(ogBucket.objects.has('og-previews/LIVEOK.jpg'), true);

      // K6 health stamp written to R2 and valid against JobHealthStampSchema
      const stampObj = await krecBucket.get('health-stamps/r2-orphan-sweep.json');
      assert.ok(stampObj?.text);
      const parsedStamp = JobHealthStampSchema.parse(JSON.parse(await stampObj.text()));
      assert.equal(parsedStamp.job, 'r2-orphan-sweep');
      assert.equal(parsedStamp.lastConclusion, 'success');
      assert.equal(res.healthStamp.runId, parsedStamp.runId);
    } finally {
      db.close();
    }
  });

  it('preserves active 30d shared/ artifacts and match observability rows when 7d diagnostics/ expires for the same match', async () => {
    const db = openFullV1AndV2Db();
    let clockMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const krecBucket = createInMemoryR2Bucket(() => clockMs);
    const ogBucket = createInMemoryR2Bucket(() => clockMs);
    try {
      const expiredIso = new Date(clockMs - 60_000).toISOString();
      const activeSharedIso = new Date(clockMs + 23 * 86_400_000).toISOString();

      const diagKey = 'diagnostics/m-partial/1/krec.gz';
      const sharedKey = 'shared/m-partial/1/replay.gz';
      const shotKey = 'diagnostics/m-partial/screenshots/0-99.jpg';

      seedArtifact(db, {
        id: 'p-diag',
        matchId: 'm-partial',
        lifecycle: 'diagnostics',
        objectKey: diagKey,
        expiresAt: expiredIso,
      });
      seedArtifact(db, {
        id: 'p-shared',
        matchId: 'm-partial',
        lifecycle: 'shared',
        objectKey: sharedKey,
        expiresAt: activeSharedIso,
      });
      db.prepare(
        `INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at)
         VALUES ('m-partial', 0, 99, NULL, ?, 256, ?)`,
      ).run(shotKey, expiredIso);
      db.prepare(
        `INSERT INTO match_metrics (match_id, mode, peer_count, frames, duration_sec, created_at)
         VALUES ('m-partial', 'rollback', 2, 1800, 30, ?)`,
      ).run(expiredIso);

      await krecBucket.put(diagKey, new Uint8Array([1]));
      await krecBucket.put(sharedKey, new Uint8Array([2]));
      await krecBucket.put(shotKey, new Uint8Array([3]));

      const cron = createCloudflareCronDeps(
        { DB: wrapSqliteAsD1(db), KREC_BUCKET: krecBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      const res = await cron.r2OrphanSweep?.();
      assert.ok(res);
      assert.equal(res.ok, true);

      // Expired 7d diagnostics/ deleted from R2 & D1, while active 30d shared/, screenshot, and match_metrics stay intact!
      assert.equal(krecBucket.objects.has(diagKey), false);
      assert.equal(krecBucket.objects.has(sharedKey), true);
      assert.equal(krecBucket.objects.has(shotKey), true);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'm-partial'").get()?.['c'], 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'm-partial'").get()?.['c'], 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM match_metrics WHERE match_id = 'm-partial'").get()?.['c'], 1);

      // Once the 30d shared/ artifact also expires, all remaining R2 & D1 rows for m-partial are cleaned up cleanly
      clockMs += 24 * 86_400_000;
      const cron2 = createCloudflareCronDeps(
        { DB: wrapSqliteAsD1(db), KREC_BUCKET: krecBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      const res2 = await cron2.r2OrphanSweep?.();
      assert.ok(res2);
      assert.equal(res2.ok, true);
      assert.equal(krecBucket.objects.has(sharedKey), false);
      assert.equal(krecBucket.objects.has(shotKey), false);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'm-partial'").get()?.['c'], 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'm-partial'").get()?.['c'], 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM match_metrics WHERE match_id = 'm-partial'").get()?.['c'], 0);
    } finally {
      db.close();
    }
  });

  it('K4 negative control: D1-before-R2 mutant deletes D1 rows despite R2 failure and fails RED', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'kn-retention-mut-'));
    try {
      const orig = readFileSync(LIFECYCLES_PATH, 'utf8');
      const target = '  if (r2Failed > 0) {\n    return { matchId, r2Deleted, r2Failed, d1Deleted: false };\n  }';
      assert.ok(orig.includes(target), 'mutant target missing in lifecycles.ts');
      const mutated = orig.replace(target, '  /* K4 mutant: delete D1 even when R2 delete failed! */');
      const outfile = join(tmpDir, 'lifecycles-mut.mjs');
      await build({
        bundle: true,
        format: 'esm',
        platform: 'node',
        logLevel: 'silent',
        stdin: { contents: mutated, resolveDir: dirname(LIFECYCLES_PATH), loader: 'ts' },
        outfile,
      });
      // SAFETY: esbuild bundled our own mutated lifecycles module into an isolated temp file.
      const mutMod = (await import(pathToFileURL(outfile).href)) as {
        deleteMatchArtifactsSafely: typeof deleteMatchArtifactsSafely;
      };

      const runStrictOrderCheck = async (fn: typeof deleteMatchArtifactsSafely) => {
        const log: string[] = [];
        const res = await fn('m-k4', ['diagnostics/m-k4/1/krec.gz'], {
          async deleteR2Object(key) {
            log.push(`r2:${key}`);
            throw new Error('R2 down');
          },
          async enqueueRetryDelete(key) {
            log.push(`retry:${key}`);
          },
          async deleteD1MatchRows(mid) {
            log.push(`d1:${mid}`);
          },
        });
        assert.equal(res.d1Deleted, false);
        assert.equal(log.includes('d1:m-k4'), false);
      };

      await runStrictOrderCheck(deleteMatchArtifactsSafely);
      await assert.rejects(() => runStrictOrderCheck(mutMod.deleteMatchArtifactsSafely));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('expires standalone observability-only match_retention rows across all 7 D1 tables without deleting unrelated client_events', async () => {
    const db = openFullV1AndV2Db();
    const clockMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const krecBucket = createInMemoryR2Bucket(() => clockMs);
    const ogBucket = createInMemoryR2Bucket(() => clockMs);
    try {
      const oldCreated = '2026-10-01T00:00:00Z';
      const oldExpired = '2026-11-01T00:00:00Z';
      const shotKey = 'diagnostics/m-obs-only/screenshots/0-10.jpg';
      await krecBucket.put(shotKey, new Uint8Array([1, 2, 3]));
      db.prepare(
        "INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at, evicted_at) VALUES (?, ?, ?, 'normal', ?, ?)",
      ).run('m-obs-only', 'ROOM1', oldCreated, oldCreated, oldExpired);
      db.prepare(
        'INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at) VALUES (?, 0, 10, NULL, ?, 3, ?)',
      ).run('m-obs-only', shotKey, oldCreated);
      db.prepare(
        'INSERT INTO desync_events (match_id, frame, field, slot, "trigger", created_at) VALUES (?, 10, ?, 0, ?, ?)',
      ).run('m-obs-only', 'rdram', 'auto', oldCreated);
      db.prepare(
        'INSERT INTO session_logs (match_id, room, slot, player_name, mode, summary, log_data, ended_by, ip_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('m-obs-only', 'ROOM1', 'Alice', 'rollback', '{}', '[]', 'normal', 'h1', oldCreated, oldCreated);
      db.prepare(
        'INSERT INTO session_log_chunks (match_id, slot, kind, first_seq, last_seq, entries, size) VALUES (?, 0, ?, 0, 0, ?, 10)',
      ).run('m-obs-only', 'log', '["hi"]');
      db.prepare(
        'INSERT INTO session_log_evictions (match_id, slot, kind, entries, through_seq) VALUES (?, 0, ?, 1, 0)',
      ).run('m-obs-only', 'log');
      db.prepare(
        'INSERT INTO match_metrics (match_id, mode, peer_count, frames, duration_sec, created_at) VALUES (?, ?, 2, 600, 10, ?)',
      ).run('m-obs-only', 'rollback', oldCreated);
      db.prepare(
        'INSERT INTO client_events (type, message, meta, room, slot, created_at) VALUES (?, ?, ?, ?, 0, ?)',
      ).run('stall', 'stalled', '{"match_id":"m-obs-only"}', 'ROOM1', oldCreated);
      // Unrelated client event must remain untouched.
      db.prepare(
        'INSERT INTO client_events (type, message, meta, room, slot, created_at) VALUES (?, ?, ?, ?, 0, ?)',
      ).run('stall', 'keep', '{"match_id":"m-other"}', 'ROOM1', oldCreated);

      const cron = createCloudflareCronDeps(
        { DB: wrapSqliteAsD1(db), KREC_BUCKET: krecBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      const res = await cron.r2OrphanSweep?.();
      assert.equal(res?.ok, true);
      assert.equal(krecBucket.objects.has(shotKey), false);
      for (const tbl of [
        'screenshots',
        'desync_events',
        'session_log_chunks',
        'session_log_evictions',
        'session_logs',
        'match_metrics',
        'match_retention',
      ]) {
        assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${tbl} WHERE match_id = 'm-obs-only'`).get()?.c, 0, tbl);
      }
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM client_events').get()?.c, 1);
      assert.equal(db.prepare('SELECT meta FROM client_events').get()?.meta, '{"match_id":"m-other"}');
    } finally {
      db.close();
    }
  });

  it('skips deletion if match_retention was newly flagged before claimMatchForDeletion executes', async () => {
    const db = openFullV1AndV2Db();
    const clockMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const krecBucket = createInMemoryR2Bucket(() => clockMs);
    const ogBucket = createInMemoryR2Bucket(() => clockMs);
    try {
      const oldCreated = '2026-10-01 00:00:00';
      const freshSql = '2026-12-14 12:00:00';
      const earlyKey = 'diagnostics/m-early/screenshots/0-1.jpg';
      const shotKey = 'diagnostics/m-flagged-race/screenshots/0-10.jpg';
      await krecBucket.put(earlyKey, new Uint8Array([1, 2, 3]));
      await krecBucket.put(shotKey, new Uint8Array([9, 8, 7]));
      db.prepare(
        "INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at) VALUES (?, ?, ?, 'normal', ?)",
      ).run('m-early', 'REARLY', oldCreated, oldCreated);
      db.prepare(
        'INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at) VALUES (?, 0, 1, NULL, ?, 3, ?)',
      ).run('m-early', earlyKey, oldCreated);
      db.prepare(
        "INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at) VALUES (?, ?, ?, 'normal', ?)",
      ).run('m-flagged-race', 'RFLAG', oldCreated, oldCreated);
      db.prepare(
        'INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at) VALUES (?, 0, 10, NULL, ?, 3, ?)',
      ).run('m-flagged-race', shotKey, oldCreated);
      // Flag m-flagged-race DURING m-early's R2 deletion, AFTER listExpiredMatches selected both batches!
      const raceBucket: R2BucketLike = {
        ...krecBucket,
        async delete(keys) {
          await krecBucket.delete(keys);
          if (keys === earlyKey || (Array.isArray(keys) && keys.includes(earlyKey))) {
            db.prepare("UPDATE match_retention SET tier = 'flagged', last_touched_at = ? WHERE match_id = ?").run(
              freshSql,
              'm-flagged-race',
            );
          }
        },
      };
      const cron = createCloudflareCronDeps(
        { DB: wrapSqliteAsD1(db), KREC_BUCKET: raceBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      const res = await cron.r2OrphanSweep?.();
      assert.equal(res?.ok, true);
      assert.equal(krecBucket.objects.has(earlyKey), false);
      assert.equal(krecBucket.objects.has(shotKey), true);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS c FROM match_retention WHERE match_id = 'm-flagged-race'").get()?.c,
        1,
      );
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'm-flagged-race'").get()?.c, 1);
    } finally {
      db.close();
    }
  });

  it('resumes interrupted observability-only cleanup on later sweeps after transient R2 delete failure', async () => {
    const db = openFullV1AndV2Db();
    let clockMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const krecBucket = createInMemoryR2Bucket(() => clockMs);
    const ogBucket = createInMemoryR2Bucket(() => clockMs);
    try {
      const oldCreated = '2026-10-01 00:00:00';
      const shotKey = 'diagnostics/m-resume-obs/screenshots/0-10.jpg';
      await krecBucket.put(shotKey, new Uint8Array([4, 5, 6]));
      db.prepare(
        "INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at) VALUES (?, ?, ?, 'normal', ?)",
      ).run('m-resume-obs', 'RRES', oldCreated, oldCreated);
      db.prepare(
        'INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at) VALUES (?, 0, 10, NULL, ?, 3, ?)',
      ).run('m-resume-obs', shotKey, oldCreated);

      // Sweep 1: R2 delete fails transiently -> deleting_at is stamped and D1 rows are preserved.
      const failingBucket: R2BucketLike = {
        ...krecBucket,
        async delete() {
          throw new Error('R2 temporary outage');
        },
      };
      const cron1 = createCloudflareCronDeps(
        { DB: wrapSqliteAsD1(db), KREC_BUCKET: failingBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      await cron1.r2OrphanSweep?.();
      assert.equal(krecBucket.objects.has(shotKey), true);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'm-resume-obs'").get()?.c, 1);
      assert.ok(
        db.prepare("SELECT deleting_at FROM match_retention WHERE match_id = 'm-resume-obs'").get()?.deleting_at,
      );

      // Sweep 2 (after retry window): R2 recovers -> previously claimed match resumes and finishes D1 cleanup.
      clockMs += 10 * 60_000;
      const cron2 = createCloudflareCronDeps(
        { DB: wrapSqliteAsD1(db), KREC_BUCKET: krecBucket, OG_PREVIEWS_BUCKET: ogBucket },
        clockMs,
      );
      await cron2.r2OrphanSweep?.();
      assert.equal(krecBucket.objects.has(shotKey), false);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM screenshots WHERE match_id = 'm-resume-obs'").get()?.c, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM match_retention WHERE match_id = 'm-resume-obs'").get()?.c, 0);
    } finally {
      db.close();
    }
  });

  it('preserves active session archives and flagged 180d matches, deleting archives R2-before-D1 only after claim', async () => {
    const db = openFullV1AndV2Db();
    let clockMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const krec = createInMemoryR2Bucket(() => clockMs);
    const og = createInMemoryR2Bucket(() => clockMs);
    try {
      const ts = '2026-11-01 12:00:00';
      const exp = new Date(clockMs - 60_000).toISOString();
      const sKey = 'shared/m-f/1/r.gz';
      const tKey = 'training/m-f/1/slot-0/s.gz';
      const shot = 'diagnostics/m-f/shots/0-10.jpg';
      const arch = 'matches/m-f/sessions/tok-f/0.entries.jsonl.gz';
      const stale = 'matches/m-f/sessions/stale/0.gz';
      const collide = 'matches/m-f/sessions/tok-f-old/0.gz';
      seedArtifact(db, { id: 'f-s', matchId: 'm-f', lifecycle: 'shared', objectKey: sKey, expiresAt: exp });
      seedArtifact(db, { id: 'f-t', matchId: 'm-f', lifecycle: 'training', objectKey: tKey, expiresAt: exp });
      db.exec(`
        INSERT INTO krec_artifact_subjects (artifact_id, contributor_id) VALUES ('f-s', 'c1');
        INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at, archived_at, evicted_at, archive_token) VALUES ('m-f', 'RF', '${ts}', 'flagged', '${ts}', '${ts}', '${ts}', 'tok-f');
        INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at) VALUES ('m-f', 0, 10, NULL, '${shot}', 3, '${ts}');
        INSERT INTO desync_events (match_id, frame, field, slot, "trigger", created_at) VALUES ('m-f', 10, 'r', 0, 'a', '${ts}');
        INSERT INTO session_logs (match_id, room, slot, player_name, mode, summary, log_data, ended_by, ip_hash, created_at, updated_at) VALUES ('m-f', 'RF', 0, 'A', 'rollback', '{}', '[]', 'n', 'h', '${ts}', '${ts}');
        INSERT INTO match_metrics (match_id, mode, peer_count, frames, duration_sec, created_at) VALUES ('m-f', 'rollback', 2, 600, 10, '${ts}');
        INSERT INTO client_events (type, message, meta, room, slot, created_at) VALUES ('s', 's', '{"match_id":"m-f"}', 'RF', 0, '${ts}');
      `);
      for (const k of [sKey, tKey, shot, arch, stale, collide]) await krec.put(k, new Uint8Array([1]));

      const opLog: string[] = [];
      const listed: string[] = [];
      let failArch = true;
      const baseD1 = wrapSqliteAsD1(db);
      const d1: D1DatabaseLike = {
        prepare: (sql) => {
          const st = baseD1.prepare(sql);
          return {
            bind: (...v) => (
              st.bind(...v),
              sql.startsWith('DELETE FROM match_retention WHERE match_id') && opLog.push(`d1:${String(v[0])}`),
              st
            ),
            all: () => st.all(),
            run: () => st.run(),
          };
        },
      };
      const bucket: R2BucketLike = {
        ...krec,
        list: async (o) => (o?.prefix && listed.push(o.prefix), krec.list(o)),
        delete: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            opLog.push(`r2:${k}`);
            if (failArch && k === arch) throw new Error('R2 503');
            await krec.delete(k);
          }
        },
      };
      const sweep = () =>
        createCloudflareCronDeps({ DB: d1, KREC_BUCKET: bucket, OG_PREVIEWS_BUCKET: og }, clockMs).r2OrphanSweep?.();
      const cnt = (sql: string) => db.prepare(sql).get()?.c;

      // Sweep 1 (within 180d, aged >1h): stale/prefix-collision swept; live archive + flagged match preserved.
      clockMs += 2 * 3_600_000;
      const res1 = await sweep();
      assert.equal(res1?.ok && res1.orphansDeleted, 2);
      assert.deepEqual(
        [sKey, tKey, shot, arch, stale, collide].map((k) => krec.objects.has(k)),
        [false, false, true, true, false, false],
      );
      assert.equal(listed.includes('matches/m-f/sessions/tok-f/'), false);
      assert.equal(cnt("SELECT COUNT(*) AS c FROM krec_artifacts WHERE match_id = 'm-f'"), 0);
      assert.equal(cnt("SELECT COUNT(*) AS c FROM krec_artifact_subjects WHERE artifact_id = 'f-s'"), 0);
      for (const t of ['screenshots', 'desync_events', 'session_logs', 'match_metrics', 'match_retention']) {
        assert.equal(cnt(`SELECT COUNT(*) AS c FROM ${t} WHERE match_id = 'm-f'`), 1, t);
      }
      assert.equal(cnt('SELECT COUNT(*) AS c FROM client_events'), 1);

      // Sweep 2 (past 180d, archive delete fails): deleting_at stamped, D1 rows intact.
      clockMs += 150 * 86_400_000;
      await sweep();
      assert.equal(listed.includes('matches/m-f/sessions/tok-f/'), true);
      assert.ok(db.prepare("SELECT deleting_at FROM match_retention WHERE match_id = 'm-f'").get()?.deleting_at);
      assert.equal(krec.objects.has(arch) && !opLog.includes('d1:m-f'), true);

      // Sweep 3 (R2 heals): archive deleted strictly BEFORE D1 match_retention row.
      failArch = false;
      clockMs += 2 * 3_600_000;
      opLog.length = 0;
      assert.equal((await sweep())?.ok, true);
      assert.ok(opLog.indexOf(`r2:${arch}`) >= 0 && opLog.indexOf(`r2:${arch}`) < opLog.indexOf('d1:m-f'));
      assert.equal(krec.objects.has(arch) || krec.objects.has(shot), false);
      assert.equal(cnt("SELECT COUNT(*) AS c FROM match_retention WHERE match_id = 'm-f'"), 0);
      assert.equal(cnt('SELECT COUNT(*) AS c FROM client_events'), 0);
    } finally {
      db.close();
    }
  });
});
