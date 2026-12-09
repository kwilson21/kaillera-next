import type { RoomView, SfuPeer } from '../../../shared/protocol/room-schemas.ts';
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

export interface ExtractedRemoteSessions {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly remoteSessionIds: readonly string[];
}

/** Parse CF `/datachannels/new` JSON and extract validated `location: 'remote'` sessionIds; fail-closed on malformed payloads. */
export function extractRemoteCfSessionIds(bodyText: string): ExtractedRemoteSessions {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: 'Malformed JSON in DataChannel allocation body', remoteSessionIds: [] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'Invalid DataChannel allocation payload', remoteSessionIds: [] };
  }
  if (!('dataChannels' in parsed) || parsed.dataChannels === undefined) {
    return { ok: true, reason: null, remoteSessionIds: [] };
  }
  if (!Array.isArray(parsed.dataChannels) || parsed.dataChannels.length > 16) {
    return { ok: false, reason: 'Invalid dataChannels array', remoteSessionIds: [] };
  }
  const ids = new Set<string>();
  for (const item of parsed.dataChannels) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: 'Invalid DataChannel descriptor', remoteSessionIds: [] };
    }
    const loc = 'location' in item ? item.location : undefined;
    if (loc !== undefined && loc !== 'local' && loc !== 'remote') {
      return { ok: false, reason: 'Invalid DataChannel location', remoteSessionIds: [] };
    }
    if (loc === 'remote') {
      const sid = 'sessionId' in item ? item.sessionId : undefined;
      if (typeof sid !== 'string' || !CF_SESSION_ID_REGEX.test(sid)) {
        return { ok: false, reason: 'Invalid remote SFU sessionId', remoteSessionIds: [] };
      }
      ids.add(sid);
    }
  }
  return { ok: true, reason: null, remoteSessionIds: [...ids] };
}

/** Return sorted `{ slot, sessionId }` pairs for occupied unsealed seats using each seat's latest SFU session. */
export function listActiveSfuPeers(room: RoomDomain, sessions: Map<string, SfuSessionRecord>): SfuPeer[] {
  if (room.state === 'closed') return [];
  const out: SfuPeer[] = [];
  for (const seat of room.seats) {
    if (seat.pid === null || seat.sealedAtFrame !== null) continue;
    let best: SfuSessionRecord | null = null;
    for (const rec of sessions.values()) {
      if (rec.slot !== seat.slot || rec.pid !== seat.pid || rec.seatGeneration !== seat.seatGeneration) continue;
      if (!best || rec.createdAtMs >= best.createdAtMs) best = rec;
    }
    if (best) out.push({ slot: seat.slot, sessionId: best.sessionId });
  }
  return out;
}

/** Build `RoomView` attaching `sfuPeers` once any SFU session has been registered for the room. */
export function attachSfuPeers(room: RoomDomain, sessions: Map<string, SfuSessionRecord>): RoomView {
  const view = room.toView();
  if (sessions.size === 0) return view;
  return { ...view, sfuPeers: listActiveSfuPeers(room, sessions) };
}

function lookupSfuSession(
  sessions: Map<string, SfuSessionRecord>,
  sql: PortableSqlStorage | null,
  sessionId: string,
): SfuSessionRecord | null {
  let record = sessions.get(sessionId) ?? null;
  if (!record && sql && hasSfuSessionsTable(sql)) {
    const row = sql
      .exec(
        `SELECT session_id, slot, pid, seat_generation, attempt_id, created_at_ms FROM sfu_sessions WHERE session_id = ?`,
        sessionId,
      )
      .toArray()[0];
    record = row ? rowToSessionRecord(row) : null;
    if (record) sessions.set(record.sessionId, record);
  }
  return record;
}

function hasActiveSeatForRecord(room: RoomDomain, record: SfuSessionRecord): boolean {
  const seat = room.seats[record.slot];
  return Boolean(
    seat && seat.pid === record.pid && seat.seatGeneration === record.seatGeneration && seat.sealedAtFrame === null,
  );
}

/** Verify that `sessionId` (and optional `remoteSessionIds`) belong to active unsealed seats in this room. */
export function verifySfuSessionOwner(
  room: RoomDomain | null,
  sessions: Map<string, SfuSessionRecord>,
  sql: PortableSqlStorage | null,
  input: VerifySfuSessionInput,
): VerifySfuSessionResult {
  if (!room || room.state === 'closed') return { ok: false, reason: 'Room is closed' };
  const record = lookupSfuSession(sessions, sql, input.sessionId);
  if (!record) return { ok: false, reason: 'Unknown SFU session' };
  if (record.pid !== input.pid || record.slot !== input.slot || record.seatGeneration !== input.seatGeneration) {
    return { ok: false, reason: 'SFU session does not belong to member' };
  }
  if (!hasActiveSeatForRecord(room, record)) {
    return { ok: false, reason: 'SFU session seat is no longer active' };
  }
  if (input.remoteSessionIds) {
    for (const remoteId of input.remoteSessionIds) {
      const remoteRec = lookupSfuSession(sessions, sql, remoteId);
      if (!remoteRec || !hasActiveSeatForRecord(room, remoteRec)) {
        return { ok: false, reason: 'Remote SFU session not in room' };
      }
    }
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
