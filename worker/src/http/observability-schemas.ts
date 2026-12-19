import type { Context } from 'hono';
import { GameModeSchema, RoomIdSchema } from '../../../shared/protocol/room-schemas.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { extractClientIp } from '../auth/client-ip.ts';
import { verifyReconnectToken } from '../auth/tokens.ts';
import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlValue } from '../do/do-schema.ts';
import type { RoomDirectoryAdapter } from './api-schemas.ts';
import { SlidingWindowLimiter } from './rate-limit.ts';
import { extractBearerToken } from './upload-routes.ts';

export const OBSERVABILITY_MAX_JSON_DEPTH = 12;
export const OBSERVABILITY_READ_DEADLINE_MS = 5_000;
export const SESSION_LOG_CHUNK_MAX_BYTES = 512 * 1024;
export const SESSION_LOG_MATCH_CAP_BYTES = 12 * 1024 * 1024;
export const SESSION_LOG_KIND_CAPS_BYTES = {
  log: 12 * 1024 * 1024,
  clog: 8 * 1024 * 1024,
  audit: 8 * 1024 * 1024,
} as const;
export const SESSION_LOG_SUMMARY_MAX_BYTES = 64 * 1024;
export const SESSION_LOG_CONTEXT_MAX_BYTES = 32 * 1024;
export const MAX_SCREENSHOTS_PER_MATCH = 200;
export const OBSERVABILITY_JSON_MAX_BYTES = 600 * 1024;
export const OBSERVABILITY_SMALL_JSON_MAX_BYTES = 64 * 1024;
export const SCREENSHOT_MAX_BYTES = 50 * 1024;
export const SCREENSHOT_JSON_MAX_BYTES = 96 * 1024;
export const SCREENSHOT_MAX_W = 640;
export const SCREENSHOT_MAX_H = 480;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const SessionLogChunkSchema = z
  .object({
    kind: z.enum(['log', 'clog', 'audit']),
    firstSeq: z.number().int().min(0),
    lastSeq: z.number().int().min(0),
    entries: z.array(JsonValueSchema).min(1).max(1000),
  })
  .strict()
  .refine((c) => c.lastSeq >= c.firstSeq, { message: 'lastSeq must be >= firstSeq' });

export const SessionLogsIngestBodySchema = z
  .object({
    roomId: RoomIdSchema,
    matchId: z.string().min(1).max(128),
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3).optional(),
    playerName: z.string().max(64).optional(),
    mode: GameModeSchema.optional(),
    endedBy: z.string().min(1).max(32).optional(),
    summary: z.record(z.string(), JsonValueSchema).optional(),
    context: z.record(z.string(), JsonValueSchema).nullable().optional(),
    logEpoch: z.string().max(64).optional(),
    auditEpoch: z.string().max(64).optional(),
    chunks: z.array(SessionLogChunkSchema).max(32).optional(),
    reconnectToken: z.string().min(1).max(512).optional(),
  })
  .strict();

export const DesyncEventsIngestBodySchema = z
  .object({
    roomId: RoomIdSchema,
    matchId: z.string().min(1).max(128),
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3).optional(),
    frame: z.number().int().min(0).max(0x7fffffff),
    field: z.string().min(1).max(32),
    trigger: z.string().min(1).max(32),
    hashes: JsonValueSchema.optional(),
    replayMeta: JsonValueSchema.optional(),
    reconnectToken: z.string().min(1).max(512).optional(),
  })
  .strict();

export const ClientEventItemSchema = z
  .object({
    type: z.string().min(1).max(64),
    message: z.string().max(512).nullable().optional(),
    meta: z.record(z.string(), JsonValueSchema).nullable().optional(),
    matchId: z.string().min(1).max(128).optional(),
    slot: z.number().int().min(0).max(3).optional(),
    createdAt: z.string().max(64).optional(),
  })
  .strict();

export const ClientEventsIngestBodySchema = z
  .object({
    roomId: RoomIdSchema,
    events: z.array(ClientEventItemSchema).min(1).max(50),
    userAgent: z.string().max(256).optional(),
    reconnectToken: z.string().min(1).max(512).optional(),
  })
  .strict();

export const MatchMetricsIngestBodySchema = z
  .object({
    roomId: RoomIdSchema,
    matchId: z.string().min(1).max(128),
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3).optional(),
    mode: GameModeSchema.optional(),
    peerCount: z.number().int().min(1).max(4).optional(),
    frames: z.number().int().min(0).optional(),
    durationSec: z.number().min(0).max(86_400).optional(),
    endedBy: z.string().min(1).max(32).optional(),
    mismatchCount: z.number().int().min(0).optional(),
    firstDivergenceFrame: z.number().int().min(0).nullable().optional(),
    lastCleanFrame: z.number().int().min(0).nullable().optional(),
    rollbacks: z.number().int().min(0).optional(),
    predictions: z.number().int().min(0).optional(),
    correctPredictions: z.number().int().min(0).optional(),
    maxRollbackDepth: z.number().int().min(0).optional(),
    failedRollbacks: z.number().int().min(0).optional(),
    toleranceHits: z.number().int().min(0).optional(),
    pacingThrottleCount: z.number().int().min(0).optional(),
    gameplayDiagnosis: z.string().max(256).nullable().optional(),
    reconnectToken: z.string().min(1).max(512).optional(),
  })
  .strict();

export const ScreenshotQuerySchema = z
  .object({
    roomId: RoomIdSchema,
    matchId: z.string().min(1).max(128),
    attemptId: z
      .string()
      .regex(/^\d+$/)
      .transform((s) => Number.parseInt(s, 10)),
    frame: z
      .string()
      .regex(/^\d+$/)
      .transform((s) => Number.parseInt(s, 10)),
    reason: z.enum(['desync', 'freeze']),
    slot: z
      .string()
      .regex(/^[0-3]$/)
      .transform((s) => Number.parseInt(s, 10))
      .optional(),
  })
  .strict();

export const ScreenshotJsonBodySchema = z
  .object({
    roomId: RoomIdSchema,
    matchId: z.string().min(1).max(128),
    attemptId: z.number().int().min(0),
    frame: z.number().int().min(0).max(0x7fffffff),
    reason: z.enum(['desync', 'freeze']),
    slot: z.number().int().min(0).max(3).optional(),
    jpegBase64: z.string().min(1).max(75_000),
    reconnectToken: z.string().min(1).max(512).optional(),
  })
  .strict();

export interface ObservabilityRouteDeps {
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly observabilityLimiter?: SlidingWindowLimiter;
  readonly observabilityReadDeadlineMs?: number;
}

export interface ObservabilityRouteContext extends ObservabilityRouteDeps {
  readonly tokenSigningSecret: string;
  readonly ipHashSalt: string;
  readonly rooms: Pick<RoomDirectoryAdapter, 'validateUploadScope' | 'verifyMember'>;
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
}

export type BytesReadResult =
  | { readonly kind: 'ok'; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'timeout' };

export type JsonReadResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly status: 400 | 408 | 413;
      readonly error: string;
      readonly issues?: readonly string[];
    };

/** Iterative depth check preventing recursive stack overflow on hostile JSON payloads. */
export function jsonDepthWithin(root: JsonValue, maxDepth: number): boolean {
  const stack: Array<{ readonly value: JsonValue; readonly depth: number }> = [{ value: root, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { value, depth } = item;
    if (typeof value !== 'object' || value === null) continue;
    if (depth >= maxDepth) return false;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      stack.push({ value: child, depth: depth + 1 });
    }
  }
  return true;
}

/** Reads at most `maxBytes` within a wall-clock deadline; cancels stream on overflow or timeout. */
export async function readLimitedBytes(req: Request, maxBytes: number, deadlineMs: number): Promise<BytesReadResult> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) return { kind: 'too-large' };
  if (!req.body) return { kind: 'ok', bytes: new Uint8Array(new ArrayBuffer(0)) };
  const reader = req.body.getReader();
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = globalThis.setTimeout(() => resolve('timeout'), deadlineMs);
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === 'timeout') {
        void reader.cancel().catch(() => {});
        return { kind: 'timeout' };
      }
      if (next.done) {
        const out = new Uint8Array(new ArrayBuffer(total));
        let pos = 0;
        for (const chunk of chunks) {
          out.set(chunk, pos);
          pos += chunk.byteLength;
        }
        return { kind: 'ok', bytes: out };
      }
      total += next.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { kind: 'too-large' };
      }
      chunks.push(next.value);
    }
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function parseLimitedStrictJson<T>(
  req: Request,
  schema: z.ZodType<T>,
  maxBytes: number,
  deadlineMs: number,
): Promise<JsonReadResult<T>> {
  const read = await readLimitedBytes(req, maxBytes, deadlineMs);
  if (read.kind === 'timeout') return { ok: false, status: 408, error: 'Request body read timed out' };
  if (read.kind === 'too-large') return { ok: false, status: 413, error: 'Payload exceeds byte limit' };
  let raw: JsonValue;
  try {
    raw = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON body' };
  }
  if (!jsonDepthWithin(raw, OBSERVABILITY_MAX_JSON_DEPTH)) {
    return { ok: false, status: 400, error: 'JSON nesting exceeds depth limit' };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
    return { ok: false, status: 400, error: 'Schema validation failed', issues };
  }
  return { ok: true, data: parsed.data };
}

export function isMissingTableMessage(message: string): boolean {
  return /no such table/i.test(message);
}

export function obsClientIp(c: Context, isProd = false, trustedHeader?: string | null): string {
  return extractClientIp(c.req.raw.headers, isProd, trustedHeader);
}

export function isMatchIdForRoom(matchId: string, roomId: string): boolean {
  return (
    matchId.length > 0 &&
    matchId !== '.' &&
    matchId !== '..' &&
    !matchId.includes('..') &&
    !/[/\\\0]/.test(matchId) &&
    (matchId === roomId || matchId.startsWith(`${roomId}-`))
  );
}

export function isMatchIdForRoomAttempt(matchId: string, roomId: string, attemptId: number): boolean {
  if (!isMatchIdForRoom(matchId, roomId)) return false;
  const prefix = `${roomId}-${attemptId}`;
  return matchId === prefix || matchId.startsWith(`${prefix}-`);
}

export function rejectQueryToken(c: Context): Response | null {
  return new URL(c.req.url).searchParams.has('reconnectToken')
    ? c.json({ error: 'Query-string reconnectToken is forbidden (D17)' }, 400)
    : null;
}

export function dbUnavailableOrThrow(c: Context, err: Error | string): Response {
  const msg = err instanceof Error ? err.message : err;
  if (isMissingTableMessage(msg)) return c.json({ error: 'Observability tables not initialized' }, 503);
  throw err instanceof Error ? err : new Error(msg);
}

export function jsonReadErrorResponse<T>(
  c: Context,
  res: Extract<JsonReadResult<T>, { readonly ok: false }>,
): Response {
  return res.issues
    ? c.json({ error: res.error, issues: res.issues }, res.status)
    : c.json({ error: res.error }, res.status);
}

export function toSqliteUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

export function toSqliteUtcFromIso(raw: string, fallbackMs: number): string {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? toSqliteUtc(parsed) : toSqliteUtc(fallbackMs);
}

export function sqlInt(val: SqlValue | undefined): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === 'string' && /^-?\d+$/.test(val)) return Number.parseInt(val, 10);
  return null;
}

export function sqlStr(val: SqlValue | undefined): string {
  return typeof val === 'string' ? val : '';
}

export function decodeBase64Bytes(b64: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(b64.replace(/\s+/g, ''));
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function sanitizeJsonValue(val: JsonValue, depth = 0): JsonValue {
  if (val === null) return null;
  if (typeof val === 'string') {
    // oxlint-disable-next-line no-control-regex -- intentionally stripping ASCII/C1 control characters from ingested logs
    return val.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
  }
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth >= OBSERVABILITY_MAX_JSON_DEPTH) return null;
  if (Array.isArray(val)) return val.map((item) => sanitizeJsonValue(item, depth + 1));
  const out: { [key: string]: JsonValue } = {};
  for (const [k, v] of Object.entries(val)) out[k] = sanitizeJsonValue(v, depth + 1);
  return out;
}

export async function flagMatchRetention(
  db: D1DatabaseLike,
  matchId: string,
  room: string,
  nowSql: string,
  nowMs?: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at)
       VALUES (?, ?, ?, 'flagged', ?)
       ON CONFLICT(match_id) DO UPDATE SET
         tier = 'flagged',
         last_touched_at = excluded.last_touched_at
       WHERE match_retention.deleting_at IS NULL`,
    )
    .bind(matchId, room, nowSql, nowSql)
    .run();

  const chk = await db.prepare('SELECT deleting_at FROM match_retention WHERE match_id = ?').bind(matchId).all();
  const deletingAt = chk.results[0]?.['deleting_at'];
  if (deletingAt !== undefined && deletingAt !== null && deletingAt !== '') return;

  const baseMs = nowMs ?? (Date.parse(`${nowSql.replace(' ', 'T')}Z`) || Date.now());
  const flaggedExpiresIso = new Date(baseMs + 180 * 86_400_000).toISOString();
  try {
    await db
      .prepare(
        `UPDATE krec_artifacts SET expires_at = ?
         WHERE match_id = ? AND lifecycle = 'diagnostics' AND expires_at < ?`,
      )
      .bind(flaggedExpiresIso, matchId, flaggedExpiresIso)
      .run();
  } catch (err) {
    if (!(err instanceof Error && isMissingTableMessage(err.message))) throw err;
  }
}

export async function authorizeAttemptPlayer(
  c: Context,
  deps: ObservabilityRouteContext,
  opts: {
    readonly roomId: string;
    readonly attemptId: number;
    readonly slot?: number | undefined;
    readonly bodyToken?: string | undefined;
    readonly nowMs: number;
  },
): Promise<
  | { readonly ok: true; readonly slot: number; readonly pid: string; readonly captureAllowed: boolean }
  | { readonly ok: false; readonly response: Response }
> {
  const rawToken = extractBearerToken(c.req.header('authorization')) ?? opts.bodyToken ?? null;
  if (!rawToken) return { ok: false, response: c.json({ error: 'Valid reconnectToken required' }, 401) };
  const claims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, Math.floor(opts.nowMs / 1000));
  if (!claims) return { ok: false, response: c.json({ error: 'Invalid or expired reconnectToken' }, 401) };
  if (claims.roomId !== opts.roomId) return { ok: false, response: c.json({ error: 'Token roomId mismatch' }, 403) };

  const scope = await deps.rooms.validateUploadScope(
    opts.roomId,
    opts.slot !== undefined
      ? {
          pid: claims.pid,
          seatGeneration: claims.seatGeneration,
          attemptId: opts.attemptId,
          tokenAttemptId: claims.attemptId,
          slot: opts.slot,
        }
      : {
          pid: claims.pid,
          seatGeneration: claims.seatGeneration,
          attemptId: opts.attemptId,
          tokenAttemptId: claims.attemptId,
        },
  );
  if (!scope.ok || scope.slot === undefined) {
    const status =
      scope.reason === 'Room does not exist'
        ? 404
        : scope.reason === 'Seat is empty or sealed' || scope.reason === 'Slot does not match authenticated seat'
          ? 403
          : 409;
    return { ok: false, response: c.json({ error: scope.reason ?? 'Forbidden' }, status) };
  }
  return { ok: true, slot: scope.slot, pid: claims.pid, captureAllowed: Boolean(scope.captureAllowed) };
}

export const SESSION_LOG_UPSERT_SQL = `INSERT INTO session_logs (
  match_id, room, slot, player_name, mode, log_data, summary, context, ended_by,
  ip_hash, created_at, updated_at, last_seq, log_epoch, audit_last_seq, audit_epoch
) VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(match_id, slot) DO UPDATE SET
  room = excluded.room, player_name = excluded.player_name, mode = excluded.mode,
  summary = excluded.summary, context = COALESCE(excluded.context, session_logs.context),
  ended_by = excluded.ended_by, ip_hash = excluded.ip_hash, updated_at = excluded.updated_at,
  last_seq = excluded.last_seq, log_epoch = excluded.log_epoch,
  audit_last_seq = excluded.audit_last_seq, audit_epoch = excluded.audit_epoch`;

export const MATCH_METRICS_UPSERT_SQL = `INSERT INTO match_metrics (
  match_id, created_at, mode, peer_count, frames, duration_sec, ended_by,
  mismatch_count, first_divergence_frame, last_clean_frame, rollbacks, predictions,
  correct_predictions, max_rollback_depth, failed_rollbacks, tolerance_hits,
  pacing_throttle_count, gameplay_diagnosis
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(match_id) DO UPDATE SET
  mode = COALESCE(excluded.mode, match_metrics.mode),
  peer_count = COALESCE(excluded.peer_count, match_metrics.peer_count),
  frames = COALESCE(excluded.frames, match_metrics.frames),
  duration_sec = COALESCE(excluded.duration_sec, match_metrics.duration_sec),
  ended_by = COALESCE(excluded.ended_by, match_metrics.ended_by),
  mismatch_count = COALESCE(excluded.mismatch_count, match_metrics.mismatch_count),
  first_divergence_frame = COALESCE(excluded.first_divergence_frame, match_metrics.first_divergence_frame),
  last_clean_frame = COALESCE(excluded.last_clean_frame, match_metrics.last_clean_frame),
  rollbacks = COALESCE(excluded.rollbacks, match_metrics.rollbacks),
  predictions = COALESCE(excluded.predictions, match_metrics.predictions),
  correct_predictions = COALESCE(excluded.correct_predictions, match_metrics.correct_predictions),
  max_rollback_depth = COALESCE(excluded.max_rollback_depth, match_metrics.max_rollback_depth),
  failed_rollbacks = COALESCE(excluded.failed_rollbacks, match_metrics.failed_rollbacks),
  tolerance_hits = COALESCE(excluded.tolerance_hits, match_metrics.tolerance_hits),
  pacing_throttle_count = COALESCE(excluded.pacing_throttle_count, match_metrics.pacing_throttle_count),
  gameplay_diagnosis = COALESCE(excluded.gameplay_diagnosis, match_metrics.gameplay_diagnosis)`;
