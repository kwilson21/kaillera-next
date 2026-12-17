import { Gunzip } from 'fflate';
import type { Hono } from 'hono';
import { AttemptIdSchema, Sha256HexSchema } from '../../../shared/protocol/control-schemas.ts';
import { KrecHeaderSchema } from '../../../shared/protocol/krec-schemas.ts';
import { RoomMatchesResponseSchema } from '../../../shared/protocol/match-schemas.ts';
import { RoomIdSchema } from '../../../shared/protocol/room-schemas.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { extractClientIp } from '../auth/client-ip.ts';
import { verifyReconnectToken, verifySpectatorSfuToken, type UploadClaims } from '../auth/tokens.ts';
import { evaluateKrecUpload } from '../r2/lifecycles.ts';
import { isSafeR2Segment } from './admin-d1-shared.ts';
import { isMissingTableMessage, readLimitedBytes } from './observability-schemas.ts';
import {
  getIsolateUploadLimiter,
  lookupWithMissGuard,
  rateLimitResponse,
  type WorkerRouteLimiters,
} from './rate-limit.ts';
import { cleanupRejectedR2Object, persistUploadedArtifact } from './upload-d1-store.ts';
import { extractBearerToken } from './upload-routes.ts';
import type { WorkerAppDeps } from './worker-bindings.ts';

export const KREC_MATCH_UPLOAD_MAX_BYTES = 16 * 1024 * 1024;
export const KREC_MATCH_DECOMPRESSED_MAX_BYTES = 32 * 1024 * 1024;
const UPLOAD_READ_DEADLINE_MS = 15_000;
const GUNZIP_SLICE_BYTES = 64 * 1024;
const ZERO_SHA = '0'.repeat(64);
const KRC1_HEADER_BYTES = 400;
const KNREC_MAGIC = [0x4b, 0x4e, 0x52, 0x45, 0x43, 0x00, 0x00, 0x02] as const;
const LEGACY_KREC_MAGIC = [0x4b, 0x52, 0x45, 0x43, 0x32, 0x00, 0x00, 0x02] as const;
const KNREC_RECORD_BYTES = 11;
const KNREC_CHECKPOINT_BYTES = 12;

const textDecoder = new TextDecoder();

const RmgkMetaSchema = z.object({
  matchId: z.string().min(1).max(128),
  attemptId: AttemptIdSchema,
  romSha256: Sha256HexSchema,
  coreBuildId: Sha256HexSchema.optional(),
  sessionSaveHash: Sha256HexSchema.nullable().optional(),
});

type ParsedKrecMetaResult =
  | {
      readonly ok: true;
      readonly attemptId: number;
      readonly matchId: string;
      readonly romSha256: string;
      readonly coreBuildId: string | undefined;
      readonly sessionSaveHash: string | null | undefined;
    }
  | { readonly ok: false; readonly error: string };

type BoundedGunzipResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly reason: 'too-large' | 'invalid' };

/** Streams gzip bytes through `fflate.Gunzip` enforcing a strict decompressed byte cap. */
export function boundedGunzip(gzBytes: Uint8Array, maxDecompressedBytes: number): BoundedGunzipResult {
  if (gzBytes.byteLength < 10 || gzBytes[0] !== 0x1f || gzBytes[1] !== 0x8b) {
    return { ok: false, reason: 'invalid' };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  let failed = false;
  const gunzip = new Gunzip((chunk) => {
    if (exceeded || failed) return;
    total += chunk.byteLength;
    if (total > maxDecompressedBytes) {
      exceeded = true;
      throw new Error('Decompressed payload exceeds byte cap');
    }
    chunks.push(chunk);
  });
  try {
    for (let off = 0; off < gzBytes.byteLength; off += GUNZIP_SLICE_BYTES) {
      const end = Math.min(gzBytes.byteLength, off + GUNZIP_SLICE_BYTES);
      gunzip.push(gzBytes.subarray(off, end), end === gzBytes.byteLength);
      if (exceeded || failed) break;
    }
  } catch {
    if (!exceeded) failed = true;
  }
  if (exceeded) return { ok: false, reason: 'too-large' };
  if (failed) return { ok: false, reason: 'invalid' };
  const out = new Uint8Array(new ArrayBuffer(total));
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

function matchesMagicAt(bytes: Uint8Array, expected: readonly number[]): boolean {
  if (bytes.byteLength < expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[i] !== expected[i]) return false;
  }
  return true;
}

/** Validates either `KRC1` (`RMGKMETA` trailer) or `KNREC` (`KrecHeader`) replay payloads. */
export function parseUploadedKrecMetadata(rawBytes: Uint8Array): ParsedKrecMetaResult {
  if (rawBytes.byteLength >= KRC1_HEADER_BYTES && textDecoder.decode(rawBytes.subarray(0, 4)) === 'KRC1') {
    const footer = 4 + 8;
    const minTrailer = 6 + 8 + footer;
    if (rawBytes.byteLength < KRC1_HEADER_BYTES + minTrailer) {
      return { ok: false, error: 'KRC1 replay missing RMGKMETA trailer' };
    }
    if (textDecoder.decode(rawBytes.subarray(rawBytes.byteLength - 8)) !== 'RMGKEND1') {
      return { ok: false, error: 'KRC1 replay missing RMGKMETA trailer' };
    }
    const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    const jsonLen = dv.getUint32(rawBytes.byteLength - footer, true);
    if (jsonLen > rawBytes.byteLength - KRC1_HEADER_BYTES - minTrailer) {
      return { ok: false, error: 'Malformed RMGKMETA trailer length' };
    }
    const jsonStart = rawBytes.byteLength - footer - jsonLen;
    const trailerStart = jsonStart - 8 - 6;
    if (
      rawBytes[trailerStart] !== 0x14 ||
      rawBytes[trailerStart + 1] !== 0 ||
      textDecoder.decode(rawBytes.subarray(jsonStart - 8, jsonStart)) !== 'RMGKMETA'
    ) {
      return { ok: false, error: 'Malformed RMGKMETA trailer header' };
    }
    try {
      const parsed = RmgkMetaSchema.safeParse(
        JSON.parse(textDecoder.decode(rawBytes.subarray(jsonStart, jsonStart + jsonLen))),
      );
      if (!parsed.success) return { ok: false, error: 'Invalid RMGKMETA trailer metadata' };
      return {
        ok: true,
        attemptId: parsed.data.attemptId,
        matchId: parsed.data.matchId,
        romSha256: parsed.data.romSha256,
        coreBuildId: parsed.data.coreBuildId,
        sessionSaveHash: parsed.data.sessionSaveHash,
      };
    } catch {
      return { ok: false, error: 'Invalid JSON in RMGKMETA trailer' };
    }
  }

  if (
    rawBytes.byteLength >= 24 &&
    (matchesMagicAt(rawBytes, KNREC_MAGIC) || matchesMagicAt(rawBytes, LEGACY_KREC_MAGIC))
  ) {
    const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    let off = 8;
    const headerLen = dv.getUint32(off, true);
    off += 4;
    if (off + headerLen + 12 > rawBytes.byteLength) return { ok: false, error: 'Truncated KNREC header' };
    try {
      const parsed = KrecHeaderSchema.safeParse(
        JSON.parse(textDecoder.decode(rawBytes.subarray(off, off + headerLen))),
      );
      if (!parsed.success) return { ok: false, error: 'Invalid KNREC header schema' };
      off += headerLen;
      const recordCount = dv.getUint32(off, true);
      off += 4;
      if (off + recordCount * KNREC_RECORD_BYTES + 8 > rawBytes.byteLength) {
        return { ok: false, error: 'Truncated KNREC records' };
      }
      off += recordCount * KNREC_RECORD_BYTES;
      const cpCount = dv.getUint32(off, true);
      off += 4;
      if (off + cpCount * KNREC_CHECKPOINT_BYTES + 4 > rawBytes.byteLength) {
        return { ok: false, error: 'Truncated KNREC checkpoints' };
      }
      off += cpCount * KNREC_CHECKPOINT_BYTES;
      const arrivalLen = dv.getUint32(off, true);
      off += 4;
      if (off + arrivalLen > rawBytes.byteLength) return { ok: false, error: 'Truncated KNREC arrival samples' };
      off += arrivalLen;
      if (off < rawBytes.byteLength) {
        if (off + 4 > rawBytes.byteLength) return { ok: false, error: 'Truncated KNREC marker length' };
        const markerLen = dv.getUint32(off, true);
        if (off + 4 + markerLen !== rawBytes.byteLength) return { ok: false, error: 'Corrupted KNREC markers' };
      }
      return {
        ok: true,
        attemptId: parsed.data.attemptId,
        matchId: parsed.data.matchId,
        romSha256: parsed.data.romSha256,
        coreBuildId: parsed.data.coreBuildId,
        sessionSaveHash: parsed.data.sessionSaveHash,
      };
    } catch {
      return { ok: false, error: 'Malformed KNREC payload' };
    }
  }

  return { ok: false, error: 'Unsupported or corrupted .krec format' };
}

function parsePositiveAttemptId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= 0xffffffff ? n : null;
}

async function cleanupMidFlightUpload(deps: WorkerAppDeps, objectKey: string, nowIso: string): Promise<void> {
  if (deps.db && deps.krecBucket) {
    await cleanupRejectedR2Object(deps.db, deps.krecBucket, objectKey, nowIso);
    try {
      await deps.db.prepare('DELETE FROM krec_artifacts WHERE object_key = ?').bind(objectKey).run();
    } catch (err) {
      if (!(err instanceof Error && isMissingTableMessage(err.message))) throw err;
    }
  } else if (deps.krecBucket) {
    try {
      await deps.krecBucket.delete(objectKey);
    } catch {
      // No D1 delete queue available when D1 is unconfigured
    }
  }
}

function consentOrColdBootMsg(allPlayersConsented: boolean): string {
  return !allPlayersConsented ? 'Player consent withdrawn or missing (D15)' : 'Cold-boot required (D15)';
}

/** Registers room match listing & per-match `.krec` upload/download routes. */
export function registerRoomMatchesRoutes(
  app: Hono,
  deps: WorkerAppDeps,
  nowMs: () => number,
  routeLimiters: WorkerRouteLimiters,
): void {
  const uploadLimiter = deps.uploadLimiter ?? getIsolateUploadLimiter();

  app.get('/api/v2/rooms/:roomId/matches', async (c) => {
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const lookup = await lookupWithMissGuard(
      extractClientIp(c.req.raw.headers, deps.isProd),
      nowMs(),
      routeLimiters,
      () => deps.rooms.getRoomMatches(idCheck.data),
    );
    if (!lookup.ok) return lookup.response;
    return c.json(RoomMatchesResponseSchema.parse({ roomId: idCheck.data, matches: lookup.view }), 200);
  });

  app.post('/api/v2/rooms/:roomId/matches/:attemptId/krec', async (c) => {
    const now = nowMs();
    if (!uploadLimiter.allow(extractClientIp(c.req.raw.headers, deps.isProd), now)) {
      return c.json({ error: 'Upload rate-limited' }, 429);
    }
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const attemptId = parsePositiveAttemptId(c.req.param('attemptId'));
    if (attemptId === null) return c.json({ error: 'Invalid attemptId' }, 400);
    const roomId = idCheck.data;

    const rawToken = extractBearerToken(c.req.header('authorization'));
    if (!rawToken) return c.json({ error: 'Bearer reconnectToken required' }, 401);
    const claims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, Math.floor(now / 1000));
    if (!claims) return c.json({ error: 'Invalid or expired reconnectToken' }, 401);
    if (claims.roomId !== roomId) return c.json({ error: 'Token roomId mismatch' }, 403);

    const member = await deps.rooms.verifyMatchMember(roomId, {
      pid: claims.pid,
      seatGeneration: claims.seatGeneration,
      tokenAttemptId: claims.attemptId,
    });
    if (!member.ok) {
      const status = member.reason === 'Room not found' ? 404 : member.reason === 'Room is closed' ? 409 : 403;
      return c.json({ error: member.reason ?? 'Forbidden' }, status);
    }

    const match = await deps.rooms.getRoomMatch(roomId, attemptId);
    if (!match) return c.json({ error: 'Match not found' }, 404);
    if (match.mode === 'streaming') return c.json({ error: 'Replay upload is unsupported for streaming matches' }, 400);
    if (c.req.header('x-krec-truncated') === '1') {
      return c.json({ error: 'Truncated recording cannot be uploaded as shared replay' }, 400);
    }
    const contentType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/gzip') {
      return c.json({ error: 'Content-Type must be application/gzip' }, 415);
    }
    if (!deps.krecBucket) return c.json({ error: 'R2 upload bucket not configured' }, 503);
    if (!match.allPlayersConsented || !match.coldBoot) {
      return c.json({ error: consentOrColdBootMsg(match.allPlayersConsented) }, 403);
    }
    if (!isSafeR2Segment(match.matchId)) return c.json({ error: 'Invalid matchId path segment' }, 403);

    const read = await readLimitedBytes(
      c.req.raw,
      KREC_MATCH_UPLOAD_MAX_BYTES,
      deps.uploadReadDeadlineMs ?? UPLOAD_READ_DEADLINE_MS,
    );
    if (read.kind === 'timeout') return c.json({ error: 'Upload body read timed out' }, 408);
    if (read.kind === 'too-large') return c.json({ error: 'Payload exceeds 16 MiB limit' }, 413);
    if (read.bytes.byteLength === 0) return c.json({ error: 'Empty upload payload' }, 400);

    const decompressed = boundedGunzip(read.bytes, KREC_MATCH_DECOMPRESSED_MAX_BYTES);
    if (!decompressed.ok) {
      return decompressed.reason === 'too-large'
        ? c.json({ error: 'Decompressed replay exceeds 32 MiB limit' }, 413)
        : c.json({ error: 'Invalid or corrupted gzip payload' }, 400);
    }

    const parsedMeta = parseUploadedKrecMetadata(decompressed.bytes);
    if (!parsedMeta.ok) return c.json({ error: parsedMeta.error }, 400);
    if (parsedMeta.attemptId !== attemptId || parsedMeta.matchId !== match.matchId) {
      return c.json({ error: 'Replay metadata does not match target match/attempt' }, 400);
    }
    if (match.romSha256 !== null && parsedMeta.romSha256 !== match.romSha256) {
      return c.json({ error: 'Replay romSha256 does not match match record' }, 400);
    }

    const evalHeader = {
      schemaVersion: 2 as const,
      lifecycle: 'shared' as const,
      matchId: match.matchId,
      attemptId: match.attemptId,
      coreBuildId: parsedMeta.coreBuildId ?? ZERO_SHA,
      romSha256: parsedMeta.romSha256,
      sessionSaveHash: parsedMeta.sessionSaveHash ?? null,
      delay: Math.max(0, Math.min(12, match.delay)),
      playerCount: Math.max(1, Math.min(4, match.players.length || 1)),
      coldBoot: match.coldBoot,
      allPlayersConsented: match.allPlayersConsented,
      createdAtIso: new Date(now).toISOString(),
    };
    const decision = evaluateKrecUpload(evalHeader, {
      hasMismatch: false,
      anyContributorWithdrawn: !match.allPlayersConsented,
    });
    if (!decision.allowed || !decision.objectKey) {
      return c.json({ error: decision.reason ?? 'Upload lifecycle policy rejected request' }, 403);
    }

    const liveMatch = await deps.rooms.getRoomMatch(roomId, attemptId);
    if (!liveMatch) return c.json({ error: 'Match not found' }, 404);
    if (!liveMatch.allPlayersConsented || !liveMatch.coldBoot) {
      return c.json({ error: consentOrColdBootMsg(liveMatch.allPlayersConsented) }, 403);
    }
    if (liveMatch.krecReady && liveMatch.krecObjectKey) {
      return c.json({ ok: true, objectKey: liveMatch.krecObjectKey, deduplicated: true }, 200);
    }

    await deps.krecBucket.put(decision.objectKey, read.bytes, {
      httpMetadata: { contentType: 'application/gzip' },
      customMetadata: {
        roomId,
        matchId: match.matchId,
        attemptId: String(attemptId),
        slot: String(member.slot ?? 0),
        lifecycle: 'shared',
      },
    });

    if (deps.db) {
      const expiresAtIso = new Date(now + decision.retentionDays * 86_400_000).toISOString();
      const claimsForD1: UploadClaims = {
        kind: 'upload',
        roomId,
        matchId: match.matchId,
        attemptId,
        slot: member.slot ?? 0,
        pid: claims.pid,
        seatGeneration: claims.seatGeneration,
        artifactKind: 'shared',
        lifecycle: 'shared',
        r2Key: decision.objectKey,
        sessionSaveKey: null,
        sessionSaveHash: evalHeader.sessionSaveHash,
        coreBuildId: evalHeader.coreBuildId,
        romSha256: evalHeader.romSha256,
        coldBoot: match.coldBoot,
        allPlayersConsented: match.allPlayersConsented,
        expiresAtIso,
        idempotencyKey: `match-krec-${match.matchId}-${attemptId}`,
        maxBytes: KREC_MATCH_UPLOAD_MAX_BYTES,
        exp: Math.floor(now / 1000) + 900,
      };
      const persisted = await persistUploadedArtifact({
        db: deps.db,
        bucket: deps.krecBucket,
        claims: claimsForD1,
        sizeBytes: read.bytes.byteLength,
        nowMs: now,
      });
      if (!persisted.persisted) return c.json({ error: persisted.error }, persisted.status);
    }

    const postMatch = await deps.rooms.getRoomMatch(roomId, attemptId);
    if (!postMatch || !postMatch.allPlayersConsented || !postMatch.coldBoot) {
      await cleanupMidFlightUpload(deps, decision.objectKey, new Date(now).toISOString());
      return postMatch
        ? c.json({ error: consentOrColdBootMsg(postMatch.allPlayersConsented) }, 403)
        : c.json({ error: 'Match not found' }, 404);
    }

    const marked = await deps.rooms.markMatchKrecUploaded(roomId, attemptId, decision.objectKey);
    if (!marked.ok) {
      await cleanupMidFlightUpload(deps, decision.objectKey, new Date(now).toISOString());
      if (marked.rejected === 'not-found') return c.json({ error: 'Match not found' }, 404);
      return c.json({ error: consentOrColdBootMsg(marked.rejected === 'cold-boot') }, 403);
    }
    if (marked.deduplicated) return c.json({ ok: true, objectKey: marked.objectKey, deduplicated: true }, 200);
    return c.json({ ok: true, objectKey: decision.objectKey, sizeBytes: read.bytes.byteLength }, 201);
  });

  app.get('/api/v2/rooms/:roomId/matches/:attemptId/krec', async (c) => {
    const now = nowMs();
    const readVerdict = routeLimiters.publicRead.allowWithRetry(extractClientIp(c.req.raw.headers, deps.isProd), now);
    if (!readVerdict.allowed) return rateLimitResponse(readVerdict.retryAfterSec);

    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const attemptId = parsePositiveAttemptId(c.req.param('attemptId'));
    if (attemptId === null) return c.json({ error: 'Invalid attemptId' }, 400);
    const roomId = idCheck.data;

    const rawToken = extractBearerToken(c.req.header('authorization'));
    if (!rawToken) return c.json({ error: 'Bearer token required' }, 401);
    const nowSec = Math.floor(now / 1000);
    const reconnectClaims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, nowSec);
    const spectatorClaims =
      reconnectClaims === null ? await verifySpectatorSfuToken(rawToken, deps.tokenSigningSecret, nowSec) : null;
    if (!reconnectClaims && !spectatorClaims) return c.json({ error: 'Invalid or expired auth token' }, 401);
    const claimRoomId = reconnectClaims ? reconnectClaims.roomId : spectatorClaims!.roomId;
    if (claimRoomId !== roomId) return c.json({ error: 'Token roomId mismatch' }, 403);

    const member = reconnectClaims
      ? await deps.rooms.verifyMatchMember(roomId, {
          pid: reconnectClaims.pid,
          seatGeneration: reconnectClaims.seatGeneration,
          tokenAttemptId: reconnectClaims.attemptId,
        })
      : await deps.rooms.verifyMatchMember(roomId, {
          spectatorPid: spectatorClaims!.pid,
          tokenAttemptId: spectatorClaims!.attemptId,
        });
    if (!member.ok) {
      const status = member.reason === 'Room not found' ? 404 : member.reason === 'Room is closed' ? 409 : 403;
      return c.json({ error: member.reason ?? 'Forbidden' }, status);
    }

    const match = await deps.rooms.getRoomMatch(roomId, attemptId);
    if (!match || !match.krecReady || !match.krecObjectKey) {
      return c.json({ error: match?.krecReason ?? 'Replay artifact not available' }, 404);
    }
    if (!deps.krecBucket) return c.json({ error: 'R2 upload bucket not configured' }, 503);

    const obj = await deps.krecBucket.get(match.krecObjectKey);
    if (!obj) return c.json({ error: 'Replay artifact not found or expired' }, 404);
    if (obj.size !== undefined && obj.size > KREC_MATCH_UPLOAD_MAX_BYTES) {
      return c.json({ error: 'Stored replay exceeds size limit' }, 422);
    }
    if (typeof obj.arrayBuffer !== 'function') return c.json({ error: 'Replay object unreadable' }, 500);
    const gzBytes = new Uint8Array(await obj.arrayBuffer());
    if (gzBytes.byteLength > KREC_MATCH_UPLOAD_MAX_BYTES) {
      return c.json({ error: 'Stored replay exceeds size limit' }, 422);
    }

    const decompressed = boundedGunzip(gzBytes, KREC_MATCH_DECOMPRESSED_MAX_BYTES);
    if (!decompressed.ok) {
      return c.json(
        { error: decompressed.reason === 'too-large' ? 'Decompressed replay exceeds size limit' : 'Corrupted replay' },
        422,
      );
    }
    const safeName = (match.matchId.replace(/[^A-Za-z0-9._-]/g, '_') || 'replay').slice(0, 96);
    return new Response(decompressed.bytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${safeName}.krec"`,
      },
    });
  });
}
