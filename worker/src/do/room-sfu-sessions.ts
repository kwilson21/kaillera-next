import type { RoomDomain } from '../domain/room-state.ts';
import type { PortableSqlStorage, SqlRow } from './do-schema.ts';
import {
  CF_SESSION_ID_REGEX,
  type RegisterSfuSessionInput,
  type SfuSessionRecord,
  type VerifySfuSessionInput,
  type VerifySfuSessionResult,
} from './room-do-storage.ts';

const CF_SCOPED_SESSION_PATH_REGEX =
  /^sessions\/([A-Za-z0-9_-]{4,128})\/(?:datachannels\/(?:new|establish)|tracks\/new|renegotiate)$/;

/** Extract Cloudflare Realtime `sessionId` from session-scoped signalling subpaths; `null` for `sessions/new`. */
export function extractCfSessionId(subpath: string): string | null {
  return CF_SCOPED_SESSION_PATH_REGEX.exec(subpath.replace(/^\/+/, ''))?.[1] ?? null;
}

/** Parse and validate `sessionId` from a 2xx Cloudflare Realtime `/sessions/new` JSON response. */
export function parseCfSessionIdFromResponse(bodyText: string): string | null {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed !== 'object' || parsed === null || !('sessionId' in parsed)) return null;
    const raw = parsed.sessionId;
    return typeof raw === 'string' && CF_SESSION_ID_REGEX.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function rowToSessionRecord(row: SqlRow): SfuSessionRecord | null {
  if (
    typeof row.session_id !== 'string' ||
    typeof row.slot !== 'number' ||
    typeof row.pid !== 'string' ||
    typeof row.seat_generation !== 'number' ||
    typeof row.attempt_id !== 'number' ||
    typeof row.created_at_ms !== 'number'
  ) {
    return null;
  }
  return {
    sessionId: row.session_id,
    slot: row.slot,
    pid: row.pid,
    seatGeneration: row.seat_generation,
    attemptId: row.attempt_id,
    createdAtMs: row.created_at_ms,
  };
}

function hasSfuSessionsTable(sql: PortableSqlStorage): boolean {
  return sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sfu_sessions'`).toArray().length > 0;
}

/** Persist a room-scoped SFU session row into SQLite and mirror it in memory. */
export function registerSfuSession(
  sessions: Map<string, SfuSessionRecord>,
  sql: PortableSqlStorage | null,
  input: RegisterSfuSessionInput,
  nowMs: number,
): SfuSessionRecord {
  const record: SfuSessionRecord = { ...input, createdAtMs: nowMs };
  sessions.set(record.sessionId, record);
  if (sql && hasSfuSessionsTable(sql)) {
    sql.exec(
      `INSERT INTO sfu_sessions (session_id, slot, pid, seat_generation, attempt_id, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         slot = excluded.slot, pid = excluded.pid, seat_generation = excluded.seat_generation,
         attempt_id = excluded.attempt_id, created_at_ms = excluded.created_at_ms`,
      record.sessionId,
      record.slot,
      record.pid,
      record.seatGeneration,
      record.attemptId,
      record.createdAtMs,
    );
  }
  return record;
}

/** Verify that `sessionId` was created inside this room by the same active `(pid, slot, seatGeneration)`. */
export function verifySfuSessionOwner(
  room: RoomDomain | null,
  sessions: Map<string, SfuSessionRecord>,
  sql: PortableSqlStorage | null,
  input: VerifySfuSessionInput,
): VerifySfuSessionResult {
  if (!room || room.state === 'closed') return { ok: false, reason: 'Room is closed' };
  let record = sessions.get(input.sessionId) ?? null;
  if (!record && sql && hasSfuSessionsTable(sql)) {
    const row = sql
      .exec(
        `SELECT session_id, slot, pid, seat_generation, attempt_id, created_at_ms FROM sfu_sessions WHERE session_id = ?`,
        input.sessionId,
      )
      .toArray()[0];
    record = row ? rowToSessionRecord(row) : null;
    if (record) sessions.set(record.sessionId, record);
  }
  if (!record) return { ok: false, reason: 'Unknown SFU session' };
  if (record.pid !== input.pid || record.slot !== input.slot || record.seatGeneration !== input.seatGeneration) {
    return { ok: false, reason: 'SFU session does not belong to member' };
  }
  const seat = room.seats[input.slot];
  if (!seat || seat.pid !== input.pid || seat.seatGeneration !== input.seatGeneration || seat.sealedAtFrame !== null) {
    return { ok: false, reason: 'SFU session seat is no longer active' };
  }
  return { ok: true, reason: null };
}

export function loadSfuSessionsSql(sql: PortableSqlStorage): Map<string, SfuSessionRecord> {
  const out = new Map<string, SfuSessionRecord>();
  if (!hasSfuSessionsTable(sql)) return out;
  for (const row of sql
    .exec(`SELECT session_id, slot, pid, seat_generation, attempt_id, created_at_ms FROM sfu_sessions`)
    .toArray()) {
    const rec = rowToSessionRecord(row);
    if (rec) out.set(rec.sessionId, rec);
  }
  return out;
}

export function clearSfuSessions(sessions: Map<string, SfuSessionRecord>, sql: PortableSqlStorage | null): void {
  sessions.clear();
  if (sql && hasSfuSessionsTable(sql)) sql.exec(`DELETE FROM sfu_sessions`);
}
