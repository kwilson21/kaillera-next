import type { PortableSqlStorage, SqlRow, SqlValue } from './do-schema.ts';
import { CF_SESSION_ID_REGEX, type EvictedSfuSession, type SfuSessionRecord } from './room-do-types.ts';

const CF_SCOPED_SESSION_PATH_REGEX =
  /^sessions\/([A-Za-z0-9_-]{4,128})\/(?:datachannels\/(?:new|establish)|tracks\/new|renegotiate)$/;

const SDP_DIRECTION_RE = /^a=(sendrecv|sendonly|recvonly|inactive)\s*$/i;

export interface ExtractedRemoteSessions {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly remoteSessionIds: readonly string[];
}

export interface ExtractedRemoteTracks extends ExtractedRemoteSessions {
  readonly hasPublishTrack: boolean;
  readonly hasSessionDescription: boolean;
}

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

/** Parse CF `/tracks/new` JSON, extracting `location: 'remote'` sessionIds and flagging any local/publish intent. */
export function extractRemoteTrackChecks(bodyText: string): ExtractedRemoteTracks {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      reason: 'Malformed JSON in track allocation body',
      remoteSessionIds: [],
      hasPublishTrack: false,
      hasSessionDescription: false,
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: 'Invalid track allocation payload',
      remoteSessionIds: [],
      hasPublishTrack: false,
      hasSessionDescription: false,
    };
  }
  const hasSessionDescription = 'sessionDescription' in parsed && parsed.sessionDescription !== undefined;
  if (!('tracks' in parsed) || parsed.tracks === undefined) {
    return { ok: true, reason: null, remoteSessionIds: [], hasPublishTrack: false, hasSessionDescription };
  }
  if (!Array.isArray(parsed.tracks) || parsed.tracks.length > 16) {
    return {
      ok: false,
      reason: 'Invalid tracks array',
      remoteSessionIds: [],
      hasPublishTrack: false,
      hasSessionDescription,
    };
  }
  const ids = new Set<string>();
  let hasPublishTrack = false;
  for (const item of parsed.tracks) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return {
        ok: false,
        reason: 'Invalid track descriptor',
        remoteSessionIds: [],
        hasPublishTrack: false,
        hasSessionDescription,
      };
    }
    const loc = 'location' in item ? item.location : undefined;
    if (loc !== undefined && loc !== 'local' && loc !== 'remote') {
      return {
        ok: false,
        reason: 'Invalid track location',
        remoteSessionIds: [],
        hasPublishTrack: false,
        hasSessionDescription,
      };
    }
    if (loc !== 'remote') {
      hasPublishTrack = true;
    } else {
      const sid = 'sessionId' in item ? item.sessionId : undefined;
      if (typeof sid !== 'string' || !CF_SESSION_ID_REGEX.test(sid)) {
        return {
          ok: false,
          reason: 'Invalid remote SFU sessionId',
          remoteSessionIds: [],
          hasPublishTrack,
          hasSessionDescription,
        };
      }
      ids.add(sid);
    }
  }
  return { ok: true, reason: null, remoteSessionIds: [...ids], hasPublishTrack, hasSessionDescription };
}

export interface SpectatorSdpValidation {
  readonly ok: boolean;
  readonly reason: string | null;
}

type SdpDirection = 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';

function hasAllowedMediaSections(sdp: string, allowApplication: boolean): boolean {
  let sessionDir: SdpDirection = 'sendrecv';
  let hasSessionDir = false;
  let inMedia = false;
  let mediaCount = 0;
  let isApplication = false;
  let mediaDir: SdpDirection | null = null;
  const finishMedia = (): boolean => {
    if (allowApplication && isApplication) return true;
    const effective = mediaDir ?? sessionDir;
    return effective === 'recvonly' || effective === 'inactive';
  };
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('m=')) {
      if (inMedia && !finishMedia()) return false;
      inMedia = true;
      mediaCount += 1;
      isApplication = /^m=application(?:\s|$)/i.test(line);
      mediaDir = null;
      continue;
    }
    const dirMatch = SDP_DIRECTION_RE.exec(line);
    if (!dirMatch) continue;
    const rawDir = (dirMatch[1] ?? '').toLowerCase();
    const dir: SdpDirection =
      rawDir === 'recvonly' || rawDir === 'inactive' || rawDir === 'sendonly' ? rawDir : 'sendrecv';
    if (!inMedia) {
      if (hasSessionDir) return false;
      hasSessionDir = true;
      if (!allowApplication && (dir === 'sendonly' || dir === 'sendrecv')) return false;
      sessionDir = dir;
    } else {
      if (mediaDir !== null) return false;
      mediaDir = dir;
    }
  }
  if (inMedia && !finishMedia()) return false;
  return mediaCount > 0;
}

function validateRenegotiateSdp(
  bodyText: string,
  allowApplication: boolean,
  roleLabel: 'Spectator' | 'Player',
): SpectatorSdpValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: 'Malformed JSON in renegotiate body' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || !('sessionDescription' in parsed)) {
    return { ok: false, reason: `${roleLabel} renegotiate requires sessionDescription` };
  }
  if ('tracks' in parsed && parsed.tracks !== undefined) {
    return { ok: false, reason: `${roleLabel}s cannot attach tracks in SDP negotiation` };
  }
  const sd = parsed.sessionDescription;
  if (typeof sd !== 'object' || sd === null || Array.isArray(sd)) {
    return { ok: false, reason: 'Invalid sessionDescription in renegotiate body' };
  }
  const sdType = 'type' in sd ? sd.type : undefined;
  const sdp = 'sdp' in sd ? sd.sdp : undefined;
  if ((sdType !== 'offer' && sdType !== 'answer') || typeof sdp !== 'string' || sdp.trim().length === 0) {
    return { ok: false, reason: `Invalid SDP type or body for ${roleLabel.toLowerCase()} renegotiate` };
  }
  if (!hasAllowedMediaSections(sdp, allowApplication)) {
    return { ok: false, reason: `${roleLabel}s cannot negotiate send-capable or undirected SDP` };
  }
  return { ok: true, reason: null };
}

/** Validate spectator `/renegotiate` payload: valid `offer`/`answer` SDP where every `m=` section resolves to `recvonly` or `inactive` (RFC 8866 §6.7). */
export function validateSpectatorRenegotiateSdp(bodyText: string): SpectatorSdpValidation {
  return validateRenegotiateSdp(bodyText, false, 'Spectator');
}

/** Validate non-host seated player `/renegotiate` payload: `m=application` allowed; media sections must resolve to `recvonly` or `inactive`. */
export function validatePlayerRenegotiateSdp(bodyText: string): SpectatorSdpValidation {
  return validateRenegotiateSdp(bodyText, true, 'Player');
}

const MAX_MIDS_PER_SESSION = 32;
const MIDS_DDL = `CREATE TABLE IF NOT EXISTS sfu_session_mids (session_id TEXT PRIMARY KEY, mids_json TEXT NOT NULL)`;

function parseMidsJson(raw: SqlValue | undefined): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim().length > 0 && item.length <= 64) out.push(item.trim());
      if (out.length >= MAX_MIDS_PER_SESSION) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function hasSqlTable(sql: PortableSqlStorage, table: string): boolean {
  return sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, table).toArray().length > 0;
}

export function rowToSessionRecord(row: SqlRow): SfuSessionRecord | null {
  if (
    typeof row.session_id !== 'string' ||
    typeof row.slot !== 'number' ||
    typeof row.pid !== 'string' ||
    typeof row.seat_generation !== 'number' ||
    typeof row.attempt_id !== 'number' ||
    typeof row.created_at_ms !== 'number'
  )
    return null;
  return {
    sessionId: row.session_id,
    slot: row.slot,
    pid: row.pid,
    seatGeneration: row.seat_generation,
    attemptId: row.attempt_id,
    createdAtMs: row.created_at_ms,
  };
}

export function loadSfuSessionsSql(sql: PortableSqlStorage): Map<string, SfuSessionRecord> {
  const out = new Map<string, SfuSessionRecord>();
  if (!hasSqlTable(sql, 'sfu_sessions')) return out;
  for (const row of sql
    .exec(`SELECT session_id, slot, pid, seat_generation, attempt_id, created_at_ms FROM sfu_sessions`)
    .toArray()) {
    const rec = rowToSessionRecord(row);
    if (rec) out.set(rec.sessionId, rec);
  }
  return out;
}

export function loadSfuSessionMidsSql(sql: PortableSqlStorage): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!hasSqlTable(sql, 'sfu_session_mids')) return out;
  for (const row of sql.exec(`SELECT session_id, mids_json FROM sfu_session_mids`).toArray()) {
    if (typeof row.session_id !== 'string') continue;
    const mids = parseMidsJson(row.mids_json);
    if (mids.length > 0) out.set(row.session_id, mids);
  }
  return out;
}

export function saveSfuSessionMidsSql(
  sessionMids: Map<string, string[]>,
  sql: PortableSqlStorage | null,
  sessionId: string,
  newMids: readonly string[],
): void {
  const merged = new Set<string>(sessionMids.get(sessionId) ?? []);
  for (const raw of newMids) {
    if (merged.size >= MAX_MIDS_PER_SESSION) break;
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed.length <= 64) merged.add(trimmed);
  }
  if (merged.size === 0) return;
  const list = [...merged];
  sessionMids.set(sessionId, list);
  if (!sql) return;
  sql.exec(MIDS_DDL);
  sql.exec(
    `INSERT INTO sfu_session_mids (session_id, mids_json) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET mids_json = excluded.mids_json`,
    sessionId,
    JSON.stringify(list),
  );
}

export function consumeSfuSessionMids(
  sessionIds: Iterable<string>,
  sessionMids: Map<string, string[]> | undefined,
  sql: PortableSqlStorage | null,
): EvictedSfuSession[] {
  const hasMidsTable = sql !== null && hasSqlTable(sql, 'sfu_session_mids');
  const out: EvictedSfuSession[] = [];
  for (const sessionId of sessionIds) {
    const merged = new Set<string>(sessionMids?.get(sessionId) ?? []);
    sessionMids?.delete(sessionId);
    if (sql && hasMidsTable) {
      const row = sql.exec(`SELECT mids_json FROM sfu_session_mids WHERE session_id = ?`, sessionId).toArray()[0];
      if (row) for (const m of parseMidsJson(row.mids_json)) merged.add(m);
      sql.exec(`DELETE FROM sfu_session_mids WHERE session_id = ?`, sessionId);
    }
    out.push({ sessionId, mids: [...merged] });
  }
  return out;
}

export function collectAllSfuSessionIdsFromMids(
  sessionMids: Map<string, string[]> | undefined,
  sql: PortableSqlStorage | null,
  into: Set<string>,
): void {
  if (sessionMids) for (const sid of sessionMids.keys()) into.add(sid);
  if (sql && hasSqlTable(sql, 'sfu_session_mids')) {
    for (const row of sql.exec(`SELECT session_id FROM sfu_session_mids`).toArray()) {
      if (typeof row.session_id === 'string') into.add(row.session_id);
    }
  }
}
