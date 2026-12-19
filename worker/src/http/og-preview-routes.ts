import type { Context, Hono } from 'hono';
import { RoomIdSchema } from '../../../shared/protocol/room-schemas.ts';
import { extractClientIp } from '../auth/client-ip.ts';
import { verifyReconnectToken } from '../auth/tokens.ts';
import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlValue } from '../do/do-schema.ts';
import type { LobbyDirectoryAdapter, RoomDirectoryAdapter } from './api-schemas.ts';
import { SlidingWindowLimiter, getIsolateRoomLookupLimiter } from './rate-limit.ts';
import { extractBearerToken } from './upload-routes.ts';

export const OG_FRAME_MAX_BYTES = 50 * 1024;
export const OG_FRAME_MAX_W = 640;
export const OG_FRAME_MAX_H = 480;
export const OG_FRAME_READ_DEADLINE_MS = 5_000;
export const OG_UPLOAD_IP_MAX_PER_MINUTE = 30;
export const OG_UPLOAD_ROOM_MAX_PER_MINUTE = 20;
export const OG_UPLOAD_GLOBAL_MAX_PER_MINUTE = 120;
const QUOTA_WINDOW_MS = 60_000;

export interface JpegDimensions {
  readonly width: number;
  readonly height: number;
}

export interface OgPreviewRouteDeps {
  readonly tokenSigningSecret: string;
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly rooms: Pick<RoomDirectoryAdapter, 'validateUploadScope' | 'getRoomView'>;
  readonly lobby?: Pick<LobbyDirectoryAdapter, 'noteRoomFrame'> | undefined;
  readonly ipHashSalt?: string;
  readonly db?: D1DatabaseLike;
  readonly ogPreviewsBucket?: R2BucketLike;
  readonly roomLookupLimiter?: SlidingWindowLimiter;
  readonly frameReadDeadlineMs?: number;
  readonly ogUploadIpMaxPerMin?: number;
  readonly ogUploadRoomMaxPerMin?: number;
  readonly ogUploadGlobalMaxPerMin?: number;
}

type BytesRead =
  | { readonly kind: 'ok'; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'timeout' };

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  let out = '';
  for (const b of new Uint8Array(digest)) out += b.toString(16).padStart(2, '0');
  return out;
}

function asPositiveInt(val: SqlValue | undefined): number {
  if (typeof val === 'number' && Number.isInteger(val)) return val;
  if (typeof val === 'string' && /^\d+$/.test(val)) return Number.parseInt(val, 10);
  return 0;
}

async function consumeOgQuotaBucket(
  db: D1DatabaseLike,
  bucketKey: string,
  windowId: number,
  maxHits: number,
): Promise<boolean> {
  try {
    const { results } = await db
      .prepare(
        `INSERT INTO og_preview_rate_limits (bucket_key, window_id, hit_count)
         VALUES (?, ?, 1)
         ON CONFLICT(bucket_key) DO UPDATE SET
           hit_count = CASE
             WHEN og_preview_rate_limits.window_id = excluded.window_id THEN og_preview_rate_limits.hit_count + 1
             ELSE 1
           END,
           window_id = excluded.window_id
         RETURNING hit_count`,
      )
      .bind(bucketKey, windowId)
      .all();
    const hitCount = asPositiveInt(results[0]?.['hit_count']);
    if (hitCount === 1) {
      await db
        .prepare('DELETE FROM og_preview_rate_limits WHERE window_id < ?')
        .bind(windowId - 1)
        .run();
    }
    return hitCount > 0 && hitCount <= maxHits;
  } catch {
    // Fail closed if durable quota storage errors when configured.
    return false;
  }
}

/**
 * Parses JPEG SOF0/SOF1/SOF2 (`0xc0..0xc2`) frame header dimensions with strict bounds checks.
 * Returns `null` on non-JPEG, truncated, or zero-dimension payloads.
 */
export function parseJpegDimensions(bytes: Uint8Array): JpegDimensions | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return null;
  }
  let offset = 2;
  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 2 > bytes.byteLength) return null;
    const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segLen < 2 || offset + segLen > bytes.byteLength) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen < 7) return null;
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }
    offset += segLen;
  }
  return null;
}

async function readLimitedBytes(req: Request, maxBytes: number, deadlineMs: number): Promise<BytesRead> {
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

/**
 * Registers Stage 7 `E2-OG` live room preview upload (`PUT /api/v2/rooms/:roomId/frame`)
 * and public fetch (`GET /room/:roomId/frame.jpg`) routes backed by R2 `OG_PREVIEWS_BUCKET`
 * and optional D1 `og_previews` metadata.
 */
export function registerOgPreviewRoutes(app: Hono, deps: OgPreviewRouteDeps, nowMs: () => number): void {
  const limiter = deps.roomLookupLimiter ?? getIsolateRoomLookupLimiter();
  const readDeadlineMs = deps.frameReadDeadlineMs ?? OG_FRAME_READ_DEADLINE_MS;
  const ipMaxPerMin = deps.ogUploadIpMaxPerMin ?? OG_UPLOAD_IP_MAX_PER_MINUTE;
  const roomMaxPerMin = deps.ogUploadRoomMaxPerMin ?? OG_UPLOAD_ROOM_MAX_PER_MINUTE;
  const globalMaxPerMin = deps.ogUploadGlobalMaxPerMin ?? OG_UPLOAD_GLOBAL_MAX_PER_MINUTE;
  const salt = deps.ipHashSalt ?? '';

  app.put('/api/v2/rooms/:roomId/frame', async (c) => {
    const now = nowMs();
    const ip = extractClientIp(c.req.raw.headers, Boolean(deps.isProd), deps.trustedClientIpHeader);
    if (!limiter.allow(ip, now)) {
      return c.json({ error: 'Rate limited' }, 429);
    }
    const minWindowId = Math.floor(now / QUOTA_WINDOW_MS);
    if (deps.db) {
      const ipHash = (await sha256Hex(`${salt}:og-ip:${ip}`)).slice(0, 32);
      if (!(await consumeOgQuotaBucket(deps.db, `ip:${ipHash}`, minWindowId, ipMaxPerMin))) {
        return c.json({ error: 'Rate limited' }, 429);
      }
    }
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const roomId = idCheck.data;

    const rawToken = extractBearerToken(c.req.header('authorization'));
    if (!rawToken) return c.json({ error: 'Valid reconnectToken required' }, 401);
    const claims = await verifyReconnectToken(rawToken, deps.tokenSigningSecret, Math.floor(now / 1000));
    if (!claims) return c.json({ error: 'Invalid or expired reconnectToken' }, 401);
    if (claims.roomId !== roomId) return c.json({ error: 'Token roomId mismatch' }, 403);

    const view = await deps.rooms.getRoomView(roomId);
    if (!view) return c.json({ error: 'Room not found' }, 404);

    const scope = await deps.rooms.validateUploadScope(roomId, {
      pid: claims.pid,
      seatGeneration: claims.seatGeneration,
      attemptId: view.attemptId,
      tokenAttemptId: claims.attemptId,
    });
    if (!scope.ok) return c.json({ error: scope.reason ?? 'Forbidden' }, 403);

    const isHost =
      view.roomOwnerId === claims.pid || (view.matchHostSlot !== null && view.matchHostSlot === scope.slot);
    if (!isHost) return c.json({ error: 'Only room host can upload OG preview frame' }, 403);

    if (
      view.state !== 'playing' ||
      !view.listed ||
      view.hasPassword ||
      !view.captureAllowed ||
      scope.captureAllowed === false
    ) {
      return c.json({ error: 'OG preview disabled for room' }, 403);
    }
    if (!deps.ogPreviewsBucket) {
      return c.json({ error: 'OG preview bucket not configured' }, 503);
    }

    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    if (!contentType.startsWith('image/jpeg')) {
      return c.json({ error: 'Content-Type must be image/jpeg' }, 415);
    }

    const read = await readLimitedBytes(c.req.raw, OG_FRAME_MAX_BYTES, readDeadlineMs);
    if (read.kind === 'timeout') return c.json({ error: 'Frame upload timed out' }, 408);
    if (read.kind === 'too-large') return c.json({ error: 'Frame exceeds 50 KiB limit' }, 413);
    if (read.bytes.byteLength === 0) return c.json({ error: 'Empty frame payload' }, 400);

    const dims = parseJpegDimensions(read.bytes);
    if (!dims || dims.width > OG_FRAME_MAX_W || dims.height > OG_FRAME_MAX_H) {
      return c.json({ error: 'Invalid JPEG or dimensions exceed 640x480' }, 400);
    }

    if (deps.db) {
      const pidHash = (await sha256Hex(`${salt}:og-pid:${claims.pid}`)).slice(0, 16);
      if (!(await consumeOgQuotaBucket(deps.db, `room:${roomId}:${pidHash}`, minWindowId, roomMaxPerMin))) {
        return c.json({ error: 'Rate limited' }, 429);
      }
      if (!(await consumeOgQuotaBucket(deps.db, 'global:min', minWindowId, globalMaxPerMin))) {
        return c.json({ error: 'Rate limited' }, 429);
      }
    }

    const objectKey = `og-previews/${roomId}.jpg`;
    await deps.ogPreviewsBucket.put(objectKey, read.bytes, {
      httpMetadata: { contentType: 'image/jpeg' },
    });

    if (deps.db) {
      const updatedAt = new Date(now).toISOString();
      await deps.db
        .prepare(
          `INSERT INTO og_previews (room_id, object_key, listed, has_password, capture_allowed, updated_at)
           VALUES (?, ?, 1, 0, 1, ?)
           ON CONFLICT(room_id) DO UPDATE SET
             object_key = excluded.object_key,
             listed = excluded.listed,
             has_password = excluded.has_password,
             capture_allowed = excluded.capture_allowed,
             updated_at = excluded.updated_at`,
        )
        .bind(roomId, objectKey, updatedAt)
        .run();
    }

    await deps.lobby?.noteRoomFrame?.(roomId, now);
    return c.json({ ok: true, objectKey }, 200);
  });

  const serveRoomFrameJpg = async (c: Context, roomIdParam: string) => {
    if (!limiter.allow(extractClientIp(c.req.raw.headers, Boolean(deps.isProd), deps.trustedClientIpHeader), nowMs())) {
      return c.json({ error: 'Rate limited' }, 429);
    }
    const idCheck = RoomIdSchema.safeParse(roomIdParam);
    if (!idCheck.success) return c.json({ error: 'No frame' }, 404);
    const roomId = idCheck.data;

    const view = await deps.rooms.getRoomView(roomId);
    if (
      !view ||
      view.state !== 'playing' ||
      !view.listed ||
      view.hasPassword ||
      !view.captureAllowed ||
      !view.seats.some((s) => s.connected)
    ) {
      return c.json({ error: 'No frame' }, 404);
    }
    if (!deps.ogPreviewsBucket) return c.json({ error: 'No frame' }, 404);

    const obj = await deps.ogPreviewsBucket.get(`og-previews/${roomId}.jpg`);
    if (!obj?.arrayBuffer) return c.json({ error: 'No frame' }, 404);
    const bytes = new Uint8Array(await obj.arrayBuffer());
    if (bytes.byteLength === 0) return c.json({ error: 'No frame' }, 404);

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/jpeg',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
      },
    });
  };

  app.get('/room/:roomId/frame.jpg', (c) => serveRoomFrameJpg(c, c.req.param('roomId')));
  app.get('/api/v2/rooms/:roomId/og.jpg', (c) => serveRoomFrameJpg(c, c.req.param('roomId')));
}
