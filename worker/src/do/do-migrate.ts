import {
  DO_SCHEMA_VERSION,
  DO_V1_STATEMENTS,
  DO_V2_STATEMENTS,
  DO_V3_STATEMENTS,
  DO_V4_STATEMENTS,
  DO_V5_STATEMENTS,
  type PortableSqlStorage,
} from './do-schema.ts';

export const DO_MIGRATION_BUDGET_MS = 25_000;

export interface DoMigrationResult {
  readonly previousVersion: number;
  readonly currentVersion: number;
  readonly appliedVersions: readonly number[];
  readonly elapsedMs: number;
}

function readSchemaVersion(sql: PortableSqlStorage): number {
  const tables = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").toArray();
  if (tables.length === 0) return 0;

  const rows = sql.exec('SELECT schema_version FROM schema_meta WHERE id = 1').toArray();
  const first = rows[0];
  if (!first) return 0;
  const raw = first.schema_version;
  return typeof raw === 'number' && Number.isInteger(raw) ? raw : 0;
}

function columnExists(sql: PortableSqlStorage, table: string, column: string): boolean {
  const rows = sql.exec(`PRAGMA table_info(${table})`).toArray();
  return rows.some((row) => row.name === column);
}

/**
 * Lazy per-DO SQLite schema upgrade designed to run inside `ctx.blockConcurrencyWhile(...)`
 * on DO wake (ADR v3.1 D10). Enforces `< 25 s` wall-clock budget (under CF 30 s DO limit)
 * and only applies strictly additive V / V+1 compatible migrations.
 */
export function migrateDoStorage(
  sql: PortableSqlStorage,
  opts: {
    readonly targetVersion?: number;
    readonly nowMs?: () => number;
    readonly budgetMs?: number;
  } = {},
): DoMigrationResult {
  const target = opts.targetVersion ?? DO_SCHEMA_VERSION;
  const now = opts.nowMs ?? (() => Date.now());
  const budgetMs = opts.budgetMs ?? DO_MIGRATION_BUDGET_MS;
  const startMs = now();

  const previousVersion = readSchemaVersion(sql);
  const appliedVersions: number[] = [];

  if (previousVersion > target + 1) {
    throw new Error(
      `Unsupported DO schema version v${previousVersion} exceeds rolling-deploy V+1 window (target v${target})`,
    );
  }
  if (previousVersion === target + 1) {
    // Rolling deploy safety: V+1 additive DO storage opened by V worker coexists cleanly.
    return {
      previousVersion,
      currentVersion: previousVersion,
      appliedVersions,
      elapsedMs: Math.max(0, now() - startMs),
    };
  }

  let version = previousVersion;

  if (version < 1 && target >= 1) {
    for (const stmt of DO_V1_STATEMENTS) {
      sql.exec(stmt);
    }
    sql.exec(
      `INSERT INTO schema_meta (id, schema_version, updated_at_ms) VALUES (1, 1, ?)
       ON CONFLICT(id) DO UPDATE SET schema_version = excluded.schema_version, updated_at_ms = excluded.updated_at_ms`,
      now(),
    );
    version = 1;
    appliedVersions.push(1);
  }

  if (now() - startMs > budgetMs) {
    throw new Error(`DO migration exceeded budget (${budgetMs} ms) after v${version}`);
  }

  if (version < 2 && target >= 2) {
    const alterStmt = DO_V2_STATEMENTS[0];
    if (alterStmt && !columnExists(sql, 'room_meta', 'engine_version')) {
      sql.exec(alterStmt);
    }
    for (let i = 1; i < DO_V2_STATEMENTS.length; i += 1) {
      const stmt = DO_V2_STATEMENTS[i];
      if (stmt) sql.exec(stmt);
    }
    sql.exec(`UPDATE schema_meta SET schema_version = 2, updated_at_ms = ? WHERE id = 1`, now());
    version = 2;
    appliedVersions.push(2);
  }

  if (now() - startMs > budgetMs) {
    throw new Error(`DO migration exceeded budget (${budgetMs} ms) after v${version}`);
  }

  if (version < 3 && target >= 3) {
    const alterAttemptSlots = DO_V3_STATEMENTS[0];
    if (alterAttemptSlots && !columnExists(sql, 'room_meta', 'attempt_slots_json')) {
      sql.exec(alterAttemptSlots);
    }
    const alterSfuProvider = DO_V3_STATEMENTS[1];
    if (alterSfuProvider && !columnExists(sql, 'room_meta', 'sfu_provider')) {
      sql.exec(alterSfuProvider);
    }
    for (let i = 2; i < DO_V3_STATEMENTS.length; i += 1) {
      const stmt = DO_V3_STATEMENTS[i];
      if (stmt) sql.exec(stmt);
    }
    sql.exec(`UPDATE schema_meta SET schema_version = 3, updated_at_ms = ? WHERE id = 1`, now());
    version = 3;
    appliedVersions.push(3);
  }

  if (now() - startMs > budgetMs) {
    throw new Error(`DO migration exceeded budget (${budgetMs} ms) after v${version}`);
  }

  if (version < 4 && target >= 4) {
    const v4Columns = ['rom_name', 'rom_size', 'rom_sharing'] as const;
    for (let i = 0; i < v4Columns.length; i += 1) {
      const stmt = DO_V4_STATEMENTS[i];
      const col = v4Columns[i];
      if (stmt && col && !columnExists(sql, 'room_meta', col)) {
        sql.exec(stmt);
      }
    }
    sql.exec(`UPDATE schema_meta SET schema_version = 4, updated_at_ms = ? WHERE id = 1`, now());
    version = 4;
    appliedVersions.push(4);
  }

  if (now() - startMs > budgetMs) {
    throw new Error(`DO migration exceeded budget (${budgetMs} ms) after v${version}`);
  }

  if (version < 5 && target >= 5) {
    for (const stmt of DO_V5_STATEMENTS) {
      sql.exec(stmt);
    }
    sql.exec(`UPDATE schema_meta SET schema_version = 5, updated_at_ms = ? WHERE id = 1`, now());
    version = 5;
    appliedVersions.push(5);
  }

  const elapsedMs = Math.max(0, now() - startMs);
  if (elapsedMs > budgetMs) {
    throw new Error(`DO migration exceeded budget (${elapsedMs} ms > ${budgetMs} ms)`);
  }

  return {
    previousVersion,
    currentVersion: version,
    appliedVersions,
    elapsedMs,
  };
}
