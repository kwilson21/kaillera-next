import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import {
  queryAdminTableCounts,
  queryClientEventDetail,
  queryClientEvents,
  queryClientEventsForSession,
  queryFeedbackDetail,
  queryFeedbackList,
  querySessionLogClientEvents,
  querySessionLogSummary,
  querySessionLogs,
} from '../../worker/src/http/admin-d1-queries.ts';
import {
  canonicalMode,
  escapeLikePattern,
  isAllowedR2Key,
  isSafeR2Segment,
  parseAdminPaging,
  parseBoundedIntParam,
  parsePositiveIdParam,
} from '../../worker/src/http/admin-d1-shared.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NOW_MS = 1_796_500_000_000;

function toSqlRow(raw: Record<string, SQLOutputValue>): SqlRow {
  const out: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) {
      out[k] = v;
    }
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
          const rows = db
            .prepare(query)
            .all(...bound)
            .map((r) => toSqlRow(r));
          return { results: rows };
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

function openSchemaDb(includeV1: boolean): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  if (includeV1) {
    const v1Dir = resolve(ROOT, 'server/migrations');
    for (const f of readdirSync(v1Dir)
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      db.exec(readFileSync(resolve(v1Dir, f), 'utf8'));
    }
  }
  const v2Dir = resolve(ROOT, 'worker/migrations');
  for (const f of readdirSync(v2Dir)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(resolve(v2Dir, f), 'utf8'));
  }
  return db;
}

describe('Admin D1 shared helpers and read queries', () => {
  it('validates LIKE escapes, paging bounds, mode canonicalization, and R2 path traversal guards', () => {
    assert.equal(escapeLikePattern('100%_raw\\'), '100\\%\\_raw\\\\');
    assert.equal(parseBoundedIntParam(undefined, 30, 1, 3650), 30);
    assert.equal(parseBoundedIntParam('99999', 30, 1, 3650), 3650);
    assert.equal(parseBoundedIntParam('abc', 30, 1, 3650), null);
    assert.equal(parsePositiveIdParam('0'), null);
    assert.equal(parsePositiveIdParam('42'), 42);
    assert.deepEqual(parseAdminPaging(new URLSearchParams('days=7&limit=999&offset=5')), {
      days: 7,
      limit: 200,
      offset: 5,
    });
    assert.equal(parseAdminPaging(new URLSearchParams('limit=bad')), null);
    assert.equal(canonicalMode('lockstep'), 'classic');
    assert.equal(canonicalMode('rollback'), 'rollback');

    assert.equal(isSafeR2Segment('shot_01.png'), true);
    assert.equal(isSafeR2Segment('..'), false);
    assert.equal(isSafeR2Segment('a/b'), false);
    assert.equal(isAllowedR2Key('matches/m1/chunk.jsonl.gz'), true);
    assert.equal(isAllowedR2Key('diagnostics/m1/0.png'), true);
    assert.equal(isAllowedR2Key('training/k1.krec'), true);
    assert.equal(isAllowedR2Key('secrets/key.txt'), false);
    assert.equal(isAllowedR2Key('matches/../secrets'), false);
    assert.equal(isAllowedR2Key('/matches/m1/x'), false);
  });

  it('queries session logs with LIKE escaping, reported_mode mapping, visual desync counts, and client events', async () => {
    const db = openSchemaDb(true);
    const d1 = wrapSqliteAsD1(db);
    const recentIso = new Date(NOW_MS - 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    db.prepare(
      'INSERT INTO session_logs (id, match_id, room, slot, player_name, mode, summary, ended_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      10,
      'm-10',
      'RM10',
      0,
      'fox_100%',
      'lockstep',
      JSON.stringify({ desyncs: 2 }),
      'normal',
      recentIso,
      recentIso,
    );
    db.prepare(
      'INSERT INTO session_logs (id, match_id, room, slot, player_name, mode, summary, ended_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      11,
      'm-11',
      'RM11',
      0,
      'falco',
      'lockstep',
      JSON.stringify({ desyncs: 0 }),
      'normal',
      '2026-09-01 00:00:00',
      '2026-09-01 00:00:00',
    );
    db.prepare('INSERT INTO match_metrics (match_id, gameplay_diagnosis) VALUES (?, ?)').run('m-10', 'input-starve');
    db.prepare(
      'INSERT INTO desync_events (match_id, frame, field, slot, "trigger", vision_equal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('m-10', 120, 'visual', 0, 'hash', 0, recentIso);
    db.prepare(
      'INSERT INTO client_events (id, type, message, meta, room, slot, ip_hash, user_agent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(50, 'stall', 'pause', JSON.stringify({ match_id: 'm-10' }), 'RM10', 0, 'iph', 'UA/1', recentIso);

    const list = await querySessionLogs(
      d1,
      {
        q: 'fox_100%',
        room: '',
        matchId: '',
        mode: 'classic',
        hasDesyncs: true,
        playerName: '',
        paging: { days: 30, limit: 50, offset: 0 },
      },
      NOW_MS,
    );
    assert.equal(list.total, 1);
    assert.equal(list.entries[0]?.reported_mode, 'classic');
    assert.equal(list.entries[0]?.gameplay_diagnosis, 'input-starve');
    assert.equal(list.entries[0]?.visual_desync_count, 1);

    const oldSummary = await querySessionLogSummary(d1, 11);
    assert.equal(oldSummary?.reported_mode, 'rollback');

    const sessionEvents = await querySessionLogClientEvents(d1, 10);
    assert.equal(sessionEvents?.length, 1);
    assert.equal(sessionEvents?.[0]?.ip_hash, undefined);
    assert.deepEqual(await queryClientEventsForSession(d1, null, null), []);

    const filteredEvents = await queryClientEvents(
      d1,
      { type: 'stall', room: 'RM10', paging: { days: 30, limit: 50, offset: 0 } },
      NOW_MS,
    );
    assert.equal(filteredEvents.total, 1);
    assert.equal(filteredEvents.entries[0]?.ip_hash, 'iph');
    assert.equal((await queryClientEventDetail(d1, 50))?.message, 'pause');
    assert.equal(await queryClientEventDetail(d1, 999), null);
    db.close();
  });

  it('merges v2_feedback and legacy feedback lists/details and falls back cleanly on v2-only D1', async () => {
    const db = openSchemaDb(true);
    const d1 = wrapSqliteAsD1(db);
    const recentIso = new Date(NOW_MS - 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    db.prepare(
      'INSERT INTO v2_feedback (id, category, message, email, page, context_json, room_code, match_id, user_agent, ip_hash, received_at_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'fb-v2-1',
      'bug',
      'v2 spike',
      null,
      'play',
      '{"fps":58}',
      'RM10',
      'm-10',
      'Chrome',
      'h1',
      NOW_MS - 1000,
      recentIso,
    );
    db.prepare(
      'INSERT INTO feedback (id, category, message, email, page, context, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(7, 'feature', 'legacy req', null, 'landing', '{"v":1}', 'h2', recentIso);

    const counts = await queryAdminTableCounts(d1);
    assert.equal(counts.feedbackCount, 2);

    const merged = await queryFeedbackList(d1, { category: 'all', paging: { days: 30, limit: 50, offset: 0 } }, NOW_MS);
    assert.equal(merged.total, 2);
    assert.equal(merged.entries.length, 2);

    const onlyBugs = await queryFeedbackList(
      d1,
      { category: 'bug', paging: { days: 30, limit: 50, offset: 0 } },
      NOW_MS,
    );
    assert.equal(onlyBugs.total, 1);
    assert.equal(onlyBugs.entries[0]?.id, 'fb-v2-1');

    assert.equal((await queryFeedbackDetail(d1, 'fb-v2-1'))?.room_code, 'RM10');
    assert.equal((await queryFeedbackDetail(d1, '7'))?.message, 'legacy req');
    assert.equal(await queryFeedbackDetail(d1, '9999'), null);
    db.close();

    const v2Only = openSchemaDb(false);
    v2Only
      .prepare(
        'INSERT INTO v2_feedback (id, category, message, ip_hash, received_at_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('fb-only', 'general', 'hello v2', 'h3', NOW_MS - 500, recentIso);
    const v2D1 = wrapSqliteAsD1(v2Only);
    assert.equal((await queryAdminTableCounts(v2D1)).feedbackCount, 1);
    const v2List = await queryFeedbackList(
      v2D1,
      { category: 'all', paging: { days: 30, limit: 50, offset: 0 } },
      NOW_MS,
    );
    assert.equal(v2List.entries.length, 1);
    assert.equal(v2List.entries[0]?.id, 'fb-only');
    v2Only.close();
  });
});
