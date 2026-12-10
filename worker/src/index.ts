import '../../shared/zod-jitless.ts';
import { Hono } from 'hono';
import { LobbyListResponseSchema, RoomIdSchema, RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { AdminAuthGuard, isAllowedWsOrigin, sanitizeUserText } from './auth/admin.ts';
import {
  assertValidSecrets,
  issueSpectatorSfuToken,
  verifyReconnectToken,
  verifySpectatorSfuToken,
} from './auth/tokens.ts';
import { createCloudflareCronDeps } from './cron/cf-adapters.ts';
import { dispatchScheduledCron, type CronDispatchDeps } from './cron/handlers.ts';
import { LobbyDO, LobbyDOController } from './do/lobby-do.ts';
import { RoomAlreadyExistsError, RoomDO, RoomDOController } from './do/room-do.ts';
import {
  extractCfSessionId,
  extractRemoteCfSessionIds,
  extractRemoteTrackChecks,
  parseCfSessionIdFromResponse,
  validateSpectatorRenegotiateSdp,
} from './do/room-sfu-sessions.ts';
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
import { buildResponseHeaders } from './http/headers.ts';
import { registerSiteRoutes } from './http/site-routes.ts';
import { extractBearerToken, registerUploadRoutes } from './http/upload-routes.ts';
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
import { extractCfTrackMids, type IssueSfuGrantOptions } from './sfu/provider.ts';
import { SfuCredentialLimiter } from './sfu/turn.ts';

export { LobbyDO, LobbyDOController, RoomDO, RoomDOController, createLocalWorkerHarness, resetIsolateCachesForTest };
export type {
  CloudflareWorkerEnv,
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

  const extractClientIp = (rawCfIp: string | undefined, rawXff: string | undefined): string =>
    sanitizeUserText(rawCfIp ?? rawXff ?? 'unknown', 128) || 'unknown';

  const app = new Hono();

  // Global D3 & D17 security headers middleware (COOP/COEP/CORP/strict CSP on isolated paths)
  app.use('*', async (c, next) => {
    await next();
    if (c.res.status === 101) return;
    const url = new URL(c.req.url);
    const secHeaders = buildResponseHeaders(
      url.pathname,
      isHtmlPagePath(url.pathname, c.res.headers.get('content-type')),
    );
    const headers = new Headers(c.res.headers);
    for (const [k, v] of Object.entries(secHeaders)) if (v !== undefined) headers.set(k, v);
    c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers });
  });

  app.get('/health', (c) => c.json({ ok: true, engine: 'v2', status: 'ok' }, 200));

  registerSiteRoutes(app, deps, nowMs);

  app.get('/list', async (c) => {
    const rooms = await deps.lobby.getList();
    return c.json(LobbyListResponseSchema.parse(rooms), 200);
  });

  app.post('/api/v2/rooms', async (c) => {
    const parsed = await parseStrictJson(c.req.raw, CreateRoomBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const data = parsed.data;
    const roomId = data.roomId ?? generateRoomCode();
    try {
      const view = await deps.rooms.allocateRoom({
        roomId,
        roomName: sanitizeUserText(data.roomName, 64) || roomId,
        gameId: data.gameId ?? null,
        gameTitle: sanitizeUserText(data.gameTitle ?? '', 64),
        mode: data.mode,
        listed: data.listed,
        hasPassword: data.hasPassword,
        captureAllowed: data.captureAllowed,
        sfuProvider: data.sfuProvider,
      });
      return c.json({ roomId: view.roomId, roomVersion: view.roomVersion, view }, 201);
    } catch (err) {
      if (err instanceof RoomAlreadyExistsError) {
        return c.json({ error: err.code }, 409);
      }
      throw err;
    }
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
    return deps.rooms.upgradeWebSocket(idCheck.data, c.req.raw);
  });

  app.post('/api/v2/sfu/credentials', async (c) => {
    const clientIp = extractClientIp(c.req.header('cf-connecting-ip'), c.req.header('x-forwarded-for'));
    if (!sfuCredentialLimiter.allowCredentialRequest(clientIp, nowMs())) {
      return c.json({ error: 'SFU credential issuance rate-limited' }, 429);
    }
    const parsed = await parseStrictJson(c.req.raw, SfuCredentialsBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const body = parsed.data;
    const nowSec = Math.floor(nowMs() / 1000);
    const rawToken = body.reconnectToken ?? extractBearerToken(c.req.header('authorization'));

    let member;
    if (rawToken !== null) {
      const claims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, nowSec);
      if (!claims) return c.json({ error: 'Invalid or expired reconnectToken' }, 401);
      if (claims.roomId !== body.roomId) return c.json({ error: 'Token roomId mismatch' }, 403);
      member = await deps.rooms.verifyMember(body.roomId, {
        pid: claims.pid,
        seatGeneration: claims.seatGeneration,
        tokenAttemptId: claims.attemptId,
        forSfuCredentials: true,
      });
    } else if (body.spectatorPid !== undefined) {
      member = await deps.rooms.verifyMember(body.roomId, {
        spectatorPid: body.spectatorPid,
        forSfuCredentials: true,
      });
    } else {
      return c.json({ error: 'Valid reconnectToken or room membership required' }, 401);
    }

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
      if (member.role === 'spectator' && body.spectatorPid !== undefined && grant.provider === 'cloudflare-realtime') {
        const spectatorToken = await issueSpectatorSfuToken(
          {
            kind: 'spectator-sfu',
            roomId: body.roomId,
            pid: body.spectatorPid,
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
    const clientIp = extractClientIp(c.req.header('cf-connecting-ip'), c.req.header('x-forwarded-for'));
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

  app.get('/api/v2/admin/rooms', async (c) => {
    const rawAuth = c.req.header('authorization') ?? null;
    const sanitizedAuth = rawAuth !== null ? sanitizeUserText(rawAuth, 512) : null;
    const clientIp = extractClientIp(c.req.header('cf-connecting-ip'), c.req.header('x-forwarded-for'));
    const verdict = await adminGuard.authorize(sanitizedAuth, clientIp, nowMs());
    if (verdict === 'locked') return c.json({ error: 'Admin access temporarily locked' }, 429);
    if (verdict === 'unauthorized') return c.json({ error: 'Unauthorized' }, 401);
    const rooms = await deps.lobby.listAdminRooms();
    return c.json({ rooms }, 200);
  });

  const handleCfSfuProxy = async (
    method: 'POST' | 'PUT',
    subpath: string,
    authHeader: string | undefined,
    clientIp: string,
    readBody: () => Promise<string>,
  ): Promise<Response> => {
    if (!sfuCredentialLimiter.allowSfuProxy(clientIp, nowMs())) {
      return Response.json({ error: 'SFU proxy rate-limited' }, { status: 429 });
    }
    const raw = extractBearerToken(authHeader);
    const nowSec = Math.floor(nowMs() / 1000);
    const claims = raw
      ? ((await verifyReconnectToken(raw, deps.tokenSigningSecret, nowSec)) ??
        (await verifySpectatorSfuToken(raw, deps.tokenSigningSecret, nowSec)))
      : null;
    if (!claims) return Response.json({ error: 'Valid reconnectToken required' }, { status: 401 });
    const cleanSubpath = subpath.replace(/^\/+/, '');
    if (method === 'PUT' && !/^sessions\/[A-Za-z0-9_-]{4,128}\/renegotiate$/.test(cleanSubpath)) {
      return Response.json({ error: 'Forbidden Cloudflare Realtime proxy path' }, { status: 403 });
    }
    const isNewSession = cleanSubpath === 'sessions/new';
    const isSpectator = claims.kind === 'spectator-sfu';
    const member = await deps.rooms.verifyMember(
      claims.roomId,
      isSpectator
        ? isNewSession
          ? { spectatorPid: claims.pid, tokenAttemptId: claims.attemptId, forNewSfuSession: true }
          : { spectatorPid: claims.pid, tokenAttemptId: claims.attemptId, forSfuProxy: true }
        : isNewSession
          ? {
              pid: claims.pid,
              seatGeneration: claims.seatGeneration,
              tokenAttemptId: claims.attemptId,
              forNewSfuSession: true,
            }
          : {
              pid: claims.pid,
              seatGeneration: claims.seatGeneration,
              tokenAttemptId: claims.attemptId,
              forSfuProxy: true,
            },
    );
    if (!member.ok || member.slot === undefined) {
      return Response.json(
        { error: member.reason ?? 'Forbidden SFU membership' },
        { status: member.rateLimited ? 429 : 403 },
      );
    }
    if (
      isSpectator &&
      cleanSubpath !== 'sessions/new' &&
      !/^sessions\/[A-Za-z0-9_-]{4,128}\/(?:tracks\/new|renegotiate)$/.test(cleanSubpath)
    ) {
      const reason =
        cleanSubpath.endsWith('/datachannels/new') || cleanSubpath.endsWith('/datachannels/establish')
          ? 'Spectators cannot open SFU data channels'
          : 'Forbidden Cloudflare Realtime proxy path';
      return Response.json({ error: reason }, { status: 403 });
    }
    const sessionId = extractCfSessionId(subpath);
    const bodyText = await readBody();
    let remoteSessionIds: readonly string[] | undefined;
    if (cleanSubpath.endsWith('/datachannels/new')) {
      const remoteCheck = extractRemoteCfSessionIds(bodyText);
      if (!remoteCheck.ok) {
        return Response.json({ error: remoteCheck.reason ?? 'Forbidden SFU remote session' }, { status: 403 });
      }
      if (remoteCheck.remoteSessionIds.length > 0) remoteSessionIds = remoteCheck.remoteSessionIds;
    } else if (cleanSubpath.endsWith('/tracks/new')) {
      const trackCheck = extractRemoteTrackChecks(bodyText);
      if (!trackCheck.ok) {
        return Response.json({ error: trackCheck.reason ?? 'Forbidden SFU remote session' }, { status: 403 });
      }
      if (isSpectator) {
        if (
          trackCheck.hasSessionDescription ||
          trackCheck.hasPublishTrack ||
          trackCheck.remoteSessionIds.length === 0
        ) {
          return Response.json({ error: 'Spectators cannot publish SFU tracks' }, { status: 403 });
        }
      }
      if (trackCheck.remoteSessionIds.length > 0) remoteSessionIds = trackCheck.remoteSessionIds;
    } else if (isSpectator && cleanSubpath.endsWith('/renegotiate')) {
      const sdpCheck = validateSpectatorRenegotiateSdp(bodyText);
      if (!sdpCheck.ok) {
        return Response.json({ error: sdpCheck.reason ?? 'Forbidden spectator renegotiate SDP' }, { status: 403 });
      }
    }
    const ownerSlot = isSpectator ? -1 : member.slot;
    const ownerGen = claims.kind === 'reconnect' ? claims.seatGeneration : 0;
    if (sessionId !== null) {
      const verifyInput =
        remoteSessionIds !== undefined
          ? { sessionId, pid: claims.pid, slot: ownerSlot, seatGeneration: ownerGen, remoteSessionIds }
          : { sessionId, pid: claims.pid, slot: ownerSlot, seatGeneration: ownerGen };
      const owner = await deps.rooms.verifySfuSessionOwner(claims.roomId, verifyInput);
      if (!owner.ok) return Response.json({ error: owner.reason ?? 'Forbidden SFU session' }, { status: 403 });
    }
    const upstreamResp = await deps.sfuBroker.proxyCloudflareRealtime(subpath, bodyText);
    if (cleanSubpath === 'sessions/new' && upstreamResp.ok) {
      const respText = await upstreamResp.text();
      const createdSessionId = parseCfSessionIdFromResponse(respText);
      if (createdSessionId !== null) {
        const regRes = await deps.rooms.registerSfuSession(claims.roomId, {
          sessionId: createdSessionId,
          slot: ownerSlot,
          pid: claims.pid,
          seatGeneration: ownerGen,
          attemptId: member.attemptId ?? claims.attemptId,
        });
        if (!regRes.ok) {
          await deps.sfuBroker.closeCloudflareRealtimeSession(createdSessionId);
          const fallbackMsg = regRes.rateLimited
            ? 'SFU session allocation rate-limited'
            : 'SFU session registration rejected';
          return Response.json({ error: regRes.reason ?? fallbackMsg }, { status: regRes.rateLimited ? 429 : 409 });
        }
        if (regRes.evictedSessions && regRes.evictedSessions.length > 0) {
          await deps.sfuBroker.closeCloudflareRealtimeSessions(regRes.evictedSessions);
        }
      }
      return new Response(respText, { status: upstreamResp.status, headers: upstreamResp.headers });
    }
    if (cleanSubpath.endsWith('/tracks/new') && upstreamResp.ok && sessionId !== null) {
      const respText = await upstreamResp.text();
      const mids = extractCfTrackMids(respText);
      if (mids.length > 0) {
        await deps.rooms.recordSfuSessionMids(claims.roomId, {
          sessionId,
          pid: claims.pid,
          slot: ownerSlot,
          seatGeneration: ownerGen,
          mids,
        });
      }
      return new Response(respText, { status: upstreamResp.status, headers: upstreamResp.headers });
    }
    return upstreamResp;
  };

  app.post('/api/v2/sfu/cf/:subpath{.+}', (c) =>
    handleCfSfuProxy(
      'POST',
      c.req.param('subpath'),
      c.req.header('authorization'),
      extractClientIp(c.req.header('cf-connecting-ip'), c.req.header('x-forwarded-for')),
      () => c.req.text(),
    ),
  );
  app.put('/api/v2/sfu/cf/:subpath{.+}', (c) =>
    handleCfSfuProxy(
      'PUT',
      c.req.param('subpath'),
      c.req.header('authorization'),
      extractClientIp(c.req.header('cf-connecting-ip'), c.req.header('x-forwarded-for')),
      () => c.req.text(),
    ),
  );
  app.all('*', async (c) => {
    if (!deps.assetsFetcher || (c.req.method !== 'GET' && c.req.method !== 'HEAD'))
      return c.json({ error: 'Not found' }, 404);
    const url = new URL(c.req.url);
    const original = url.pathname;
    if (url.pathname === '/' || url.pathname === '/index.html') url.pathname = '/landing/landing-v2.html';
    else if (url.pathname === '/privacy' || url.pathname === '/privacy/') url.pathname = '/privacy.html';
    else if (url.pathname === '/join' || url.pathname === '/join/') url.pathname = '/join.html';
    else if (url.pathname === '/play' || url.pathname === '/play/' || url.pathname === '/play.html')
      url.pathname = '/play/play-v2.html';
    else if (url.pathname === '/demo' || url.pathname === '/demo/' || url.pathname === '/demo.html')
      url.pathname = '/demo/lab.html';
    return deps.assetsFetcher(url.pathname !== original ? new Request(url.toString(), c.req.raw) : c.req.raw);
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
