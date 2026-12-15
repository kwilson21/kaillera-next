import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { z } from '../../shared/zod-jitless.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import {
  ADMIN_MAX_ROOMS,
  ADMIN_RETENTION_DAYS,
  registerAdminRoutes,
  type AdminRoutesDeps,
} from '../../worker/src/http/admin-routes.ts';
import { auditFromRecords } from '../../worker/src/http/admin-d1-audit.ts';
import type { LobbyDirectoryAdapter } from '../../worker/src/http/api-schemas.ts';
import { createInMemoryR2Bucket } from '../../worker/src/http/worker-bindings.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ADMIN_KEY = 'admin-routes-secret-key-2026!';
const NOW_SEC = 1_796_800_000;
const NOW_MS = NOW_SEC * 1000;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const AuditSchema = z.object({
  peer_count: z.number(),
  diffs: z.array(
    z.object({
      sender_slot: z.number().nullable(),
      receiver_slot: z.number().nullable(),
      late_matches: z.number(),
      verdict: z.string(),
    }),
  ),
});
const ev = (f: number, b: number, lx = 0) => ({ f, b, lx, ly: 0, cx: 0, cy: 0 });
const rec = (s: 'L' | number, f: number, b: number, lx = 0) => ({ s, ...ev(f, b, lx) });
const isoAgo = (sec: number): string => new Date((NOW_SEC + sec) * 1000).toISOString().replace('T', ' ').slice(0, 19);

function wrapSqliteAsD1(db: DatabaseSync): D1DatabaseLike {
  const toRow = (raw: Record<string, SQLOutputValue>): SqlRow => {
    const out: SqlRow = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
    }
    return out;
  };
  return {
    prepare(query: string): D1PreparedStatementLike {
      let bound: ReadonlyArray<SqlValue> = [];
      const stmt: D1PreparedStatementLike = {
        bind: (...values: ReadonlyArray<SqlValue>) => ((bound = values), stmt),
        all: async () => ({
          results: db
            .prepare(query)
            .all(...bound)
            .map(toRow),
        }),
        run: async () => (db.prepare(query).run(...bound), { success: true }),
      };
      return stmt;
    },
  };
}

function insLog(
  db: DatabaseSync,
  id: number,
  matchId: string,
  room: string,
  slot: number,
  name: string,
  opts: { summary?: string; logData?: string; context?: string | null; ago?: number } = {},
) {
  const ts = isoAgo(opts.ago ?? -60);
  const cols = [
    id,
    matchId,
    room,
    slot,
    name,
    'rollback',
    opts.summary ?? '{}',
    opts.logData ?? '[]',
    opts.context ?? null,
    'normal',
    `h${id}`,
    ts,
    ts,
  ];
  db.prepare(
    'INSERT INTO session_logs (id, match_id, room, slot, player_name, mode, summary, log_data, context, ended_by, ip_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(...cols);
}

function setupAdminApp(
  opts: { readonly withDb?: boolean; readonly adminKey?: string; readonly maxFailures?: number } = {},
) {
  const sqlite = new DatabaseSync(':memory:');
  for (const dir of ['server/migrations', 'worker/migrations']) {
    for (const f of readdirSync(resolve(ROOT, dir))
      .filter((n) => n.endsWith('.sql'))
      .sort())
      sqlite.exec(readFileSync(resolve(ROOT, dir, f), 'utf8'));
  }
  const bucket = createInMemoryR2Bucket(() => NOW_MS);
  const lobby: Pick<LobbyDirectoryAdapter, 'listAdminRooms'> = {
    listAdminRooms: async () => [
      {
        roomId: 'R1',
        roomName: 'Arena',
        gameTitle: 'Smash',
        roomVersion: 1,
        mode: 'rollback',
        state: 'playing',
        listed: true,
        hasPassword: false,
        playerCount: 2,
        spectatorCount: 1,
        updatedAtMs: NOW_MS,
      },
    ],
  };
  const app = new Hono();
  const baseDeps: AdminRoutesDeps = {
    adminKey: opts.adminKey ?? ADMIN_KEY,
    lobby,
    krecBucket: bucket,
    adminMaxFailures: opts.maxFailures ?? 5,
  };
  registerAdminRoutes(
    app,
    opts.withDb !== false ? { ...baseDeps, db: wrapSqliteAsD1(sqlite) } : baseDeps,
    () => NOW_MS,
  );
  const req = (path: string, authMode: 'bearer' | 'xkey' | 'bad' | 'none' = 'bearer', ip = '203.0.113.5') => {
    const headers = new Headers({ 'cf-connecting-ip': ip });
    if (authMode === 'bearer') headers.set('authorization', `Bearer ${ADMIN_KEY}`);
    else if (authMode === 'xkey') headers.set('x-admin-key', ADMIN_KEY);
    else if (authMode === 'bad') headers.set('authorization', 'Bearer wrong-key');
    return app.request(`https://worker.test${path}`, { headers });
  };
  const st = async (path: string, auth: 'bearer' | 'xkey' | 'bad' | 'none' = 'bearer', ip = '203.0.113.5') =>
    (await req(path, auth, ip)).status;
  return { app, sqlite, bucket, req, st };
}

describe('Admin D1/R2 HTTP routes (Stage 9 Batch 2C)', () => {
  it('enforces AdminAuthGuard (Bearer, X-Admin-Key, 401, 429 lockout) and 503 without DB', async () => {
    const env = setupAdminApp({ maxFailures: 2 });
    const noDb = setupAdminApp({ withDb: false });
    const unconf = setupAdminApp({ adminKey: '' });
    try {
      assert.equal(await env.st('/admin/api/stats', 'none'), 401);
      assert.equal(await env.st('/api/v2/admin/stats', 'bad', '198.51.100.1'), 401);
      assert.equal(await env.st('/api/v2/admin/stats', 'bad', '198.51.100.1'), 401);
      assert.equal(await env.st('/api/v2/admin/stats', 'bearer', '198.51.100.1'), 429);
      assert.equal(await env.st('/api/v2/admin/stats', 'xkey', '198.51.100.2'), 200);
      assert.equal(await unconf.st('/admin/api/stats'), 401);
      assert.equal(await noDb.st('/admin/api/stats'), 503);
    } finally {
      env.sqlite.close();
      noDb.sqlite.close();
      unconf.sqlite.close();
    }
  });

  it('serves /stats, /matches, and prefix/LIKE-escaped /matches/:matchId', async () => {
    const env = setupAdminApp();
    try {
      const insM = env.sqlite.prepare(
        'INSERT INTO match_metrics (match_id, mode, peer_count, frames, created_at) VALUES (?, ?, ?, ?, ?)',
      );
      insM.run('m_alpha-1234', 'rollback', 2, 600, isoAgo(-60));
      insM.run('m-stale', 'classic', 2, 100, isoAgo(-20 * 86_400));
      env.sqlite
        .prepare('INSERT INTO v2_feedback (id, category, message, ip_hash, received_at_ms) VALUES (?, ?, ?, ?, ?)')
        .run('fb-uuid-1', 'bug', 'desync', 'ip1', NOW_MS);
      env.sqlite
        .prepare(
          'INSERT INTO client_events (id, type, message, meta, room, slot, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(1, 'stall', 'lag', '{"match_id":"m_alpha-1234"}', 'R1', 0, isoAgo(-30));

      assert.deepEqual(await (await env.req('/admin/api/stats')).json(), {
        rooms: 1,
        max_rooms: ADMIN_MAX_ROOMS,
        players: 2,
        spectators: 1,
        session_log_count: 0,
        client_event_count: 1,
        feedback_count: 1,
        retention_days: ADMIN_RETENTION_DAYS,
      });
      const list = z
        .object({ count: z.number(), matches: z.array(z.object({ match_id: z.string() })) })
        .parse(await (await env.req('/api/v2/admin/matches?days=7')).json());
      assert.equal(list.count, 1);
      assert.equal(list.matches[0]?.match_id, 'm_alpha-1234');
      assert.equal(await env.st('/admin/api/matches/m_alpha-1234'), 200);
      assert.equal(await env.st('/admin/api/matches/m_alpha'), 200);
      assert.equal(await env.st('/admin/api/matches/m%25alpha'), 404);
    } finally {
      env.sqlite.close();
    }
  });

  it('computes /input-audit/:matchId IDENTICAL/late_matches, MISMATCH/PARTIAL, context fallback, and R2 archive/502', async () => {
    const env = setupAdminApp();
    try {
      assert.equal(await env.st('/admin/api/input-audit/missing'), 404);
      const insC = env.sqlite.prepare(
        'INSERT INTO session_log_chunks (match_id, slot, kind, first_seq, last_seq, entries, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      insLog(env.sqlite, 1, 'm-ident', 'R1', 0, 'P0', { ago: -120 });
      insLog(env.sqlite, 2, 'm-ident', 'R1', 1, 'P1', { ago: -120 });
      const auditA0 = [rec('L', 1, 1), rec('L', 10, 2, 5), rec(1, 1, 8)];
      const auditA1 = [rec(0, 2, 1), rec(0, 5, 1), rec(0, 10, 2, 5), rec('L', 1, 8)];
      insC.run('m-ident', 0, 'audit', 1, 3, JSON.stringify(auditA0), isoAgo(-90));
      insC.run('m-ident', 1, 'audit', 1, 4, JSON.stringify(auditA1), isoAgo(-90));
      const repA = AuditSchema.parse(await (await env.req('/admin/api/input-audit/m-ident')).json());
      assert.equal(repA.peer_count, 2);
      assert.equal(repA.diffs.find((d) => d.sender_slot === 0 && d.receiver_slot === 1)?.verdict, 'IDENTICAL');
      assert.equal(repA.diffs.find((d) => d.sender_slot === 0 && d.receiver_slot === 1)?.late_matches, 1);

      const ctx0 = JSON.stringify({ inputAudit: { local: [ev(1, 1)], remote: { '1': [ev(1, 9)] } } });
      const ctx1 = JSON.stringify({ inputAudit: { local: [ev(1, 9), ev(5, 4)], remote: { '0': [ev(1, 7)] } } });
      insLog(env.sqlite, 3, 'm-ctx', 'R2', 0, 'A', { context: ctx0 });
      insLog(env.sqlite, 4, 'm-ctx', 'R2', 1, 'B', { context: ctx1 });
      const repB = AuditSchema.parse(await (await env.req('/api/v2/admin/input-audit/m-ctx')).json());
      assert.equal(repB.diffs.find((d) => d.sender_slot === 0)?.verdict, 'MISMATCH');
      assert.equal(repB.diffs.find((d) => d.sender_slot === 1)?.verdict, 'PARTIAL');

      insLog(env.sqlite, 5, 'm-arch', 'R3', 0, 'C', { ago: -300 });
      const retArgs = ['m-arch', 'R3', isoAgo(-150), 10, isoAgo(-150), 'tok1'] as const;
      env.sqlite
        .prepare(
          'INSERT INTO match_retention (match_id, room, evicted_at, archived_max_chunk_id, archived_at, archive_token) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(...retArgs);
      assert.equal(await env.st('/admin/api/input-audit/m-arch'), 502);
      await env.bucket.put('matches/m-arch/sessions/tok1/0.context.json.gz', gzipSync('{"ok":true}'));
      await env.bucket.put(
        'matches/m-arch/sessions/tok1/0.audit.jsonl.gz',
        gzipSync(`${JSON.stringify(rec('L', 1, 3))}\n${JSON.stringify({ t: 'R', f: 2, s: '__proto__', d: 11 })}\n`),
      );
      assert.equal(await env.st('/admin/api/input-audit/m-arch'), 200);
      const protoAudit = auditFromRecords([
        { t: 'R', f: 1, s: '__proto__', d: 11 },
        { t: 'R', f: 2, s: 'constructor', d: 22 },
        { t: 'R', f: 3, s: 'prototype', d: 33 },
        { t: 'R', f: 4, s: 1, d: 44 },
      ]);
      assert.ok(protoAudit);
      assert.deepEqual(Object.keys(protoAudit.remote), ['1']);
      assert.equal(Object.prototype.hasOwnProperty.call(protoAudit.remote, '__proto__'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(protoAudit.remote, 'constructor'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(protoAudit.remote, 'prototype'), false);
    } finally {
      env.sqlite.close();
    }
  });

  it('serves session-logs detail/export/client-events, feedback, timeline, desyncs, and screenshot binaries', async () => {
    const env = setupAdminApp();
    try {
      insLog(env.sqlite, 1, 'm1', 'R1', 0, 'Hero', {
        summary: '{"desyncs":1}',
        logData: JSON.stringify([{ f: 1, msg: 'boot' }]),
        context: '{"net":"mesh"}',
      });
      env.sqlite
        .prepare(
          'INSERT INTO client_events (id, type, message, meta, room, slot, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(7, 'desync', 'd1', '{"match_id":"m1"}', 'R1', 0, isoAgo(-50));
      env.sqlite
        .prepare('INSERT INTO v2_feedback (id, category, message, ip_hash, received_at_ms) VALUES (?, ?, ?, ?, ?)')
        .run('fb-1', 'feature', 'replay', 'ip2', NOW_MS);
      const hashes = JSON.stringify([
        { slot: 0, captured_frame: 120 },
        { slot: 1, captured_frame: 120 },
      ]);
      const dArgs = [1, 'm1', 120, 'rdram', 0, 'auto', hashes, 0, 'high'] as const;
      env.sqlite
        .prepare(
          'INSERT INTO desync_events (id, match_id, frame, field, slot, "trigger", hashes_json, vision_equal, vision_confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(...dArgs);
      env.sqlite
        .prepare(
          'INSERT INTO screenshots (id, match_id, slot, frame, data, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(9, 'm1', 0, 120, JPEG, JPEG.byteLength, isoAgo(-40));

      for (const p of '/session-logs?has_desyncs=true /session-logs/1/summary /session-logs/1/client-events /session-logs/1 /client-events /client-events/7 /feedback /feedback/fb-1 /session-timeline?match_id=m1 /desync-events?match_id=m1&compact=true /screenshots/m1 /screenshots/m1/frame'.split(
        ' ',
      )) {
        assert.equal(await env.st(`/admin/api${p}`), 200, `200 for ${p}`);
      }
      for (const b of '/session-logs/bad/summary /session-logs/1/export?format=csv /session-timeline /desync-events /screenshots/m1/frame?frame=-1'.split(
        ' ',
      )) {
        assert.equal(await env.st(`/admin/api${b}`), 400, `400 for ${b}`);
      }
      for (const m of '/session-logs/999 /feedback/missing /screenshots/img/999'.split(' ')) {
        assert.equal(await env.st(`/admin/api${m}`), 404, `404 for ${m}`);
      }

      const expRes = await env.req('/admin/api/session-logs/1/export');
      assert.equal(expRes.status, 200);
      assert.equal(expRes.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
      assert.equal(expRes.headers.get('content-disposition'), 'attachment; filename="session-1.ndjson"');
      assert.equal(expRes.headers.get('x-entry-count'), '1');
      assert.equal((await expRes.text()).trim().split('\n').length, 2);

      const imgRes = await env.req('/admin/api/screenshots/img/9');
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get('content-type'), 'image/jpeg');
      assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(new Uint8Array(await imgRes.arrayBuffer()), JPEG);
    } finally {
      env.sqlite.close();
    }
  });

  it('omits 30d created_at cutoff for /krec-artifacts when match_id is specified without days, and honors explicit days', async () => {
    const env = setupAdminApp();
    try {
      const oldCreated = new Date((NOW_SEC - 120 * 86_400) * 1000).toISOString();
      const futureExp = new Date((NOW_SEC + 60 * 86_400) * 1000).toISOString();
      env.sqlite
        .prepare(
          `INSERT INTO krec_artifacts (
             artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key,
             core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at
           ) VALUES (?, ?, 1, 'diagnostics', ?, NULL, ?, ?, 256, 1, 1, ?, ?)`,
        )
        .run(
          'art-120d',
          'm-120d',
          'diagnostics/m-120d/1/krec.gz',
          'a'.repeat(64),
          'a'.repeat(64),
          oldCreated,
          futureExp,
        );

      const KrecPageSchema = z.object({ total: z.number(), entries: z.array(z.object({ artifact_id: z.string() })) });
      const defaultRes = await env.req('/admin/api/krec-artifacts?match_id=m-120d');
      assert.equal(defaultRes.status, 200);
      const defaultJson = KrecPageSchema.parse(await defaultRes.json());
      assert.equal(defaultJson.total, 1);
      assert.equal(defaultJson.entries[0]?.artifact_id, 'art-120d');

      const cappedRes = await env.req('/admin/api/krec-artifacts?match_id=m-120d&days=30');
      assert.equal(cappedRes.status, 200);
      const cappedJson = KrecPageSchema.parse(await cappedRes.json());
      assert.equal(cappedJson.total, 0);
      assert.equal(cappedJson.entries.length, 0);
    } finally {
      env.sqlite.close();
    }
  });
});
