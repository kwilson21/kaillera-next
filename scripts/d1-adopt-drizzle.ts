import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REQUIRED_V1_MIGRATIONS = [
  '0001',
  '0002',
  '0003',
  '0004',
  '0005',
  '0006',
  '0007',
  '0008',
  '0009',
  '0010',
  '0011',
  '0012',
  '0013',
  '0014',
] as const;

export interface AdoptionReport {
  readonly verifiedV1Migrations: number;
  readonly drizzleSeeded: boolean;
  readonly expandApplied: boolean;
  readonly expandHash: string;
  readonly appliedMigrations: readonly string[];
  readonly appliedCount: number;
}

/**
 * D4 One-Time D1 `schema_migrations` -> Drizzle Adoption Runbook (local SQLite copy verifier).
 *
 * 1. Verifies all 14 existing production migrations (`0001..0014`, incl. consent `0009..0012`) are applied.
 * 2. Creates Drizzle's `__drizzle_migrations` tracking table and seeds the baseline without touching existing rows.
 * 3. Applies all `worker/migrations/*.sql` files (sorted) idempotently and records their SHA-256 hashes.
 */
export function runD1DrizzleAdoptionOnSqlite(db: DatabaseSync): AdoptionReport {
  const versionRows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  const appliedVersions = new Set<string>();
  for (const row of versionRows) {
    const v = row.version;
    if (typeof v === 'string') appliedVersions.add(v);
  }

  for (const required of REQUIRED_V1_MIGRATIONS) {
    if (!appliedVersions.has(required)) {
      throw new Error(`Cannot adopt DB: missing required v1 migration ${required} in schema_migrations`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
  `);

  const baselineHash = createHash('sha256').update('v1-baseline-0001-0014').digest('hex');
  const now = Date.now();
  const insertBaseline = db.prepare('INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
  const baselineRes = insertBaseline.run(baselineHash, now);

  const migrationsDir = resolve(ROOT, 'worker/migrations');
  const migrationFiles = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const checkMigration = db.prepare('SELECT 1 FROM __drizzle_migrations WHERE hash = ?');
  const recordMigration = db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
  const appliedMigrations: string[] = [];
  let expandHash = '';
  let expandApplied = false;

  for (const file of migrationFiles) {
    const migrationSql = readFileSync(resolve(migrationsDir, file), 'utf8');
    const hash = createHash('sha256').update(migrationSql).digest('hex');
    if (file === '0001_v2_expand.sql') {
      expandHash = hash;
    }
    const existing = checkMigration.get(hash);
    if (!existing) {
      db.exec(migrationSql);
      recordMigration.run(hash, Date.now());
      appliedMigrations.push(file);
      if (file === '0001_v2_expand.sql') {
        expandApplied = true;
      }
    }
  }

  return {
    verifiedV1Migrations: REQUIRED_V1_MIGRATIONS.length,
    drizzleSeeded: Number(baselineRes.changes) > 0,
    expandApplied,
    expandHash,
    appliedMigrations,
    appliedCount: appliedMigrations.length,
  };
}
