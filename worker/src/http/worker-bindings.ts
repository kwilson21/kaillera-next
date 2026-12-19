import { RoomViewSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import {
  RecordSfuSessionMidsResponseSchema,
  RegisterSfuSessionResponseSchema,
  UploadScopeResponseSchema,
  VerifyMemberResponseSchema,
  VerifySfuSessionResponseSchema,
  toUploadScopeResult,
  toVerifyMemberResult,
  type EvictedSfuSession,
  type RecordSfuSessionMidsInput,
  type RecordSfuSessionMidsResult,
  type RegisterSfuSessionResult,
} from '../do/room-do-storage.ts';
import { AdminAuthGuard } from '../auth/admin.ts';
import { sanitizeTrustedIpHeaderName } from '../auth/client-ip.ts';
import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import { LobbyDOController } from '../do/lobby-do.ts';
import {
  RoomAlreadyExistsError,
  RoomDOController,
  type AllocateRoomInput,
  type DurableObjectNamespaceLike,
  type RegisterSfuSessionInput,
  type RoomBroadcastEvent,
  type UploadScopeCheck,
  type UploadScopeResult,
  type VerifyMemberInput,
  type VerifyMemberResult,
  type VerifySfuSessionInput,
  type VerifySfuSessionResult,
} from '../do/room-do.ts';
import { SfuCredentialBroker, type SfuBrokerConfig, type SfuProviderKind } from '../sfu/provider.ts';
import { hasAnyTurnEnv, sha256Hex, turnBrokerCacheKey } from '../sfu/turn-fallback.ts';
import { DEFAULT_PUBLIC_STUN_URLS, SfuCredentialLimiter, TurnCredentialBroker } from '../sfu/turn.ts';
import {
  SlidingWindowLimiter,
  getIsolateFeedbackLimiter,
  getIsolateObservabilityLimiter,
  getIsolateRoomLookupLimiter,
  getIsolateRouteLimiters,
  getIsolateTrainingConsentLimiter,
  getIsolateUploadLimiter,
  resetIsolateRateLimitersForTest,
  type WorkerRouteLimiters,
} from './rate-limit.ts';
import { createD1FeedbackSink, createD1StatsProvider } from './d1-feedback-stats.ts';
import type { ObservabilityRouteDeps } from './observability-routes.ts';
import type { OgPreviewRouteDeps } from './og-preview-routes.ts';
import type { SiteRouteDeps } from './site-routes.ts';
import type { TrainingRouteDeps } from './training-routes.ts';
import {
  createCfRoomMatchAdapter,
  createCloudflareLobbyAdapter,
  createInMemoryR2Bucket,
  createLocalRoomMatchAdapter,
  type IssuedUploadRecord,
  type LobbyDirectoryAdapter,
  type LocalWorkerHarness,
  type RoomDirectoryAdapter,
} from './api-schemas.ts';

export { createInMemoryR2Bucket };

export interface WorkerAppDeps extends SiteRouteDeps, TrainingRouteDeps, OgPreviewRouteDeps, ObservabilityRouteDeps {
  readonly tokenSigningSecret: string;
  readonly ipHashSalt: string;
  readonly adminKey: string;
  readonly isProd: boolean;
  readonly rooms: RoomDirectoryAdapter;
  readonly lobby: LobbyDirectoryAdapter;
  readonly sfuBroker: SfuCredentialBroker;
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
  readonly allowedWsOrigins?: readonly string[];
  readonly allowedCorsOrigins?: readonly string[];
  readonly trustedClientIpHeader?: string | undefined;
  readonly assetsFetcher?: (request: Request) => Promise<Response>;
  readonly nowMs?: () => number;
  readonly uploadTokenTtlSec?: number;
  readonly uploadLimiter?: SlidingWindowLimiter;
  readonly uploadReadDeadlineMs?: number;
  readonly adminMaxFailures?: number;
  readonly adminLockoutMs?: number;
  readonly adminGuard?: AdminAuthGuard;
  readonly uploadIdempotencyCache?: Map<string, IssuedUploadRecord>;
  readonly sfuCredentialLimiter?: SfuCredentialLimiter;
  readonly routeLimiters?: WorkerRouteLimiters;
  readonly maxRooms?: number;
}

export interface CloudflareWorkerEnv {
  readonly TOKEN_SIGNING_SECRET?: string;
  readonly IP_HASH_SALT?: string;
  readonly ADMIN_KEY?: string;
  readonly ENVIRONMENT?: string;
  readonly PRIMARY_SFU_PROVIDER?: string;
  readonly CF_REALTIME_ENDPOINT?: string;
  readonly CF_REALTIME_APP_ID?: string;
  readonly CF_REALTIME_API_TOKEN?: string;
  readonly CF_TURN_ENDPOINT?: string;
  readonly CF_TURN_KEY_ID?: string;
  readonly CF_TURN_API_TOKEN?: string;
  readonly STUN_URLS?: string;
  readonly FALLBACK_TURN_URLS?: string;
  readonly FALLBACK_TURN_SECRET?: string;
  readonly FALLBACK_TURN_USERNAME?: string;
  readonly FALLBACK_TURN_CREDENTIAL?: string;
  readonly LIVEKIT_ENDPOINT?: string;
  readonly LIVEKIT_API_KEY?: string;
  readonly LIVEKIT_API_SECRET?: string;
  readonly ALLOWED_WS_ORIGINS?: string;
  readonly ALLOWED_CORS_ORIGINS?: string;
  readonly TRUSTED_CLIENT_IP_HEADER?: string;
  readonly ROOM_DO?: DurableObjectNamespaceLike;
  readonly LOBBY_DO?: DurableObjectNamespaceLike;
  readonly DB?: D1DatabaseLike;
  readonly KN_INPUT_TRAINING_ENABLED?: string;
  readonly KREC_BUCKET?: R2BucketLike;
  readonly OG_PREVIEWS_BUCKET?: R2BucketLike;
  readonly ASSETS?: { fetch(request: Request): Promise<Response> };
}

export interface ScheduledControllerLike {
  readonly cron: string;
  readonly scheduledTime: number;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface MutableSfuBrokerConfig {
  primaryProvider: SfuProviderKind;
  cfRealtimeEndpoint: string;
  cfRealtimeAppId?: string;
  cfRealtimeApiToken?: string;
  turnBroker?: TurnCredentialBroker;
  livekitEndpoint?: string;
  livekitApiKey?: string;
  livekitApiSecret?: string;
}

type MutableWorkerAppDeps = { -readonly [K in keyof WorkerAppDeps]: WorkerAppDeps[K] };

// Isolate-scoped security & idempotency state preserved across Worker `fetch()` calls.
const isolateAdminGuards = new Map<string, AdminAuthGuard>();
const isolateUploadIdempotencyCache = new Map<string, IssuedUploadRecord>();
const isolateTurnBrokers = new Map<string, TurnCredentialBroker>();
const isolateSfuBrokers = new Map<string, SfuCredentialBroker>();
export const isolateSfuCredentialLimiter = new SfuCredentialLimiter();

function getOrCreateIsolateAdminGuard(adminKey: string): AdminAuthGuard {
  return lruGetOrCreate(isolateAdminGuards, sha256Hex(adminKey), () => new AdminAuthGuard(adminKey));
}

function lruGetOrCreate<T>(cache: Map<string, T>, key: string, create: () => T, maxSize = 8): T {
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const created = create();
  cache.set(key, created);
  return created;
}

function parseCommaList(raw: string | undefined): string[] {
  return raw ? raw.split(',').flatMap((s) => (s.trim() ? [s.trim()] : [])) : [];
}

export function resetIsolateCachesForTest(): void {
  isolateAdminGuards.clear();
  isolateUploadIdempotencyCache.clear();
  isolateTurnBrokers.clear();
  isolateSfuBrokers.clear();
  isolateSfuCredentialLimiter.reset();
  resetIsolateRateLimitersForTest();
}

function getOrCreateIsolateTurnBroker(
  env: CloudflareWorkerEnv,
  stunUrls: readonly string[],
): TurnCredentialBroker | undefined {
  const fallbackTurnUrls = parseCommaList(env.FALLBACK_TURN_URLS);
  if (!hasAnyTurnEnv(env, fallbackTurnUrls) && stunUrls.length === 0) return undefined;
  return lruGetOrCreate(
    isolateTurnBrokers,
    turnBrokerCacheKey(env, fallbackTurnUrls, stunUrls),
    () =>
      new TurnCredentialBroker({
        cfTurnEndpoint: env.CF_TURN_ENDPOINT,
        cfTurnKeyId: env.CF_TURN_KEY_ID,
        cfTurnApiToken: env.CF_TURN_API_TOKEN,
        fallbackTurnUrls,
        fallbackTurnSecret: env.FALLBACK_TURN_SECRET,
        fallbackTurnUsername: env.FALLBACK_TURN_USERNAME,
        fallbackTurnCredential: env.FALLBACK_TURN_CREDENTIAL,
        stunUrls: stunUrls.length > 0 ? stunUrls : undefined,
        ipLimiter: isolateSfuCredentialLimiter,
      }),
  );
}

const SFU_CACHE_KEYS = [
  'PRIMARY_SFU_PROVIDER',
  'CF_REALTIME_ENDPOINT',
  'CF_REALTIME_APP_ID',
  'CF_REALTIME_API_TOKEN',
  'LIVEKIT_ENDPOINT',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'CF_TURN_ENDPOINT',
  'CF_TURN_KEY_ID',
  'CF_TURN_API_TOKEN',
  'FALLBACK_TURN_URLS',
  'FALLBACK_TURN_SECRET',
  'FALLBACK_TURN_USERNAME',
  'FALLBACK_TURN_CREDENTIAL',
  'STUN_URLS',
] as const;

function getOrCreateIsolateSfuBroker(env: CloudflareWorkerEnv): SfuCredentialBroker {
  const key = sha256Hex(JSON.stringify(SFU_CACHE_KEYS.map((k) => env[k] ?? '')));
  return lruGetOrCreate(isolateSfuBrokers, key, () => new SfuCredentialBroker(buildSfuBrokerConfig(env)));
}

/**
 * Create a portable in-memory `RoomDOController` + `LobbyDOController` + R2 harness
 * for testing `createWorkerApp()` directly without Wrangler.
 */
export function createLocalWorkerHarness(
  tokenSigningSecret: string,
  opts: {
    readonly nowMs?: () => number;
    readonly onRoomBroadcast?: (roomId: string, event: RoomBroadcastEvent) => void;
    readonly onSfuSessionsEvicted?: (evicted: readonly EvictedSfuSession[]) => void | Promise<void>;
  } = {},
): LocalWorkerHarness {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const lobby = new LobbyDOController({ nowMs });
  const rooms = new Map<string, RoomDOController>();
  const krecBucket = createInMemoryR2Bucket(nowMs);

  const getOrCreateRoom = (roomId: string): RoomDOController => {
    const existing = rooms.get(roomId);
    if (existing) return existing;
    const created = new RoomDOController({
      tokenSigningSecret,
      lobby,
      nowMs,
      onBroadcast: opts.onRoomBroadcast ? (ev) => opts.onRoomBroadcast?.(roomId, ev) : undefined,
      onSfuSessionsEvicted: opts.onSfuSessionsEvicted,
    });
    rooms.set(roomId, created);
    return created;
  };

  const roomAdapter: RoomDirectoryAdapter = {
    async allocateRoom(input: AllocateRoomInput): Promise<RoomView> {
      return getOrCreateRoom(input.roomId).allocateRoom(input);
    },
    async getRoomView(roomId: string): Promise<RoomView | null> {
      const controller = rooms.get(roomId);
      return controller ? controller.getView() : null;
    },
    ...createLocalRoomMatchAdapter(rooms),
    async validateUploadScope(roomId: string, check: UploadScopeCheck): Promise<UploadScopeResult> {
      const controller = rooms.get(roomId);
      if (!controller) return { ok: false, reason: 'Room does not exist' };
      return controller.validateUploadScope(check);
    },
    async verifyMember(roomId: string, input: VerifyMemberInput): Promise<VerifyMemberResult> {
      const controller = rooms.get(roomId);
      if (!controller) return { ok: false, reason: 'Room not found' };
      return controller.verifyMember(input);
    },
    async registerSfuSession(roomId: string, input: RegisterSfuSessionInput): Promise<RegisterSfuSessionResult> {
      const controller = rooms.get(roomId);
      return controller ? controller.registerSfuSession(input) : { ok: false, changed: false, rateLimited: false };
    },
    async recordSfuSessionMids(roomId: string, input: RecordSfuSessionMidsInput): Promise<RecordSfuSessionMidsResult> {
      const controller = rooms.get(roomId);
      return controller ? controller.recordSfuSessionMids(input) : { ok: false, reason: 'Room not found' };
    },
    async verifySfuSessionOwner(roomId: string, input: VerifySfuSessionInput): Promise<VerifySfuSessionResult> {
      const controller = rooms.get(roomId);
      if (!controller) return { ok: false, reason: 'Room not found' };
      return controller.verifySfuSessionOwner(input);
    },
    async upgradeWebSocket(roomId: string, _request: Request): Promise<Response> {
      const controller = rooms.get(roomId);
      if (!controller || !controller.isAllocated()) {
        return Response.json({ error: 'Room not found' }, { status: 404 });
      }
      const view = await controller.getView();
      return Response.json({ upgraded: true, roomId, roomVersion: view?.roomVersion ?? 0 }, { status: 200 });
    },
  };

  const lobbyAdapter: LobbyDirectoryAdapter = {
    getList: async () => lobby.getList(),
    listAdminRooms: async () => lobby.listAdminRooms(),
    getEntry: (roomId: string) => lobby.getEntry(roomId),
    noteRoomFrame: (roomId: string, updatedAtMs: number) => lobby.noteRoomFrame(roomId, updatedAtMs),
    reserveRoomSlot: (roomId: string, maxRooms: number) => lobby.reserveRoomSlot(roomId, maxRooms),
    releaseRoomSlot: (roomId: string) => lobby.releaseRoomSlot(roomId),
  };

  return { lobby, rooms, roomAdapter, lobbyAdapter, krecBucket };
}

function buildSfuBrokerConfig(env: CloudflareWorkerEnv): SfuBrokerConfig {
  const primaryProvider: SfuProviderKind = env.PRIMARY_SFU_PROVIDER === 'livekit' ? 'livekit' : 'cloudflare-realtime';
  const cfRealtimeEndpoint = env.CF_REALTIME_ENDPOINT ?? 'https://rtc.live.cloudflare.com/v1';
  const cfg: MutableSfuBrokerConfig = { primaryProvider, cfRealtimeEndpoint };
  if (env.CF_REALTIME_APP_ID) cfg.cfRealtimeAppId = env.CF_REALTIME_APP_ID;
  if (env.CF_REALTIME_API_TOKEN) cfg.cfRealtimeApiToken = env.CF_REALTIME_API_TOKEN;
  const rawStun = parseCommaList(env.STUN_URLS);
  const turnBroker = getOrCreateIsolateTurnBroker(env, rawStun.length > 0 ? rawStun : DEFAULT_PUBLIC_STUN_URLS);
  if (turnBroker) cfg.turnBroker = turnBroker;
  if (env.LIVEKIT_ENDPOINT) cfg.livekitEndpoint = env.LIVEKIT_ENDPOINT;
  if (env.LIVEKIT_API_KEY) cfg.livekitApiKey = env.LIVEKIT_API_KEY;
  if (env.LIVEKIT_API_SECRET) cfg.livekitApiSecret = env.LIVEKIT_API_SECRET;
  return cfg;
}

export function createCloudflareDeps(env: CloudflareWorkerEnv): WorkerAppDeps {
  const roomNs = env.ROOM_DO;
  const lobbyNs = env.LOBBY_DO;

  const rooms: RoomDirectoryAdapter = {
    async allocateRoom(input: AllocateRoomInput): Promise<RoomView> {
      if (!roomNs) throw new Error('ROOM_DO binding not configured');
      const stub = roomNs.get(roomNs.idFromName(input.roomId));
      // Strip optional local `nowMs` before wire serialization so strict RoomDO schema uses authoritative DO clock.
      const { nowMs: _ignoredNowMs, ...wirePayload } = input;
      const resp = await stub.fetch(
        new Request('https://room.internal/allocate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(wirePayload),
        }),
      );
      if (resp.status === 409) {
        throw new RoomAlreadyExistsError(input.roomId);
      }
      if (!resp.ok) {
        throw new Error(`RoomDO /allocate failed with HTTP ${resp.status}`);
      }
      return RoomViewSchema.parse(await resp.json());
    },
    async getRoomView(roomId: string): Promise<RoomView | null> {
      if (!roomNs) return null;
      const stub = roomNs.get(roomNs.idFromName(roomId));
      const resp = await stub.fetch(new Request('https://room.internal/view'));
      if (resp.status === 404) return null;
      return RoomViewSchema.parse(await resp.json());
    },
    ...createCfRoomMatchAdapter(roomNs),
    async validateUploadScope(roomId: string, check: UploadScopeCheck): Promise<UploadScopeResult> {
      if (!roomNs) return { ok: false, reason: 'ROOM_DO binding not configured' };
      const resp = await roomNs.get(roomNs.idFromName(roomId)).fetch(
        new Request('https://room.internal/validate-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(check),
        }),
      );
      const parsed = UploadScopeResponseSchema.safeParse(await resp.json());
      return parsed.success ? toUploadScopeResult(parsed.data) : { ok: false, reason: 'Invalid RoomDO response' };
    },
    async verifyMember(roomId: string, input: VerifyMemberInput): Promise<VerifyMemberResult> {
      if (!roomNs) return { ok: false, reason: 'ROOM_DO binding not configured' };
      const resp = await roomNs.get(roomNs.idFromName(roomId)).fetch(
        new Request('https://room.internal/verify-member', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
      );
      const parsed = VerifyMemberResponseSchema.safeParse(await resp.json());
      return parsed.success ? toVerifyMemberResult(parsed.data) : { ok: false, reason: 'Invalid RoomDO response' };
    },
    async registerSfuSession(roomId: string, input: RegisterSfuSessionInput): Promise<RegisterSfuSessionResult> {
      if (!roomNs) return { ok: false, changed: false, rateLimited: false };
      const stub = roomNs.get(roomNs.idFromName(roomId));
      const resp = await stub.fetch(
        new Request('https://room.internal/sfu-session/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
      );
      const parsed = RegisterSfuSessionResponseSchema.safeParse(await resp.json());
      if (!resp.ok) {
        return {
          ok: false,
          changed: false,
          rateLimited: resp.status === 429,
          reason: parsed.success ? (parsed.data.reason ?? null) : `HTTP ${resp.status}`,
        };
      }
      const changed = parsed.success ? (parsed.data.changed ?? true) : true;
      const evicted = parsed.success ? parsed.data.evictedSessions : undefined;
      return evicted?.length
        ? { ok: true, changed, rateLimited: false, evictedSessions: evicted }
        : { ok: true, changed, rateLimited: false };
    },
    async recordSfuSessionMids(roomId: string, input: RecordSfuSessionMidsInput): Promise<RecordSfuSessionMidsResult> {
      if (!roomNs) return { ok: false, reason: 'ROOM_DO binding not configured' };
      const resp = await roomNs.get(roomNs.idFromName(roomId)).fetch(
        new Request('https://room.internal/sfu-session/mids', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
      );
      const parsed = RecordSfuSessionMidsResponseSchema.safeParse(await resp.json());
      return parsed.success
        ? { ok: parsed.data.ok, reason: parsed.data.reason ?? null }
        : { ok: false, reason: 'Invalid RoomDO response' };
    },
    async verifySfuSessionOwner(roomId: string, input: VerifySfuSessionInput): Promise<VerifySfuSessionResult> {
      if (!roomNs) return { ok: false, reason: 'ROOM_DO binding not configured' };
      const resp = await roomNs.get(roomNs.idFromName(roomId)).fetch(
        new Request('https://room.internal/sfu-session/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
      );
      const parsed = VerifySfuSessionResponseSchema.safeParse(await resp.json());
      return parsed.success
        ? { ok: parsed.data.ok, reason: parsed.data.reason ?? null }
        : { ok: false, reason: 'Invalid RoomDO response' };
    },
    async upgradeWebSocket(roomId: string, request: Request): Promise<Response> {
      if (!roomNs) return Response.json({ error: 'ROOM_DO binding not configured' }, { status: 503 });
      return roomNs.get(roomNs.idFromName(roomId)).fetch(request);
    },
  };

  const lobby = createCloudflareLobbyAdapter(lobbyNs);

  const allowedWsOrigins = parseCommaList(env.ALLOWED_WS_ORIGINS);
  const adminKey = env.ADMIN_KEY ?? '';
  const deps: MutableWorkerAppDeps = {
    tokenSigningSecret: env.TOKEN_SIGNING_SECRET ?? '',
    ipHashSalt: env.IP_HASH_SALT ?? '',
    adminKey,
    // Fail closed by default unless explicitly running in local `development` or `test`.
    isProd: env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'test',
    rooms,
    lobby,
    sfuBroker: getOrCreateIsolateSfuBroker(env),
    adminGuard: getOrCreateIsolateAdminGuard(adminKey),
    uploadIdempotencyCache: isolateUploadIdempotencyCache,
    sfuCredentialLimiter: isolateSfuCredentialLimiter,
    feedbackLimiter: getIsolateFeedbackLimiter(),
    roomLookupLimiter: getIsolateRoomLookupLimiter(),
    trainingConsentLimiter: getIsolateTrainingConsentLimiter(),
    uploadLimiter: getIsolateUploadLimiter(),
    observabilityLimiter: getIsolateObservabilityLimiter(),
    routeLimiters: getIsolateRouteLimiters(),
    inputTrainingEnabled: env.KN_INPUT_TRAINING_ENABLED === '1',
  };
  if (env.DB) {
    deps.db = env.DB;
    deps.feedbackSink = createD1FeedbackSink(env.DB);
    deps.statsProvider = createD1StatsProvider(env.DB);
  }
  if (env.KREC_BUCKET) deps.krecBucket = env.KREC_BUCKET;
  if (env.OG_PREVIEWS_BUCKET) deps.ogPreviewsBucket = env.OG_PREVIEWS_BUCKET;
  if (allowedWsOrigins.length > 0) deps.allowedWsOrigins = allowedWsOrigins;
  const allowedCorsOrigins = parseCommaList(env.ALLOWED_CORS_ORIGINS);
  if (allowedCorsOrigins.length > 0) deps.allowedCorsOrigins = allowedCorsOrigins;
  const rawTrustedIpHeader = env.TRUSTED_CLIENT_IP_HEADER?.trim() ?? '';
  const trustedIpHeader = rawTrustedIpHeader ? sanitizeTrustedIpHeaderName(rawTrustedIpHeader) : null;
  if (rawTrustedIpHeader && !trustedIpHeader) {
    throw new Error(`Invalid TRUSTED_CLIENT_IP_HEADER: ${rawTrustedIpHeader}`);
  }
  if (trustedIpHeader) deps.trustedClientIpHeader = trustedIpHeader;
  if (env.ASSETS) deps.assetsFetcher = (req: Request) => env.ASSETS!.fetch(req);
  return deps;
}
