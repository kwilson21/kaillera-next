import type { D1DatabaseLike } from '../cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../do/do-schema.ts';
import {
  ADMIN_MAX_LIMIT,
  REPORTED_MODE_SQL,
  asInt,
  asNullableString,
  asString,
  escapeLikePattern,
  parseJsonOrOriginal,
  type AdminClientEventRow,
  type AdminFeedbackEntry,
  type AdminPaging,
  type AdminSessionLogListRow,
} from './admin-d1-shared.ts';

export {
  queryKrecArtifactById,
  queryKrecArtifacts,
  queryKrecArtifactsForMatch,
  type AdminKrecArtifactRow,
} from './admin-d1-shared.ts';

export interface AdminTableCounts {
  readonly sessionLogCount: number;
  readonly clientEventCount: number;
  readonly feedbackCount: number;
}

export interface SessionLogListFilter {
  readonly q: string;
  readonly room: string;
  readonly matchId: string;
  readonly mode: string;
  readonly hasDesyncs: boolean;
  readonly playerName: string;
  readonly paging: AdminPaging;
}

async function safeTableCount(db: D1DatabaseLike, sql: string): Promise<number> {
  try {
    const { results } = await db.prepare(sql).all();
    return asInt(results[0]?.['cnt']) ?? 0;
  } catch {
    return 0;
  }
}

export async function queryAdminTableCounts(db: D1DatabaseLike): Promise<AdminTableCounts> {
  const [sessionLogCount, clientEventCount, v2FeedbackCount, legacyFeedbackCount] = await Promise.all([
    safeTableCount(db, 'SELECT COUNT(*) AS cnt FROM session_logs'),
    safeTableCount(db, 'SELECT COUNT(*) AS cnt FROM client_events'),
    safeTableCount(db, 'SELECT COUNT(*) AS cnt FROM v2_feedback'),
    safeTableCount(db, 'SELECT COUNT(*) AS cnt FROM feedback'),
  ]);
  return {
    sessionLogCount,
    clientEventCount,
    feedbackCount: v2FeedbackCount + legacyFeedbackCount,
  };
}

export async function querySessionLogs(
  db: D1DatabaseLike,
  filter: SessionLogListFilter,
  nowMs: number,
): Promise<{ readonly total: number; readonly entries: readonly AdminSessionLogListRow[] }> {
  const cutoffSec = Math.floor(nowMs / 1000) - filter.paging.days * 86_400;
  const clauses: string[] = ["datetime(sl.created_at) > datetime(?, 'unixepoch')"];
  const binds: SqlValue[] = [cutoffSec];

  if (filter.q.length > 0) {
    const pat = `%${escapeLikePattern(filter.q)}%`;
    clauses.push("(sl.room LIKE ? ESCAPE '\\' OR sl.player_name LIKE ? ESCAPE '\\' OR sl.match_id LIKE ? ESCAPE '\\')");
    binds.push(pat, pat, pat);
  }
  if (filter.room.length > 0) {
    clauses.push('sl.room = ?');
    binds.push(filter.room);
  }
  if (filter.matchId.length > 0) {
    clauses.push('sl.match_id = ?');
    binds.push(filter.matchId);
  }
  if (filter.mode === 'rollback' || filter.mode === 'classic' || filter.mode === 'streaming') {
    clauses.push(`(${REPORTED_MODE_SQL}) = ?`);
    binds.push(filter.mode);
  }
  if (filter.hasDesyncs) {
    clauses.push("(CASE WHEN json_valid(sl.summary) THEN json_extract(sl.summary, '$.desyncs') > 0 ELSE 0 END)");
  }
  if (filter.playerName.length > 0) {
    clauses.push("sl.player_name LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLikePattern(filter.playerName)}%`);
  }

  const whereSql = clauses.join(' AND ');
  const countRes = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM session_logs sl WHERE ${whereSql}`)
    .bind(...binds)
    .all();
  const total = asInt(countRes.results[0]?.['cnt']) ?? 0;

  const listSql = `
    SELECT
      sl.id, sl.match_id, sl.room, sl.slot, sl.player_name, sl.mode,
      ${REPORTED_MODE_SQL} AS reported_mode,
      sl.summary, sl.ended_by, sl.created_at, sl.updated_at,
      mm.gameplay_diagnosis,
      (SELECT COUNT(*) FROM desync_events de WHERE de.match_id = sl.match_id AND de.vision_equal = 0) AS visual_desync_count
    FROM session_logs sl
    LEFT JOIN match_metrics mm ON mm.match_id = sl.match_id
    WHERE ${whereSql}
    ORDER BY sl.updated_at DESC, sl.id DESC
    LIMIT ? OFFSET ?
  `;
  const { results } = await db
    .prepare(listSql)
    .bind(...binds, filter.paging.limit, filter.paging.offset)
    .all();

  const entries: AdminSessionLogListRow[] = [];
  for (const row of results) {
    const visualCount = asInt(row['visual_desync_count']) ?? 0;
    const item: AdminSessionLogListRow = {
      id: asInt(row['id']),
      match_id: asNullableString(row['match_id']),
      room: asNullableString(row['room']),
      slot: asInt(row['slot']),
      player_name: asNullableString(row['player_name']),
      mode: asNullableString(row['mode']),
      reported_mode: asNullableString(row['reported_mode']),
      summary: parseJsonOrOriginal(row['summary']),
      ended_by: asNullableString(row['ended_by']),
      created_at: asNullableString(row['created_at']),
      updated_at: asNullableString(row['updated_at']),
      gameplay_diagnosis: asNullableString(row['gameplay_diagnosis']),
    };
    entries.push(visualCount > 0 ? { ...item, visual_desync_count: visualCount } : item);
  }
  return { total, entries };
}

export async function querySessionLogSummary(
  db: D1DatabaseLike,
  logId: number,
): Promise<AdminSessionLogListRow | null> {
  const { results } = await db
    .prepare(
      `SELECT
        mm.gameplay_diagnosis, sl.id, sl.match_id, sl.room, sl.slot, sl.player_name,
        sl.mode, ${REPORTED_MODE_SQL} AS reported_mode,
        sl.summary, sl.ended_by, sl.created_at, sl.updated_at
      FROM session_logs sl
      LEFT JOIN match_metrics mm ON mm.match_id = sl.match_id
      WHERE sl.id = ?`,
    )
    .bind(logId)
    .all();
  const row = results[0];
  if (!row) return null;
  return {
    gameplay_diagnosis: asNullableString(row['gameplay_diagnosis']),
    id: asInt(row['id']),
    match_id: asNullableString(row['match_id']),
    room: asNullableString(row['room']),
    slot: asInt(row['slot']),
    player_name: asNullableString(row['player_name']),
    mode: asNullableString(row['mode']),
    reported_mode: asNullableString(row['reported_mode']),
    summary: parseJsonOrOriginal(row['summary']),
    ended_by: asNullableString(row['ended_by']),
    created_at: asNullableString(row['created_at']),
    updated_at: asNullableString(row['updated_at']),
  };
}

function mapClientEventRows(rows: readonly SqlRow[], includePrivate: boolean): AdminClientEventRow[] {
  const out: AdminClientEventRow[] = [];
  for (const row of rows) {
    const base: AdminClientEventRow = {
      id: asInt(row['id']),
      type: asNullableString(row['type']),
      message: asNullableString(row['message']),
      meta: parseJsonOrOriginal(row['meta']),
      room: asNullableString(row['room']),
      slot: asInt(row['slot']),
      created_at: asNullableString(row['created_at']),
    };
    if (includePrivate) {
      out.push({
        ...base,
        ip_hash: asNullableString(row['ip_hash']),
        user_agent: asNullableString(row['user_agent']),
      });
    } else {
      out.push(base);
    }
  }
  return out;
}

export async function queryClientEventsForSession(
  db: D1DatabaseLike,
  matchId: string | null,
  room: string | null,
  limit = ADMIN_MAX_LIMIT,
): Promise<readonly AdminClientEventRow[]> {
  const clauses: string[] = [];
  const binds: SqlValue[] = [];
  if (matchId && matchId.length > 0) {
    clauses.push("(json_valid(meta) AND json_extract(meta, '$.match_id') = ?)");
    binds.push(matchId);
  }
  if (room && room.length > 0) {
    clauses.push('room = ?');
    binds.push(room);
  }
  if (clauses.length === 0) return [];
  const boundedLimit = Math.max(1, Math.min(limit, ADMIN_MAX_LIMIT));
  const { results } = await db
    .prepare(
      `SELECT id, type, message, meta, room, slot, created_at
       FROM client_events
       WHERE ${clauses.join(' OR ')}
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(...binds, boundedLimit)
    .all();
  return mapClientEventRows(results, false);
}

export async function querySessionLogClientEvents(
  db: D1DatabaseLike,
  logId: number,
): Promise<readonly AdminClientEventRow[] | null> {
  const { results } = await db.prepare('SELECT match_id, room FROM session_logs WHERE id = ?').bind(logId).all();
  const row = results[0];
  if (!row) return null;
  return queryClientEventsForSession(db, asNullableString(row['match_id']), asNullableString(row['room']));
}

export async function queryClientEvents(
  db: D1DatabaseLike,
  filter: { readonly type: string; readonly room: string; readonly paging: AdminPaging },
  nowMs: number,
): Promise<{ readonly total: number; readonly entries: readonly AdminClientEventRow[] }> {
  const cutoffSec = Math.floor(nowMs / 1000) - filter.paging.days * 86_400;
  const clauses: string[] = ["datetime(created_at) > datetime(?, 'unixepoch')"];
  const binds: SqlValue[] = [cutoffSec];
  if (filter.type.length > 0) {
    clauses.push('type = ?');
    binds.push(filter.type);
  }
  if (filter.room.length > 0) {
    clauses.push('room = ?');
    binds.push(filter.room);
  }
  const whereSql = clauses.join(' AND ');
  const countRes = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM client_events WHERE ${whereSql}`)
    .bind(...binds)
    .all();
  const total = asInt(countRes.results[0]?.['cnt']) ?? 0;

  const { results } = await db
    .prepare(
      `SELECT id, type, message, meta, room, slot, ip_hash, user_agent, created_at
       FROM client_events
       WHERE ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds, filter.paging.limit, filter.paging.offset)
    .all();
  return { total, entries: mapClientEventRows(results, true) };
}

export async function queryClientEventDetail(db: D1DatabaseLike, eventId: number): Promise<AdminClientEventRow | null> {
  const { results } = await db
    .prepare(
      'SELECT id, type, message, meta, room, slot, ip_hash, user_agent, created_at FROM client_events WHERE id = ?',
    )
    .bind(eventId)
    .all();
  const mapped = mapClientEventRows(results, true);
  return mapped[0] ?? null;
}

function mapMergedFeedbackRow(row: SqlRow): AdminFeedbackEntry {
  const idText = asNullableString(row['id_text']);
  const idNum = asInt(row['id_num']);
  return {
    id: idText ?? idNum ?? 0,
    category: asString(row['category']),
    message: asString(row['message']),
    email: asNullableString(row['email']),
    page: asNullableString(row['page']),
    context: parseJsonOrOriginal(row['ctx_raw']),
    room_code: asNullableString(row['room_code']),
    match_id: asNullableString(row['match_id']),
    user_agent: asNullableString(row['user_agent']),
    ip_hash: asNullableString(row['ip_hash']),
    received_at_ms: asInt(row['received_at_ms']),
    created_at: asNullableString(row['created_at']),
  };
}

function mapV2FeedbackRow(row: SqlRow): AdminFeedbackEntry {
  return {
    id: asString(row['id']),
    category: asString(row['category']),
    message: asString(row['message']),
    email: asNullableString(row['email']),
    page: asNullableString(row['page']),
    context: parseJsonOrOriginal(row['context_json']),
    room_code: asNullableString(row['room_code']),
    match_id: asNullableString(row['match_id']),
    user_agent: asNullableString(row['user_agent']),
    ip_hash: asNullableString(row['ip_hash']),
    received_at_ms: asInt(row['received_at_ms']),
    created_at: asNullableString(row['created_at']),
  };
}

function mapLegacyFeedbackRow(row: SqlRow, fallbackId: number): AdminFeedbackEntry {
  return {
    id: asInt(row['id']) ?? fallbackId,
    category: asString(row['category']),
    message: asString(row['message']),
    email: asNullableString(row['email']),
    page: asNullableString(row['page']),
    context: parseJsonOrOriginal(row['context']),
    room_code: null,
    match_id: null,
    user_agent: null,
    ip_hash: asNullableString(row['ip_hash']),
    received_at_ms: null,
    created_at: asNullableString(row['created_at']),
  };
}

async function safeBoundCount(db: D1DatabaseLike, sql: string, binds: readonly SqlValue[]): Promise<number> {
  try {
    const { results } = await db
      .prepare(sql)
      .bind(...binds)
      .all();
    return asInt(results[0]?.['cnt']) ?? 0;
  } catch {
    return 0;
  }
}

export async function queryFeedbackList(
  db: D1DatabaseLike,
  filter: { readonly category: string; readonly paging: AdminPaging },
  nowMs: number,
): Promise<{ readonly total: number; readonly entries: readonly AdminFeedbackEntry[] }> {
  const cutoffMs = nowMs - filter.paging.days * 86_400_000;
  const cutoffSec = Math.floor(cutoffMs / 1000);
  const validCat = filter.category === 'bug' || filter.category === 'feature' || filter.category === 'general';
  const boundedLimit = Math.max(1, Math.min(filter.paging.limit, ADMIN_MAX_LIMIT));

  const v2Clauses: string[] = ['received_at_ms > ?'];
  const v2Binds: SqlValue[] = [cutoffMs];
  const legClauses: string[] = ["datetime(created_at) > datetime(?, 'unixepoch')"];
  const legBinds: SqlValue[] = [cutoffSec];
  if (validCat) {
    v2Clauses.push('category = ?');
    v2Binds.push(filter.category);
    legClauses.push('category = ?');
    legBinds.push(filter.category);
  }
  const v2Where = v2Clauses.join(' AND ');
  const legWhere = legClauses.join(' AND ');

  const [v2Count, legCount] = await Promise.all([
    safeBoundCount(db, `SELECT COUNT(*) AS cnt FROM v2_feedback WHERE ${v2Where}`, v2Binds),
    safeBoundCount(db, `SELECT COUNT(*) AS cnt FROM feedback WHERE ${legWhere}`, legBinds),
  ]);
  const total = v2Count + legCount;

  const v2Select = `SELECT id AS id_text, NULL AS id_num, category, message, email, page, context_json AS ctx_raw, room_code, match_id, user_agent, ip_hash, received_at_ms, created_at, received_at_ms AS sort_ms FROM v2_feedback WHERE ${v2Where}`;
  const legSelect = `SELECT NULL AS id_text, id AS id_num, category, message, email, page, context AS ctx_raw, NULL AS room_code, NULL AS match_id, NULL AS user_agent, ip_hash, NULL AS received_at_ms, created_at, COALESCE(CAST(strftime('%s', datetime(created_at)) AS INTEGER) * 1000, 0) AS sort_ms FROM feedback WHERE ${legWhere}`;

  const entries: AdminFeedbackEntry[] = [];
  try {
    const { results } = await db
      .prepare(`${v2Select} UNION ALL ${legSelect} ORDER BY sort_ms DESC, created_at DESC LIMIT ? OFFSET ?`)
      .bind(...v2Binds, ...legBinds, boundedLimit, filter.paging.offset)
      .all();
    for (const row of results) entries.push(mapMergedFeedbackRow(row));
    return { total, entries };
  } catch {
    // Fall back to whichever table exists when one of v2_feedback / feedback is absent.
  }

  try {
    const { results } = await db
      .prepare(`${v2Select} ORDER BY sort_ms DESC, created_at DESC LIMIT ? OFFSET ?`)
      .bind(...v2Binds, boundedLimit, filter.paging.offset)
      .all();
    for (const row of results) entries.push(mapMergedFeedbackRow(row));
    return { total, entries };
  } catch {
    // Ignore missing v2_feedback table and try legacy feedback fallback.
  }

  try {
    const { results } = await db
      .prepare(`${legSelect} ORDER BY sort_ms DESC, created_at DESC LIMIT ? OFFSET ?`)
      .bind(...legBinds, boundedLimit, filter.paging.offset)
      .all();
    for (const row of results) entries.push(mapMergedFeedbackRow(row));
  } catch {
    // Both tables absent.
  }

  return { total, entries };
}

export async function queryFeedbackDetail(db: D1DatabaseLike, feedbackId: string): Promise<AdminFeedbackEntry | null> {
  try {
    const { results } = await db
      .prepare(
        `SELECT id, category, message, email, page, context_json, room_code, match_id, user_agent, ip_hash, received_at_ms, created_at
         FROM v2_feedback WHERE id = ?`,
      )
      .bind(feedbackId)
      .all();
    if (results[0]) return mapV2FeedbackRow(results[0]);
  } catch {
    // Ignore missing v2_feedback table and try legacy fallback.
  }

  if (/^\d+$/.test(feedbackId)) {
    try {
      const numericId = Number.parseInt(feedbackId, 10);
      const { results } = await db
        .prepare('SELECT id, category, message, email, page, context, ip_hash, created_at FROM feedback WHERE id = ?')
        .bind(numericId)
        .all();
      if (results[0]) return mapLegacyFeedbackRow(results[0], numericId);
    } catch {
      // Legacy feedback table absent.
    }
  }
  return null;
}
