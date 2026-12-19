import type { Context, Hono } from 'hono';
import { DISCONNECT_GRACE_S, LOBBY_OWNER_GRACE_S, MAX_PLAYERS } from '../../../shared/constants.ts';
import { RoomIdSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom, KNOWN_ROMS } from '../../../shared/roms/known-roms.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { extractClientIp } from '../auth/client-ip.ts';
import { verifyReconnectToken } from '../auth/tokens.ts';
import type { LobbyDirectoryAdapter, RoomDirectoryAdapter } from './api-schemas.ts';
import {
  FeedbackRateLimiter,
  ROOM_LOOKUP_MAX_PER_MINUTE,
  SlidingWindowLimiter,
  createDefaultRouteLimiters,
  lookupWithMissGuard,
  rateLimitResponse,
  type WorkerRouteLimiters,
} from './rate-limit.ts';

export { FeedbackRateLimiter, SlidingWindowLimiter };
export const FEEDBACK_MAX_BODY_BYTES = 16 * 1024;
export const FEEDBACK_CONTEXT_MAX_CHARS = 4096;
export const FEEDBACK_READ_DEADLINE_MS = 5_000;
const VERSION_CACHE_MS = 60_000;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const FEEDBACK_MAX_JSON_DEPTH = 8;

/** Iterative depth check (never recurses), so hostile nesting cannot overflow the stack in Zod. */
export function jsonDepthWithin(root: JsonValue, maxDepth: number): boolean {
  const stack: Array<{ readonly value: JsonValue; readonly depth: number }> = [{ value: root, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { value, depth } = item;
    if (typeof value !== 'object' || value === null) continue;
    if (depth >= maxDepth) return false;
    for (const child of Array.isArray(value) ? value : Object.values(value))
      stack.push({ value: child, depth: depth + 1 });
  }
  return true;
}

export const FeedbackBodySchema = z
  .object({
    category: z.enum(['bug', 'feature', 'general']),
    message: z.string().min(1).max(2000),
    email: z.string().max(254).nullable().optional(),
    company_fax: z.string().nullable().optional(),
    page: z.string().max(20).nullable().optional(),
    context: z.record(z.string(), JsonValueSchema).nullable().optional(),
    roomCode: z.string().max(16).optional(),
    matchId: z.string().max(128).optional(),
    userAgent: z.string().max(256).optional(),
  })
  .strict();

export interface FeedbackSubmission {
  readonly id: string;
  readonly category: 'bug' | 'feature' | 'general';
  readonly message: string;
  readonly email: string | null;
  readonly page: string | null;
  readonly context: { readonly [key: string]: JsonValue } | null;
  readonly roomCode: string | null;
  readonly matchId: string | null;
  readonly userAgent: string | null;
  readonly ipHash: string;
  readonly receivedAtMs: number;
}

export interface VersionInfo {
  readonly version: string;
  readonly commit?: string;
}
export interface SiteStatsExtras {
  readonly matches_this_week: number | null;
}
export interface SiteRouteDeps {
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly versionInfo?: VersionInfo;
  readonly statsProvider?: () => Promise<SiteStatsExtras | null> | SiteStatsExtras | null;
  readonly feedbackSink?: (submission: FeedbackSubmission) => Promise<void> | void;
  readonly feedbackLimiter?: FeedbackRateLimiter;
  readonly roomLookupLimiter?: SlidingWindowLimiter;
  readonly routeLimiters?: WorkerRouteLimiters;
  readonly feedbackReadDeadlineMs?: number;
}
export interface SiteRouteContext extends SiteRouteDeps {
  readonly rooms: Pick<RoomDirectoryAdapter, 'getRoomView'>;
  readonly lobby: Pick<LobbyDirectoryAdapter, 'getList'>;
  readonly ipHashSalt: string;
  readonly tokenSigningSecret?: string;
  readonly assetsFetcher?: ((request: Request) => Promise<Response>) | undefined;
}

const AssetVersionSchema = z.object({ version: z.string().min(1).max(64), commit: z.string().max(64).optional() });
const FALLBACK_VERSION: VersionInfo = { version: '0.0.0' };

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

type BodyRead =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'timeout' };

/** Reads at most `maxBytes` of the body within a wall-clock deadline; the reader is cancelled on either failure. */
async function readLimitedText(req: Request, maxBytes: number, deadlineMs: number): Promise<BodyRead> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) return { kind: 'too-large' };
  if (!req.body) return { kind: 'ok', text: '' };
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = globalThis.setTimeout(() => resolve('timeout'), deadlineMs);
  });
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === 'timeout') {
        void reader.cancel().catch(() => {});
        return { kind: 'timeout' };
      }
      if (next.done) return { kind: 'ok', text: text + decoder.decode() };
      total += next.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { kind: 'too-large' };
      }
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function parseBearerToken(header: string | undefined): string | null {
  const m = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? '');
  const tok = m?.[1]?.trim() ?? '';
  return tok.length > 0 ? tok : null;
}

function computeReturnDeadlineMs(
  disconnectedAtMs: number | null,
  isHostOwnerTransfer: boolean,
  nowMs: number,
): number | null {
  if (disconnectedAtMs === null) return null;
  const graceMs = (isHostOwnerTransfer ? LOBBY_OWNER_GRACE_S : DISCONNECT_GRACE_S) * 1000;
  const deadline = disconnectedAtMs + graceMs;
  return deadline > nowMs ? deadline : null;
}

export function projectRoomAnswer(view: RoomView, hostFallback: string | null, roomName: string | null, nowMs: number) {
  const seated = view.seats.filter((s) => s.pid !== null && s.sealedAtFrame === null);
  const connected = seated.filter((s) => s.connected);
  const hostSeat =
    view.seats.find((s) => s.slot === view.matchHostSlot) ?? view.seats.find((s) => s.pid === view.roomOwnerId);
  const rom = view.romSha256 === null ? null : findKnownRom(view.romSha256);
  const isLobbyOwnerTransfer =
    view.state === 'lobby' &&
    connected.length > 0 &&
    hostSeat !== undefined &&
    hostSeat.pid !== null &&
    hostSeat.pid === view.roomOwnerId;
  const hostReturnDeadline =
    view.state !== 'closed' && hostSeat && hostSeat.sealedAtFrame === null
      ? computeReturnDeadlineMs(hostSeat.disconnectedAtMs, isLobbyOwnerTransfer, nowMs)
      : null;
  return {
    room_name: roomName ?? view.roomId,
    status: view.state,
    player_count: seated.length,
    max_players: MAX_PLAYERS,
    host_name: hostSeat?.name ?? hostFallback,
    game_id: view.gameId,
    romName: rom?.game ?? view.romName ?? null,
    hasPassword: view.hasPassword,
    closed: view.state === 'closed' || (seated.length > 0 && connected.length === 0),
    hostReturnDeadline,
    serverTime: nowMs,
  };
}

function ownStringProp(obj: { readonly [key: string]: JsonValue } | null, key: string): string | undefined {
  if (obj === null || !Object.hasOwn(obj, key)) return undefined;
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

function extractFeedbackField(nested: string | undefined, topLevel: string | undefined, maxLen: number): string | null {
  if (typeof nested === 'string') {
    const clean = sanitizeUserText(nested, maxLen);
    if (clean.length > 0) return clean;
  }
  if (typeof topLevel === 'string') {
    const clean = sanitizeUserText(topLevel, maxLen);
    if (clean.length > 0) return clean;
  }
  return null;
}

export function registerSiteRoutes(app: Hono, deps: SiteRouteContext, nowMs: () => number): void {
  const isProd = Boolean(deps.isProd);
  const feedbackLimiter = deps.feedbackLimiter ?? new FeedbackRateLimiter();
  const roomLookupLimiter = deps.roomLookupLimiter ?? new SlidingWindowLimiter(ROOM_LOOKUP_MAX_PER_MINUTE, 60_000);
  const routeLimiters = deps.routeLimiters ?? createDefaultRouteLimiters();
  let cachedVersion: { readonly info: VersionInfo; readonly atMs: number } | null = null;

  const resolveVersion = async (): Promise<VersionInfo> => {
    if (deps.versionInfo) return deps.versionInfo;
    const now = nowMs();
    if (cachedVersion && now - cachedVersion.atMs < VERSION_CACHE_MS) return cachedVersion.info;
    let info = FALLBACK_VERSION;
    try {
      const res = deps.assetsFetcher
        ? await deps.assetsFetcher(new Request('https://assets.internal/static/version.json'))
        : null;
      const parsed = res?.ok ? AssetVersionSchema.safeParse(await res.json()) : null;
      if (parsed?.success)
        info = parsed.data.commit
          ? { version: parsed.data.version, commit: parsed.data.commit }
          : { version: parsed.data.version };
    } catch {
      // Fail soft: the guard treats the fallback as "no newer version".
    }
    cachedVersion = { info, atMs: now };
    return info;
  };

  app.get('/api/version', async (c) => {
    const info = await resolveVersion();
    const engine = 'v2';
    return c.json(info.commit === undefined ? { version: info.version, engine } : { ...info, engine }, 200, {
      'Cache-Control': 'no-store',
    });
  });

  const romHashes: Record<string, { game: string; game_id: string; region: string; format: string }> = {};
  for (const rom of KNOWN_ROMS)
    romHashes[rom.sha256] = { game: rom.game, game_id: rom.gameId, region: rom.region, format: rom.format };
  app.get('/api/rom-hashes', (c) => c.json(romHashes, 200, { 'Cache-Control': 'public, max-age=3600' }));

  const statsHandler = async (c: Context) => {
    const publicVerdict = routeLimiters.publicRead.allowWithRetry(
      extractClientIp(c.req.raw.headers, isProd, deps.trustedClientIpHeader),
      nowMs(),
    );
    if (!publicVerdict.allowed) return rateLimitResponse(publicVerdict.retryAfterSec);
    const list = await deps.lobby.getList();
    const extras = await deps.statsProvider?.();
    let players = 0;
    let spectators = 0;
    let playing = 0;
    for (const room of list) {
      players += room.player_count;
      spectators += room.spectator_count ?? 0;
      if (room.status === 'playing') playing += room.player_count;
    }
    return c.json(
      {
        rooms_active: list.length,
        players_online: players,
        spectators_online: spectators,
        matches_this_week: extras?.matches_this_week ?? null,
        people_playing_now: playing,
        engine: 'v2',
      },
      200,
    );
  };
  app.get('/api/stats', statsHandler);
  app.get('/api/stats/public', statsHandler);

  app.get('/room/:roomId', async (c) => {
    const now = nowMs();
    const ip = extractClientIp(c.req.raw.headers, isProd, deps.trustedClientIpHeader);
    if (!roomLookupLimiter.allow(ip, now)) return c.json({ error: 'Rate limited' }, 429);
    const idCheck = RoomIdSchema.safeParse(c.req.param('roomId'));
    if (!idCheck.success) return c.json({ error: 'Invalid roomId' }, 400);
    const lookup = await lookupWithMissGuard(ip, now, routeLimiters, () => deps.rooms.getRoomView(idCheck.data));
    if (!lookup.ok) return lookup.response;
    const view = lookup.view;
    const listed = (await deps.lobby.getList()).find((r) => r.room_code === view.roomId);
    const base = projectRoomAnswer(view, listed?.host_name ?? null, listed?.room_name ?? null, now);
    const bearer = parseBearerToken(c.req.header('authorization'));
    if (bearer !== null && deps.tokenSigningSecret && view.state !== 'closed') {
      const claims = await verifyReconnectToken(bearer, deps.tokenSigningSecret, Math.floor(now / 1000));
      const seat =
        claims &&
        claims.roomId === view.roomId &&
        (view.state !== 'playing' || claims.attemptId === 0 || claims.attemptId === view.attemptId)
          ? view.seats.find(
              (s) => s.pid === claims.pid && s.seatGeneration === claims.seatGeneration && s.sealedAtFrame === null,
            )
          : undefined;
      if (seat) {
        const isHost =
          view.roomOwnerId === claims!.pid || (view.state === 'playing' && seat.slot === view.matchHostSlot);
        const role: 'host' | 'player' = isHost ? 'host' : 'player';
        const returnDeadline = computeReturnDeadlineMs(seat.disconnectedAtMs, false, now);
        return c.json(
          {
            ...base,
            role,
            matchId: view.attemptId > 0 ? `${view.roomId}-${view.attemptId}` : null,
            rom_hash: view.romSha256,
            mode: view.mode,
            returnDeadline,
            player_name: seat.name ?? (role === 'host' ? 'Host' : 'Player'),
            slot: seat.slot,
          },
          200,
          { 'Cache-Control': 'no-store' },
        );
      }
    }
    return c.json(base, 200, { 'Cache-Control': 'no-store' });
  });

  app.post('/api/feedback', async (c) => {
    const ip = extractClientIp(c.req.raw.headers, isProd, deps.trustedClientIpHeader);
    const now = nowMs();
    if (!feedbackLimiter.allow(ip, now)) return c.json({ error: 'Rate limited' }, 429);
    const read = await readLimitedText(
      c.req.raw,
      FEEDBACK_MAX_BODY_BYTES,
      deps.feedbackReadDeadlineMs ?? FEEDBACK_READ_DEADLINE_MS,
    );
    if (read.kind === 'timeout') return c.json({ error: 'Feedback body read timed out' }, 408);
    if (read.kind === 'too-large') return c.json({ error: 'Payload too large' }, 400);
    let json: JsonValue;
    try {
      json = JSON.parse(read.text);
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400);
    }
    if (!jsonDepthWithin(json, FEEDBACK_MAX_JSON_DEPTH)) return c.json({ error: 'Invalid feedback data' }, 400);
    const parsed = FeedbackBodySchema.safeParse(json);
    if (!parsed.success) return c.json({ error: 'Invalid feedback data' }, 400);
    const body = parsed.data;
    const message = sanitizeUserText(body.message, 2000);
    if (message.length === 0) return c.json({ error: 'Invalid feedback data' }, 400);
    const id = crypto.randomUUID();
    if (body.company_fax) return c.json({ ok: true, id }, 201); // honeypot: silent discard
    const rawContext =
      body.context !== null && typeof body.context === 'object' && !Array.isArray(body.context) ? body.context : null;
    const roomCode = extractFeedbackField(ownStringProp(rawContext, 'roomCode'), body.roomCode, 16);
    const matchId = extractFeedbackField(ownStringProp(rawContext, 'matchId'), body.matchId, 128);
    const userAgent = extractFeedbackField(ownStringProp(rawContext, 'userAgent'), body.userAgent, 256);
    const context =
      rawContext !== null && JSON.stringify(rawContext).length <= FEEDBACK_CONTEXT_MAX_CHARS ? rawContext : null;
    await deps.feedbackSink?.({
      id,
      category: body.category,
      message,
      email: body.email ? sanitizeUserText(body.email, 254) || null : null,
      page: body.page ? sanitizeUserText(body.page, 20) || null : null,
      context,
      roomCode,
      matchId,
      userAgent,
      ipHash: (await sha256Hex(`${deps.ipHashSalt}:${ip}`)).slice(0, 32),
      receivedAtMs: now,
    });
    return c.json({ ok: true, id }, 201);
  });
}
