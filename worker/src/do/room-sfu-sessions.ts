import type { RoomView, SfuPeer } from '../../../shared/protocol/room-schemas.ts';
import type { RoomDomain } from '../domain/room-state.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import {
  type EvictedSfuSession,
  type RecordSfuSessionMidsInput,
  type RecordSfuSessionMidsResult,
  type RegisterSfuSessionInput,
  type RegisterSfuSessionResult,
  type SfuSessionRecord,
  type VerifyMemberInput,
  type VerifyMemberResult,
  type VerifySfuSessionInput,
  type VerifySfuSessionResult,
} from './room-do-storage.ts';
import {
  collectAllSfuSessionIdsFromMids,
  consumeSfuSessionMids,
  hasSqlTable,
  rowToSessionRecord,
  saveSfuSessionMidsSql,
} from './sfu-payload-checks.ts';
export {
  extractCfSessionId,
  extractRemoteCfSessionIds,
  extractRemoteTrackChecks,
  loadSfuSessionMidsSql,
  loadSfuSessionsSql,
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
export const SFU_PROXY_MAX_PER_WINDOW = 24;
export const SFU_PROXY_WINDOW_MS = 30_000;
export const MAX_SFU_RATE_LOG_KEYS = 512;
const CREDENTIAL_RATE_KEY_OFFSET = 100;
export type { RegisterSfuSessionResult };
export type SfuSessionsEvictedHook = (sessions: readonly EvictedSfuSession[]) => void | Promise<void>;

export function notifyEvictedSfuSessions(
  onEvicted: SfuSessionsEvictedHook | null | undefined,
  sessions: readonly EvictedSfuSession[],
): void {
  if (!onEvicted || sessions.length === 0) return;
  try {
    void Promise.resolve(onEvicted(sessions)).catch(() => {});
  } catch {
    // Best-effort upstream cleanup must never disrupt RoomDO state transitions.
  }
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

function proxyRateKey(role: VerifyMemberResult['role'], slot: number, input: VerifyMemberInput): string {
  return role === 'spectator' ? `spec-proxy:${input.spectatorPid ?? ''}` : `sfu-proxy:${slot}`;
}

function windowMsForRateKey(key: number | string): number {
  if (typeof key === 'number') {
    return key >= CREDENTIAL_RATE_KEY_OFFSET ? SFU_CREDENTIAL_SEAT_WINDOW_MS : SFU_SESSION_WINDOW_MS;
  }
  if (key.startsWith('spec-cred:')) return SFU_CREDENTIAL_SEAT_WINDOW_MS;
  if (key.startsWith('spec-proxy:') || key.startsWith('sfu-proxy:')) return SFU_PROXY_WINDOW_MS;
  return SFU_SESSION_WINDOW_MS;
}

function touchRateLog(rateLog: SfuRateLog, key: number | string, stamps: number[], nowMs: number): void {
  rateLog.delete(key);
  if (stamps.length === 0) return;
  if (rateLog.size >= MAX_SFU_RATE_LOG_KEYS) {
    for (const [k, entries] of rateLog.entries()) {
      const winMs = windowMsForRateKey(k);
      if (entries.every((ts) => nowMs - ts >= winMs)) rateLog.delete(k);
    }
    while (rateLog.size >= MAX_SFU_RATE_LOG_KEYS) {
      const oldest = rateLog.keys().next().value;
      if (oldest === undefined) break;
      rateLog.delete(oldest);
    }
  }
  rateLog.set(key, stamps);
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
  touchRateLog(rateLog, key, fresh, nowMs);
  if (fresh.some((ts) => nowMs - ts < SFU_SESSION_REPLACE_COOLDOWN_MS) || fresh.length >= SFU_SESSION_MAX_PER_WINDOW) {
    return { ok: false, rateLimited: true, reason: 'SFU session allocation rate-limited' };
  }
  return { ok: true, rateLimited: false, reason: null };
}

/** Apply new-session, credential, or proxy rate limiting on top of `evaluateRoomMember`. */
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
      touchRateLog(rateLog, key, fresh, nowMs);
      return { ok: false, reason: 'SFU credential issuance rate-limited', rateLimited: true };
    }
    fresh.push(nowMs);
    touchRateLog(rateLog, key, fresh, nowMs);
  }
  if (input.forSfuProxy) {
    if (res.role === 'spectator' && !input.spectatorPid) return res;
    if (res.role !== 'spectator' && !input.pid) return res;
    const key = proxyRateKey(res.role, res.slot, input);
    const fresh = (rateLog.get(key) ?? []).filter((ts) => nowMs - ts < SFU_PROXY_WINDOW_MS);
    if (fresh.length >= SFU_PROXY_MAX_PER_WINDOW) {
      touchRateLog(rateLog, key, fresh, nowMs);
      return { ok: false, reason: 'SFU proxy rate-limited', rateLimited: true };
    }
    fresh.push(nowMs);
    touchRateLog(rateLog, key, fresh, nowMs);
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
  sessionMids?: Map<string, string[]>,
  onEvicted?: SfuSessionsEvictedHook | null,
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

  const evicted = new Set<string>();
  for (const [sid, rec] of sessions.entries()) {
    if (sid === input.sessionId) continue;
    if (input.slot < 0 ? rec.slot < 0 && rec.pid === input.pid : rec.slot === input.slot) {
      evicted.add(sid);
      sessions.delete(sid);
    }
  }
  if (sql && hasSqlTable(sql, 'sfu_sessions')) {
    const rows =
      input.slot < 0
        ? sql
            .exec(
              `SELECT session_id FROM sfu_sessions WHERE slot < 0 AND pid = ? AND session_id != ?`,
              input.pid,
              input.sessionId,
            )
            .toArray()
        : sql
            .exec(`SELECT session_id FROM sfu_sessions WHERE slot = ? AND session_id != ?`, input.slot, input.sessionId)
            .toArray();
    for (const row of rows) {
      if (typeof row.session_id === 'string') evicted.add(row.session_id);
    }
    if (input.slot < 0) {
      sql.exec(`DELETE FROM sfu_sessions WHERE slot < 0 AND pid = ? AND session_id != ?`, input.pid, input.sessionId);
    } else {
      sql.exec(`DELETE FROM sfu_sessions WHERE slot = ? AND session_id != ?`, input.slot, input.sessionId);
    }
  }

  const record: SfuSessionRecord = { ...input, createdAtMs: nowMs };
  sessions.set(record.sessionId, record);
  const key = sessionRateKey(input.slot, input.pid);
  const windowLog = (rateLog.get(key) ?? []).filter((ts) => nowMs - ts < SFU_SESSION_WINDOW_MS);
  windowLog.push(nowMs);
  touchRateLog(rateLog, key, windowLog, nowMs);
  if (sql && hasSqlTable(sql, 'sfu_sessions')) {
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
  const evictedSessions = consumeSfuSessionMids(evicted, sessionMids, sql);
  notifyEvictedSfuSessions(onEvicted, evictedSessions);
  return evictedSessions.length > 0
    ? { ok: true, changed: true, rateLimited: false, evictedSessions }
    : { ok: true, changed: true, rateLimited: false };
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
  if (!record && sql && hasSqlTable(sql, 'sfu_sessions')) {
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

export function recordSfuSessionMids(
  room: RoomDomain | null,
  sessions: Map<string, SfuSessionRecord>,
  sessionMids: Map<string, string[]>,
  sql: PortableSqlStorage | null,
  input: RecordSfuSessionMidsInput,
): RecordSfuSessionMidsResult {
  const owner = verifySfuSessionOwner(room, sessions, sql, {
    sessionId: input.sessionId,
    pid: input.pid,
    slot: input.slot,
    seatGeneration: input.seatGeneration,
  });
  if (!owner.ok) return { ok: false, reason: owner.reason };
  saveSfuSessionMidsSql(sessionMids, sql, input.sessionId, input.mids);
  return { ok: true };
}

export function evictSpectatorSfuSessions(
  sessions: Map<string, SfuSessionRecord>,
  _rateLog: SfuRateLog,
  sql: PortableSqlStorage | null,
  pid: string,
  sessionMids?: Map<string, string[]>,
): EvictedSfuSession[] {
  const evicted = new Set<string>();
  for (const [sid, rec] of sessions.entries()) {
    if (rec.slot < 0 && rec.pid === pid) {
      evicted.add(sid);
      sessions.delete(sid);
    }
  }
  if (sql && hasSqlTable(sql, 'sfu_sessions')) {
    for (const row of sql.exec(`SELECT session_id FROM sfu_sessions WHERE slot < 0 AND pid = ?`, pid).toArray()) {
      if (typeof row.session_id === 'string') evicted.add(row.session_id);
    }
    sql.exec(`DELETE FROM sfu_sessions WHERE slot < 0 AND pid = ?`, pid);
  }
  return consumeSfuSessionMids(evicted, sessionMids, sql);
}

export function disconnectSpectator(
  room: RoomDomain,
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  sql: PortableSqlStorage | null,
  pid: string,
  connectionId: string,
  sessionMids?: Map<string, string[]>,
  onEvicted?: SfuSessionsEvictedHook | null,
): boolean {
  const existing = room.spectators.get(pid);
  if (!existing || existing.connectionId !== connectionId) return false;
  room.spectators.delete(pid);
  const evicted = evictSpectatorSfuSessions(sessions, rateLog, sql, pid, sessionMids);
  notifyEvictedSfuSessions(onEvicted, evicted);
  room.roomVersion += 1;
  return true;
}

export function clearSfuSessions(
  sessions: Map<string, SfuSessionRecord>,
  rateLog: SfuRateLog,
  sql: PortableSqlStorage | null,
  sessionMids?: Map<string, string[]>,
  onEvicted?: SfuSessionsEvictedHook | null,
): EvictedSfuSession[] {
  const evicted = new Set<string>(sessions.keys());
  if (sql && hasSqlTable(sql, 'sfu_sessions')) {
    for (const row of sql.exec(`SELECT session_id FROM sfu_sessions`).toArray()) {
      if (typeof row.session_id === 'string') evicted.add(row.session_id);
    }
    sql.exec(`DELETE FROM sfu_sessions`);
  }
  collectAllSfuSessionIdsFromMids(sessionMids, sql, evicted);
  const list = consumeSfuSessionMids(evicted, sessionMids, sql);
  sessions.clear();
  rateLog.clear();
  sessionMids?.clear();
  if (sql && hasSqlTable(sql, 'sfu_session_mids')) sql.exec(`DELETE FROM sfu_session_mids`);
  notifyEvictedSfuSessions(onEvicted, list);
  return list;
}

/** Evict orphaned SFU sessions (closed room, departed/unseated spectators, or expired/sealed player seats) without clearing rate logs. */
export function pruneOrphanedSfuSessions(
  room: RoomDomain,
  sessions: Map<string, SfuSessionRecord>,
  sql: PortableSqlStorage | null,
  sessionMids?: Map<string, string[]>,
  onEvicted?: SfuSessionsEvictedHook | null,
): EvictedSfuSession[] {
  const evicted = new Set<string>();
  const hasTable = sql !== null && hasSqlTable(sql, 'sfu_sessions');
  if (room.state === 'closed') {
    for (const sid of sessions.keys()) evicted.add(sid);
    sessions.clear();
    if (sql && hasTable) {
      for (const row of sql.exec(`SELECT session_id FROM sfu_sessions`).toArray()) {
        if (typeof row.session_id === 'string') evicted.add(row.session_id);
      }
      sql.exec(`DELETE FROM sfu_sessions`);
    }
    collectAllSfuSessionIdsFromMids(sessionMids, sql, evicted);
  } else {
    for (const [sid, rec] of sessions.entries()) {
      const orphaned = rec.slot < 0 ? !room.spectators.has(rec.pid) : !hasActiveSeatForRecord(room, rec);
      if (!orphaned) continue;
      evicted.add(sid);
      sessions.delete(sid);
      if (sql && hasTable) sql.exec(`DELETE FROM sfu_sessions WHERE session_id = ?`, sid);
    }
  }
  const list = consumeSfuSessionMids(evicted, sessionMids, sql);
  notifyEvictedSfuSessions(onEvicted, list);
  return list;
}
