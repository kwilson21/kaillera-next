import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../do/do-schema.ts';
import { queryDesyncEvents, type AdminDesyncEventRow } from './admin-d1-media.ts';
import { queryClientEventsForSession } from './admin-d1-queries.ts';
import {
  REPORTED_MODE_SQL,
  asInt,
  asNullableString,
  isSafeR2Segment,
  parseJsonOrOriginal,
  parseJsonValue,
  readR2GzipText,
  type AdminClientEventRow,
  type JsonObject,
  type JsonValue,
} from './admin-d1-shared.ts';

export interface EvictionPoint {
  readonly maxChunkId: number;
  readonly archivedAt: string;
  readonly archiveToken: string;
}

export interface SessionLogDetailResult {
  readonly id: number | null;
  readonly match_id: string | null;
  readonly room: string | null;
  readonly slot: number | null;
  readonly player_name: string | null;
  readonly mode: string | null;
  readonly reported_mode: string | null;
  readonly summary: JsonValue | null;
  readonly context: JsonValue | null;
  readonly ended_by: string | null;
  readonly ip_hash: string | null;
  readonly created_at: string | null;
  readonly updated_at: string | null;
  readonly log_data: readonly JsonValue[];
  readonly client_events: readonly AdminClientEventRow[];
  readonly desync_events: readonly AdminDesyncEventRow[];
}

export interface SessionLogExportResult {
  readonly ndjson: string;
  readonly entryCount: number;
}

export function slotName(slot: number | null): string {
  return slot === null ? 'slot-none' : String(slot);
}

export async function queryEvictionPoint(db: D1DatabaseLike, matchId: string | null): Promise<EvictionPoint | null> {
  if (!matchId) return null;
  try {
    const { results } = await db
      .prepare(
        `SELECT archived_max_chunk_id, archived_at, archive_token
         FROM match_retention
         WHERE match_id = ? AND evicted_at IS NOT NULL`,
      )
      .bind(matchId)
      .all();
    const row = results[0];
    if (!row) return null;
    return {
      maxChunkId: asInt(row['archived_max_chunk_id']) ?? 0,
      archivedAt: asNullableString(row['archived_at']) ?? '',
      archiveToken: asNullableString(row['archive_token']) ?? '',
    };
  } catch {
    return null;
  }
}

function parseJsonArrayEntries(text: string | null): JsonValue[] {
  if (!text) return [];
  try {
    const parsed: JsonValue = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function queryEvictionLines(
  db: D1DatabaseLike,
  matchId: string,
  slot: number | null,
  since?: string,
): Promise<JsonObject[]> {
  try {
    const slotClause = slot === null ? 'slot IS NULL' : 'slot = ?';
    const binds: SqlValue[] = slot === null ? [matchId] : [matchId, slot];
    let sql = `SELECT kind, entries, through_seq FROM session_log_evictions WHERE match_id = ? AND ${slotClause} AND kind IN ('log', 'clog') AND entries > 0`;
    if (since !== undefined) {
      sql += ' AND updated_at >= ?';
      binds.push(since);
    }
    sql += ' ORDER BY kind ASC';
    const { results } = await db
      .prepare(sql)
      .bind(...binds)
      .all();
    const out: JsonObject[] = [];
    for (const r of results) {
      const kind = asNullableString(r['kind']) ?? 'log';
      const entries = asInt(r['entries']) ?? 0;
      const throughSeq = asInt(r['through_seq']) ?? -1;
      out.push({
        msg: `SERVER-LOG-EVICTED kind=${kind} entries=${entries} through_seq=${throughSeq}: the server's size cap deleted this stream's oldest lines, up to and including that seq`,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function queryChunkEntries(
  db: D1DatabaseLike,
  matchId: string,
  slot: number | null,
  kinds: readonly string[],
  point: EvictionPoint | null,
): Promise<JsonValue[]> {
  const slotClause = slot === null ? 'slot IS NULL' : 'slot = ?';
  const kindPlaceholders = kinds.map(() => '?').join(', ');
  const binds: SqlValue[] = slot === null ? [matchId, ...kinds] : [matchId, slot, ...kinds];
  let extra = '';
  if (point) {
    extra = ' AND (id > ? OR created_at > ?)';
    binds.push(point.maxChunkId, point.archivedAt);
  }
  const orderBy = point ? 'created_at ASC, id ASC' : 'id ASC';
  const { results } = await db
    .prepare(
      `SELECT entries FROM session_log_chunks WHERE match_id = ? AND ${slotClause} AND kind IN (${kindPlaceholders})${extra} ORDER BY ${orderBy} LIMIT 200`,
    )
    .bind(...binds)
    .all();

  const out: JsonValue[] = [];
  for (const row of results) {
    for (const entry of parseJsonArrayEntries(asNullableString(row['entries']))) {
      out.push(entry);
    }
  }
  return out;
}

export async function resolveArchivedJsonl(bucket: R2BucketLike, key: string): Promise<JsonValue[]> {
  const text = await readR2GzipText(bucket, key);
  if (!text) return [];
  const out: JsonValue[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = parseJsonValue(trimmed);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

export async function resolveSessionContext(
  matchId: string | null,
  slot: number | null,
  storedContext: SqlValue | undefined,
  point: EvictionPoint | null,
  krecBucket?: R2BucketLike,
): Promise<JsonValue | null> {
  const rawStr = asNullableString(storedContext);
  if (rawStr && rawStr.length > 0) return parseJsonOrOriginal(rawStr);
  if (
    point &&
    matchId &&
    point.archiveToken &&
    isSafeR2Segment(matchId) &&
    isSafeR2Segment(point.archiveToken) &&
    krecBucket
  ) {
    const archivedText = await readR2GzipText(
      krecBucket,
      `matches/${matchId}/sessions/${point.archiveToken}/${slotName(slot)}.context.json.gz`,
    );
    if (archivedText) return parseJsonOrOriginal(archivedText);
  }
  return null;
}

async function assembleSessionLogEntries(
  db: D1DatabaseLike,
  matchId: string | null,
  slot: number | null,
  rawLogData: SqlValue | undefined,
  point: EvictionPoint | null,
  krecBucket?: R2BucketLike,
): Promise<JsonValue[]> {
  const entries: JsonValue[] = [];
  if (!point) {
    const legacyStr = asNullableString(rawLogData);
    if (legacyStr && legacyStr !== '[]') {
      for (const item of parseJsonArrayEntries(legacyStr)) entries.push(item);
    }
    if (matchId) {
      for (const ev of await queryEvictionLines(db, matchId, slot)) entries.push(ev);
      for (const item of await queryChunkEntries(db, matchId, slot, ['log', 'clog'], null)) entries.push(item);
    }
    return entries;
  }

  if (matchId && point.archiveToken && isSafeR2Segment(matchId) && isSafeR2Segment(point.archiveToken) && krecBucket) {
    const key = `matches/${matchId}/sessions/${point.archiveToken}/${slotName(slot)}.entries.jsonl.gz`;
    for (const item of await resolveArchivedJsonl(krecBucket, key)) entries.push(item);
  }
  if (matchId) {
    for (const ev of await queryEvictionLines(db, matchId, slot, point.archivedAt)) entries.push(ev);
    for (const item of await queryChunkEntries(db, matchId, slot, ['log', 'clog'], point)) entries.push(item);
  }
  return entries;
}

async function fetchSessionLogRow(db: D1DatabaseLike, logId: number): Promise<SqlRow | null> {
  const { results } = await db
    .prepare(
      `SELECT sl.id, sl.match_id, sl.room, sl.slot, sl.player_name, sl.mode,
              ${REPORTED_MODE_SQL} AS reported_mode,
              sl.log_data, sl.summary, sl.context, sl.ended_by, sl.ip_hash, sl.created_at, sl.updated_at
       FROM session_logs sl
       WHERE sl.id = ?`,
    )
    .bind(logId)
    .all();
  return results[0] ?? null;
}

export async function querySessionLogDetail(
  db: D1DatabaseLike,
  logId: number,
  krecBucket?: R2BucketLike,
): Promise<SessionLogDetailResult | null> {
  const row = await fetchSessionLogRow(db, logId);
  if (!row) return null;

  const matchId = asNullableString(row['match_id']);
  const room = asNullableString(row['room']);
  const slot = asInt(row['slot']);
  const point = await queryEvictionPoint(db, matchId);

  const [context, logData, clientEvents, desyncEvents] = await Promise.all([
    resolveSessionContext(matchId, slot, row['context'], point, krecBucket),
    assembleSessionLogEntries(db, matchId, slot, row['log_data'], point, krecBucket),
    queryClientEventsForSession(db, matchId, room),
    matchId ? queryDesyncEvents(db, matchId, false) : Promise.resolve([]),
  ]);

  return {
    id: asInt(row['id']),
    match_id: matchId,
    room,
    slot,
    player_name: asNullableString(row['player_name']),
    mode: asNullableString(row['mode']),
    reported_mode: asNullableString(row['reported_mode']),
    summary: parseJsonOrOriginal(row['summary']),
    context,
    ended_by: asNullableString(row['ended_by']),
    ip_hash: asNullableString(row['ip_hash']),
    created_at: asNullableString(row['created_at']),
    updated_at: asNullableString(row['updated_at']),
    log_data: logData,
    client_events: clientEvents,
    desync_events: desyncEvents,
  };
}

export async function querySessionLogExport(
  db: D1DatabaseLike,
  logId: number,
  krecBucket?: R2BucketLike,
): Promise<SessionLogExportResult | null> {
  const row = await fetchSessionLogRow(db, logId);
  if (!row) return null;

  const id = asInt(row['id']);
  const matchId = asNullableString(row['match_id']);
  const slot = asInt(row['slot']);
  const point = await queryEvictionPoint(db, matchId);
  const [context, entries] = await Promise.all([
    resolveSessionContext(matchId, slot, row['context'], point, krecBucket),
    assembleSessionLogEntries(db, matchId, slot, row['log_data'], point, krecBucket),
  ]);

  const metaLine = JSON.stringify({
    _kind: 'meta',
    id,
    match_id: matchId,
    room: asNullableString(row['room']),
    slot,
    player_name: asNullableString(row['player_name']),
    mode: asNullableString(row['mode']),
    reported_mode: asNullableString(row['reported_mode']),
    ended_by: asNullableString(row['ended_by']),
    created_at: asNullableString(row['created_at']),
    updated_at: asNullableString(row['updated_at']),
    summary: parseJsonOrOriginal(row['summary']) ?? {},
    context: context ?? {},
    entry_count: entries.length,
  });

  const lines: string[] = [metaLine];
  for (const entry of entries) {
    if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      lines.push(JSON.stringify({ ...entry, session_id: id, match_id: matchId, slot }));
    } else {
      lines.push(JSON.stringify({ value: entry, session_id: id, match_id: matchId, slot }));
    }
  }
  return { ndjson: `${lines.join('\n')}\n`, entryCount: entries.length };
}
