import type { Context, Hono } from 'hono';
import { AdminAuthGuard, sanitizeUserText } from '../auth/admin.ts';
import { extractClientIp } from '../auth/client-ip.ts';
import { createCloudflareCronDeps, type D1DatabaseLike, type R2BucketLike } from '../cron/cf-adapters.ts';
import type { LobbyDirectoryAdapter } from './api-schemas.ts';
import { queryInputAudit, queryMatchDetail, queryMatchesList, queryScreenshotsList } from './admin-d1-audit.ts';
import { queryDesyncEvents, queryScreenshotFrame, queryScreenshotImage } from './admin-d1-media.ts';
import {
  queryAdminTableCounts,
  queryClientEventDetail,
  queryClientEvents,
  queryClientEventsForSession,
  queryFeedbackDetail,
  queryFeedbackList,
  queryKrecArtifactById,
  queryKrecArtifacts,
  querySessionLogClientEvents,
  querySessionLogSummary,
  querySessionLogs,
} from './admin-d1-queries.ts';
import { ArchiveUnreadableError, querySessionLogDetail, querySessionLogExport } from './admin-d1-session-detail.ts';
import {
  ADMIN_MAX_LIMIT,
  canonicalMode,
  isAllowedR2Key,
  parseAdminPaging,
  parseBoundedIntParam,
  parsePositiveIdParam,
} from './admin-d1-shared.ts';

export const ADMIN_MAX_ROOMS = 100;
export const ADMIN_RETENTION_DAYS = 7;

export interface AdminRoutesDeps {
  readonly adminKey: string;
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly lobby: Pick<LobbyDirectoryAdapter, 'listAdminRooms'>;
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
  readonly adminMaxFailures?: number;
  readonly adminLockoutMs?: number;
}

export function extractAdminBearer(c: Context): string | null {
  const authHeader = c.req.header('authorization');
  if (authHeader !== undefined) return sanitizeUserText(authHeader, 512);
  const xAdminKey = c.req.header('x-admin-key');
  return xAdminKey !== undefined && xAdminKey.length > 0 ? `Bearer ${sanitizeUserText(xAdminKey, 500)}` : null;
}

function parseNonNegFrameParam(
  raw: string | undefined,
): { readonly ok: true; readonly frame: number | null } | { readonly ok: false } {
  if (raw === undefined || raw === '') return { ok: true, frame: null };
  if (!/^\d+$/.test(raw)) return { ok: false };
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? { ok: true, frame: parsed } : { ok: false };
}

function buildGuard(deps: AdminRoutesDeps, passed?: AdminAuthGuard): AdminAuthGuard {
  if (passed) return passed;
  if (deps.adminMaxFailures !== undefined && deps.adminLockoutMs !== undefined) {
    return new AdminAuthGuard(deps.adminKey, { maxFailures: deps.adminMaxFailures, lockoutMs: deps.adminLockoutMs });
  }
  if (deps.adminMaxFailures !== undefined)
    return new AdminAuthGuard(deps.adminKey, { maxFailures: deps.adminMaxFailures });
  if (deps.adminLockoutMs !== undefined) return new AdminAuthGuard(deps.adminKey, { lockoutMs: deps.adminLockoutMs });
  return new AdminAuthGuard(deps.adminKey);
}

/**
 * Registers all Stage 9 D1/R2-backed admin endpoints under both
 * `/admin/api/*` and `/api/v2/admin/*`, guarded by `AdminAuthGuard`.
 */
export function registerAdminRoutes(
  app: Hono,
  deps: AdminRoutesDeps,
  nowMs: () => number,
  adminGuard?: AdminAuthGuard,
): void {
  const guard = buildGuard(deps, adminGuard);

  const getAdmin = (suffix: string, handler: (c: Context, db: D1DatabaseLike) => Promise<Response>): void => {
    const wrapped = async (c: Context): Promise<Response> => {
      const verdict = await guard.authorize(
        extractAdminBearer(c),
        extractClientIp(c.req.raw.headers, Boolean(deps.isProd), deps.trustedClientIpHeader),
        nowMs(),
      );
      if (verdict === 'locked') return c.json({ error: 'Admin access temporarily locked' }, 429);
      if (verdict === 'unauthorized') return c.json({ error: 'Unauthorized' }, 401);
      if (!deps.db) return c.json({ error: 'Admin database not configured' }, 503);
      return handler(c, deps.db);
    };
    app.get(`/admin/api${suffix}`, wrapped);
    app.get(`/api/v2/admin${suffix}`, wrapped);
  };

  const runR2Sweep = async (c: Context): Promise<Response> => {
    const ip = extractClientIp(c.req.raw.headers, Boolean(deps.isProd), deps.trustedClientIpHeader);
    const verdict = await guard.authorize(extractAdminBearer(c), ip, nowMs());
    if (verdict === 'locked') return c.json({ error: 'Admin access temporarily locked' }, 429);
    if (verdict === 'unauthorized') return c.json({ error: 'Unauthorized' }, 401);
    if (!deps.db) return c.json({ error: 'Admin database not configured' }, 503);
    if (!deps.krecBucket) return c.json({ error: 'R2 bucket not configured' }, 503);
    const cron = createCloudflareCronDeps({ DB: deps.db, KREC_BUCKET: deps.krecBucket }, nowMs());
    const result = await cron.r2OrphanSweep?.();
    if (!result) return c.json({ error: 'R2 orphan sweep unavailable' }, 503);
    return c.json(result, result.ok ? 200 : 500);
  };
  app.post('/admin/api/r2-orphan-sweep', runR2Sweep);
  app.post('/api/v2/admin/r2-orphan-sweep', runR2Sweep);

  getAdmin('/stats', async (c, db) => {
    const [rooms, counts] = await Promise.all([deps.lobby.listAdminRooms(), queryAdminTableCounts(db)]);
    let players = 0;
    let spectators = 0;
    for (const r of rooms) {
      players += r.playerCount;
      spectators += r.spectatorCount;
    }
    return c.json({
      rooms: rooms.length,
      max_rooms: ADMIN_MAX_ROOMS,
      players,
      spectators,
      session_log_count: counts.sessionLogCount,
      client_event_count: counts.clientEventCount,
      feedback_count: counts.feedbackCount,
      retention_days: ADMIN_RETENTION_DAYS,
    });
  });

  getAdmin('/session-logs', async (c, db) => {
    const params = new URL(c.req.url).searchParams;
    const paging = parseAdminPaging(params);
    if (!paging) return c.json({ error: 'Invalid pagination parameter' }, 400);
    return c.json(
      await querySessionLogs(
        db,
        {
          q: (params.get('q') ?? '').trim(),
          room: params.get('room') ?? '',
          matchId: params.get('match_id') ?? '',
          mode: canonicalMode(params.get('mode') ?? undefined),
          hasDesyncs: params.get('has_desyncs') === 'true',
          playerName: params.get('player_name') ?? '',
          paging,
        },
        nowMs(),
      ),
    );
  });

  getAdmin('/session-logs/:logId/summary', async (c, db) => {
    const logId = parsePositiveIdParam(c.req.param('logId') ?? '');
    if (logId === null) return c.json({ error: 'Invalid logId' }, 400);
    const entry = await querySessionLogSummary(db, logId);
    return entry ? c.json(entry) : c.json({ error: 'Session log not found' }, 404);
  });

  getAdmin('/session-logs/:logId/client-events', async (c, db) => {
    const logId = parsePositiveIdParam(c.req.param('logId') ?? '');
    if (logId === null) return c.json({ error: 'Invalid logId' }, 400);
    const events = await querySessionLogClientEvents(db, logId);
    return events ? c.json({ client_events: events }) : c.json({ error: 'Session log not found' }, 404);
  });

  getAdmin('/session-logs/:logId/export', async (c, db) => {
    const logId = parsePositiveIdParam(c.req.param('logId') ?? '');
    if (logId === null) return c.json({ error: 'Invalid logId' }, 400);
    if ((c.req.query('format') ?? 'jsonl') !== 'jsonl') return c.json({ error: 'Only format=jsonl is supported' }, 400);
    try {
      const exp = await querySessionLogExport(db, logId, deps.krecBucket);
      if (!exp) return c.json({ error: 'Session log not found' }, 404);
      return new Response(exp.ndjson, {
        status: 200,
        headers: {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': `attachment; filename="session-${logId}.ndjson"`,
          'X-Entry-Count': String(exp.entryCount),
        },
      });
    } catch (err) {
      if (err instanceof ArchiveUnreadableError) return c.json({ error: err.message }, 502);
      throw err;
    }
  });

  getAdmin('/session-logs/:logId', async (c, db) => {
    const logId = parsePositiveIdParam(c.req.param('logId') ?? '');
    if (logId === null) return c.json({ error: 'Invalid logId' }, 400);
    try {
      const detail = await querySessionLogDetail(db, logId, deps.krecBucket);
      return detail ? c.json(detail) : c.json({ error: 'Session log not found' }, 404);
    } catch (err) {
      if (err instanceof ArchiveUnreadableError) return c.json({ error: err.message }, 502);
      throw err;
    }
  });

  getAdmin('/matches', async (c, db) => {
    const paging = parseAdminPaging(new URL(c.req.url).searchParams, { days: 7, limit: 50 });
    if (!paging) return c.json({ error: 'Invalid pagination parameter' }, 400);
    return c.json(await queryMatchesList(db, paging.days, paging.limit, nowMs()));
  });

  getAdmin('/matches/:matchId', async (c, db) => {
    const matchId = c.req.param('matchId');
    if (!matchId || matchId.length > 256) return c.json({ error: 'Invalid matchId' }, 400);
    const detail = await queryMatchDetail(db, matchId);
    return detail ? c.json(detail) : c.json({ error: 'Match not rotated yet' }, 404);
  });

  getAdmin('/input-audit/:matchId', async (c, db) => {
    const matchId = c.req.param('matchId');
    if (!matchId || matchId.length > 256) return c.json({ error: 'Invalid matchId' }, 400);
    try {
      const report = await queryInputAudit(db, matchId, deps.krecBucket);
      return report ? c.json(report) : c.json({ error: 'No session logs for match' }, 404);
    } catch (err) {
      if (err instanceof ArchiveUnreadableError) return c.json({ error: err.message }, 502);
      throw err;
    }
  });

  getAdmin('/client-events', async (c, db) => {
    const params = new URL(c.req.url).searchParams;
    const paging = parseAdminPaging(params);
    if (!paging) return c.json({ error: 'Invalid pagination parameter' }, 400);
    return c.json(
      await queryClientEvents(db, { type: params.get('type') ?? '', room: params.get('room') ?? '', paging }, nowMs()),
    );
  });

  getAdmin('/client-events/:eventId', async (c, db) => {
    const eventId = parsePositiveIdParam(c.req.param('eventId') ?? '');
    if (eventId === null) return c.json({ error: 'Invalid eventId' }, 400);
    const entry = await queryClientEventDetail(db, eventId);
    return entry ? c.json(entry) : c.json({ error: 'Client event not found' }, 404);
  });

  getAdmin('/feedback', async (c, db) => {
    const params = new URL(c.req.url).searchParams;
    const paging = parseAdminPaging(params);
    if (!paging) return c.json({ error: 'Invalid pagination parameter' }, 400);
    return c.json(await queryFeedbackList(db, { category: params.get('category') ?? '', paging }, nowMs()));
  });

  getAdmin('/feedback/:feedbackId', async (c, db) => {
    const feedbackId = c.req.param('feedbackId');
    if (!feedbackId || feedbackId.length > 128) return c.json({ error: 'Invalid feedbackId' }, 400);
    const entry = await queryFeedbackDetail(db, feedbackId);
    return entry ? c.json(entry) : c.json({ error: 'Feedback not found' }, 404);
  });

  getAdmin('/session-timeline', async (c, db) => {
    const params = new URL(c.req.url).searchParams;
    const matchId = params.get('match_id') ?? '';
    const room = params.get('room') ?? '';
    if (!matchId && !room) return c.json({ error: 'match_id or room required' }, 400);
    const limit = parseBoundedIntParam(params.get('limit') ?? undefined, 100, 1, ADMIN_MAX_LIMIT);
    if (limit === null) return c.json({ error: 'Invalid limit parameter' }, 400);
    const events = await queryClientEventsForSession(db, matchId || null, room || null, limit);
    return c.json({ events, count: events.length });
  });

  getAdmin('/screenshots/img/:screenshotId', async (c, db) => {
    const screenshotId = parsePositiveIdParam(c.req.param('screenshotId') ?? '');
    if (screenshotId === null) return c.json({ error: 'Invalid screenshotId' }, 400);
    const img = await queryScreenshotImage(db, screenshotId, deps.krecBucket);
    if (!img) return c.json({ error: 'Screenshot not found' }, 404);
    return new Response(new Uint8Array(img.bytes), {
      status: 200,
      headers: {
        'Content-Type': img.contentType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  });

  getAdmin('/screenshots/:matchId/frame', async (c, db) => {
    const matchId = c.req.param('matchId');
    if (!matchId || matchId.length > 256) return c.json({ error: 'Invalid matchId' }, 400);
    const frameCheck = parseNonNegFrameParam(c.req.query('frame'));
    if (!frameCheck.ok) return c.json({ error: 'Invalid frame parameter' }, 400);
    return c.json(await queryScreenshotFrame(db, matchId, frameCheck.frame));
  });

  getAdmin('/screenshots/:matchId', async (c, db) => {
    const matchId = c.req.param('matchId');
    if (!matchId || matchId.length > 256) return c.json({ error: 'Invalid matchId' }, 400);
    return c.json({ matchId, screenshots: await queryScreenshotsList(db, matchId) });
  });

  getAdmin('/desync-events', async (c, db) => {
    const matchId = c.req.query('match_id') ?? '';
    if (!matchId) return c.json({ error: 'match_id required' }, 400);
    const events = await queryDesyncEvents(db, matchId, c.req.query('compact') === 'true');
    return c.json({ match_id: matchId, events, count: events.length });
  });

  getAdmin('/krec-artifacts', async (c, db) => {
    const params = new URL(c.req.url).searchParams;
    const matchId = (params.get('match_id') ?? '').trim();
    const paging = parseAdminPaging(params);
    if (!paging) return c.json({ error: 'Invalid pagination parameter' }, 400);
    return c.json(
      await queryKrecArtifacts(
        db,
        {
          matchId,
          lifecycle: (params.get('lifecycle') ?? '').trim(),
          omitDateCutoff: matchId.length > 0 && !params.has('days'),
          paging,
        },
        nowMs(),
      ),
    );
  });

  getAdmin('/krec-artifacts/:artifactId/download', async (c, db) => {
    const artifactId = c.req.param('artifactId') ?? '';
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(artifactId)) return c.json({ error: 'Invalid artifactId' }, 400);
    const artifact = await queryKrecArtifactById(db, artifactId);
    if (!artifact) return c.json({ error: 'Artifact not found' }, 404);
    if (!isAllowedR2Key(artifact.object_key)) return c.json({ error: 'Forbidden artifact key' }, 403);
    if (!deps.krecBucket) return c.json({ error: 'R2 bucket not configured' }, 503);
    const obj = await deps.krecBucket.get(artifact.object_key);
    if (!obj?.arrayBuffer) return c.json({ error: 'Artifact object not found' }, 404);
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const safeId = artifact.artifact_id.replace(/[^A-Za-z0-9._-]/g, '_');
    const ext = artifact.lifecycle === 'shared' ? 'krec.gz' : 'knrec.gz';
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${safeId}.${ext}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });
}
