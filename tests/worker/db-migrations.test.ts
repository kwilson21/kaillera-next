import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getTableName } from 'drizzle-orm';
import {
  krecArtifactSubjects,
  ogPreviewRateLimits,
  trainingConsent,
  trainingRateLimits,
  v2Feedback,
  v2Schema,
  v2StatsMeta,
} from '../../worker/src/db/schema.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIGRATIONS_DIR = resolve(ROOT, 'worker/migrations');

test('worker/migrations 0001..0005 execute cleanly, re-run idempotently, enforce CHECK constraints, and stay portable', () => {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  assert.deepEqual(files, [
    '0001_v2_expand.sql',
    '0002_v2_feedback.sql',
    '0003_v2_stats_meta.sql',
    '0004_v2_training_consent.sql',
    '0005_v2_og_preview_quota.sql',
    '0006_v2_krec_subjects.sql',
  ]);

  const db = new DatabaseSync(':memory:');
  for (const file of files) {
    const sql = readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8');
    assert.doesNotMatch(sql, /\b(?:DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b[^;]*\bLIMIT\b/is);
    assert.doesNotMatch(sql, /\b(?:SIN|COS|TAN|ASIN|ACOS|ATAN|POW|POWER|SQRT|EXP|LN|LOG10|CEIL|FLOOR|MOD)\s*\(/i);
    db.exec(sql);
  }

  // Re-run both migrations idempotently
  for (const file of files) {
    const sql = readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8');
    db.exec(sql);
  }

  // Verify v2_feedback columns and indexes
  const cols = db.prepare("PRAGMA table_info('v2_feedback')").all();
  const colNames = cols.map((row) => String(row.name));
  assert.deepEqual(colNames, [
    'id',
    'category',
    'message',
    'email',
    'page',
    'context_json',
    'room_code',
    'match_id',
    'user_agent',
    'ip_hash',
    'received_at_ms',
    'created_at',
  ]);

  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'v2_feedback' ORDER BY name")
    .all()
    .map((row) => String(row.name));
  assert.ok(indexes.includes('idx_v2_feedback_received_at'));
  assert.ok(indexes.includes('idx_v2_feedback_category_received_at'));

  // Valid categories succeed
  const insert = db.prepare(
    'INSERT INTO v2_feedback (id, category, message, ip_hash, received_at_ms) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run('fb-1', 'bug', 'desync happened', 'hash1', 1_700_000_000_000);
  insert.run('fb-2', 'feature', 'add replay speed', 'hash2', 1_700_000_001_000);
  insert.run('fb-3', 'general', 'great netcode', 'hash3', 1_700_000_002_000);

  // Invalid category rejected by CHECK constraint
  assert.throws(() => {
    insert.run('fb-bad', 'spam', 'invalid category', 'hash4', 1_700_000_003_000);
  }, /CHECK constraint failed/);

  // Drizzle schema registration matches table names
  assert.equal(getTableName(v2Feedback), 'v2_feedback');
  assert.equal(v2Schema.v2Feedback, v2Feedback);
  assert.equal(getTableName(v2StatsMeta), 'v2_stats_meta');
  assert.equal(v2Schema.v2StatsMeta, v2StatsMeta);

  const metaCols = db
    .prepare("PRAGMA table_info('v2_stats_meta')")
    .all()
    .map((row) => String(row.name));
  assert.deepEqual(metaCols, ['key', 'value_ms', 'updated_at']);
  assert.equal(getTableName(trainingConsent), 'training_consent');
  assert.equal(getTableName(krecArtifactSubjects), 'krec_artifact_subjects');
  assert.equal(v2Schema.krecArtifactSubjects, krecArtifactSubjects);
  assert.equal(v2Schema.trainingConsent, trainingConsent);
  assert.equal(getTableName(trainingRateLimits), 'training_rate_limits');
  assert.equal(v2Schema.trainingRateLimits, trainingRateLimits);

  // Verify training_consent & training_rate_limits columns and CHECK constraints
  const consentCols = db
    .prepare("PRAGMA table_info('training_consent')")
    .all()
    .map((row) => String(row.name));
  assert.deepEqual(consentCols, ['receipt_hash', 'contributor_id', 'revision', 'notice_version', 'updated_at']);
  const insConsent = db.prepare(
    'INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at) VALUES (?, ?, ?, ?, ?)',
  );
  insConsent.run('rh-ok', 'cid-ok', 1, null, '2026-12-11T00:00:00Z');
  assert.throws(() => insConsent.run('rh-bad-rev', 'cid-bad-rev', 0, 1, '2026-12-11T00:00:00Z'), /CHECK constraint/);
  assert.throws(() => insConsent.run('rh-bad-not', 'cid-bad-not', 1, 0, '2026-12-11T00:00:00Z'), /CHECK constraint/);
  assert.throws(
    () =>
      db.prepare('INSERT INTO training_rate_limits (ip_hash, window_id, hit_count) VALUES (?, ?, ?)').run('h', 1, 0),
    /CHECK constraint/,
  );

  // Verify og_preview_rate_limits schema and CHECK constraint
  assert.equal(getTableName(ogPreviewRateLimits), 'og_preview_rate_limits');
  assert.equal(v2Schema.ogPreviewRateLimits, ogPreviewRateLimits);
  const ogQuotaCols = db
    .prepare("PRAGMA table_info('og_preview_rate_limits')")
    .all()
    .map((row) => String(row.name));
  assert.deepEqual(ogQuotaCols, ['bucket_key', 'window_id', 'hit_count']);
  assert.throws(
    () =>
      db
        .prepare('INSERT INTO og_preview_rate_limits (bucket_key, window_id, hit_count) VALUES (?, ?, ?)')
        .run('ip:1', 1, 0),
    /CHECK constraint/,
  );

  db.close();
});
