import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_D1_DATABASE,
  parseD1AdoptCliArgs,
  runD1AdoptionCli,
  type D1CommandRunner,
  type D1QueryRow,
} from '../../scripts/d1-adopt-drizzle.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function seedFullV1SqliteFile(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    const migDir = resolve(ROOT, 'server/migrations');
    const files = readdirSync(migDir).sort();
    const rec = db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)');
    for (const file of files) {
      if (!file.endsWith('.sql')) continue;
      db.exec(readFileSync(resolve(migDir, file), 'utf8'));
      const [version, ...rest] = file.replace(/\.sql$/, '').split('_');
      rec.run(version!, rest.join('_'));
    }
    db.prepare(
      "INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at) VALUES ('rh-cli', 'c-cli', 1, 1, '2026-12-01T00:00:00Z')",
    ).run();
  } finally {
    db.close();
  }
}

function writeBackupStamp(backupDir: string, createdAtIso: string): void {
  writeFileSync(
    join(backupDir, 'latest.json'),
    JSON.stringify({
      database: DEFAULT_D1_DATABASE,
      file: 'd1-20261231T000000Z.sql.gz.age',
      sha256: 'abc123',
      encrypted: true,
      createdAt: createdAtIso,
    }),
  );
}

function createSqliteBackedD1Runner(db: DatabaseSync) {
  const executedSql: string[] = [];
  const runner: D1CommandRunner = {
    queryRows(sql: string): readonly D1QueryRow[] {
      const rows = db.prepare(sql).all();
      const out: D1QueryRow[] = [];
      for (const r of rows) {
        out.push({
          name: typeof r.name === 'string' ? r.name : undefined,
          version: typeof r.version === 'string' ? r.version : undefined,
          hash: typeof r.hash === 'string' ? r.hash : undefined,
        });
      }
      return out;
    },
    executeSqlFile(sqlFilePath: string): void {
      const sql = readFileSync(sqlFilePath, 'utf8');
      executedSql.push(sql);
      db.exec(sql);
    },
  };
  return { runner, executedSql };
}

test('parseD1AdoptCliArgs defaults to kaillera-next-logs local and rejects conflicting flags', () => {
  const def = parseD1AdoptCliArgs(['--dry-run']);
  assert.equal(def.target.kind, 'd1');
  if (def.target.kind === 'd1') {
    assert.equal(def.target.database, DEFAULT_D1_DATABASE);
    assert.equal(def.target.remote, false);
  }
  assert.equal(def.dryRun, true);
  assert.equal(def.confirm, false);

  const remote = parseD1AdoptCliArgs(['--remote', '--confirm', '--backup-dir', 'custom/dir', '--json']);
  assert.equal(remote.target.kind, 'd1');
  if (remote.target.kind === 'd1') assert.equal(remote.target.remote, true);
  assert.equal(remote.confirm, true);
  assert.equal(remote.backupDir, 'custom/dir');
  assert.equal(remote.json, true);

  assert.throws(() => parseD1AdoptCliArgs(['--remote', '--local']), /Cannot specify both/);
  assert.throws(() => parseD1AdoptCliArgs(['--sqlite', 'a.db', '--remote']), /Cannot combine --sqlite/);
  assert.throws(() => parseD1AdoptCliArgs(['--bogus']), /Unknown flag/);
});

test('SQLite CLI --dry-run does not mutate DB, then live run adopts 0001..0014 and stays idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-d1-cli-sqlite-'));
  try {
    const dbPath = join(dir, 'v1.sqlite');
    seedFullV1SqliteFile(dbPath);

    const dry = runD1AdoptionCli({
      target: { kind: 'sqlite', sqlitePath: dbPath },
      dryRun: true,
      confirm: false,
      backupDir: dir,
      maxBackupAgeHours: 48,
      json: false,
      nowMs: 1_700_000_000_000,
    });
    assert.equal(dry.mode, 'sqlite');
    assert.equal(dry.dryRun, true);
    assert.equal(dry.verifiedV1Migrations, 14);
    assert.equal(dry.drizzleTableExists, false);
    assert.equal(dry.baselineSeedNeeded, true);
    assert.equal(dry.pendingMigrations.length, 6);
    assert.deepEqual(dry.appliedMigrations, []);

    const verifyDry = new DatabaseSync(dbPath, { readOnly: true });
    const tbl = verifyDry
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
      .get();
    assert.equal(tbl, undefined, 'dry-run must not create __drizzle_migrations');
    verifyDry.close();

    const live = runD1AdoptionCli({
      target: { kind: 'sqlite', sqlitePath: dbPath },
      dryRun: false,
      confirm: false,
      backupDir: dir,
      maxBackupAgeHours: 48,
      json: false,
      nowMs: 1_700_000_000_000,
    });
    assert.equal(live.appliedMigrations.length, 6);

    const again = runD1AdoptionCli({
      target: { kind: 'sqlite', sqlitePath: dbPath },
      dryRun: false,
      confirm: false,
      backupDir: dir,
      maxBackupAgeHours: 48,
      json: false,
      nowMs: 1_700_000_000_000,
    });
    assert.equal(again.drizzleTableExists, true);
    assert.equal(again.baselineSeedNeeded, false);
    assert.deepEqual(again.pendingMigrations, []);
    assert.deepEqual(again.appliedMigrations, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Remote D1 CLI enforces backup freshness + --confirm, supports --dry-run, and applies idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-d1-cli-remote-'));
  try {
    const dbPath = join(dir, 'remote-sim.sqlite');
    seedFullV1SqliteFile(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const nowMs = Date.parse('2026-12-31T06:00:00Z');
      const { runner, executedSql } = createSqliteBackedD1Runner(db);

      // 1. --dry-run succeeds without --confirm or backup and executes zero SQL files
      const dry = runD1AdoptionCli({
        target: { kind: 'd1', database: DEFAULT_D1_DATABASE, remote: true, configPath: 'worker/wrangler.jsonc' },
        dryRun: true,
        confirm: false,
        backupDir: dir,
        maxBackupAgeHours: 48,
        json: false,
        nowMs,
        runner,
      });
      assert.equal(dry.mode, 'd1-remote');
      assert.equal(dry.backupCheck?.ok, false);
      assert.equal(dry.pendingMigrations.length, 6);
      assert.equal(executedSql.length, 0);

      // 2. Live --remote fails closed without --confirm
      assert.throws(
        () =>
          runD1AdoptionCli({
            target: { kind: 'd1', database: DEFAULT_D1_DATABASE, remote: true, configPath: 'worker/wrangler.jsonc' },
            dryRun: false,
            confirm: false,
            backupDir: dir,
            maxBackupAgeHours: 48,
            json: false,
            nowMs,
            runner,
          }),
        /without explicit --confirm/,
      );

      // 3. Live --remote fails closed when backup stamp is missing or stale (>48h)
      assert.throws(
        () =>
          runD1AdoptionCli({
            target: { kind: 'd1', database: DEFAULT_D1_DATABASE, remote: true, configPath: 'worker/wrangler.jsonc' },
            dryRun: false,
            confirm: true,
            backupDir: dir,
            maxBackupAgeHours: 48,
            json: false,
            nowMs,
            runner,
          }),
        /Missing backup stamp/,
      );

      writeBackupStamp(dir, '2026-12-28T00:00:00Z');
      assert.throws(
        () =>
          runD1AdoptionCli({
            target: { kind: 'd1', database: DEFAULT_D1_DATABASE, remote: true, configPath: 'worker/wrangler.jsonc' },
            dryRun: false,
            confirm: true,
            backupDir: dir,
            maxBackupAgeHours: 48,
            json: false,
            nowMs,
            runner,
          }),
        /Stale/,
      );
      assert.equal(executedSql.length, 0);

      // 4. Fresh backup + --confirm executes once and preserves existing rows
      writeBackupStamp(dir, '2026-12-31T05:00:00Z');
      const applied = runD1AdoptionCli({
        target: { kind: 'd1', database: DEFAULT_D1_DATABASE, remote: true, configPath: 'worker/wrangler.jsonc' },
        dryRun: false,
        confirm: true,
        backupDir: dir,
        maxBackupAgeHours: 48,
        json: false,
        nowMs,
        runner,
      });
      assert.equal(applied.backupCheck?.ok, true);
      assert.equal(applied.appliedMigrations.length, 6);
      assert.equal(executedSql.length, 1);

      const consent = db.prepare("SELECT contributor_id FROM training_consent WHERE receipt_hash = 'rh-cli'").get();
      assert.equal(consent?.contributor_id, 'c-cli');

      // 5. Re-run is strictly idempotent (zero SQL file executions)
      const second = runD1AdoptionCli({
        target: { kind: 'd1', database: DEFAULT_D1_DATABASE, remote: true, configPath: 'worker/wrangler.jsonc' },
        dryRun: false,
        confirm: true,
        backupDir: dir,
        maxBackupAgeHours: 48,
        json: false,
        nowMs,
        runner,
      });
      assert.deepEqual(second.pendingMigrations, []);
      assert.deepEqual(second.appliedMigrations, []);
      assert.equal(executedSql.length, 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
