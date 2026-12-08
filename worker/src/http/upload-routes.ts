import type { Context, Hono } from 'hono';
import { issueUploadToken, verifyReconnectToken, verifyUploadToken } from '../auth/tokens.ts';
import { evaluateKrecUpload, sessionSaveObjectKey, type EvaluateKrecUploadOptions } from '../r2/lifecycles.ts';
import { UploadTokenBodySchema, type IssuedUploadRecord } from './api-schemas.ts';
import type { WorkerAppDeps } from './worker-bindings.ts';
import { parseStrictJson, validationErrorResponse } from './zod-middleware.ts';

interface MutableEvalKrecOptions {
  hasMismatch: boolean;
  anyContributorWithdrawn: boolean;
  unresolvedFlagged?: boolean;
  receiverSlot?: number;
  segment?: string;
}

export interface EvalKrecBodyInput {
  readonly hasMismatch: boolean;
  readonly anyContributorWithdrawn: boolean;
  readonly unresolvedFlagged?: boolean | undefined;
  readonly receiverSlot?: number | undefined;
  readonly segment?: string | undefined;
}

export interface UploadRoutesConfig {
  readonly app: Hono;
  readonly deps: WorkerAppDeps;
  readonly nowMs: () => number;
  readonly uploadTokenTtlSec: number;
  readonly uploadIdempotencyCache: Map<string, IssuedUploadRecord>;
}

/** Extracts a trimmed Bearer token from an Authorization header. */
export function extractBearerToken(authHeader: string | undefined): string | null {
  const tok = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return tok.length > 0 ? tok : null;
}

/** Builds R2 lifecycle evaluation options scoped to the authenticated seat when training. */
export function buildEvalOptions(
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

/** Evicts expired upload idempotency records once the isolate cache reaches capacity. */
export function pruneExpiredUploadCache(cache: Map<string, IssuedUploadRecord>, nowSec: number): void {
  if (cache.size < 256) return;
  for (const [k, v] of cache.entries()) if (v.expiresAtSec <= nowSec) cache.delete(k);
}

/** Validates a signed upload token and stores an artifact payload into R2. */
export async function handleArtifactUpload(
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

/** Registers `/api/v2/uploads/*` token issuance and artifact PUT routes on the Worker Hono app. */
export function registerUploadRoutes({
  app,
  deps,
  nowMs,
  uploadTokenTtlSec,
  uploadIdempotencyCache,
}: UploadRoutesConfig): void {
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
}
