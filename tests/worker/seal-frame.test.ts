import assert from 'node:assert/strict';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { describe, it } from 'node:test';
import { DISCONNECT_GRACE_S, SEAL_REPORT_DEADLINE_S, WIRE_VERSION } from '../../shared/constants.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { LobbyDOController } from '../../worker/src/do/lobby-do.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';
import { evaluateSealDeadline, recordSealReport, startSealCollection } from '../../worker/src/domain/seal-frame.ts';

const SIGN_SECRET = 'seal-frame-signing-secret-32-bytes-minimum!';
const ROM_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';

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

describe('C-ROOMDO-AUTHORITY sealFrame consensus, 3s alarm, and idempotency (D5, D7)', () => {
  it('reaches immediate consensus sealFrame = max(reported) + 1 when all remaining peers report before 3s deadline', async () => {
    const db = new DatabaseSync(':memory:');
    const sql = wrapNodeSqlite(db);
    const alarms: number[] = [];
    let clockMs = 10_000;
    const lobby = new LobbyDOController({ nowMs: () => clockMs });
    const room = new RoomDOController({
      tokenSigningSecret: SIGN_SECRET,
      sql,
      storage: {
        sql,
        async setAlarm(ts: number) {
          alarms.push(ts);
        },
      },
      lobby,
      nowMs: () => clockMs,
    });

    await room.allocateRoom({
      roomId: 'SEAL01',
      roomName: 'Seal Test',
      gameTitle: 'SSB64',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      nowMs: clockMs,
    });

    for (const [idx, name] of [
      ['p1', 'Alice'],
      ['p2', 'Bob'],
      ['p3', 'Carol'],
    ] as const) {
      const j = await room.handleWsMessage(
        `conn-${idx}`,
        {
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid: idx,
          name,
          role: 'player',
          sfuOnlyPreferred: false,
          capabilities: [],
        },
        clockMs,
      );
      assert.equal(j.ok, true);
      const r = await room.handleWsMessage(`conn-${idx}`, { type: 'rom-ready', ready: true, sha256: ROM_SHA }, clockMs);
      assert.equal(r.ok, true);
    }

    const started = await room.handleWsMessage(
      'conn-p1',
      { type: 'start-attempt', mode: 'rollback', delay: 2, romSha256: ROM_SHA, sessionSaveHash: null },
      clockMs,
    );
    assert.equal(started.ok, true);
    const attemptId = room.getDomain()!.attemptId;

    // P3 disconnects at t=15_000; expires past 30s grace at t=45_000
    clockMs = 15_000;
    const closed = await room.handleSocketClose('conn-p3', clockMs);
    assert.equal(closed.ignoredStale, false);

    clockMs = 15_000 + DISCONNECT_GRACE_S * 1000;
    const alarmAtGrace = await room.handleAlarm(clockMs);
    assert.equal(alarmAtGrace.sealRequests.length, 1);
    assert.equal(alarmAtGrace.sealRequests[0]?.departedSlot, 2);
    assert.equal(alarmAtGrace.sealRequests[0]?.deadlineAtMs, clockMs + SEAL_REPORT_DEADLINE_S * 1000);
    // 3s seal deadline alarm must be scheduled
    assert.equal(alarms[alarms.length - 1], clockMs + SEAL_REPORT_DEADLINE_S * 1000);

    // P1 reports frame 300; waiting on P2
    clockMs += 500;
    const r1 = await room.handleWsMessage(
      'conn-p1',
      { type: 'seal-report', attemptId, departedSlot: 2, highestContiguousFrame: 300 },
      clockMs,
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.reply.finalizedSealFrame, null);

    // Duplicate report from P1 with higher frame must be ignored (first report preserved, idempotent)
    clockMs += 100;
    const r1Dup = await room.handleWsMessage(
      'conn-p1',
      { type: 'seal-report', attemptId, departedSlot: 2, highestContiguousFrame: 999 },
      clockMs,
    );
    assert.equal(r1Dup.reply.finalizedSealFrame, null);

    // P2 reports frame 318 -> consensus picks max(300, 318) + 1 = 319 immediately
    clockMs += 200;
    const r2 = await room.handleWsMessage(
      'conn-p2',
      { type: 'seal-report', attemptId, departedSlot: 2, highestContiguousFrame: 318 },
      clockMs,
    );
    assert.equal(r2.ok, true);
    assert.equal(r2.reply.finalizedSealFrame, 319);
    assert.ok(
      r2.broadcasts.some((b) => b.type === 'seal-finalized' && b.departedSlot === 2 && b.sealFrame === 319),
      'must broadcast seal-finalized event',
    );
    assert.equal(room.getDomain()?.seats[2]?.sealedAtFrame, 319);

    // Persisted in DO SQLite seal_reports table
    const persistedReports = sql.exec('SELECT reporter_slot, highest_contiguous_frame FROM seal_reports').toArray();
    assert.equal(persistedReports.length, 2);

    // Late duplicate after finalization is a strict no-op (roomVersion unchanged)
    const verAfterSeal = room.getDomain()!.roomVersion;
    const rLate = await room.handleWsMessage(
      'conn-p2',
      { type: 'seal-report', attemptId, departedSlot: 2, highestContiguousFrame: 500 },
      clockMs + 1000,
    );
    assert.equal(rLate.reply.finalizedSealFrame, null);
    assert.equal(room.getDomain()!.roomVersion, verAfterSeal);

    db.close();
  });

  it('fires 3s deadline alarm, excludes non-reporting peer, and handles zero-report fallback', () => {
    const t0 = 50_000;
    const col = startSealCollection(1, 2, [0, 1], t0);
    assert.equal(col.deadlineAtMs, t0 + SEAL_REPORT_DEADLINE_S * 1000);
    assert.equal(col.finalizedSealFrame, null);

    // Only slot 0 reports before deadline
    const withOne = recordSealReport(col, 0, 120, t0 + 1000);
    assert.equal(withOne.finalizedSealFrame, null);

    // Before 3s deadline: evaluateSealDeadline stays pending
    assert.equal(evaluateSealDeadline(withOne, t0 + SEAL_REPORT_DEADLINE_S * 1000 - 1).finalizedSealFrame, null);

    // Late report from slot 1 AT deadlineAtMs must be excluded (finalizes using slot 0 only -> 121)
    const lateFinal = recordSealReport(withOne, 1, 900, t0 + SEAL_REPORT_DEADLINE_S * 1000);
    assert.equal(lateFinal.finalizedSealFrame, 121);

    // Zero reports by deadline -> maxReported = -1 -> sealFrame = 0
    const noReports = startSealCollection(1, 2, [0, 1], t0);
    const zeroFinal = evaluateSealDeadline(noReports, t0 + SEAL_REPORT_DEADLINE_S * 1000);
    assert.equal(zeroFinal.finalizedSealFrame, 0);
  });
});
