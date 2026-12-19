import '../../shared/zod-jitless.ts';
import { Hono } from 'hono';
import { LobbyListResponseSchema, RoomIdSchema, RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { AdminAuthGuard, isAllowedWsOrigin, sanitizeUserText } from './auth/admin.ts';
import { extractClientIp } from './auth/client-ip.ts';
import { hashRoomPassword } from './auth/password.ts';
import {
  assertValidSecrets,
  issueSpectatorSfuToken,
  verifyReconnectToken,
  verifySpectatorSfuToken,
} from './auth/tokens.ts';
import { createCloudflareCronDeps } from './cron/cf-adapters.ts';
import { dispatchScheduledCron, type CronDispatchDeps } from './cron/handlers.ts';
import { LobbyDO, LobbyDOController } from './do/lobby-do.ts';
import { RoomAlreadyExistsError, RoomDO, RoomDOController, type AllocateRoomInput } from './do/room-do.ts';
import { extractAdminBearer, registerAdminRoutes, type AdminRoutesDeps } from './http/admin-routes.ts';
import {
  CreateRoomBodySchema,
  SfuCredentialsBodySchema,
  SfuIceBodySchema,
  generateRoomCode,
  isHtmlPagePath,
  type IssuedUploadRecord,
  type LobbyDirectoryAdapter,
  type LocalWorkerHarness,
  type RoomDirectoryAdapter,
} from './http/api-schemas.ts';
import { registerCfSfuProxyRoutes } from './http/cf-sfu-proxy.ts';
import {
  createCutoverRouter,
  type CutoverEngine,
  type CutoverRouter,
  type CutoverRouterOptions,
  type CutoverStatus,
  type CutoverV1StateAdapter,
} from './http/cutover-router.ts';
import { buildResponseHeaders, isNoStoreApiPath } from './http/headers.ts';
import { registerObservabilityRoutes } from './http/observability-routes.ts';
import { registerOgPreviewRoutes } from './http/og-preview-routes.ts';
import { redactPublicRoomView } from './http/public-room-view.ts';
import { MAX_ROOMS, createDefaultRouteLimiters, lookupWithMissGuard, rateLimitResponse } from './http/rate-limit.ts';
import { registerRoomMatchesRoutes } from './http/room-matches-routes.ts';
import { registerSiteRoutes } from './http/site-routes.ts';
import { registerTrainingRoutes } from './http/training-routes.ts';
import { extractBearerToken, registerUploadRoutes } from './http/upload-routes.ts';
import { registerV2AssetRoutes } from './http/v2-asset-routes.ts';
import { registerV2SeoRoutes } from './http/v2-seo-routes.ts';
import {
  createCloudflareDeps,
  createLocalWorkerHarness,
  resetIsolateCachesForTest,
  type CloudflareWorkerEnv,
  type ExecutionContextLike,
  type ScheduledControllerLike,
  type WorkerAppDeps,
} from './http/worker-bindings.ts';
import { parseStrictJson, validationErrorResponse } from './http/zod-middleware.ts';
import type { IssueSfuGrantOptions } from './sfu/provider.ts';
import { SfuCredentialLimiter } from './sfu/turn.ts';

export {
  LobbyDO,
  LobbyDOController,
  RoomDO,
  RoomDOController,
  createCutoverRouter,
  createLocalWorkerHarness,
  resetIsolateCachesForTest,
};
export type {
  CloudflareWorkerEnv,
  CutoverEngine,
  CutoverRouter,
  CutoverRouterOptions,
  CutoverStatus,
  CutoverV1StateAdapter,
  ExecutionContextLike,
  LocalWorkerHarness,
  LobbyDirectoryAdapter,
  RoomDirectoryAdapter,
  ScheduledControllerLike,
  WorkerAppDeps,
};

interface MutableAdminGuardOptions {
  maxFailures?: number;
  lockoutMs?: number;
}

function buildAdminGuard(deps: WorkerAppDeps): AdminAuthGuard {
  if (deps.adminGuard) return deps.adminGuard;
  const opts: MutableAdminGuardOptions = {};
  if (deps.adminMaxFailures !== undefined) opts.maxFailures = deps.adminMaxFailures;
  if (deps.adminLockoutMs !== undefined) opts.lockoutMs = deps.adminLockoutMs;
  return new AdminAuthGuard(deps.adminKey, opts);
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
  const uploadIdempotencyCache = deps.uploadIdempotencyCache ?? new Map<string, IssuedUploadRecord>();
  const sfuCredentialLimiter = deps.sfuCredentialLimiter ?? new SfuCredentialLimiter();
  const routeLimiters = deps.routeLimiters ?? createDefaultRouteLimiters();
  const maxRooms = deps.maxRooms ?? MAX_ROOMS;
  const siteDeps = { ...deps, routeLimiters };

  const clientIpOf = (headers: Headers): string => extractClientIp(headers, deps.isProd, deps.trustedClientIpHeader);
  const corsAllowedOrigins = [...new Set([...(deps.allowedCorsOrigins ?? []), ...(deps.allowedWsOrigins ?? [])])];

  const app = new Hono();

  // Global D3 & D17 security headers, strict API CORS, and no-store cache middleware
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url);
    const isCorsPath =
      url.pathname.startsWith('/api/') ||
      url.pathname === '/list' ||
      url.pathname === '/health' ||
      url.pathname.startsWith('/room/') ||
      url.pathname.startsWith('/admin/api/');
    const reqOrigin = c.req.header('origin') ?? null;
    const corsOrigin =
      isCorsPath && reqOrigin && (reqOrigin === url.origin || isAllowedWsOrigin(reqOrigin, corsAllowedOrigins))
        ? reqOrigin
        : null;
    if (isCorsPath && c.req.method === 'OPTIONS') {
      if (reqOrigin && !corsOrigin && deps.isProd) {
        return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
      }
      const preHeaders = new Headers({ Vary: 'Origin' });
      if (corsOrigin) {
        preHeaders.set('Access-Control-Allow-Origin', corsOrigin);
        preHeaders.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
        preHeaders.set(
          'Access-Control-Allow-Headers',
          'Authorization, Content-Type, X-Admin-Key, X-Training-Consent-Receipt, X-Krec-Truncated',
        );
        preHeaders.set('Access-Control-Max-Age', '600');
      }
      return new Response(null, { status: 204, headers: preHeaders });
    }
    await next();
    if (c.res.status === 101) return;
    const secHeaders = buildResponseHeaders(
      url.pathname,
      isHtmlPagePath(url.pathname, c.res.headers.get('content-type')),
    );
    const headers = new Headers(c.res.headers);
    for (const [k, v] of Object.entries(secHeaders)) if (v !== undefined) headers.set(k, v);
    if (corsOrigin) {
      headers.set('Access-Control-Allow-Origin', corsOrigin);
      if (!(headers.get('vary') ?? '').toLowerCase().includes('origin')) headers.append('Vary', 'Origin');
    } else if (isCorsPath && !(headers.get('vary') ?? '').toLowerCase().includes('origin')) {
      headers.append('Vary', 'Origin');
    }
    if (isNoStoreApiPath(url.pathname) && !headers.has('cache-control')) {
      headers.set('Cache-Control', 'no-store');
    }
    c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers });
  });

  app.get('/health', (c) => c.json({ ok: true, engine: 'v2', status: 'ok' }, 200));

  registerSiteRoutes(app, siteDeps, nowMs);
  registerTrainingRoutes(app, deps, nowMs);

  app.get('/list', async (c) => {
    const readVerdict = routeLimiters.publicRead.allowWithRetry(clientIpOf(c.req.raw.headers), nowMs());
    if (!readVerdict.allowed) return rateLimitResponse(readVerdict.retryAfterSec);
    const rooms = await deps.lobby.getList();
    return c.json(LobbyListResponseSchema.parse(rooms), 200);
  });

  app.post('/api/v2/rooms', async (c) => {
    const createVerdict = routeLimiters.roomCreate.allowWithRetry(clientIpOf(c.req.raw.headers), nowMs());
    if (!createVerdict.allowed) return rateLimitResponse(createVerdict.retryAfterSec);
    const parsed = await parseStrictJson(c.req.raw, CreateRoomBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const data = parsed.data;
    const roomId = data.roomId ?? generateRoomCode();
    if (deps.lobby.reserveRoomSlot) {
      const verdict = await deps.lobby.reserveRoomSlot(roomId, maxRooms);
      if (verdict === 'full') return c.json({ error: 'Server at room capacity' }, 503);
      if (verdict === 'conflict') return c.json({ error: 'room_already_exists' }, 409);
    } else if ((await deps.lobby.listAdminRooms()).length >= maxRooms) {
      return c.json({ error: 'Server at room capacity' }, 503);
    }
    const passwordDigest = data.password !== undefined ? await hashRoomPassword(data.password) : null;
    const hasPassword = passwordDigest !== null;
    const listed = hasPassword ? false : data.listed;
    const captureAllowed = hasPassword ? false : (data.captureAllowed ?? listed);
    try {
      const allocateReq: AllocateRoomInput = {
        roomId,
        roomName: sanitizeUserText(data.roomName, 64) || roomId,
        gameId: data.gameId ?? null,
        gameTitle: sanitizeUserText(data.gameTitle ?? '', 64),
        mode: data.mode,
        listed,
        hasPassword,
        captureAllowed,
        sfuProvider: data.sfuProvider,
      };
      const withPw: AllocateRoomInput = passwordDigest
        ? { ...allocateReq, passwordHash: passwordDigest.hashHex, passwordSalt: passwordDigest.saltHex }
        : allocateReq;
      const view = await deps.rooms.allocateRoom(withPw);
      return c.json({ roomId: view.roomId, roomVersion: view.roomVersion, view: redactPublicRoomView(view) }, 201);
    } catch (err) {
      await deps.lobby.releaseRoomSlot?.(roomId);
      if (err instanceof RoomAlreadyExistsError) {
        return c.json({ error: err.code }, 409);
      }
      throw err;
    }
  });

  app.get('/api/v2/rooms/:roomId', async (c) => {
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const lookup = await lookupWithMissGuard(clientIpOf(c.req.raw.headers), nowMs(), routeLimiters, () =>
      deps.rooms.getRoomView(idCheck.data),
    );
    if (!lookup.ok) return lookup.response;
    return c.json(redactPublicRoomView(RoomViewSchema.parse(lookup.view)), 200);
  });

  app.get('/api/v2/rooms/:roomId/ws', async (c) => {
    const ip = clientIpOf(c.req.raw.headers);
    const wsVerdict = routeLimiters.wsUpgrade.allowWithRetry(ip, nowMs());
    if (!wsVerdict.allowed) return rateLimitResponse(wsVerdict.retryAfterSec);
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const allowedOrigins = deps.allowedWsOrigins ?? [];
    const origin = c.req.header('origin') ?? null;
    if (deps.isProd) {
      if (allowedOrigins.length === 0 || !isAllowedWsOrigin(origin, allowedOrigins)) {
        return c.json({ error: 'Forbidden WebSocket origin' }, 403);
      }
    } else if (allowedOrigins.length > 0 && !isAllowedWsOrigin(origin, allowedOrigins)) {
      return c.json({ error: 'Forbidden WebSocket origin' }, 403);
    }
    const upgrade = c.req.header('upgrade');
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return c.json({ error: 'WebSocket Upgrade header required' }, 426);
    }
    const wsHeaders = new Headers(c.req.raw.headers);
    wsHeaders.set('x-kn-client-ip', ip);
    return deps.rooms.upgradeWebSocket(idCheck.data, new Request(c.req.raw, { headers: wsHeaders }));
  });

  app.post('/api/v2/sfu/credentials', async (c) => {
    const clientIp = clientIpOf(c.req.raw.headers);
    if (!sfuCredentialLimiter.allowCredentialRequest(clientIp, nowMs())) {
      return c.json({ error: 'SFU credential issuance rate-limited' }, 429);
    }
    const parsed = await parseStrictJson(c.req.raw, SfuCredentialsBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const body = parsed.data;
    const nowSec = Math.floor(nowMs() / 1000);
    const rawToken = body.reconnectToken ?? body.spectatorToken ?? extractBearerToken(c.req.header('authorization'));
    if (rawToken === null) {
      return c.json({ error: 'Valid reconnectToken or spectatorToken required' }, 401);
    }

    const reconnectClaims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, nowSec);
    const spectatorClaims =
      reconnectClaims === null ? await verifySpectatorSfuToken(rawToken, deps.tokenSigningSecret, nowSec) : null;
    if (!reconnectClaims && !spectatorClaims) {
      return c.json({ error: 'Invalid or expired auth token' }, 401);
    }
    const claimRoomId = reconnectClaims ? reconnectClaims.roomId : spectatorClaims!.roomId;
    if (claimRoomId !== body.roomId) return c.json({ error: 'Token roomId mismatch' }, 403);

    const member = reconnectClaims
      ? await deps.rooms.verifyMember(body.roomId, {
          pid: reconnectClaims.pid,
          seatGeneration: reconnectClaims.seatGeneration,
          tokenAttemptId: reconnectClaims.attemptId,
          forSfuCredentials: true,
        })
      : await deps.rooms.verifyMember(body.roomId, {
          spectatorPid: spectatorClaims!.pid,
          tokenAttemptId: spectatorClaims!.attemptId,
          forSfuCredentials: true,
        });

    if (!member.ok || !member.role || member.slot === undefined || member.attemptId === undefined) {
      if (member.rateLimited) return c.json({ error: member.reason ?? 'SFU credential issuance rate-limited' }, 429);
      if (member.reason === 'Room not found') return c.json({ error: member.reason }, 404);
      if (member.reason === 'Room is closed' || member.reason === 'Stale attempt token') {
        return c.json({ error: member.reason }, 409);
      }
      return c.json({ error: member.reason ?? 'Forbidden SFU membership' }, 403);
    }

    const effectivePreferredProvider = member.pinnedSfuProvider ?? body.preferredProvider;
    const allowTurnMint = Boolean(member.turnEligible);
    const grantOpts: IssueSfuGrantOptions =
      effectivePreferredProvider !== undefined
        ? { preferredProvider: effectivePreferredProvider, nowSec, allowTurnMint, clientIpKey: clientIp }
        : { nowSec, allowTurnMint, clientIpKey: clientIp };

    try {
      const grant = await deps.sfuBroker.issueGrant(
        { roomId: body.roomId, attemptId: member.attemptId, slot: member.slot, role: member.role },
        grantOpts,
      );
      if (member.role === 'spectator' && spectatorClaims !== null && grant.provider === 'cloudflare-realtime') {
        const spectatorToken = await issueSpectatorSfuToken(
          {
            kind: 'spectator-sfu',
            roomId: body.roomId,
            pid: spectatorClaims.pid,
            attemptId: member.attemptId,
            exp: nowSec + 3600,
          },
          deps.tokenSigningSecret,
        );
        return c.json({ ...grant, token: spectatorToken }, 200);
      }
      return c.json(grant, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'SFU credential issuance failed' }, 503);
    }
  });

  app.post('/api/v2/sfu/ice', async (c) => {
    const clientIp = clientIpOf(c.req.raw.headers);
    if (!sfuCredentialLimiter.allowCredentialRequest(clientIp, nowMs())) {
      return c.json({ error: 'SFU credential issuance rate-limited' }, 429);
    }
    const parsed = await parseStrictJson(c.req.raw, SfuIceBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const body = parsed.data;
    const nowSec = Math.floor(nowMs() / 1000);
    const rawToken = body.reconnectToken ?? extractBearerToken(c.req.header('authorization'));
    if (rawToken === null) return c.json({ error: 'Valid reconnectToken required' }, 401);
    const claims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, nowSec);
    if (!claims) return c.json({ error: 'Invalid or expired reconnectToken' }, 401);
    if (claims.roomId !== body.roomId) return c.json({ error: 'Token roomId mismatch' }, 403);
    const member = await deps.rooms.verifyMember(body.roomId, {
      pid: claims.pid,
      seatGeneration: claims.seatGeneration,
      tokenAttemptId: claims.attemptId,
      forSfuCredentials: true,
    });
    if (!member.ok || !member.role || member.slot === undefined || member.attemptId === undefined) {
      if (member.rateLimited) return c.json({ error: member.reason ?? 'SFU credential issuance rate-limited' }, 429);
      if (member.reason === 'Room not found') return c.json({ error: member.reason }, 404);
      if (member.reason === 'Room is closed' || member.reason === 'Stale attempt token') {
        return c.json({ error: member.reason }, 409);
      }
      return c.json({ error: member.reason ?? 'Forbidden SFU membership' }, 403);
    }
    const ice = await deps.sfuBroker.issueIceServersWithTtl(
      { roomId: body.roomId, attemptId: member.attemptId, slot: member.slot, role: member.role },
      { allowTurnMint: Boolean(member.turnEligible), clientIpKey: clientIp, nowSec },
    );
    if (ice.ttlSec !== undefined) return c.json({ iceServers: ice.iceServers, ttlSec: ice.ttlSec }, 200);
    if (ice.turnDegraded) return c.json({ iceServers: ice.iceServers, turnDegraded: true }, 200);
    return c.json({ iceServers: ice.iceServers }, 200);
  });

  registerUploadRoutes({ app, deps, nowMs, uploadTokenTtlSec, uploadIdempotencyCache });
  registerRoomMatchesRoutes(app, deps, nowMs, routeLimiters);
  registerObservabilityRoutes(app, deps, nowMs);

  app.get('/api/v2/admin/rooms', async (c) => {
    const clientIp = clientIpOf(c.req.raw.headers);
    const verdict = await adminGuard.authorize(extractAdminBearer(c), clientIp, nowMs());
    if (verdict === 'locked') return c.json({ error: 'Admin access temporarily locked' }, 429);
    if (verdict === 'unauthorized') return c.json({ error: 'Unauthorized' }, 401);
    const rooms = await deps.lobby.listAdminRooms();
    return c.json({ rooms }, 200);
  });

  type MutableAdminRoutesDeps = { -readonly [K in keyof AdminRoutesDeps]: AdminRoutesDeps[K] };
  const adminRouteDeps: MutableAdminRoutesDeps = {
    adminKey: deps.adminKey,
    isProd: deps.isProd,
    lobby: deps.lobby,
  };
  if (deps.trustedClientIpHeader) adminRouteDeps.trustedClientIpHeader = deps.trustedClientIpHeader;
  if (deps.db) adminRouteDeps.db = deps.db;
  if (deps.krecBucket) adminRouteDeps.krecBucket = deps.krecBucket;
  if (deps.adminMaxFailures !== undefined) adminRouteDeps.adminMaxFailures = deps.adminMaxFailures;
  if (deps.adminLockoutMs !== undefined) adminRouteDeps.adminLockoutMs = deps.adminLockoutMs;
  registerAdminRoutes(app, adminRouteDeps, nowMs, adminGuard);

  registerCfSfuProxyRoutes(app, {
    tokenSigningSecret: deps.tokenSigningSecret,
    rooms: deps.rooms,
    sfuBroker: deps.sfuBroker,
    sfuCredentialLimiter,
    nowMs,
    isProd: deps.isProd,
    trustedClientIpHeader: deps.trustedClientIpHeader,
  });
  registerOgPreviewRoutes(app, deps, nowMs);
  registerV2SeoRoutes(app, deps);
  registerV2AssetRoutes(app, deps);

  return app;
}

const workerEntry = {
  async fetch(request: Request, env: CloudflareWorkerEnv): Promise<Response> {
    const app = createWorkerApp(createCloudflareDeps(env));
    return app.fetch(request);
  },

  async scheduled(
    controller: ScheduledControllerLike,
    env: CloudflareWorkerEnv,
    ctx?: ExecutionContextLike,
    cronDeps: CronDispatchDeps = {},
  ): Promise<void> {
    const task = dispatchScheduledCron(controller.cron, {
      ...createCloudflareCronDeps(env, controller.scheduledTime),
      ...cronDeps,
    });
    if (ctx) ctx.waitUntil(task);
    else await task;
  },
};

export default workerEntry;
