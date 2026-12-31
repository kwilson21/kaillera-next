import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_D1_DATABASE,
  runD1AdoptionCli,
  type D1CommandRunner,
  type D1QueryRow,
} from '../../scripts/d1-adopt-drizzle.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function createV1MemoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const migDir = resolve(ROOT, 'server/migrations');
  const rec = db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)');
  for (const file of readdirSync(migDir).sort()) {
    if (!file.endsWith('.sql')) continue;
    db.exec(readFileSync(resolve(migDir, file), 'utf8'));
    const [version, ...rest] = file.replace(/\.sql$/, '').split('_');
    rec.run(version!, rest.join('_'));
  }
  return db;
}

function makeRunner(db: DatabaseSync): D1CommandRunner {
  return {
    queryRows(sql: string): readonly D1QueryRow[] {
      const out: D1QueryRow[] = [];
      for (const r of db.prepare(sql).all()) {
        out.push({
          name: typeof r.name === 'string' ? r.name : undefined,
          version: typeof r.version === 'string' ? r.version : undefined,
          hash: typeof r.hash === 'string' ? r.hash : undefined,
        });
      }
      return out;
    },
    executeSqlFile(sqlFilePath: string): void {
      db.exec(readFileSync(sqlFilePath, 'utf8'));
    },
  };
}

function assertRemoteSafetyGatesEnforced(mutantSkipRemoteSafety: boolean): void {
  const emptyBackupDir = mkdtempSync(join(tmpdir(), 'kn-d1-k4-'));
  const db = createV1MemoryDb();
  try {
    const runner = makeRunner(db);
    assert.throws(
      () =>
        runD1AdoptionCli({
          target: { kind: 'd1', database: DEFAULT_D1_DATABASE, remote: true, configPath: 'worker/wrangler.jsonc' },
          dryRun: false,
          confirm: false,
          backupDir: emptyBackupDir,
          maxBackupAgeHours: 48,
          json: false,
          nowMs: Date.parse('2026-12-31T06:00:00Z'),
          runner,
          mutantSkipRemoteSafety,
        }),
      /without explicit --confirm|Missing backup stamp/,
      'Remote D1 adoption must fail closed without --confirm and fresh backup',
    );
  } finally {
    db.close();
    rmSync(emptyBackupDir, { recursive: true, force: true });
  }
}

test('K4 Negative-Control Mutant: remote D1 safety gates fail closed and mutant turns red', () => {
  assertRemoteSafetyGatesEnforced(false);
  assert.throws(() => assertRemoteSafetyGatesEnforced(true), assert.AssertionError);
});
