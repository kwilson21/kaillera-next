import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import {
  extractVisionCaptureEvidence,
  queryDesyncEvents,
  queryScreenshotFrame,
  queryScreenshotImage,
} from '../../worker/src/http/admin-d1-media.ts';
import {
  querySessionLogDetail,
  querySessionLogExport,
  slotName,
} from '../../worker/src/http/admin-d1-session-detail.ts';
import { createInMemoryR2Bucket } from '../../worker/src/http/worker-bindings.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 2]);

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

function openAllMigrationsDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const dir of ['server/migrations', 'worker/migrations']) {
    const fullDir = resolve(ROOT, dir);
    for (const f of readdirSync(fullDir)
      .filter((n) => n.endsWith('.sql'))
      .sort()) {
      db.exec(readFileSync(resolve(fullDir, f), 'utf8'));
    }
  }
  return db;
}

describe('Admin D1 media queries and session log detail/export', () => {
  it('extracts vision capture evidence, navigates screenshot frames, and enforces R2 key guards on images', async () => {
    const db = openAllMigrationsDb();
    const d1 = wrapSqliteAsD1(db);
    const bucket = createInMemoryR2Bucket(() => 1_796_500_000_000);

    assert.deepEqual(
      extractVisionCaptureEvidence(
        JSON.stringify([
          { slot: 0, captured_frame: 125 },
          { slot: 1, captured_frame: 125 },
        ]),
        120,
      ),
      { capturedFrame: 125, captureSlots: [0, 1] },
    );
    assert.deepEqual(
      extractVisionCaptureEvidence(
        JSON.stringify([
          { slot: 0, captured_frame: 110 },
          { slot: 1, captured_frame: 110 },
        ]),
        120,
      ),
      { capturedFrame: null, captureSlots: [] },
    );

    db.prepare(
      'INSERT INTO desync_events (match_id, frame, field, slot, "trigger", hashes_json, vision_equal, vision_confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'm-vis',
      120,
      'rdram',
      0,
      'periodic',
      JSON.stringify([
        { slot: 0, captured_frame: 122 },
        { slot: 1, captured_frame: 122 },
      ]),
      0,
      'high',
    );
    const compact = await queryDesyncEvents(d1, 'm-vis', true);
    assert.equal(compact.length, 1);
    assert.equal(compact[0]?.vision_equal, false);
    assert.equal(compact[0]?.captured_frame, 122);
    assert.deepEqual(compact[0]?.capture_slots, [0, 1]);

    await bucket.put('matches/m-vis/screenshots/0-100.png', PNG_MAGIC);
    await bucket.put('matches/m-vis/screenshots/1-200.jpg', JPEG_MAGIC);
    db.prepare('INSERT INTO screenshots (id, match_id, slot, frame, blob_key) VALUES (?, ?, ?, ?, ?)').run(
      1,
      'm-vis',
      0,
      100,
      'matches/m-vis/screenshots/0-100.png',
    );
    db.prepare('INSERT INTO screenshots (id, match_id, slot, frame, data) VALUES (?, ?, ?, ?, ?)').run(
      2,
      'm-vis',
      0,
      200,
      JPEG_MAGIC,
    );
    db.prepare('INSERT INTO screenshots (id, match_id, slot, frame, blob_key) VALUES (?, ?, ?, ?, ?)').run(
      3,
      'm-vis',
      1,
      200,
      null,
    );
    db.prepare('INSERT INTO screenshots (id, match_id, slot, frame, blob_key) VALUES (?, ?, ?, ?, ?)').run(
      4,
      'm-vis',
      1,
      300,
      '../forbidden.png',
    );

    const frameNull = await queryScreenshotFrame(d1, 'm-vis', null);
    assert.equal(frameNull.frame, 100);
    assert.equal(frameNull.previous_frame, null);
    assert.equal(frameNull.next_frame, 200);
    assert.equal(frameNull.screenshots[0]?.id, 1);

    const frameMid = await queryScreenshotFrame(d1, 'm-vis', 200);
    assert.equal(frameMid.previous_frame, 100);
    assert.equal(frameMid.next_frame, 300);

    assert.equal((await queryScreenshotImage(d1, 1, bucket))?.contentType, 'image/png');
    assert.equal((await queryScreenshotImage(d1, 2, bucket))?.contentType, 'image/jpeg');
    assert.equal((await queryScreenshotImage(d1, 3, bucket))?.contentType, 'image/jpeg');
    assert.equal(await queryScreenshotImage(d1, 4, bucket), null);
    db.close();
  });

  it('hydrates R2 archived context/entries + post-eviction chunks and falls back to live DB chunks', async () => {
    const db = openAllMigrationsDb();
    const d1 = wrapSqliteAsD1(db);
    const bucket = createInMemoryR2Bucket(() => 1_796_500_000_000);
    assert.equal(slotName(null), 'slot-none');
    assert.equal(slotName(1), '1');

    db.prepare(
      'INSERT INTO session_logs (id, match_id, room, slot, player_name, mode, summary, log_data, context, ended_by, ip_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      20,
      'm-arch',
      'R20',
      0,
      'Link',
      'rollback',
      JSON.stringify({ frames: 300 }),
      '[]',
      null,
      'normal',
      'iph-20',
      '2026-12-01 00:00:00',
      '2026-12-01 00:05:00',
    );
    db.prepare(
      'INSERT INTO match_retention (match_id, room, evicted_at, archived_at, archived_max_chunk_id, archive_token) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('m-arch', 'R20', '2026-12-01 00:02:00', '2026-12-01 00:02:00', 5, 'tok20');
    db.prepare(
      'INSERT INTO session_log_chunks (id, match_id, slot, first_seq, last_seq, entries, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(4, 'm-arch', 0, 1, 1, JSON.stringify([{ msg: 'old-already-archived' }]), '2026-12-01 00:01:00');
    db.prepare(
      'INSERT INTO session_log_chunks (id, match_id, slot, first_seq, last_seq, entries, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(8, 'm-arch', 0, 2, 2, JSON.stringify([{ msg: 'tail-live-entry' }]), '2026-12-01 00:03:00');
    db.prepare(
      'INSERT INTO session_log_evictions (match_id, slot, kind, entries, through_seq, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('m-arch', 0, 'log', 3, 2, '2026-12-01 00:03:00');

    await bucket.put('matches/m-arch/sessions/tok20/0.context.json.gz', gzipSync(Buffer.from('{"archived":true}')));
    await bucket.put(
      'matches/m-arch/sessions/tok20/0.entries.jsonl.gz',
      gzipSync(Buffer.from('{"msg":"archived-1"}\n{"msg":"archived-2"}\n')),
    );

    const detail = await querySessionLogDetail(d1, 20, bucket);
    assert.ok(detail);
    assert.deepEqual(detail.context, { archived: true });
    assert.equal(detail.log_data.length, 4);
    assert.deepEqual(detail.log_data[0], { msg: 'archived-1' });
    assert.deepEqual(detail.log_data[3], { msg: 'tail-live-entry' });

    const exported = await querySessionLogExport(d1, 20, bucket);
    assert.ok(exported);
    assert.equal(exported.entryCount, 4);
    const lines = exported.ndjson.trim().split('\n');
    assert.equal(lines.length, 5);
    assert.match(lines[0] ?? '', /"_kind":"meta"/);
    assert.equal(await querySessionLogDetail(d1, 9999, bucket), null);
    db.close();
  });
});
