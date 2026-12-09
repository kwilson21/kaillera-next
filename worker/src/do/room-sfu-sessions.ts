import type { RoomView, SfuPeer } from '../../../shared/protocol/room-schemas.ts';
import type { RoomDomain } from '../domain/room-state.ts';
import type { PortableSqlStorage, SqlRow } from './do-schema.ts';
import {
  CF_SESSION_ID_REGEX,
  type RegisterSfuSessionInput,
  type RegisterSfuSessionResult,
  type SfuSessionRecord,
  type VerifyMemberInput,
  type VerifyMemberResult,
  type VerifySfuSessionInput,
  type VerifySfuSessionResult,
} from './room-do-storage.ts';

export const SFU_SESSION_REPLACE_COOLDOWN_MS = 2_000;
export const SFU_SESSION_MAX_PER_WINDOW = 4;
export const SFU_SESSION_WINDOW_MS = 30_000;
export const SFU_CREDENTIAL_SEAT_MAX_PER_WINDOW = 6;
export const SFU_CREDENTIAL_SEAT_WINDOW_MS = 60_000;
const CREDENTIAL_RATE_KEY_OFFSET = 100;
export type { RegisterSfuSessionResult };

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

export interface SfuRateLimitResult {
  readonly ok: boolean;
  readonly rateLimited: boolean;
  readonly reason: string | null;
}

/** Enforce per-seat SFU registration cooldown (2s) and sliding window limit (4 per 30s). */
export function checkSfuSessionRateLimit(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: Map<number, number[]>,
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
  const fresh = (rateLog.get(member.slot) ?? []).filter((ts) => nowMs - ts < SFU_SESSION_WINDOW_MS);
  rateLog.set(member.slot, fresh);
  if (fresh.length >= SFU_SESSION_MAX_PER_WINDOW) {
    return { ok: false, rateLimited: true, reason: 'SFU session allocation rate-limited' };
  }
  return { ok: true, rateLimited: false, reason: null };
}

/** Apply new-session rate limiting on top of `evaluateRoomMember` when `input.forNewSfuSession` is true. */
export function applySfuVerifyRateLimit(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: Map<number, number[]>,
  res: VerifyMemberResult,
  input: VerifyMemberInput,
  nowMs: number,
): VerifyMemberResult {
  if (!res.ok || res.slot === undefined) return res;
  if (input.forNewSfuSession) {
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
    const key = CREDENTIAL_RATE_KEY_OFFSET + res.slot;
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

/** Persist a room-scoped SFU session row into SQLite and mirror it in memory, evicting prior sessions for the seat. */
export function registerSfuSession(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: Map<number, number[]>,
  sql: PortableSqlStorage | null,
  input: RegisterSfuSessionInput,
  nowMs: number,
): RegisterSfuSessionResult {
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
    if (rec.slot === input.slot && sid !== input.sessionId) sessions.delete(sid);
  }
  if (sql && hasSfuSessionsTable(sql)) {
    sql.exec(`DELETE FROM sfu_sessions WHERE slot = ? AND session_id != ?`, input.slot, input.sessionId);
  }

  const record: SfuSessionRecord = { ...input, createdAtMs: nowMs };
  sessions.set(record.sessionId, record);
  const windowLog = rateLog.get(input.slot) ?? [];
  windowLog.push(nowMs);
  rateLog.set(input.slot, windowLog);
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

export function clearSfuSessions(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: Map<number, number[]>,
  sql: PortableSqlStorage | null,
): void {
  sessions.clear();
  rateLog.clear();
  if (sql && hasSfuSessionsTable(sql)) sql.exec(`DELETE FROM sfu_sessions`);
}
