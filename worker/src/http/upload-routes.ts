import type { Context, Hono } from 'hono';
import { extractClientIp } from '../auth/client-ip.ts';
import { issueUploadToken, verifyReconnectToken, verifyUploadToken, type UploadClaims } from '../auth/tokens.ts';
import { evaluateKrecUpload, sessionSaveObjectKey, type EvaluateKrecUploadOptions } from '../r2/lifecycles.ts';
import { UploadTokenBodySchema, type IssuedUploadRecord } from './api-schemas.ts';
import { isSafeR2Segment } from './admin-d1-shared.ts';
import { isMissingTableMessage, readLimitedBytes } from './observability-schemas.ts';
import { getIsolateUploadLimiter } from './rate-limit.ts';
import { RECEIPT_RE, hashTrainingReceipt } from './training-routes.ts';
import type { WorkerAppDeps } from './worker-bindings.ts';
import { parseStrictJson, validationErrorResponse } from './zod-middleware.ts';

const SESSION_SAVE_MAX_BYTES = 512 * 1024;
const UPLOAD_READ_DEADLINE_MS = 15_000;
const MAX_IDEMPOTENCY_ENTRIES = 4096;
const ZERO_SHA = '0'.repeat(64);

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < digest.byteLength; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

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

/** Evicts expired and oldest upload idempotency records to enforce bounded isolate cache size. */
export function pruneExpiredUploadCache(cache: Map<string, IssuedUploadRecord>, nowSec: number): void {
  if (cache.size < 256) return;
  for (const [k, v] of cache.entries()) if (v.expiresAtSec <= nowSec) cache.delete(k);
  while (cache.size >= MAX_IDEMPOTENCY_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function isLiveUploadConsentValid(deps: WorkerAppDeps, claims: UploadClaims): Promise<boolean> {
  if (claims.lifecycle !== 'training' && claims.lifecycle !== 'shared') return true;
  if (claims.lifecycle === 'training' && claims.contributorId && deps.db) {
    try {
      const rowRes = await deps.db
        .prepare('SELECT notice_version FROM training_consent WHERE contributor_id = ?')
        .bind(claims.contributorId)
        .all();
      const nv = rowRes.results[0]?.['notice_version'];
      if (typeof nv !== 'number') return false;
    } catch (err) {
      if (!(err instanceof Error && isMissingTableMessage(err.message))) throw err;
    }
  }
  if (claims.pid && claims.seatGeneration !== undefined) {
    const liveScope = await deps.rooms.validateUploadScope(claims.roomId, {
      pid: claims.pid,
      seatGeneration: claims.seatGeneration,
      attemptId: claims.attemptId,
      slot: claims.slot,
    });
    return (
      liveScope.ok &&
      Boolean(liveScope.captureAllowed) &&
      Boolean(liveScope.allAttemptConsented) &&
      !liveScope.anyContributorWithdrawn
    );
  }
  const rv = await deps.rooms.getRoomView(claims.roomId);
  const seats = rv ? rv.seats.filter((s) => s.pid !== null) : [];
  return (
    rv !== null &&
    rv.state !== 'closed' &&
    rv.attemptId === claims.attemptId &&
    rv.captureAllowed &&
    !rv.anyContributorWithdrawn &&
    seats.length > 0 &&
    seats.every((s) => s.trainingConsent === 'consented')
  );
}

/** Validates a signed upload token and stores an artifact payload into R2. */
export async function handleArtifactUpload(
  c: Context,
  deps: WorkerAppDeps,
  nowMs: () => number,
  pathKeyParam: string | null,
): Promise<Response> {
  const uploadLimiter = deps.uploadLimiter ?? getIsolateUploadLimiter();
  if (!uploadLimiter.allow(extractClientIp(c.req.raw.headers, deps.isProd), nowMs())) {
    return c.json({ error: 'Upload rate-limited' }, 429);
  }
  const rawToken = extractBearerToken(c.req.header('authorization'));
  if (!rawToken) return c.json({ error: 'Bearer upload token required' }, 401);

  const now = nowMs();
  const nowSec = Math.floor(now / 1000);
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
  if (!(await isLiveUploadConsentValid(deps, claims))) {
    return c.json({ error: 'Player consent withdrawn or attempt consent check failed' }, 403);
  }

  const read = await readLimitedBytes(c.req.raw, claims.maxBytes, deps.uploadReadDeadlineMs ?? UPLOAD_READ_DEADLINE_MS);
  if (read.kind === 'timeout') {
    return c.json({ error: 'Upload body read timed out' }, 408);
  }
  if (read.kind === 'too-large') {
    return c.json({ error: 'Payload exceeds upload token maxBytes' }, 413);
  }
  const rawBytes = read.bytes;
  if (rawBytes.byteLength === 0) {
    return c.json({ error: 'Empty upload payload' }, 400);
  }
  if (claims.artifactKind === 'session-save') {
    if (!claims.sessionSaveHash) {
      return c.json({ error: 'Signed session-save token missing sessionSaveHash' }, 400);
    }
    const actualHash = await sha256Hex(rawBytes);
    if (actualHash !== claims.sessionSaveHash) {
      return c.json({ error: 'Uploaded session-save SHA-256 does not match signed token' }, 400);
    }
  }
  // Re-verify live consent after reading & hashing the stream so withdrawals during transit never land in R2/D1.
  if (!(await isLiveUploadConsentValid(deps, claims))) {
    return c.json({ error: 'Player consent withdrawn or attempt consent check failed' }, 403);
  }

  await deps.krecBucket.put(claims.r2Key, rawBytes, {
    httpMetadata: { contentType: 'application/gzip' },
    customMetadata: {
      roomId: claims.roomId,
      matchId: claims.matchId,
      attemptId: String(claims.attemptId),
      slot: String(claims.slot),
      lifecycle: claims.lifecycle,
      idempotencyKey: claims.idempotencyKey,
    },
  });

  if (deps.db && claims.artifactKind !== 'session-save') {
    const nowIso = new Date(now).toISOString();
    const expiresAt = claims.expiresAtIso ?? new Date(now + 7 * 86_400_000).toISOString();
    try {
      const insertRes = await deps.db
        .prepare(
          `INSERT INTO krec_artifacts (
             artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key,
             core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(object_key) DO UPDATE SET
             size_bytes = excluded.size_bytes,
             session_save_key = COALESCE(excluded.session_save_key, krec_artifacts.session_save_key),
             expires_at = CASE
               WHEN excluded.expires_at > krec_artifacts.expires_at THEN excluded.expires_at
               ELSE krec_artifacts.expires_at
             END
           RETURNING artifact_id`,
        )
        .bind(
          crypto.randomUUID(),
          claims.matchId,
          claims.attemptId,
          claims.lifecycle,
          claims.r2Key,
          claims.sessionSaveKey ?? null,
          claims.coreBuildId ?? ZERO_SHA,
          claims.romSha256 ?? ZERO_SHA,
          rawBytes.byteLength,
          claims.coldBoot ? 1 : 0,
          claims.allPlayersConsented ? 1 : 0,
          nowIso,
          expiresAt,
        )
        .all();
      const insertedId =
        typeof insertRes.results[0]?.['artifact_id'] === 'string' ? insertRes.results[0]['artifact_id'] : '';
      if (claims.contributorId && claims.lifecycle === 'training' && insertedId) {
        await deps.db
          .prepare('INSERT OR IGNORE INTO krec_artifact_subjects (artifact_id, contributor_id) VALUES (?, ?)')
          .bind(insertedId, claims.contributorId)
          .run();
      }
    } catch (err) {
      if (!(err instanceof Error && isMissingTableMessage(err.message))) throw err;
    }
  }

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
  const uploadLimiter = deps.uploadLimiter ?? getIsolateUploadLimiter();
  app.post('/api/v2/uploads/token', async (c) => {
    const now = nowMs();
    if (!uploadLimiter.allow(extractClientIp(c.req.raw.headers, deps.isProd), now)) {
      return c.json({ error: 'Upload token rate-limited' }, 429);
    }
    const parsed = await parseStrictJson(c.req.raw, UploadTokenBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const body = parsed.data;
    const nowSec = Math.floor(now / 1000);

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
    if (!isSafeR2Segment(body.header.matchId)) {
      return c.json({ error: 'Invalid matchId path segment' }, 403);
    }
    const expectedMatchPrefix = `${body.roomId}-${scope.attemptId}`;
    if (body.header.matchId !== expectedMatchPrefix && !body.header.matchId.startsWith(`${expectedMatchPrefix}-`)) {
      return c.json({ error: 'matchId does not match authenticated room attempt' }, 403);
    }
    if (
      scope.sessionSaveHash !== null &&
      scope.sessionSaveHash !== undefined &&
      body.header.sessionSaveHash !== scope.sessionSaveHash
    ) {
      return c.json({ error: 'sessionSaveHash does not match active room attempt' }, 403);
    }
    if (body.header.lifecycle === 'training' && body.receiverSlot !== undefined && body.receiverSlot !== scope.slot) {
      return c.json({ error: 'receiverSlot must match authenticated seat' }, 403);
    }

    let contributorId: string | undefined;
    const rawTrainingReceipt = body.trainingReceipt ?? c.req.header('x-training-consent-receipt') ?? null;
    if (body.header.lifecycle === 'training' && rawTrainingReceipt !== null) {
      if (!RECEIPT_RE.test(rawTrainingReceipt)) {
        return c.json({ error: 'Invalid training consent receipt' }, 403);
      }
      if (deps.db) {
        const receiptHash = await hashTrainingReceipt(rawTrainingReceipt);
        try {
          const consentRes = await deps.db
            .prepare('SELECT contributor_id, notice_version FROM training_consent WHERE receipt_hash = ?')
            .bind(receiptHash)
            .all();
          const consentRow = consentRes.results[0];
          if (
            !consentRow ||
            typeof consentRow['contributor_id'] !== 'string' ||
            typeof consentRow['notice_version'] !== 'number'
          ) {
            return c.json({ error: 'Training consent is not active or has been withdrawn' }, 403);
          }
          contributorId = consentRow['contributor_id'];
        } catch (err) {
          if (isMissingTableMessage(err instanceof Error ? err.message : String(err))) {
            return c.json({ error: 'Training consent storage unavailable' }, 503);
          }
          throw err;
        }
      }
    }

    const needsConsentCheck = body.header.lifecycle === 'training' || body.header.lifecycle === 'shared';
    const roomView = needsConsentCheck ? await deps.rooms.getRoomView(body.roomId) : null;
    if (needsConsentCheck && !roomView) {
      return c.json({ error: 'Room view unavailable for consent verification' }, 403);
    }
    const occupiedSeats = roomView ? roomView.seats.filter((s) => s.pid !== null) : [];
    const scopeConsented = scope.allAttemptConsented ?? true;
    const allSeatedConsented = !needsConsentCheck
      ? true
      : scopeConsented && occupiedSeats.length > 0 && occupiedSeats.every((s) => s.trainingConsent === 'consented');
    const roomWithdrawn = Boolean(
      scope.anyContributorWithdrawn ||
      roomView?.anyContributorWithdrawn ||
      occupiedSeats.some((s) => s.trainingConsent === 'withdrawn'),
    );
    const authoritativeHeader = {
      ...body.header,
      attemptId: scope.attemptId,
      romSha256: scope.romSha256 ?? body.header.romSha256,
      allPlayersConsented:
        body.header.allPlayersConsented && Boolean(scope.captureAllowed) && allSeatedConsented && !roomWithdrawn,
    };
    const evalOpts = buildEvalOptions(
      { ...body, anyContributorWithdrawn: body.anyContributorWithdrawn || roomWithdrawn },
      scope.slot,
      authoritativeHeader.lifecycle,
    );
    const decision = evaluateKrecUpload(authoritativeHeader, evalOpts);
    if (!decision.allowed || !decision.objectKey) {
      return c.json({ error: decision.reason ?? 'Upload lifecycle policy rejected request' }, 403);
    }

    const isSessionSave = body.artifactKind === 'session-save';
    if (isSessionSave) {
      if (authoritativeHeader.lifecycle !== 'diagnostics' && authoritativeHeader.lifecycle !== 'shared') {
        return c.json({ error: 'session-save upload is only valid for diagnostics/ or shared/ lifecycles' }, 400);
      }
      if (!authoritativeHeader.sessionSaveHash) {
        return c.json({ error: 'session-save upload requires non-null header.sessionSaveHash' }, 400);
      }
      if (body.maxBytes > SESSION_SAVE_MAX_BYTES) {
        return c.json({ error: 'session-save maxBytes must be <= 512 KiB' }, 400);
      }
    }

    const sessionSaveKey = authoritativeHeader.sessionSaveHash
      ? sessionSaveObjectKey(authoritativeHeader.lifecycle, authoritativeHeader.sessionSaveHash)
      : null;
    const targetObjectKey = isSessionSave && sessionSaveKey ? sessionSaveKey : decision.objectKey;

    const cacheKey = `${body.roomId}:${claims.pid}:${body.idempotencyKey}`;
    const fingerprint = JSON.stringify({
      roomId: body.roomId,
      pid: claims.pid,
      matchId: authoritativeHeader.matchId,
      attemptId: scope.attemptId,
      slot: scope.slot,
      seatGeneration: scope.seatGeneration,
      lifecycle: authoritativeHeader.lifecycle,
      artifactKind: isSessionSave ? 'session-save' : authoritativeHeader.lifecycle,
      objectKey: targetObjectKey,
      sessionSaveHash: authoritativeHeader.sessionSaveHash,
      contributorId: contributorId ?? null,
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
    const artifactExpiresAtIso = new Date(now + decision.retentionDays * 86_400_000).toISOString();
    const uploadClaims: UploadClaims = {
      kind: 'upload',
      roomId: body.roomId,
      matchId: authoritativeHeader.matchId,
      attemptId: scope.attemptId,
      slot: scope.slot,
      pid: claims.pid,
      seatGeneration: scope.seatGeneration,
      artifactKind: isSessionSave ? 'session-save' : authoritativeHeader.lifecycle,
      lifecycle: authoritativeHeader.lifecycle,
      r2Key: targetObjectKey,
      sessionSaveKey,
      sessionSaveHash: authoritativeHeader.sessionSaveHash,
      coreBuildId: authoritativeHeader.coreBuildId,
      romSha256: authoritativeHeader.romSha256,
      coldBoot: authoritativeHeader.coldBoot,
      allPlayersConsented: authoritativeHeader.allPlayersConsented,
      expiresAtIso: artifactExpiresAtIso,
      idempotencyKey: body.idempotencyKey,
      maxBytes: body.maxBytes,
      exp: expiresAtSec,
    };
    if (contributorId !== undefined) uploadClaims.contributorId = contributorId;
    const token = await issueUploadToken(uploadClaims, deps.tokenSigningSecret);

    uploadIdempotencyCache.set(cacheKey, {
      fingerprint,
      token,
      objectKey: targetObjectKey,
      retentionDays: decision.retentionDays,
      sessionSaveKey,
      expiresAtSec,
    });

    return c.json(
      { token, objectKey: targetObjectKey, retentionDays: decision.retentionDays, sessionSaveKey, expiresAtSec },
      200,
    );
  });

  app.put('/api/v2/uploads', async (c) => handleArtifactUpload(c, deps, nowMs, null));
  app.put('/api/v2/uploads/:key{.+}', async (c) => handleArtifactUpload(c, deps, nowMs, c.req.param('key')));
}
