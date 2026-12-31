import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { z } from '../shared/zod-jitless.ts';
import { checkFreshBackup, DEFAULT_MAX_BACKUP_AGE_HOURS, type CheckResult } from './failover-checks.ts';
import { isMainModule, takeFlagValue } from './impact-rules.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_D1_DATABASE = 'kaillera-next-logs';
export const DEFAULT_D1_CONFIG = 'worker/wrangler.jsonc';
export const DEFAULT_D1_BACKUP_DIR = 'backups/d1';
export const BASELINE_MIGRATION_KEY = 'v1-baseline-0001-0014';

const SAFE_D1_DB_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,62}$/;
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

export interface MigrationFileEntry {
  readonly file: string;
  readonly sql: string;
  readonly sha256: string;
}

export type D1AdoptionTarget =
  | { readonly kind: 'sqlite'; readonly sqlitePath: string }
  | {
      readonly kind: 'd1';
      readonly database: string;
      readonly remote: boolean;
      readonly configPath: string;
      readonly persistTo?: string | undefined;
    };

export interface D1AdoptionCliOptions {
  readonly target: D1AdoptionTarget;
  readonly dryRun: boolean;
  readonly confirm: boolean;
  readonly backupDir: string;
  readonly maxBackupAgeHours: number;
  readonly json: boolean;
  readonly nowMs?: number | undefined;
  readonly runner?: D1CommandRunner | undefined;
  readonly mutantSkipRemoteSafety?: boolean | undefined;
}

export interface D1QueryRow {
  readonly name?: string | undefined;
  readonly version?: string | undefined;
  readonly hash?: string | undefined;
}

export interface D1CommandRunner {
  queryRows(sql: string): readonly D1QueryRow[];
  executeSqlFile(sqlFilePath: string): void;
}

export interface D1AdoptionCliReport {
  readonly mode: 'sqlite' | 'd1-local' | 'd1-remote';
  readonly database: string;
  readonly dryRun: boolean;
  readonly backupCheck: CheckResult | null;
  readonly verifiedV1Migrations: number;
  readonly drizzleTableExists: boolean;
  readonly baselineSeedNeeded: boolean;
  readonly pendingMigrations: readonly string[];
  readonly appliedMigrations: readonly string[];
  readonly hashes: ReadonlyArray<{ readonly file: string; readonly sha256: string }>;
  readonly sqlScriptBytes: number;
}

const WranglerD1JsonSchema = z.array(
  z.object({
    success: z.boolean().optional(),
    results: z
      .array(z.object({ name: z.string().optional(), version: z.string().optional(), hash: z.string().optional() }))
      .optional(),
  }),
);

export function computeBaselineHash(): string {
  return createHash('sha256').update(BASELINE_MIGRATION_KEY).digest('hex');
}

export function loadV2Migrations(rootDir: string = ROOT): readonly MigrationFileEntry[] {
  const migrationsDir = resolve(rootDir, 'worker/migrations');
  const entries: MigrationFileEntry[] = [];
  for (const file of readdirSync(migrationsDir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
    entries.push({ file, sql, sha256: createHash('sha256').update(sql).digest('hex') });
  }
  return entries;
}

/**
 * D4 One-Time D1 `schema_migrations` -> Drizzle Adoption Runbook (local SQLite copy verifier).
 *
 * 1. Verifies all 14 existing production migrations (`0001..0014`, incl. consent `0009..0012`) are applied.
 * 2. Creates Drizzle's `__drizzle_migrations` tracking table and seeds the baseline without touching existing rows.
 * 3. Applies all `worker/migrations/*.sql` files (sorted) idempotently and records their SHA-256 hashes.
 */
export function runD1DrizzleAdoptionOnSqlite(db: DatabaseSync): AdoptionReport {
  const appliedVersions = new Set<string>();
  for (const row of db.prepare('SELECT version FROM schema_migrations ORDER BY version').all()) {
    if (typeof row.version === 'string') appliedVersions.add(row.version);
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

  const insertBaseline = db.prepare('INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
  const baselineRes = insertBaseline.run(computeBaselineHash(), Date.now());
  const checkMigration = db.prepare('SELECT 1 FROM __drizzle_migrations WHERE hash = ?');
  const recordMigration = db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
  const appliedMigrations: string[] = [];
  let expandHash = '';
  let expandApplied = false;

  for (const entry of loadV2Migrations(ROOT)) {
    if (entry.file === '0001_v2_expand.sql') expandHash = entry.sha256;
    if (!checkMigration.get(entry.sha256)) {
      db.exec(entry.sql);
      recordMigration.run(entry.sha256, Date.now());
      appliedMigrations.push(entry.file);
      if (entry.file === '0001_v2_expand.sql') expandApplied = true;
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

export function buildAdoptionSqlBatch(
  baselineNeeded: boolean,
  pendingMigrations: readonly MigrationFileEntry[],
  nowMs: number,
): string {
  const ts = Math.floor(nowMs);
  const chunks: string[] = [
    '-- D4 D1 schema_migrations -> Drizzle adoption batch (generated by scripts/d1-adopt-drizzle.ts)',
    'CREATE TABLE IF NOT EXISTS __drizzle_migrations (',
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
    '  hash TEXT NOT NULL UNIQUE,',
    '  created_at INTEGER NOT NULL',
    ');',
  ];
  if (baselineNeeded) {
    chunks.push(
      `INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at) VALUES ('${computeBaselineHash()}', ${ts});`,
    );
  }
  for (const mig of pendingMigrations) {
    chunks.push(`-- Migration: ${mig.file} (sha256=${mig.sha256})`);
    chunks.push(mig.sql.trim());
    chunks.push(`INSERT OR IGNORE INTO __drizzle_migrations (hash, created_at) VALUES ('${mig.sha256}', ${ts});`);
  }
  return `${chunks.join('\n')}\n`;
}

export function createWranglerD1Runner(opts: {
  readonly database: string;
  readonly remote: boolean;
  readonly configPath: string;
  readonly persistTo?: string | undefined;
}): D1CommandRunner {
  if (!SAFE_D1_DB_RE.test(opts.database)) throw new Error(`Invalid D1 database name: ${opts.database}`);
  const baseArgs = ['wrangler', 'd1', 'execute', opts.database, '--config', opts.configPath];
  if (opts.remote) baseArgs.push('--remote');
  else {
    baseArgs.push('--local');
    if (opts.persistTo) baseArgs.push('--persist-to', opts.persistTo);
  }

  return {
    queryRows(sql: string): readonly D1QueryRow[] {
      const stdout = execFileSync('npx', [...baseArgs, '--json', '--command', sql], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return WranglerD1JsonSchema.parse(JSON.parse(stdout))[0]?.results ?? [];
    },
    executeSqlFile(sqlFilePath: string): void {
      execFileSync('npx', [...baseArgs, '--json', '--yes', '--file', sqlFilePath], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  };
}

function createSqliteRunner(db: DatabaseSync): D1CommandRunner {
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
      const sql = readFileSync(sqlFilePath, 'utf8');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(sql);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function inspectAndPlan(runner: D1CommandRunner, migrations: readonly MigrationFileEntry[], nowMs: number) {
  const tableRows = runner.queryRows(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('schema_migrations', '__drizzle_migrations')",
  );
  const tableNames = new Set<string>();
  for (const r of tableRows) if (typeof r.name === 'string') tableNames.add(r.name);
  if (!tableNames.has('schema_migrations')) {
    throw new Error('Cannot adopt DB: schema_migrations table does not exist');
  }

  const v1Versions = new Set<string>();
  for (const r of runner.queryRows('SELECT version FROM schema_migrations ORDER BY version')) {
    if (typeof r.version === 'string') v1Versions.add(r.version);
  }
  for (const required of REQUIRED_V1_MIGRATIONS) {
    if (!v1Versions.has(required)) {
      throw new Error(`Cannot adopt DB: missing required v1 migration ${required} in schema_migrations`);
    }
  }

  const drizzleTableExists = tableNames.has('__drizzle_migrations');
  const recordedHashes = new Set<string>();
  if (drizzleTableExists) {
    for (const r of runner.queryRows('SELECT hash FROM __drizzle_migrations')) {
      if (typeof r.hash === 'string') recordedHashes.add(r.hash);
    }
  }

  const baselineSeedNeeded = !drizzleTableExists || !recordedHashes.has(computeBaselineHash());
  const pending: MigrationFileEntry[] = [];
  for (const m of migrations) {
    if (!drizzleTableExists || !recordedHashes.has(m.sha256)) pending.push(m);
  }
  const sqlBatch =
    !drizzleTableExists || baselineSeedNeeded || pending.length > 0
      ? buildAdoptionSqlBatch(baselineSeedNeeded, pending, nowMs)
      : '';

  return { drizzleTableExists, baselineSeedNeeded, pending, sqlBatch };
}

function executeWithRunner(
  runner: D1CommandRunner,
  mode: 'sqlite' | 'd1-local' | 'd1-remote',
  database: string,
  dryRun: boolean,
  backupCheck: CheckResult | null,
  migrations: readonly MigrationFileEntry[],
  nowMs: number,
): D1AdoptionCliReport {
  const plan = inspectAndPlan(runner, migrations, nowMs);
  const pendingMigrations = plan.pending.map((m) => m.file);
  const hashes = migrations.map((m) => ({ file: m.file, sha256: m.sha256 }));
  const sqlScriptBytes = Buffer.byteLength(plan.sqlBatch, 'utf8');

  if (dryRun || plan.sqlBatch.length === 0) {
    return {
      mode,
      database,
      dryRun,
      backupCheck,
      verifiedV1Migrations: REQUIRED_V1_MIGRATIONS.length,
      drizzleTableExists: plan.drizzleTableExists,
      baselineSeedNeeded: plan.baselineSeedNeeded,
      pendingMigrations,
      appliedMigrations: [],
      hashes,
      sqlScriptBytes,
    };
  }

  const scratchDir = mkdtempSync(join(tmpdir(), 'kn-d1-adopt-'));
  try {
    const sqlPath = join(scratchDir, 'adopt.sql');
    writeFileSync(sqlPath, plan.sqlBatch, { encoding: 'utf8', mode: 0o600 });
    runner.executeSqlFile(sqlPath);
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }

  return {
    mode,
    database,
    dryRun: false,
    backupCheck,
    verifiedV1Migrations: REQUIRED_V1_MIGRATIONS.length,
    drizzleTableExists: true,
    baselineSeedNeeded: plan.baselineSeedNeeded,
    pendingMigrations,
    appliedMigrations: pendingMigrations,
    hashes,
    sqlScriptBytes,
  };
}

export function runD1AdoptionCli(opts: D1AdoptionCliOptions): D1AdoptionCliReport {
  const nowMs = opts.nowMs ?? Date.now();
  const migrations = loadV2Migrations(ROOT);

  if (opts.target.kind === 'sqlite') {
    const absPath = resolve(ROOT, opts.target.sqlitePath);
    if (!existsSync(absPath)) throw new Error(`SQLite database file not found: ${absPath}`);
    const db = new DatabaseSync(absPath, { readOnly: opts.dryRun });
    try {
      return executeWithRunner(
        createSqliteRunner(db),
        'sqlite',
        opts.target.sqlitePath,
        opts.dryRun,
        null,
        migrations,
        nowMs,
      );
    } finally {
      db.close();
    }
  }

  const { database, remote, configPath, persistTo } = opts.target;
  if (!SAFE_D1_DB_RE.test(database)) throw new Error(`Invalid D1 database name: ${database}`);

  const backupCheck = remote ? checkFreshBackup(resolve(ROOT, opts.backupDir), opts.maxBackupAgeHours, nowMs) : null;
  if (remote && !opts.dryRun && !opts.mutantSkipRemoteSafety) {
    if (!opts.confirm) {
      throw new Error(
        `Refusing remote D1 adoption on "${database}" without explicit --confirm flag (run --dry-run first).`,
      );
    }
    if (!backupCheck || !backupCheck.ok) {
      throw new Error(
        `Refusing remote D1 adoption on "${database}": ${backupCheck?.detail ?? 'missing fresh backup'}. Run scripts/backup-d1.sh first.`,
      );
    }
  }

  const runner = opts.runner ?? createWranglerD1Runner({ database, remote, configPath, persistTo });
  return executeWithRunner(
    runner,
    remote ? 'd1-remote' : 'd1-local',
    database,
    opts.dryRun,
    backupCheck,
    migrations,
    nowMs,
  );
}

export function parseD1AdoptCliArgs(argv: readonly string[]): D1AdoptionCliOptions {
  let sqlitePath = '';
  let database = DEFAULT_D1_DATABASE;
  let configPath = DEFAULT_D1_CONFIG;
  let persistTo: string | undefined;
  let backupDir = DEFAULT_D1_BACKUP_DIR;
  let maxBackupAgeHours = DEFAULT_MAX_BACKUP_AGE_HOURS;
  let remote = false;
  let local = false;
  let dryRun = false;
  let confirm = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === '--sqlite') {
      sqlitePath = takeFlagValue(argv, i, tok);
      i += 1;
    } else if (tok === '--d1' || tok === '--database') {
      database = takeFlagValue(argv, i, tok);
      i += 1;
    } else if (tok === '--config') {
      configPath = takeFlagValue(argv, i, tok);
      i += 1;
    } else if (tok === '--persist-to') {
      persistTo = takeFlagValue(argv, i, tok);
      i += 1;
    } else if (tok === '--backup-dir') {
      backupDir = takeFlagValue(argv, i, tok);
      i += 1;
    } else if (tok === '--max-backup-age-hours') {
      const val = Number(takeFlagValue(argv, i, tok));
      if (!Number.isFinite(val) || val <= 0) throw new Error(`Invalid --max-backup-age-hours: ${val}`);
      maxBackupAgeHours = val;
      i += 1;
    } else if (tok === '--remote') remote = true;
    else if (tok === '--local') local = true;
    else if (tok === '--dry-run') dryRun = true;
    else if (tok === '--confirm') confirm = true;
    else if (tok === '--json') json = true;
    else throw new Error(`Unknown flag: ${tok}`);
  }

  if (remote && local) throw new Error('Cannot specify both --remote and --local');
  if (sqlitePath && (remote || local)) throw new Error('Cannot combine --sqlite with --remote or --local');

  const target: D1AdoptionTarget = sqlitePath
    ? { kind: 'sqlite', sqlitePath }
    : { kind: 'd1', database, remote, configPath, persistTo };
  return { target, dryRun, confirm, backupDir, maxBackupAgeHours, json };
}

function main(): void {
  const opts = parseD1AdoptCliArgs(process.argv.slice(2));
  const report = runD1AdoptionCli(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(
    `d1-adopt-drizzle: mode=${report.mode} db=${report.database} dryRun=${report.dryRun} v1Verified=${report.verifiedV1Migrations} pending=${report.pendingMigrations.length} applied=${report.appliedMigrations.length}`,
  );
  if (report.backupCheck)
    console.log(`  backup: ${report.backupCheck.ok ? 'PASS' : 'FAIL'} (${report.backupCheck.detail})`);
  if (report.pendingMigrations.length > 0) console.log(`  migrations: ${report.pendingMigrations.join(', ')}`);
}

if (isMainModule(import.meta)) {
  try {
    main();
  } catch (err) {
    console.error(`[d1-adopt-drizzle] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
