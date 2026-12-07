import '../../shared/zod-jitless.ts';
import { Hono, type Context } from 'hono';
import { LobbyListResponseSchema, RoomIdSchema, RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { AdminAuthGuard, isAllowedWsOrigin, sanitizeUserText } from './auth/admin.ts';
import { assertValidSecrets, issueUploadToken, verifyReconnectToken, verifyUploadToken } from './auth/tokens.ts';
import { createCloudflareCronDeps } from './cron/cf-adapters.ts';
import { dispatchScheduledCron, type CronDispatchDeps } from './cron/handlers.ts';
import { LobbyDO, LobbyDOController } from './do/lobby-do.ts';
import { RoomAlreadyExistsError, RoomDO, RoomDOController } from './do/room-do.ts';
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
  resetIsolateCachesForTest,
  type CloudflareWorkerEnv,
  type ExecutionContextLike,
  type ScheduledControllerLike,
  type WorkerAppDeps,
} from './http/worker-bindings.ts';
import { parseStrictJson, validationErrorResponse } from './http/zod-middleware.ts';
import { evaluateKrecUpload, sessionSaveObjectKey, type EvaluateKrecUploadOptions } from './r2/lifecycles.ts';
import type { IssueSfuGrantOptions } from './sfu/provider.ts';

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

function extractBearerToken(authHeader: string | undefined): string | null {
  const tok = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return tok.length > 0 ? tok : null;
}

interface MutableEvalKrecOptions {
  hasMismatch: boolean;
  anyContributorWithdrawn: boolean;
  unresolvedFlagged?: boolean;
  receiverSlot?: number;
  segment?: string;
}

interface EvalKrecBodyInput {
  readonly hasMismatch: boolean;
  readonly anyContributorWithdrawn: boolean;
  readonly unresolvedFlagged?: boolean | undefined;
  readonly receiverSlot?: number | undefined;
  readonly segment?: string | undefined;
}

function buildEvalOptions(
  body: EvalKrecBodyInput,
  authoritativeSlot: number,
  lifecycle: 'diagnostics' | 'training' | 'shared',
): EvaluateKrecUploadOptions {
  const opts: MutableEvalKrecOptions = {
    hasMismatch: body.hasMismatch,
    anyContributorWithdrawn: body.anyContributorWithdrawn,
  };
  if (body.unresolvedFlagged !== undefined) opts.unresolvedFlagged = body.unresolvedFlagged;
  if (lifecycle === 'training') opts.receiverSlot = authoritativeSlot;
  else if (body.receiverSlot !== undefined) opts.receiverSlot = body.receiverSlot;
  if (body.segment !== undefined) opts.segment = body.segment;
  return opts;
}

function pruneExpiredUploadCache(cache: Map<string, IssuedUploadRecord>, nowSec: number): void {
  if (cache.size < 256) return;
  for (const [k, v] of cache.entries()) if (v.expiresAtSec <= nowSec) cache.delete(k);
}

async function handleArtifactUpload(
  c: Context,
  deps: WorkerAppDeps,
  nowMs: () => number,
  pathKeyParam: string | null,
): Promise<Response> {
  const rawToken = extractBearerToken(c.req.header('authorization'));
  if (!rawToken) return c.json({ error: 'Bearer upload token required' }, 401);

  const nowSec = Math.floor(nowMs() / 1000);
  const claims = await verifyUploadToken(rawToken, deps.tokenSigningSecret, nowSec);
  if (!claims) return c.json({ error: 'Invalid or expired upload token' }, 401);

  if (!claims.r2Key || !claims.lifecycle) {
    return c.json({ error: 'Upload token missing r2Key or lifecycle scope' }, 403);
  }
  if (!claims.r2Key.startsWith(`${claims.lifecycle}/`) || claims.r2Key.includes('..')) {
    return c.json({ error: 'Invalid upload token r2Key scope' }, 403);
  }
  if (pathKeyParam !== null) {
    let decodedKey: string;
    try {
      decodedKey = decodeURIComponent(pathKeyParam);
    } catch {
      return c.json({ error: 'Malformed upload key path' }, 400);
    }
    if (decodedKey !== claims.r2Key) {
      return c.json({ error: 'Upload key does not match signed token' }, 403);
    }
  }
  if (!deps.krecBucket) {
    return c.json({ error: 'R2 upload bucket not configured' }, 503);
  }

  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader !== undefined) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > claims.maxBytes) {
      return c.json({ error: 'Payload exceeds upload token maxBytes' }, 413);
    }
  }

  const rawBytes = new Uint8Array(await c.req.raw.arrayBuffer());
  if (rawBytes.byteLength === 0) {
    return c.json({ error: 'Empty upload payload' }, 400);
  }
  if (rawBytes.byteLength > claims.maxBytes) {
    return c.json({ error: 'Payload exceeds upload token maxBytes' }, 413);
  }

  await deps.krecBucket.put(claims.r2Key, rawBytes, {
    httpMetadata: { contentType: c.req.header('content-type') ?? 'application/gzip' },
    customMetadata: {
      roomId: claims.roomId,
      matchId: claims.matchId,
      attemptId: String(claims.attemptId),
      slot: String(claims.slot),
      lifecycle: claims.lifecycle,
      idempotencyKey: claims.idempotencyKey,
    },
  });

  return c.json(
    {
      ok: true,
      objectKey: claims.r2Key,
      sizeBytes: rawBytes.byteLength,
      lifecycle: claims.lifecycle,
    },
    201,
  );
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
      });
    } else if (body.spectatorPid !== undefined) {
      member = await deps.rooms.verifyMember(body.roomId, { spectatorPid: body.spectatorPid });
    } else {
      return c.json({ error: 'Valid reconnectToken or room membership required' }, 401);
    }

    if (!member.ok || !member.role || member.slot === undefined || member.attemptId === undefined) {
      if (member.reason === 'Room not found') return c.json({ error: member.reason }, 404);
      if (member.reason === 'Room is closed' || member.reason === 'Stale attempt token') {
        return c.json({ error: member.reason }, 409);
      }
      return c.json({ error: member.reason ?? 'Forbidden SFU membership' }, 403);
    }

    const grantOpts: IssueSfuGrantOptions =
      body.preferredProvider !== undefined ? { preferredProvider: body.preferredProvider, nowSec } : { nowSec };

    try {
      const grant = await deps.sfuBroker.issueGrant(
        { roomId: body.roomId, attemptId: member.attemptId, slot: member.slot, role: member.role },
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
    const nowSec = Math.floor(nowMs() / 1000);

    const rawToken = body.reconnectToken ?? extractBearerToken(c.req.header('authorization'));
    if (!rawToken) return c.json({ error: 'Valid reconnectToken required' }, 401);

    const claims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, nowSec);
    if (!claims) return c.json({ error: 'Invalid or expired reconnectToken' }, 401);
    if (claims.roomId !== body.roomId) return c.json({ error: 'Token roomId mismatch' }, 403);
    if (body.seatGeneration !== undefined && body.seatGeneration !== claims.seatGeneration) {
      return c.json({ error: 'Seat has been reassigned' }, 409);
    }

    const scope = await deps.rooms.validateUploadScope(
      body.roomId,
      body.slot !== undefined
        ? {
            pid: claims.pid,
            seatGeneration: claims.seatGeneration,
            attemptId: body.header.attemptId,
            tokenAttemptId: claims.attemptId,
            slot: body.slot,
          }
        : {
            pid: claims.pid,
            seatGeneration: claims.seatGeneration,
            attemptId: body.header.attemptId,
            tokenAttemptId: claims.attemptId,
          },
    );
    if (!scope.ok || scope.slot === undefined || scope.seatGeneration === undefined || scope.attemptId === undefined) {
      const status = scope.reason === 'Slot does not match authenticated seat' ? 403 : 409;
      return c.json({ error: scope.reason ?? 'Upload scope invalid' }, status);
    }

    if (scope.romSha256 !== null && scope.romSha256 !== undefined && body.header.romSha256 !== scope.romSha256) {
      return c.json({ error: 'ROM hash does not match active room attempt' }, 409);
    }
    if (body.header.lifecycle === 'training' && body.receiverSlot !== undefined && body.receiverSlot !== scope.slot) {
      return c.json({ error: 'receiverSlot must match authenticated seat' }, 403);
    }

    const authoritativeHeader = {
      ...body.header,
      attemptId: scope.attemptId,
      romSha256: scope.romSha256 ?? body.header.romSha256,
      allPlayersConsented: body.header.allPlayersConsented && Boolean(scope.captureAllowed),
    };
    const decision = evaluateKrecUpload(
      authoritativeHeader,
      buildEvalOptions(body, scope.slot, authoritativeHeader.lifecycle),
    );
    if (!decision.allowed || !decision.objectKey) {
      return c.json({ error: decision.reason ?? 'Upload lifecycle policy rejected request' }, 403);
    }

    const cacheKey = `${body.roomId}:${claims.pid}:${body.idempotencyKey}`;
    const fingerprint = JSON.stringify({
      roomId: body.roomId,
      pid: claims.pid,
      matchId: authoritativeHeader.matchId,
      attemptId: scope.attemptId,
      slot: scope.slot,
      seatGeneration: scope.seatGeneration,
      lifecycle: authoritativeHeader.lifecycle,
      objectKey: decision.objectKey,
      maxBytes: body.maxBytes,
    });
    const existing = uploadIdempotencyCache.get(cacheKey);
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

    pruneExpiredUploadCache(uploadIdempotencyCache, nowSec);
    const expiresAtSec = nowSec + uploadTokenTtlSec;
    const token = await issueUploadToken(
      {
        kind: 'upload',
        roomId: body.roomId,
        matchId: authoritativeHeader.matchId,
        attemptId: scope.attemptId,
        slot: scope.slot,
        artifactKind: authoritativeHeader.lifecycle,
        lifecycle: authoritativeHeader.lifecycle,
        r2Key: decision.objectKey,
        idempotencyKey: body.idempotencyKey,
        maxBytes: body.maxBytes,
        exp: expiresAtSec,
      },
      deps.tokenSigningSecret,
    );
    const sessionSaveKey = authoritativeHeader.sessionSaveHash
      ? sessionSaveObjectKey(authoritativeHeader.lifecycle, authoritativeHeader.sessionSaveHash)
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

  app.put('/api/v2/uploads', async (c) => handleArtifactUpload(c, deps, nowMs, null));
  app.put('/api/v2/uploads/:key{.+}', async (c) => handleArtifactUpload(c, deps, nowMs, c.req.param('key')));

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

  app.post('/api/v2/sfu/cf/:subpath{.+}', async (c) => {
    const raw = extractBearerToken(c.req.header('authorization'));
    const claims = raw ? await verifyReconnectToken(raw, deps.tokenSigningSecret, Math.floor(nowMs() / 1000)) : null;
    if (!claims) return c.json({ error: 'Valid reconnectToken required' }, 401);
    const member = await deps.rooms.verifyMember(claims.roomId, {
      pid: claims.pid,
      seatGeneration: claims.seatGeneration,
      tokenAttemptId: claims.attemptId,
    });
    if (!member.ok) return c.json({ error: member.reason ?? 'Forbidden SFU membership' }, 403);
    return deps.sfuBroker.proxyCloudflareRealtime(c.req.param('subpath'), await c.req.text());
  });
  app.all('*', async (c) => {
    if (!deps.assetsFetcher || (c.req.method !== 'GET' && c.req.method !== 'HEAD'))
      return c.json({ error: 'Not found' }, 404);
    const url = new URL(c.req.url);
    if (url.pathname === '/') url.pathname = '/lobby/lobby-v2.html';
    return deps.assetsFetcher(
      url.pathname === '/lobby/lobby-v2.html' ? new Request(url.toString(), c.req.raw) : c.req.raw,
    );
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
