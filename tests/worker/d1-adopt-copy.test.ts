import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runD1DrizzleAdoptionOnSqlite } from '../../scripts/d1-adopt-drizzle.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('D4 D1 schema_migrations -> Drizzle adoption runbook succeeds on a full 0001..0014 SQLite copy', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const migDir = resolve(ROOT, 'server/migrations');
  const files = readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(files.length, 14);

  const rec = db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)');
  for (const file of files) {
    const sql = readFileSync(resolve(migDir, file), 'utf8');
    db.exec(sql);
    const [version, ...rest] = file.replace(/\.sql$/, '').split('_');
    rec.run(version!, rest.join('_'));
  }

  // Insert existing v1 consent & feedback rows to prove zero data loss during adoption
  db.prepare(
    "INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at) VALUES ('rh1', 'c1', 1, 1, '2026-12-01T00:00:00Z')",
  ).run();

  const first = runD1DrizzleAdoptionOnSqlite(db);
  assert.equal(first.verifiedV1Migrations, 14);
  assert.equal(first.drizzleSeeded, true);
  assert.equal(first.expandApplied, true);
  assert.equal(first.appliedCount, 6);
  assert.deepEqual(first.appliedMigrations, [
    '0001_v2_expand.sql',
    '0002_v2_feedback.sql',
    '0003_v2_stats_meta.sql',
    '0004_v2_training_consent.sql',
    '0005_v2_og_preview_quota.sql',
    '0006_v2_krec_subjects.sql',
  ]);

  // Re-running adoption is strictly idempotent
  const second = runD1DrizzleAdoptionOnSqlite(db);
  assert.equal(second.drizzleSeeded, false);
  assert.equal(second.expandApplied, false);
  assert.equal(second.appliedCount, 0);
  assert.deepEqual(second.appliedMigrations, []);

  // Verify existing v1 rows survived AND new v2 tables exist
  const consentRow = db.prepare("SELECT contributor_id FROM training_consent WHERE receipt_hash = 'rh1'").get();
  assert.equal(consentRow?.contributor_id, 'c1');

  const v2Tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('core_builds', 'krec_artifacts', 'r2_delete_queue', 'og_previews', 'v2_feedback', 'v2_stats_meta') ORDER BY name",
    )
    .all();
  assert.equal(v2Tables.length, 6);
  db.close();
});

test('D4 D1 Drizzle adoption rejects a SQLite copy missing any required 0001..0014 v1 migration', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const rec = db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)');
  for (let i = 1; i <= 14; i += 1) {
    if (i === 9) continue;
    rec.run(String(i).padStart(4, '0'), `mig_${i}`);
  }
  assert.throws(() => runD1DrizzleAdoptionOnSqlite(db), /missing required v1 migration 0009/);
  db.close();
});
