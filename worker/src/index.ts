import { Hono } from 'hono';
import { LobbyListResponseSchema, RoomIdSchema, RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { AdminAuthGuard, isAllowedWsOrigin, sanitizeUserText } from './auth/admin.ts';
import { assertValidSecrets, issueUploadToken } from './auth/tokens.ts';
import { dispatchScheduledCron, type CronDispatchDeps } from './cron/handlers.ts';
import { LobbyDO, LobbyDOController } from './do/lobby-do.ts';
import { RoomDO, RoomDOController, type UploadScopeCheck } from './do/room-do.ts';
import {
  CreateRoomBodySchema,
  SfuCredentialsBodySchema,
  UploadTokenBodySchema,
  generateRoomCode,
  isHtmlPagePath,
  type IssuedUploadRecord,
  type LobbyDirectoryAdapter,
  type LocalWorkerHarness,
  type RoomDirectoryAdapter,
} from './http/api-schemas.ts';
import { buildResponseHeaders } from './http/headers.ts';
import {
  createCloudflareDeps,
  createLocalWorkerHarness,
  type CloudflareWorkerEnv,
  type ExecutionContextLike,
  type ScheduledControllerLike,
  type WorkerAppDeps,
} from './http/worker-bindings.ts';
import { parseStrictJson, validationErrorResponse } from './http/zod-middleware.ts';
import { evaluateKrecUpload, sessionSaveObjectKey, type EvaluateKrecUploadOptions } from './r2/lifecycles.ts';
import type { IssueSfuGrantOptions } from './sfu/provider.ts';

export { LobbyDO, LobbyDOController, RoomDO, RoomDOController, createLocalWorkerHarness };
export type {
  CloudflareWorkerEnv,
  ExecutionContextLike,
  LocalWorkerHarness,
  LobbyDirectoryAdapter,
  RoomDirectoryAdapter,
  ScheduledControllerLike,
  WorkerAppDeps,
};

function buildAdminGuard(deps: WorkerAppDeps): AdminAuthGuard {
  if (deps.adminMaxFailures !== undefined && deps.adminLockoutMs !== undefined) {
    return new AdminAuthGuard(deps.adminKey, {
      maxFailures: deps.adminMaxFailures,
      lockoutMs: deps.adminLockoutMs,
    });
  }
  if (deps.adminMaxFailures !== undefined) {
    return new AdminAuthGuard(deps.adminKey, { maxFailures: deps.adminMaxFailures });
  }
  if (deps.adminLockoutMs !== undefined) {
    return new AdminAuthGuard(deps.adminKey, { lockoutMs: deps.adminLockoutMs });
  }
  return new AdminAuthGuard(deps.adminKey);
}

interface MutableEvalKrecOptions {
  hasMismatch: boolean;
  anyContributorWithdrawn: boolean;
  unresolvedFlagged?: boolean;
  receiverSlot?: number;
  segment?: string;
}

function buildEvalOptions(body: {
  readonly hasMismatch: boolean;
  readonly anyContributorWithdrawn: boolean;
  readonly unresolvedFlagged?: boolean | undefined;
  readonly receiverSlot?: number | undefined;
  readonly segment?: string | undefined;
}): EvaluateKrecUploadOptions {
  const opts: MutableEvalKrecOptions = {
    hasMismatch: body.hasMismatch,
    anyContributorWithdrawn: body.anyContributorWithdrawn,
  };
  if (body.unresolvedFlagged !== undefined) opts.unresolvedFlagged = body.unresolvedFlagged;
  if (body.receiverSlot !== undefined) opts.receiverSlot = body.receiverSlot;
  if (body.segment !== undefined) opts.segment = body.segment;
  return opts;
}

/**
 * Live Hono v4 Cloudflare Worker HTTP/WS application (ADR v3.1 D3, D5, D7, D10, D15, D17).
 * Strictly dependency-injected for direct testing via `app.request(...)` without Wrangler.
 */
export function createWorkerApp(deps: WorkerAppDeps): Hono {
  assertValidSecrets({
    tokenSigningSecret: deps.tokenSigningSecret,
    ipHashSalt: deps.ipHashSalt,
    isProd: deps.isProd,
  });

  const nowMs = deps.nowMs ?? (() => Date.now());
  const uploadTokenTtlSec = deps.uploadTokenTtlSec ?? 900;
  const adminGuard = buildAdminGuard(deps);
  const uploadIdempotencyCache = new Map<string, IssuedUploadRecord>();

  const app = new Hono();

  // Global D3 & D17 security headers middleware (COOP/COEP/CORP/strict CSP on isolated paths)
  app.use('*', async (c, next) => {
    await next();
    const url = new URL(c.req.url);
    const contentType = c.res.headers.get('content-type');
    const htmlPage = isHtmlPagePath(url.pathname, contentType);
    const secHeaders = buildResponseHeaders(url.pathname, htmlPage);
    for (const [key, value] of Object.entries(secHeaders)) {
      if (value !== undefined) {
        c.res.headers.set(key, value);
      }
    }
  });

  app.get('/health', (c) => c.json({ ok: true, engine: 'v2' }, 200));

  app.get('/list', async (c) => {
    const rooms = await deps.lobby.getList();
    return c.json(LobbyListResponseSchema.parse(rooms), 200);
  });

  app.post('/api/v2/rooms', async (c) => {
    const parsed = await parseStrictJson(c.req.raw, CreateRoomBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const data = parsed.data;
    const roomId = data.roomId ?? generateRoomCode();
    const view = await deps.rooms.allocateRoom({
      roomId,
      roomName: sanitizeUserText(data.roomName, 64) || roomId,
      gameId: data.gameId ?? null,
      gameTitle: sanitizeUserText(data.gameTitle ?? '', 64),
      mode: data.mode,
      listed: data.listed,
      hasPassword: data.hasPassword,
      captureAllowed: data.captureAllowed,
      nowMs: nowMs(),
    });
    return c.json({ roomId: view.roomId, roomVersion: view.roomVersion, view }, 201);
  });

  app.get('/api/v2/rooms/:roomId', async (c) => {
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const view = await deps.rooms.getRoomView(idCheck.data);
    if (!view) return c.json({ error: 'Room not found' }, 404);
    return c.json(RoomViewSchema.parse(view), 200);
  });

  app.get('/api/v2/rooms/:roomId/ws', async (c) => {
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    if (deps.allowedWsOrigins && deps.allowedWsOrigins.length > 0) {
      const origin = c.req.header('origin') ?? null;
      if (!isAllowedWsOrigin(origin, deps.allowedWsOrigins)) {
        return c.json({ error: 'Forbidden WebSocket origin' }, 403);
      }
    }
    const upgrade = c.req.header('upgrade');
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return c.json({ error: 'WebSocket Upgrade header required' }, 426);
    }
    return deps.rooms.upgradeWebSocket(idCheck.data, c.req.raw);
  });

  app.post('/api/v2/sfu/credentials', async (c) => {
    const parsed = await parseStrictJson(c.req.raw, SfuCredentialsBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const body = parsed.data;
    const view = await deps.rooms.getRoomView(body.roomId);
    if (!view) return c.json({ error: 'Room not found' }, 404);
    if (view.state === 'closed') return c.json({ error: 'Room is closed' }, 409);

    const grantOpts: IssueSfuGrantOptions =
      body.preferredProvider !== undefined
        ? { preferredProvider: body.preferredProvider, nowSec: Math.floor(nowMs() / 1000) }
        : { nowSec: Math.floor(nowMs() / 1000) };

    try {
      const grant = await deps.sfuBroker.issueGrant(
        { roomId: body.roomId, attemptId: body.attemptId, slot: body.slot, role: body.role },
        grantOpts,
      );
      return c.json(grant, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'SFU credential issuance failed' }, 503);
    }
  });

  app.post('/api/v2/uploads/token', async (c) => {
    const parsed = await parseStrictJson(c.req.raw, UploadTokenBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const body = parsed.data;

    const scopeCheck: UploadScopeCheck =
      body.seatGeneration !== undefined
        ? { attemptId: body.header.attemptId, slot: body.slot, seatGeneration: body.seatGeneration }
        : { attemptId: body.header.attemptId, slot: body.slot };
    const scope = await deps.rooms.validateUploadScope(body.roomId, scopeCheck);
    if (!scope.ok) return c.json({ error: scope.reason ?? 'Upload scope invalid' }, 409);

    const decision = evaluateKrecUpload(body.header, buildEvalOptions(body));
    if (!decision.allowed || !decision.objectKey) {
      return c.json({ error: decision.reason ?? 'Upload lifecycle policy rejected request' }, 403);
    }

    const cacheKey = `${body.roomId}:${body.idempotencyKey}`;
    const fingerprint = JSON.stringify({
      roomId: body.roomId,
      matchId: body.header.matchId,
      attemptId: body.header.attemptId,
      slot: body.slot,
      lifecycle: body.header.lifecycle,
      objectKey: decision.objectKey,
      maxBytes: body.maxBytes,
    });
    const existing = uploadIdempotencyCache.get(cacheKey);
    const nowSec = Math.floor(nowMs() / 1000);
    if (existing && existing.expiresAtSec > nowSec) {
      if (existing.fingerprint !== fingerprint) {
        return c.json({ error: 'Idempotency key conflict with different upload parameters' }, 409);
      }
      return c.json(
        {
          token: existing.token,
          objectKey: existing.objectKey,
          retentionDays: existing.retentionDays,
          sessionSaveKey: existing.sessionSaveKey,
          expiresAtSec: existing.expiresAtSec,
        },
        200,
      );
    }

    const expiresAtSec = nowSec + uploadTokenTtlSec;
    const token = await issueUploadToken(
      {
        kind: 'upload',
        roomId: body.roomId,
        matchId: body.header.matchId,
        attemptId: body.header.attemptId,
        slot: body.slot,
        artifactKind: body.header.lifecycle,
        lifecycle: body.header.lifecycle,
        idempotencyKey: body.idempotencyKey,
        maxBytes: body.maxBytes,
        exp: expiresAtSec,
      },
      deps.tokenSigningSecret,
    );
    const sessionSaveKey = body.header.sessionSaveHash
      ? sessionSaveObjectKey(body.header.lifecycle, body.header.sessionSaveHash)
      : null;

    uploadIdempotencyCache.set(cacheKey, {
      fingerprint,
      token,
      objectKey: decision.objectKey,
      retentionDays: decision.retentionDays,
      sessionSaveKey,
      expiresAtSec,
    });

    return c.json(
      { token, objectKey: decision.objectKey, retentionDays: decision.retentionDays, sessionSaveKey, expiresAtSec },
      200,
    );
  });

  app.get('/api/v2/admin/rooms', async (c) => {
    const rawAuth = c.req.header('authorization') ?? null;
    const sanitizedAuth = rawAuth !== null ? sanitizeUserText(rawAuth, 512) : null;
    const clientIp =
      sanitizeUserText(c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for') ?? 'unknown', 128) ||
      'unknown';
    const verdict = await adminGuard.authorize(sanitizedAuth, clientIp, nowMs());
    if (verdict === 'locked') return c.json({ error: 'Admin access temporarily locked' }, 429);
    if (verdict === 'unauthorized') return c.json({ error: 'Unauthorized' }, 401);
    const rooms = await deps.lobby.listAdminRooms();
    return c.json({ rooms }, 200);
  });

  app.all('*', async (c) => {
    if (deps.assetsFetcher && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
      return deps.assetsFetcher(c.req.raw);
    }
    return c.json({ error: 'Not found' }, 404);
  });

  return app;
}

const workerEntry = {
  async fetch(request: Request, env: CloudflareWorkerEnv): Promise<Response> {
    const app = createWorkerApp(createCloudflareDeps(env));
    return app.fetch(request);
  },

  async scheduled(
    controller: ScheduledControllerLike,
    _env: CloudflareWorkerEnv,
    ctx?: ExecutionContextLike,
    cronDeps: CronDispatchDeps = {},
  ): Promise<void> {
    const task = dispatchScheduledCron(controller.cron, cronDeps);
    if (ctx) {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};

export default workerEntry;
