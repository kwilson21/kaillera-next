import type { RoomView, SfuPeer } from '../../../shared/protocol/room-schemas.ts';
import type { RoomDomain } from '../domain/room-state.ts';
import type { PortableSqlStorage, SqlRow } from './do-schema.ts';
import {
  type RegisterSfuSessionInput,
  type RegisterSfuSessionResult,
  type SfuSessionRecord,
  type VerifyMemberInput,
  type VerifyMemberResult,
  type VerifySfuSessionInput,
  type VerifySfuSessionResult,
} from './room-do-storage.ts';
export {
  extractCfSessionId,
  extractRemoteCfSessionIds,
  extractRemoteTrackChecks,
  parseCfSessionIdFromResponse,
  validateSpectatorRenegotiateSdp,
  type ExtractedRemoteSessions,
  type ExtractedRemoteTracks,
} from './sfu-payload-checks.ts';

export const SFU_SESSION_REPLACE_COOLDOWN_MS = 2_000;
export const SFU_SESSION_MAX_PER_WINDOW = 4;
export const SFU_SESSION_WINDOW_MS = 30_000;
export const SFU_CREDENTIAL_SEAT_MAX_PER_WINDOW = 6;
export const SFU_CREDENTIAL_SEAT_WINDOW_MS = 60_000;
const CREDENTIAL_RATE_KEY_OFFSET = 100;
export type { RegisterSfuSessionResult };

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

export interface SfuRateLimitResult {
  readonly ok: boolean;
  readonly rateLimited: boolean;
  readonly reason: string | null;
}

export type SfuRateLog = Map<number | string, number[]>;

function sessionRateKey(slot: number, pid: string): number | string {
  return slot < 0 ? `spec:${pid}` : slot;
}

function credentialRateKey(role: VerifyMemberResult['role'], slot: number, input: VerifyMemberInput): number | string {
  return role === 'spectator' ? `spec-cred:${input.spectatorPid ?? ''}` : CREDENTIAL_RATE_KEY_OFFSET + slot;
}

function isValidSessionScope(slot: number, seatGeneration: number): boolean {
  return (slot === -1 && seatGeneration === 0) || (slot >= 0 && slot <= 3 && seatGeneration >= 1);
}

/** Enforce per-seat (or per-spectator) SFU registration cooldown (2s) and sliding window limit (4 per 30s). */
export function checkSfuSessionRateLimit(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  member: { readonly slot: number; readonly pid: string; readonly seatGeneration: number },
  nowMs: number,
): SfuRateLimitResult {
  for (const rec of sessions.values()) {
    if (
      rec.slot === member.slot &&
      rec.pid === member.pid &&
      rec.seatGeneration === member.seatGeneration &&
      nowMs - rec.createdAtMs < SFU_SESSION_REPLACE_COOLDOWN_MS
    ) {
      return { ok: false, rateLimited: true, reason: 'SFU session allocation rate-limited' };
    }
  }
  const key = sessionRateKey(member.slot, member.pid);
  const fresh = (rateLog.get(key) ?? []).filter((ts) => nowMs - ts < SFU_SESSION_WINDOW_MS);
  rateLog.set(key, fresh);
  if (fresh.length >= SFU_SESSION_MAX_PER_WINDOW) {
    return { ok: false, rateLimited: true, reason: 'SFU session allocation rate-limited' };
  }
  return { ok: true, rateLimited: false, reason: null };
}

/** Apply new-session rate limiting on top of `evaluateRoomMember` when `input.forNewSfuSession` is true. */
export function applySfuVerifyRateLimit(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  res: VerifyMemberResult,
  input: VerifyMemberInput,
  nowMs: number,
): VerifyMemberResult {
  if (!res.ok || res.slot === undefined) return res;
  if (input.forNewSfuSession) {
    if (res.role === 'spectator') {
      if (!input.spectatorPid) return res;
      const limit = checkSfuSessionRateLimit(
        sessions,
        rateLog,
        { slot: -1, pid: input.spectatorPid, seatGeneration: 0 },
        nowMs,
      );
      return limit.ok ? res : { ok: false, reason: limit.reason, rateLimited: true };
    }
    if (!input.pid || input.seatGeneration === undefined) return res;
    const limit = checkSfuSessionRateLimit(
      sessions,
      rateLog,
      { slot: res.slot, pid: input.pid, seatGeneration: input.seatGeneration },
      nowMs,
    );
    return limit.ok ? res : { ok: false, reason: limit.reason, rateLimited: true };
  }
  if (input.forSfuCredentials) {
    const key = credentialRateKey(res.role, res.slot, input);
    const fresh = (rateLog.get(key) ?? []).filter((ts) => nowMs - ts < SFU_CREDENTIAL_SEAT_WINDOW_MS);
    if (fresh.length >= SFU_CREDENTIAL_SEAT_MAX_PER_WINDOW) {
      rateLog.set(key, fresh);
      return { ok: false, reason: 'SFU credential issuance rate-limited', rateLimited: true };
    }
    fresh.push(nowMs);
    rateLog.set(key, fresh);
  }
  return res;
}

/** Persist a room-scoped SFU session row into SQLite and mirror it in memory, evicting prior sessions for the seat/spectator. */
export function registerSfuSession(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  sql: PortableSqlStorage | null,
  input: RegisterSfuSessionInput,
  nowMs: number,
): RegisterSfuSessionResult {
  if (!isValidSessionScope(input.slot, input.seatGeneration)) {
    return { ok: false, changed: false, rateLimited: false, reason: 'Invalid SFU session scope' };
  }
  const existing = sessions.get(input.sessionId);
  if (
    existing &&
    existing.slot === input.slot &&
    existing.pid === input.pid &&
    existing.seatGeneration === input.seatGeneration &&
    existing.attemptId === input.attemptId
  ) {
    return { ok: true, changed: false, rateLimited: false };
  }
  const limit = checkSfuSessionRateLimit(sessions, rateLog, input, nowMs);
  if (!limit.ok) return { ok: false, changed: false, rateLimited: true, reason: limit.reason };

  for (const [sid, rec] of sessions.entries()) {
    if (sid === input.sessionId) continue;
    if (input.slot < 0 ? rec.slot < 0 && rec.pid === input.pid : rec.slot === input.slot) {
      sessions.delete(sid);
    }
  }
  if (sql && hasSfuSessionsTable(sql)) {
    if (input.slot < 0) {
      sql.exec(`DELETE FROM sfu_sessions WHERE slot < 0 AND pid = ? AND session_id != ?`, input.pid, input.sessionId);
    } else {
      sql.exec(`DELETE FROM sfu_sessions WHERE slot = ? AND session_id != ?`, input.slot, input.sessionId);
    }
  }

  const record: SfuSessionRecord = { ...input, createdAtMs: nowMs };
  sessions.set(record.sessionId, record);
  const key = sessionRateKey(input.slot, input.pid);
  const windowLog = rateLog.get(key) ?? [];
  windowLog.push(nowMs);
  rateLog.set(key, windowLog);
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
  return { ok: true, changed: true, rateLimited: false };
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

/** Verify that `sessionId` (and optional `remoteSessionIds`) belong to active members/seats in this room/attempt. */
export function verifySfuSessionOwner(
  room: RoomDomain | null,
  sessions: Map<string, SfuSessionRecord>,
  sql: PortableSqlStorage | null,
  input: VerifySfuSessionInput,
): VerifySfuSessionResult {
  if (!room || room.state === 'closed') return { ok: false, reason: 'Room is closed' };
  const record = lookupSfuSession(sessions, sql, input.sessionId);
  if (!record) return { ok: false, reason: 'Unknown SFU session' };
  if (input.slot < 0) {
    if (
      input.slot !== -1 ||
      input.seatGeneration !== 0 ||
      record.slot !== -1 ||
      record.seatGeneration !== 0 ||
      record.pid !== input.pid
    ) {
      return { ok: false, reason: 'SFU session does not belong to member' };
    }
    if (!room.spectators.has(input.pid)) {
      return { ok: false, reason: 'Spectator SFU session is no longer active' };
    }
  } else {
    if (record.pid !== input.pid || record.slot !== input.slot || record.seatGeneration !== input.seatGeneration) {
      return { ok: false, reason: 'SFU session does not belong to member' };
    }
    if (!hasActiveSeatForRecord(room, record)) {
      return { ok: false, reason: 'SFU session seat is no longer active' };
    }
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

export function evictSpectatorSfuSessions(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  sql: PortableSqlStorage | null,
  pid: string,
): void {
  for (const [sid, rec] of sessions.entries()) {
    if (rec.slot < 0 && rec.pid === pid) sessions.delete(sid);
  }
  rateLog.delete(`spec:${pid}`);
  rateLog.delete(`spec-cred:${pid}`);
  if (sql && hasSfuSessionsTable(sql)) {
    sql.exec(`DELETE FROM sfu_sessions WHERE slot < 0 AND pid = ?`, pid);
  }
}

export function disconnectSpectator(
  room: RoomDomain,
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  sql: PortableSqlStorage | null,
  pid: string,
  connectionId: string,
): boolean {
  const existing = room.spectators.get(pid);
  if (!existing || existing.connectionId !== connectionId) return false;
  room.spectators.delete(pid);
  evictSpectatorSfuSessions(sessions, rateLog, sql, pid);
  room.roomVersion += 1;
  return true;
}

export function clearSfuSessions(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  sql: PortableSqlStorage | null,
): void {
  sessions.clear();
  rateLog.clear();
  if (sql && hasSfuSessionsTable(sql)) sql.exec(`DELETE FROM sfu_sessions`);
}
