import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../do/do-schema.ts';
import { queryDesyncEvents, type AdminDesyncEventRow } from './admin-d1-media.ts';
import { queryClientEventsForSession } from './admin-d1-queries.ts';
import {
  REPORTED_MODE_SQL,
  asInt,
  asNullableString,
  isAllowedR2Key,
  isSafeR2Segment,
  parseJsonOrOriginal,
  queryKrecArtifactsForMatch,
  type AdminClientEventRow,
  type AdminKrecArtifactRow,
  type JsonObject,
  type JsonValue,
} from './admin-d1-shared.ts';

const CHUNK_PAGE_SIZE = 200;

export class ArchiveUnreadableError extends Error {}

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
  readonly krec_artifacts: readonly AdminKrecArtifactRow[];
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

function appendChunkRows(rows: readonly SqlRow[], out: JsonValue[]): void {
  for (const row of rows) {
    for (const entry of parseJsonArrayEntries(asNullableString(row['entries']))) out.push(entry);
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
  const kindList = kinds.map(() => '?').join(', ');
  const baseBinds: SqlValue[] = slot === null ? [matchId, ...kinds] : [matchId, slot, ...kinds];
  const out: JsonValue[] = [];
  let cursor = 0;

  for (;;) {
    const sql = point
      ? `SELECT entries FROM session_log_chunks WHERE match_id = ? AND ${slotClause} AND kind IN (${kindList}) AND (id > ? OR created_at > ?) ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`
      : `SELECT id, entries FROM session_log_chunks WHERE match_id = ? AND ${slotClause} AND kind IN (${kindList}) AND id > ? ORDER BY id ASC LIMIT ?`;
    const binds = point
      ? [...baseBinds, point.maxChunkId, point.archivedAt, CHUNK_PAGE_SIZE, cursor]
      : [...baseBinds, cursor, CHUNK_PAGE_SIZE];
    const { results } = await db
      .prepare(sql)
      .bind(...binds)
      .all();
    if (results.length === 0) break;
    appendChunkRows(results, out);
    if (results.length < CHUNK_PAGE_SIZE) break;
    if (point) {
      cursor += results.length;
    } else {
      const lastId = asInt(results[results.length - 1]?.['id']);
      if (lastId === null || lastId <= cursor) break;
      cursor = lastId;
    }
  }
  return out;
}

async function readStrictArchiveGzipText(bucket: R2BucketLike, key: string): Promise<string | null> {
  if (!isAllowedR2Key(key)) throw new ArchiveUnreadableError(`archived object key rejected: ${key}`);
  let buf: ArrayBuffer | null = null;
  try {
    const obj = await bucket.get(key);
    if (!obj) return null;
    if (obj.arrayBuffer) buf = await obj.arrayBuffer();
    else if (obj.text) return await obj.text();
  } catch (err) {
    throw new ArchiveUnreadableError(
      `archived log unreadable: ${key}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!buf) throw new ArchiveUnreadableError(`archived log unreadable: empty body at ${key}`);
  try {
    const stream = new Response(buf).body?.pipeThrough(new DecompressionStream('gzip'));
    if (!stream) throw new Error('missing gzip stream');
    return await new Response(stream).text();
  } catch (err) {
    throw new ArchiveUnreadableError(
      `corrupt gzip archive: ${key}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function resolveArchivedJsonl(
  bucket: R2BucketLike,
  key: string,
  requireIfMissing = false,
): Promise<JsonValue[]> {
  const text = await readStrictArchiveGzipText(bucket, key);
  if (text === null) {
    if (requireIfMissing) throw new ArchiveUnreadableError(`archived log missing: ${key}`);
    return [];
  }
  const out: JsonValue[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: JsonValue = JSON.parse(trimmed);
      out.push(parsed);
    } catch {
      throw new ArchiveUnreadableError(`corrupt JSONL archive: ${key}`);
    }
  }
  return out;
}

export async function resolveSessionContext(
  matchId: string | null,
  slot: number | null,
  storedContext: SqlValue | undefined,
  point: EvictionPoint | null,
  krecBucket?: R2BucketLike,
  createdAt: string | null = null,
): Promise<JsonValue | null> {
  const rawStr = asNullableString(storedContext);
  if (rawStr && rawStr.length > 0) return parseJsonOrOriginal(rawStr);
  if (point && matchId && point.archiveToken && isSafeR2Segment(matchId) && isSafeR2Segment(point.archiveToken)) {
    const preArchive = Boolean(point && createdAt && point.archivedAt !== '' && createdAt < point.archivedAt);
    if (!krecBucket) {
      if (preArchive) throw new ArchiveUnreadableError('archived context missing: archive bucket unavailable');
      return null;
    }
    const key = `matches/${matchId}/sessions/${point.archiveToken}/${slotName(slot)}.context.json.gz`;
    const archivedText = await readStrictArchiveGzipText(krecBucket, key);
    if (archivedText === null) {
      if (preArchive) throw new ArchiveUnreadableError(`archived context missing: ${key}`);
      return null;
    }
    return archivedText.length > 0 ? parseJsonOrOriginal(archivedText) : null;
  }
  return null;
}

async function assembleSessionLogEntries(
  db: D1DatabaseLike,
  matchId: string | null,
  slot: number | null,
  rawLogData: SqlValue | undefined,
  createdAt: string | null,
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

  const preArchive = createdAt !== null && point.archivedAt !== '' && createdAt < point.archivedAt;
  if (matchId && point.archiveToken && isSafeR2Segment(matchId) && isSafeR2Segment(point.archiveToken)) {
    if (!krecBucket) {
      if (preArchive) throw new ArchiveUnreadableError(`archived log missing: archive bucket unavailable`);
    } else {
      const key = `matches/${matchId}/sessions/${point.archiveToken}/${slotName(slot)}.entries.jsonl.gz`;
      for (const item of await resolveArchivedJsonl(krecBucket, key, preArchive)) entries.push(item);
    }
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
  const createdAt = asNullableString(row['created_at']);
  const point = await queryEvictionPoint(db, matchId);

  const [context, logData, clientEvents, desyncEvents, krecArtifacts] = await Promise.all([
    resolveSessionContext(matchId, slot, row['context'], point, krecBucket, createdAt),
    assembleSessionLogEntries(db, matchId, slot, row['log_data'], createdAt, point, krecBucket),
    queryClientEventsForSession(db, matchId, room),
    matchId ? queryDesyncEvents(db, matchId, false) : Promise.resolve([]),
    matchId ? queryKrecArtifactsForMatch(db, matchId) : Promise.resolve([]),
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
    krec_artifacts: krecArtifacts,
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
  const createdAt = asNullableString(row['created_at']);
  const point = await queryEvictionPoint(db, matchId);
  const [context, entries] = await Promise.all([
    resolveSessionContext(matchId, slot, row['context'], point, krecBucket, createdAt),
    assembleSessionLogEntries(db, matchId, slot, row['log_data'], createdAt, point, krecBucket),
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
