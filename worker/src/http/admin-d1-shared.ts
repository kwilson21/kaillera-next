import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../do/do-schema.ts';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface AdminPaging {
  readonly days: number;
  readonly limit: number;
  readonly offset: number;
}

export interface AdminSessionLogListRow {
  readonly id: number | null;
  readonly match_id: string | null;
  readonly room: string | null;
  readonly slot: number | null;
  readonly player_name: string | null;
  readonly mode: string | null;
  readonly reported_mode: string | null;
  readonly summary: JsonValue | null;
  readonly ended_by: string | null;
  readonly created_at: string | null;
  readonly updated_at: string | null;
  readonly gameplay_diagnosis: string | null;
  readonly visual_desync_count?: number;
}

export interface AdminClientEventRow {
  readonly id: number | null;
  readonly type: string | null;
  readonly message: string | null;
  readonly meta: JsonValue | null;
  readonly room: string | null;
  readonly slot: number | null;
  readonly ip_hash?: string | null;
  readonly user_agent?: string | null;
  readonly created_at: string | null;
}

export interface AdminFeedbackEntry {
  readonly id: string | number;
  readonly category: string;
  readonly message: string;
  readonly email: string | null;
  readonly page: string | null;
  readonly context: JsonValue | null;
  readonly room_code: string | null;
  readonly match_id: string | null;
  readonly user_agent: string | null;
  readonly ip_hash: string | null;
  readonly received_at_ms: number | null;
  readonly created_at: string | null;
}

export interface AdminKrecArtifactRow {
  readonly artifact_id: string;
  readonly match_id: string;
  readonly attempt_id: number;
  readonly lifecycle: string;
  readonly object_key: string;
  readonly session_save_key: string | null;
  readonly core_build_id: string;
  readonly rom_sha256: string;
  readonly size_bytes: number;
  readonly cold_boot: boolean;
  readonly all_players_consented: boolean;
  readonly created_at: string | null;
  readonly expires_at: string | null;
}

export const ADMIN_MAX_LIMIT = 200;

export const REPORTED_MODE_SQL =
  "CASE WHEN sl.mode = 'lockstep' AND sl.created_at < '2026-09-30' THEN 'rollback' WHEN sl.mode = 'lockstep' AND sl.created_at >= '2026-11-16' THEN 'classic' ELSE sl.mode END";

export function asString(val: SqlValue | undefined): string {
  return typeof val === 'string' ? val : '';
}

export function asNullableString(val: SqlValue | undefined): string | null {
  return typeof val === 'string' ? val : null;
}

export function asInt(val: SqlValue | undefined): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === 'string' && /^-?\d+$/.test(val)) return Number.parseInt(val, 10);
  return null;
}

export function parseJsonValue(raw: SqlValue | undefined): JsonValue | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: JsonValue = JSON.parse(raw);
    return parsed;
  } catch {
    return null;
  }
}

export function parseJsonOrOriginal(raw: SqlValue | undefined): JsonValue | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    if (raw.length === 0) return raw;
    try {
      const parsed: JsonValue = JSON.parse(raw);
      return parsed;
    } catch {
      return raw;
    }
  }
  return typeof raw === 'number' ? raw : null;
}

export function escapeLikePattern(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function parseBoundedIntParam(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw === '') return fallback;
  if (!/^-?\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  return Math.max(min, Math.min(max, parsed));
}

export function parsePositiveIdParam(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parseAdminPaging(
  params: URLSearchParams,
  defaults: { readonly days?: number; readonly limit?: number } = {},
): AdminPaging | null {
  const days = parseBoundedIntParam(params.get('days') ?? undefined, defaults.days ?? 30, 1, 3650);
  const limit = parseBoundedIntParam(params.get('limit') ?? undefined, defaults.limit ?? 50, 1, ADMIN_MAX_LIMIT);
  const offset = parseBoundedIntParam(params.get('offset') ?? undefined, 0, 0, 1_000_000);
  if (days === null || limit === null || offset === null) return null;
  return { days, limit, offset };
}

export function canonicalMode(raw: string | undefined): string {
  if (!raw) return '';
  return raw === 'lockstep' ? 'classic' : raw;
}

const ALLOWED_R2_PREFIXES = ['matches/', 'diagnostics/', 'training/', 'shared/'] as const;

export function isSafeR2Segment(segment: string): boolean {
  return segment.length > 0 && segment !== '.' && segment !== '..' && !/[/\\\0]/.test(segment);
}

export function isAllowedR2Key(key: string): boolean {
  if (!key || key.startsWith('/') || key.includes('\\') || key.includes('\0') || key.includes('..')) {
    return false;
  }
  if (!ALLOWED_R2_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false;
  }
  for (const part of key.split('/')) {
    if (part.length === 0 || part === '.' || part === '..') return false;
  }
  return true;
}

export async function readR2GzipText(bucket: R2BucketLike, key: string): Promise<string | null> {
  if (!isAllowedR2Key(key)) return null;
  const obj = await bucket.get(key);
  if (!obj) return null;
  let buf: ArrayBuffer | null = null;
  if (obj.arrayBuffer) {
    buf = await obj.arrayBuffer();
  } else if (obj.text) {
    return await obj.text();
  }
  if (!buf) return null;
  try {
    const stream = new Response(buf).body?.pipeThrough(new DecompressionStream('gzip'));
    if (!stream) return null;
    return await new Response(stream).text();
  } catch {
    return new TextDecoder().decode(buf);
  }
}

function mapKrecArtifactRow(row: SqlRow): AdminKrecArtifactRow {
  return {
    artifact_id: asString(row['artifact_id']),
    match_id: asString(row['match_id']),
    attempt_id: asInt(row['attempt_id']) ?? 0,
    lifecycle: asString(row['lifecycle']),
    object_key: asString(row['object_key']),
    session_save_key: asNullableString(row['session_save_key']),
    core_build_id: asString(row['core_build_id']),
    rom_sha256: asString(row['rom_sha256']),
    size_bytes: asInt(row['size_bytes']) ?? 0,
    cold_boot: (asInt(row['cold_boot']) ?? 0) === 1,
    all_players_consented: (asInt(row['all_players_consented']) ?? 0) === 1,
    created_at: asNullableString(row['created_at']),
    expires_at: asNullableString(row['expires_at']),
  };
}

export async function queryKrecArtifacts(
  db: D1DatabaseLike,
  filter: {
    readonly matchId: string;
    readonly lifecycle: string;
    readonly paging: AdminPaging;
    readonly omitDateCutoff?: boolean;
  },
  nowMs: number,
): Promise<{ readonly total: number; readonly entries: readonly AdminKrecArtifactRow[] }> {
  const cutoffSec = Math.floor(nowMs / 1000) - filter.paging.days * 86_400;
  const clauses: string[] = [];
  const binds: SqlValue[] = [];
  if (!filter.omitDateCutoff) {
    clauses.push("datetime(created_at) > datetime(?, 'unixepoch')");
    binds.push(cutoffSec);
  }
  if (filter.matchId.length > 0) {
    clauses.push('match_id = ?');
    binds.push(filter.matchId);
  }
  if (filter.lifecycle === 'diagnostics' || filter.lifecycle === 'training' || filter.lifecycle === 'shared') {
    clauses.push('lifecycle = ?');
    binds.push(filter.lifecycle);
  }
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const cols =
    'artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key, core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at';
  try {
    const countRes = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM krec_artifacts ${whereClause}`)
      .bind(...binds)
      .all();
    const total = asInt(countRes.results[0]?.['cnt']) ?? 0;
    const { results } = await db
      .prepare(
        `SELECT ${cols} FROM krec_artifacts ${whereClause} ORDER BY created_at DESC, attempt_id DESC LIMIT ? OFFSET ?`,
      )
      .bind(...binds, filter.paging.limit, filter.paging.offset)
      .all();
    return { total, entries: results.map(mapKrecArtifactRow) };
  } catch {
    return { total: 0, entries: [] };
  }
}

export async function queryKrecArtifactsForMatch(
  db: D1DatabaseLike,
  matchId: string,
): Promise<readonly AdminKrecArtifactRow[]> {
  if (!matchId) return [];
  const cols =
    'artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key, core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at';
  try {
    const { results } = await db
      .prepare(`SELECT ${cols} FROM krec_artifacts WHERE match_id = ? ORDER BY attempt_id ASC, created_at ASC LIMIT ?`)
      .bind(matchId, ADMIN_MAX_LIMIT)
      .all();
    return results.map(mapKrecArtifactRow);
  } catch {
    return [];
  }
}

export async function queryKrecArtifactById(
  db: D1DatabaseLike,
  artifactId: string,
): Promise<AdminKrecArtifactRow | null> {
  const cols =
    'artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key, core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at';
  try {
    const { results } = await db
      .prepare(`SELECT ${cols} FROM krec_artifacts WHERE artifact_id = ?`)
      .bind(artifactId)
      .all();
    return results[0] ? mapKrecArtifactRow(results[0]) : null;
  } catch {
    return null;
  }
}
