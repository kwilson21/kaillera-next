import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { migrateDoStorage } from '../../worker/src/do/do-migrate.ts';
import {
  DO_SCHEMA_VERSION,
  type PortableSqlStorage,
  type SqlRow,
  type SqlValue,
} from '../../worker/src/do/do-schema.ts';

function toSqlRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) {
      out[k] = v;
    }
  }
  return out;
}

function wrapNodeSqlite(db: DatabaseSync): PortableSqlStorage {
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const stmt = db.prepare(query);
      const trimmed = query.trim().toUpperCase();
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
        const rows = stmt.all(...bindings).map((r) => toSqlRow(r));
        return { toArray: () => rows };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

describe('DO SQLite lazy migrations (D10)', () => {
  it('upgrades empty DO storage cleanly from v0 -> v5 and stays idempotent on repeat wake', () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);

    const first = migrateDoStorage(sql);
    assert.equal(first.previousVersion, 0);
    assert.equal(first.currentVersion, DO_SCHEMA_VERSION);
    assert.deepEqual(first.appliedVersions, [1, 2, 3, 4, 5]);

    const second = migrateDoStorage(sql);
    assert.equal(second.previousVersion, DO_SCHEMA_VERSION);
    assert.equal(second.currentVersion, DO_SCHEMA_VERSION);
    assert.deepEqual(second.appliedVersions, []);

    db.close();
  });

  it('upgrades a live v1 DO to v2 additively without losing room_meta rows and tolerates V+1 coexistence', () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);

    const v1 = migrateDoStorage(sql, { targetVersion: 1 });
    assert.equal(v1.currentVersion, 1);

    sql.exec(
      `INSERT INTO room_meta (id, room_id, room_version, mode, updated_at_ms) VALUES (1, 'ABC123', 7, 'rollback', 1000)`,
    );

    const v2 = migrateDoStorage(sql, { targetVersion: 2 });
    assert.equal(v2.previousVersion, 1);
    assert.equal(v2.currentVersion, 2);
    assert.deepEqual(v2.appliedVersions, [2]);

    const rows = sql.exec('SELECT room_id, room_version, engine_version FROM room_meta WHERE id = 1').toArray();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row);
    assert.equal(row.room_id, 'ABC123');
    assert.equal(row.room_version, 7);
    assert.equal(row.engine_version, 'v2');

    // Rolling deploy V+1 coexistence: older worker targeting v1 must not fail or downgrade v2 DB.
    const rollbackCheck = migrateDoStorage(sql, { targetVersion: 1 });
    assert.equal(rollbackCheck.currentVersion, 2);
    assert.deepEqual(rollbackCheck.appliedVersions, []);

    // Beyond V+1 (v2 opened by v0 worker) must fail closed!
    assert.throws(() => migrateDoStorage(sql, { targetVersion: 0 }), /exceeds rolling-deploy V\+1 window/);

    db.close();
  });

  it('upgrades live v2 DO to v3 additively, preserves v2 V+1 coexistence, and fails closed on v1', () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);

    const v2 = migrateDoStorage(sql, { targetVersion: 2 });
    assert.equal(v2.currentVersion, 2);
    sql.exec(
      `INSERT INTO room_meta (id, room_id, room_version, mode, updated_at_ms) VALUES (1, 'V2TOV3', 4, 'rollback', 1000)`,
    );

    const v3 = migrateDoStorage(sql, { targetVersion: 3 });
    assert.equal(v3.previousVersion, 2);
    assert.equal(v3.currentVersion, 3);
    assert.deepEqual(v3.appliedVersions, [3]);

    const rows = sql
      .exec('SELECT room_id, room_version, attempt_slots_json, sfu_provider FROM room_meta WHERE id = 1')
      .toArray();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.room_id, 'V2TOV3');
    assert.equal(rows[0]?.room_version, 4);
    assert.equal(rows[0]?.attempt_slots_json, null);
    assert.equal(rows[0]?.sfu_provider, null);

    const sfuTable = sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sfu_sessions'`)
      .toArray();
    assert.equal(sfuTable.length, 1);

    // V+1 coexistence: v3 opened by v2 worker must not fail or downgrade.
    const rollbackCheck = migrateDoStorage(sql, { targetVersion: 2 });
    assert.equal(rollbackCheck.currentVersion, 3);
    assert.deepEqual(rollbackCheck.appliedVersions, []);

    // Beyond V+1: v3 opened by v1 worker must fail closed.
    assert.throws(() => migrateDoStorage(sql, { targetVersion: 1 }), /exceeds rolling-deploy V\+1 window/);

    db.close();
  });

  it('upgrades v3 -> v4 additively, preserves v3 V+1 coexistence, and fails closed on v2', () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);
    assert.equal(migrateDoStorage(sql, { targetVersion: 3 }).currentVersion, 3);
    sql.exec("INSERT INTO room_meta (id,room_id,room_version,mode,updated_at_ms) VALUES (1,'V3V4',5,'rollback',1000)");
    const v4 = migrateDoStorage(sql, { targetVersion: 4 });
    assert.deepEqual([v4.previousVersion, v4.currentVersion, v4.appliedVersions], [3, 4, [4]]);
    const [r] = sql
      .exec('SELECT room_id, room_version, rom_name, rom_size, rom_sharing FROM room_meta WHERE id = 1')
      .toArray();
    assert.deepEqual(
      [r?.room_id, r?.room_version, r?.rom_name, r?.rom_size, r?.rom_sharing],
      ['V3V4', 5, null, null, 0],
    );
    const rb = migrateDoStorage(sql, { targetVersion: 3 });
    assert.deepEqual([rb.currentVersion, rb.appliedVersions], [4, []]);
    assert.throws(() => migrateDoStorage(sql, { targetVersion: 2 }), /exceeds rolling-deploy V\+1 window/);
    db.close();
  });

  it('upgrades v4 -> v5 additively with room_matches table, preserves v4 V+1 coexistence, and fails closed on v3', () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);
    assert.equal(migrateDoStorage(sql, { targetVersion: 4 }).currentVersion, 4);
    sql.exec("INSERT INTO room_meta (id,room_id,room_version,mode,updated_at_ms) VALUES (1,'V4V5',8,'rollback',1000)");
    const v5 = migrateDoStorage(sql);
    assert.deepEqual([v5.previousVersion, v5.currentVersion, v5.appliedVersions], [4, 5, [5]]);
    const matchTables = sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_matches'")
      .toArray();
    assert.equal(matchTables.length, 1);
    const [r] = sql.exec('SELECT room_id, room_version FROM room_meta WHERE id = 1').toArray();
    assert.deepEqual([r?.room_id, r?.room_version], ['V4V5', 8]);
    const rb = migrateDoStorage(sql, { targetVersion: 4 });
    assert.deepEqual([rb.currentVersion, rb.appliedVersions], [5, []]);
    assert.throws(() => migrateDoStorage(sql, { targetVersion: 3 }), /exceeds rolling-deploy V\+1 window/);
    db.close();
  });

  it('throws if wall-clock migration exceeds the DO wake budget', () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);
    let clock = 0;
    assert.throws(
      () =>
        migrateDoStorage(sql, {
          budgetMs: 100,
          nowMs: () => {
            clock += 200;
            return clock;
          },
        }),
      /exceeded budget/,
    );
    db.close();
  });
});
