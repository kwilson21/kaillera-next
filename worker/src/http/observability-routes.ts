import type { Hono } from 'hono';
import { sanitizeUserText } from '../auth/admin.ts';
import { hashClientIp, verifyReconnectToken } from '../auth/tokens.ts';
import { isSafeR2Segment } from './admin-d1-shared.ts';
import {
  ClientEventsIngestBodySchema,
  DesyncEventsIngestBodySchema,
  MATCH_METRICS_UPSERT_SQL,
  MatchMetricsIngestBodySchema,
  OBSERVABILITY_JSON_MAX_BYTES,
  OBSERVABILITY_READ_DEADLINE_MS,
  OBSERVABILITY_SMALL_JSON_MAX_BYTES,
  SCREENSHOT_JSON_MAX_BYTES,
  SCREENSHOT_MAX_BYTES,
  SCREENSHOT_MAX_H,
  SCREENSHOT_MAX_W,
  SESSION_LOG_CHUNK_MAX_BYTES,
  SESSION_LOG_MATCH_CAP_BYTES,
  SESSION_LOG_UPSERT_SQL,
  ScreenshotJsonBodySchema,
  ScreenshotQuerySchema,
  SessionLogsIngestBodySchema,
  authorizeAttemptPlayer,
  dbUnavailableOrThrow,
  decodeBase64Bytes,
  flagMatchRetention,
  isMatchIdForRoom,
  jsonReadErrorResponse,
  obsClientIp,
  parseLimitedStrictJson,
  readLimitedBytes,
  rejectQueryToken,
  sqlInt,
  sqlStr,
  toSqliteUtc,
  toSqliteUtcFromIso,
  type ObservabilityRouteContext,
  type ObservabilityRouteDeps,
} from './observability-schemas.ts';
import { parseJpegDimensions } from './og-preview-routes.ts';
import { getIsolateObservabilityLimiter } from './rate-limit.ts';
import { extractBearerToken } from './upload-routes.ts';
import { parseStrictQuery, validationErrorResponse } from './zod-middleware.ts';

export type { ObservabilityRouteContext, ObservabilityRouteDeps };

const CRASH_EVENT_TYPES = new Set(['wasm-fail', 'unhandled', 'webrtc-fail', 'crash', 'desync']);

export function registerObservabilityRoutes(app: Hono, deps: ObservabilityRouteContext, nowMs: () => number): void {
  const limiter = deps.observabilityLimiter ?? getIsolateObservabilityLimiter();
  const deadlineMs = deps.observabilityReadDeadlineMs ?? OBSERVABILITY_READ_DEADLINE_MS;
  const encoder = new TextEncoder();

  app.post('/api/v2/observability/session-logs', async (c) => {
    const queryReject = rejectQueryToken(c);
    if (queryReject) return queryReject;
    const now = nowMs();
    const ip = obsClientIp(c);
    if (!limiter.allow(ip, now)) return c.json({ error: 'Rate limited' }, 429);

    const parsed = await parseLimitedStrictJson(
      c.req.raw,
      SessionLogsIngestBodySchema,
      OBSERVABILITY_JSON_MAX_BYTES,
      deadlineMs,
    );
    if (!parsed.ok) return jsonReadErrorResponse(c, parsed);
    const body = parsed.data;
    const auth = await authorizeAttemptPlayer(c, deps, {
      roomId: body.roomId,
      attemptId: body.attemptId,
      slot: body.slot,
      bodyToken: body.reconnectToken,
      nowMs: now,
    });
    if (!auth.ok) return auth.response;
    if (!isMatchIdForRoom(body.matchId, body.roomId)) {
      return c.json({ error: 'matchId does not belong to roomId' }, 403);
    }
    if (!deps.db) return c.json({ error: 'Observability database not configured' }, 503);

    const serializedChunks: Array<{
      readonly kind: 'log' | 'clog' | 'audit';
      readonly firstSeq: number;
      readonly lastSeq: number;
      readonly json: string;
      readonly size: number;
    }> = [];
    for (const ch of body.chunks ?? []) {
      const json = JSON.stringify(ch.entries);
      const size = encoder.encode(json).byteLength;
      if (size > SESSION_LOG_CHUNK_MAX_BYTES) return c.json({ error: 'Session log chunk exceeds 512 KiB limit' }, 413);
      serializedChunks.push({ kind: ch.kind, firstSeq: ch.firstSeq, lastSeq: ch.lastSeq, json, size });
    }

    const nowSql = toSqliteUtc(now);
    const ipHash = await hashClientIp(ip, deps.ipHashSalt);
    const contextJson = body.context !== undefined && body.context !== null ? JSON.stringify(body.context) : null;
    const logEpoch = sanitizeUserText(body.logEpoch ?? '', 64);
    const auditEpoch = sanitizeUserText(body.auditEpoch ?? '', 64);

    try {
      const existingRes = await deps.db
        .prepare(
          'SELECT player_name, mode, summary, ended_by, last_seq, log_epoch, audit_last_seq, audit_epoch FROM session_logs WHERE match_id = ? AND slot = ?',
        )
        .bind(body.matchId, auth.slot)
        .all();
      const existing = existingRes.results[0];
      const playerName =
        sanitizeUserText(body.playerName ?? '', 24) || (existing ? sqlStr(existing['player_name']) : '') || 'Player';
      const mode = body.mode ?? ((existing ? sqlStr(existing['mode']) : '') || 'rollback');
      const endedBy =
        sanitizeUserText(body.endedBy ?? '', 32) || (existing ? sqlStr(existing['ended_by']) : '') || 'active';
      const summaryJson =
        body.summary !== undefined
          ? JSON.stringify(body.summary)
          : (existing ? sqlStr(existing['summary']) : '') || '{}';
      const storedLogEpoch = existing ? sqlStr(existing['log_epoch']) : '';
      const storedAuditEpoch = existing ? sqlStr(existing['audit_epoch']) : '';
      let maxLogSeq =
        existing && (!logEpoch || logEpoch === storedLogEpoch) ? (sqlInt(existing['last_seq']) ?? -1) : -1;
      let maxAuditSeq =
        existing && (!auditEpoch || auditEpoch === storedAuditEpoch) ? (sqlInt(existing['audit_last_seq']) ?? -1) : -1;

      const sizeRes = await deps.db
        .prepare('SELECT COALESCE(SUM(size), 0) AS total_bytes FROM session_log_chunks WHERE match_id = ? AND slot = ?')
        .bind(body.matchId, auth.slot)
        .all();
      let totalBytes = sqlInt(sizeRes.results[0]?.['total_bytes']) ?? 0;

      let chunksWritten = 0;
      let capped = false;
      for (const ch of serializedChunks) {
        const curSeq = ch.kind === 'audit' ? maxAuditSeq : maxLogSeq;
        if (ch.lastSeq <= curSeq) continue;
        if (totalBytes + ch.size > SESSION_LOG_MATCH_CAP_BYTES) {
          capped = true;
          if (chunksWritten === 0) return c.json({ error: 'Session log 12 MiB cap exceeded' }, 413);
          break;
        }
        await deps.db
          .prepare(
            `INSERT INTO session_log_chunks (match_id, slot, first_seq, last_seq, entries, size, created_at, kind)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(body.matchId, auth.slot, ch.firstSeq, ch.lastSeq, ch.json, ch.size, nowSql, ch.kind)
          .run();
        totalBytes += ch.size;
        chunksWritten += 1;
        if (ch.kind === 'audit') maxAuditSeq = ch.lastSeq;
        else maxLogSeq = ch.lastSeq;
      }

      await deps.db
        .prepare(SESSION_LOG_UPSERT_SQL)
        .bind(
          body.matchId,
          body.roomId,
          auth.slot,
          playerName,
          mode,
          summaryJson,
          contextJson,
          endedBy,
          ipHash,
          nowSql,
          nowSql,
          maxLogSeq,
          logEpoch || storedLogEpoch,
          maxAuditSeq,
          auditEpoch || storedAuditEpoch,
        )
        .run();

      await deps.db
        .prepare(
          `INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at)
           VALUES (?, ?, ?, 'normal', ?)
           ON CONFLICT(match_id) DO UPDATE SET last_touched_at = excluded.last_touched_at`,
        )
        .bind(body.matchId, body.roomId, nowSql, nowSql)
        .run();

      return c.json(
        {
          ok: true,
          matchId: body.matchId,
          slot: auth.slot,
          lastSeq: maxLogSeq,
          auditLastSeq: maxAuditSeq,
          chunksWritten,
          capped,
        },
        200,
      );
    } catch (err) {
      return dbUnavailableOrThrow(c, err instanceof Error ? err : String(err));
    }
  });

  app.post('/api/v2/observability/desync-events', async (c) => {
    const queryReject = rejectQueryToken(c);
    if (queryReject) return queryReject;
    const now = nowMs();
    const ip = obsClientIp(c);
    if (!limiter.allow(ip, now)) return c.json({ error: 'Rate limited' }, 429);

    const parsed = await parseLimitedStrictJson(
      c.req.raw,
      DesyncEventsIngestBodySchema,
      OBSERVABILITY_SMALL_JSON_MAX_BYTES,
      deadlineMs,
    );
    if (!parsed.ok) return jsonReadErrorResponse(c, parsed);
    const body = parsed.data;
    const auth = await authorizeAttemptPlayer(c, deps, {
      roomId: body.roomId,
      attemptId: body.attemptId,
      slot: body.slot,
      bodyToken: body.reconnectToken,
      nowMs: now,
    });
    if (!auth.ok) return auth.response;
    if (!isMatchIdForRoom(body.matchId, body.roomId)) {
      return c.json({ error: 'matchId does not belong to roomId' }, 403);
    }
    if (!deps.db) return c.json({ error: 'Observability database not configured' }, 503);

    const nowSql = toSqliteUtc(now);
    const field = sanitizeUserText(body.field, 32) || 'rdram';
    const trigger = sanitizeUserText(body.trigger, 32) || 'auto';
    const hashesJson = body.hashes !== undefined ? JSON.stringify(body.hashes) : null;
    const replayMetaJson = body.replayMeta !== undefined ? JSON.stringify(body.replayMeta) : null;

    try {
      await deps.db
        .prepare(
          `INSERT INTO desync_events (match_id, frame, field, slot, "trigger", hashes_json, replay_meta_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(body.matchId, body.frame, field, auth.slot, trigger, hashesJson, replayMetaJson, nowSql)
        .run();
      await flagMatchRetention(deps.db, body.matchId, body.roomId, nowSql);
      return c.json({ ok: true, matchId: body.matchId, frame: body.frame, slot: auth.slot }, 201);
    } catch (err) {
      return dbUnavailableOrThrow(c, err instanceof Error ? err : String(err));
    }
  });

  app.post('/api/v2/observability/client-events', async (c) => {
    const queryReject = rejectQueryToken(c);
    if (queryReject) return queryReject;
    const now = nowMs();
    const ip = obsClientIp(c);
    if (!limiter.allow(ip, now)) return c.json({ error: 'Rate limited' }, 429);

    const parsed = await parseLimitedStrictJson(
      c.req.raw,
      ClientEventsIngestBodySchema,
      OBSERVABILITY_SMALL_JSON_MAX_BYTES,
      deadlineMs,
    );
    if (!parsed.ok) return jsonReadErrorResponse(c, parsed);
    const body = parsed.data;
    const rawToken = extractBearerToken(c.req.header('authorization')) ?? body.reconnectToken ?? null;
    if (!rawToken) return c.json({ error: 'Valid reconnectToken required' }, 401);
    const claims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, Math.floor(now / 1000));
    if (!claims) return c.json({ error: 'Invalid or expired reconnectToken' }, 401);
    if (claims.roomId !== body.roomId) return c.json({ error: 'Token roomId mismatch' }, 403);

    const member = await deps.rooms.verifyMember(body.roomId, {
      pid: claims.pid,
      seatGeneration: claims.seatGeneration,
      tokenAttemptId: claims.attemptId,
    });
    if (!member.ok) {
      const status =
        member.reason === 'Room not found'
          ? 404
          : member.reason === 'Room is closed' || member.reason === 'Stale attempt token'
            ? 409
            : 403;
      return c.json({ error: member.reason ?? 'Forbidden' }, status);
    }
    if (member.role === 'spectator') return c.json({ error: 'Player seat required' }, 403);
    for (const item of body.events) {
      if (item.matchId !== undefined && !isMatchIdForRoom(item.matchId, body.roomId)) {
        return c.json({ error: 'Event matchId does not belong to roomId' }, 403);
      }
      const metaMatchId = item.meta?.['match_id'];
      if (metaMatchId !== undefined && metaMatchId !== null) {
        if (typeof metaMatchId !== 'string' || !isMatchIdForRoom(metaMatchId, body.roomId)) {
          return c.json({ error: 'Event meta.match_id does not belong to roomId' }, 403);
        }
      }
    }
    if (!deps.db) return c.json({ error: 'Observability database not configured' }, 503);

    const nowSql = toSqliteUtc(now);
    const ipHash = await hashClientIp(ip, deps.ipHashSalt);
    const ua = sanitizeUserText(body.userAgent ?? c.req.header('user-agent') ?? '', 256) || null;
    const authSlot = member.slot ?? null;

    try {
      for (const item of body.events) {
        const evType = sanitizeUserText(item.type, 64) || 'event';
        const message = item.message ? sanitizeUserText(item.message, 512) || null : null;
        const metaObj =
          item.matchId && (!item.meta || item.meta['match_id'] === undefined)
            ? item.meta
              ? { ...item.meta, match_id: item.matchId }
              : { match_id: item.matchId }
            : (item.meta ?? null);
        const metaJson = metaObj !== null ? JSON.stringify(metaObj) : null;
        const createdSql = item.createdAt ? toSqliteUtcFromIso(item.createdAt, now) : nowSql;
        const slot = authSlot ?? item.slot ?? null;

        await deps.db
          .prepare(
            `INSERT INTO client_events (type, message, meta, room, slot, ip_hash, user_agent, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(evType, message, metaJson, body.roomId, slot, ipHash, ua, createdSql)
          .run();

        if (CRASH_EVENT_TYPES.has(evType)) {
          const matchId =
            item.matchId ?? (metaObj && typeof metaObj['match_id'] === 'string' ? metaObj['match_id'] : null);
          if (matchId) await flagMatchRetention(deps.db, matchId, body.roomId, nowSql);
        }
      }
      return c.json({ ok: true, count: body.events.length }, 201);
    } catch (err) {
      return dbUnavailableOrThrow(c, err instanceof Error ? err : String(err));
    }
  });

  app.post('/api/v2/observability/match-metrics', async (c) => {
    const queryReject = rejectQueryToken(c);
    if (queryReject) return queryReject;
    const now = nowMs();
    const ip = obsClientIp(c);
    if (!limiter.allow(ip, now)) return c.json({ error: 'Rate limited' }, 429);

    const parsed = await parseLimitedStrictJson(
      c.req.raw,
      MatchMetricsIngestBodySchema,
      OBSERVABILITY_SMALL_JSON_MAX_BYTES,
      deadlineMs,
    );
    if (!parsed.ok) return jsonReadErrorResponse(c, parsed);
    const body = parsed.data;
    const auth = await authorizeAttemptPlayer(c, deps, {
      roomId: body.roomId,
      attemptId: body.attemptId,
      slot: body.slot,
      bodyToken: body.reconnectToken,
      nowMs: now,
    });
    if (!auth.ok) return auth.response;
    if (!isMatchIdForRoom(body.matchId, body.roomId)) {
      return c.json({ error: 'matchId does not belong to roomId' }, 403);
    }
    if (!deps.db) return c.json({ error: 'Observability database not configured' }, 503);

    const nowSql = toSqliteUtc(now);
    const diagnosis = body.gameplayDiagnosis ? sanitizeUserText(body.gameplayDiagnosis, 256) || null : null;
    const endedBy = body.endedBy ? sanitizeUserText(body.endedBy, 32) || null : null;

    try {
      await deps.db
        .prepare(MATCH_METRICS_UPSERT_SQL)
        .bind(
          body.matchId,
          nowSql,
          body.mode ?? null,
          body.peerCount ?? null,
          body.frames ?? null,
          body.durationSec ?? null,
          endedBy,
          body.mismatchCount ?? null,
          body.firstDivergenceFrame ?? null,
          body.lastCleanFrame ?? null,
          body.rollbacks ?? null,
          body.predictions ?? null,
          body.correctPredictions ?? null,
          body.maxRollbackDepth ?? null,
          body.failedRollbacks ?? null,
          body.toleranceHits ?? null,
          body.pacingThrottleCount ?? null,
          diagnosis,
        )
        .run();
      return c.json({ ok: true, matchId: body.matchId }, 200);
    } catch (err) {
      return dbUnavailableOrThrow(c, err instanceof Error ? err : String(err));
    }
  });

  app.post('/api/v2/observability/screenshots', async (c) => {
    const queryReject = rejectQueryToken(c);
    if (queryReject) return queryReject;
    const now = nowMs();
    if (!limiter.allow(obsClientIp(c), now)) return c.json({ error: 'Rate limited' }, 429);

    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    let roomId: string;
    let matchId: string;
    let attemptId: number;
    let frame: number;
    let slot: number | undefined;
    let bodyToken: string | undefined;
    let jpegBytes: Uint8Array<ArrayBuffer>;

    if (contentType.startsWith('application/json')) {
      const parsed = await parseLimitedStrictJson(
        c.req.raw,
        ScreenshotJsonBodySchema,
        SCREENSHOT_JSON_MAX_BYTES,
        deadlineMs,
      );
      if (!parsed.ok) return jsonReadErrorResponse(c, parsed);
      const d = parsed.data;
      const decoded = decodeBase64Bytes(d.jpegBase64);
      if (!decoded) return c.json({ error: 'Malformed base64 JPEG payload' }, 400);
      roomId = d.roomId;
      matchId = d.matchId;
      attemptId = d.attemptId;
      frame = d.frame;
      slot = d.slot;
      bodyToken = d.reconnectToken;
      jpegBytes = decoded;
    } else if (contentType.startsWith('image/jpeg')) {
      const qParsed = parseStrictQuery(new URL(c.req.url), ScreenshotQuerySchema);
      if (!qParsed.ok) return validationErrorResponse(qParsed);
      const read = await readLimitedBytes(c.req.raw, SCREENSHOT_MAX_BYTES, deadlineMs);
      if (read.kind === 'timeout') return c.json({ error: 'Screenshot body read timed out' }, 408);
      if (read.kind === 'too-large') return c.json({ error: 'Screenshot exceeds 50 KiB limit' }, 413);
      roomId = qParsed.data.roomId;
      matchId = qParsed.data.matchId;
      attemptId = qParsed.data.attemptId;
      frame = qParsed.data.frame;
      slot = qParsed.data.slot;
      jpegBytes = read.bytes;
    } else {
      return c.json({ error: 'Content-Type must be image/jpeg or application/json' }, 415);
    }

    const auth = await authorizeAttemptPlayer(c, deps, { roomId, attemptId, slot, bodyToken, nowMs: now });
    if (!auth.ok) return auth.response;
    if (!auth.captureAllowed) return c.json({ error: 'Screenshot capture disabled for room' }, 403);
    if (!isSafeR2Segment(matchId)) return c.json({ error: 'Invalid matchId' }, 400);
    if (!isMatchIdForRoom(matchId, roomId)) return c.json({ error: 'matchId does not belong to roomId' }, 403);
    if (jpegBytes.byteLength === 0) return c.json({ error: 'Empty screenshot payload' }, 400);
    if (jpegBytes.byteLength > SCREENSHOT_MAX_BYTES) return c.json({ error: 'Screenshot exceeds 50 KiB limit' }, 413);

    const dims = parseJpegDimensions(jpegBytes);
    if (!dims || dims.width > SCREENSHOT_MAX_W || dims.height > SCREENSHOT_MAX_H) {
      return c.json({ error: 'Invalid JPEG or dimensions exceed 640x480' }, 400);
    }
    if (!deps.krecBucket) return c.json({ error: 'R2 bucket not configured' }, 503);
    if (!deps.db) return c.json({ error: 'Observability database not configured' }, 503);

    const blobKey = `diagnostics/${matchId}/screenshots/${auth.slot}-${frame}.jpg`;
    await deps.krecBucket.put(blobKey, jpegBytes, { httpMetadata: { contentType: 'image/jpeg' } });

    try {
      await deps.db
        .prepare(
          `INSERT INTO screenshots (match_id, slot, frame, data, blob_key, size, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?)`,
        )
        .bind(matchId, auth.slot, frame, blobKey, jpegBytes.byteLength, toSqliteUtc(now))
        .run();
      return c.json({ ok: true, blobKey, size: jpegBytes.byteLength, slot: auth.slot, frame }, 201);
    } catch (err) {
      return dbUnavailableOrThrow(c, err instanceof Error ? err : String(err));
    }
  });
}
