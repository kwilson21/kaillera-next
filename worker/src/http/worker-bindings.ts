import { LobbyListResponseSchema, RoomViewSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import {
  RegisterSfuSessionResponseSchema,
  UploadScopeResponseSchema,
  VerifyMemberResponseSchema,
  VerifySfuSessionResponseSchema,
  toUploadScopeResult,
  toVerifyMemberResult,
  type RegisterSfuSessionResult,
} from '../do/room-do-storage.ts';
import { AdminAuthGuard } from '../auth/admin.ts';
import type { D1DatabaseLike, R2BucketLike, R2ObjectLike, R2PutOptionsLike } from '../cron/cf-adapters.ts';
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
import { SfuCredentialLimiter, TurnCredentialBroker } from '../sfu/turn.ts';
import { getIsolateFeedbackLimiter, getIsolateRoomLookupLimiter, resetSiteLimitersForTest } from './rate-limit.ts';
import type { SiteRouteDeps } from './site-routes.ts';
import type {
  AdminRoomSummary,
  InMemoryR2Bucket,
  InMemoryR2StoredObject,
  IssuedUploadRecord,
  LobbyDirectoryAdapter,
  LocalWorkerHarness,
  RoomDirectoryAdapter,
} from './api-schemas.ts';

export interface WorkerAppDeps extends SiteRouteDeps {
  readonly tokenSigningSecret: string;
  readonly ipHashSalt: string;
  readonly adminKey: string;
  readonly isProd: boolean;
  readonly rooms: RoomDirectoryAdapter;
  readonly lobby: LobbyDirectoryAdapter;
  readonly sfuBroker: SfuCredentialBroker;
  readonly krecBucket?: R2BucketLike;
  readonly allowedWsOrigins?: readonly string[];
  readonly assetsFetcher?: (request: Request) => Promise<Response>;
  readonly nowMs?: () => number;
  readonly uploadTokenTtlSec?: number;
  readonly adminMaxFailures?: number;
  readonly adminLockoutMs?: number;
  readonly adminGuard?: AdminAuthGuard;
  readonly uploadIdempotencyCache?: Map<string, IssuedUploadRecord>;
  readonly sfuCredentialLimiter?: SfuCredentialLimiter;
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
  readonly LIVEKIT_ENDPOINT?: string;
  readonly LIVEKIT_API_KEY?: string;
  readonly LIVEKIT_API_SECRET?: string;
  readonly ALLOWED_WS_ORIGINS?: string;
  readonly ROOM_DO?: DurableObjectNamespaceLike;
  readonly LOBBY_DO?: DurableObjectNamespaceLike;
  readonly DB?: D1DatabaseLike;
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

interface MutableR2StoredObject {
  bytes: Uint8Array;
  uploadedAtMs: number;
  contentType?: string;
  customMetadata?: Record<string, string>;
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

interface MutableWorkerAppDeps extends Pick<SiteRouteDeps, 'feedbackLimiter' | 'roomLookupLimiter'> {
  tokenSigningSecret: string;
  ipHashSalt: string;
  adminKey: string;
  isProd: boolean;
  rooms: RoomDirectoryAdapter;
  lobby: LobbyDirectoryAdapter;
  sfuBroker: SfuCredentialBroker;
  adminGuard: AdminAuthGuard;
  uploadIdempotencyCache: Map<string, IssuedUploadRecord>;
  krecBucket?: R2BucketLike;
  allowedWsOrigins?: readonly string[];
  assetsFetcher?: (request: Request) => Promise<Response>;
  sfuCredentialLimiter?: SfuCredentialLimiter;
}

// Isolate-scoped security & idempotency state preserved across Worker `fetch()` calls.
const isolateAdminGuards = new Map<string, AdminAuthGuard>();
const isolateUploadIdempotencyCache = new Map<string, IssuedUploadRecord>();
const isolateTurnBrokers = new Map<string, TurnCredentialBroker>();
export const isolateSfuCredentialLimiter = new SfuCredentialLimiter();

function getOrCreateIsolateAdminGuard(adminKey: string): AdminAuthGuard {
  const existing = isolateAdminGuards.get(adminKey);
  if (existing) return existing;
  if (isolateAdminGuards.size >= 8) isolateAdminGuards.clear();
  const created = new AdminAuthGuard(adminKey);
  isolateAdminGuards.set(adminKey, created);
  return created;
}

function parseCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

export function resetIsolateCachesForTest(): void {
  isolateAdminGuards.clear();
  isolateUploadIdempotencyCache.clear();
  isolateTurnBrokers.clear();
  isolateSfuCredentialLimiter.reset();
  resetSiteLimitersForTest();
}

function getOrCreateIsolateTurnBroker(
  env: CloudflareWorkerEnv,
  stunUrls: readonly string[],
): TurnCredentialBroker | undefined {
  if (!(env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) && stunUrls.length === 0) return undefined;
  const key = JSON.stringify([
    env.CF_TURN_ENDPOINT ?? '',
    env.CF_TURN_KEY_ID ?? '',
    env.CF_TURN_API_TOKEN ?? '',
    stunUrls,
  ]);
  const existing = isolateTurnBrokers.get(key);
  if (existing) {
    isolateTurnBrokers.delete(key);
    isolateTurnBrokers.set(key, existing);
    return existing;
  }
  if (isolateTurnBrokers.size >= 8) {
    const oldest = isolateTurnBrokers.keys().next().value;
    if (oldest !== undefined) isolateTurnBrokers.delete(oldest);
  }
  const created = new TurnCredentialBroker({
    cfTurnEndpoint: env.CF_TURN_ENDPOINT,
    cfTurnKeyId: env.CF_TURN_KEY_ID,
    cfTurnApiToken: env.CF_TURN_API_TOKEN,
    stunUrls: stunUrls.length > 0 ? stunUrls : undefined,
    ipLimiter: isolateSfuCredentialLimiter,
  });
  isolateTurnBrokers.set(key, created);
  return created;
}

export function createInMemoryR2Bucket(nowMs: () => number = () => Date.now()): InMemoryR2Bucket {
  const objects = new Map<string, InMemoryR2StoredObject>();
  return {
    objects,
    async get(key: string): Promise<R2ObjectLike | null> {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        uploaded: new Date(entry.uploadedAtMs),
        size: entry.bytes.byteLength,
        async text() {
          return new TextDecoder().decode(entry.bytes);
        },
        async arrayBuffer() {
          const copy = new Uint8Array(entry.bytes.byteLength);
          copy.set(entry.bytes);
          return copy.buffer;
        },
      };
    },
    async put(key: string, value: string | Uint8Array | ArrayBuffer, options?: R2PutOptionsLike): Promise<void> {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      const record: MutableR2StoredObject = { bytes, uploadedAtMs: nowMs() };
      if (options?.httpMetadata?.contentType) record.contentType = options.httpMetadata.contentType;
      if (options?.customMetadata) record.customMetadata = { ...options.customMetadata };
      objects.set(key, record);
    },
    async delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) objects.delete(k);
    },
    async list(options?: {
      readonly prefix?: string;
    }): Promise<{ readonly objects: readonly R2ObjectLike[]; readonly truncated: boolean }> {
      const prefix = options?.prefix ?? '';
      const matched: R2ObjectLike[] = [];
      for (const [key, entry] of objects.entries()) {
        if (!key.startsWith(prefix)) continue;
        matched.push({ key, uploaded: new Date(entry.uploadedAtMs), size: entry.bytes.byteLength });
      }
      return { objects: matched, truncated: false };
    },
  };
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
  } = {},
): LocalWorkerHarness {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const lobby = new LobbyDOController({ nowMs });
  const rooms = new Map<string, RoomDOController>();
  const krecBucket = createInMemoryR2Bucket(nowMs);

  const getOrCreateRoom = (roomId: string): RoomDOController => {
    const existing = rooms.get(roomId);
    if (existing) return existing;
    const baseOpts = { tokenSigningSecret, lobby, nowMs };
    const created = new RoomDOController(
      opts.onRoomBroadcast ? { ...baseOpts, onBroadcast: (ev) => opts.onRoomBroadcast?.(roomId, ev) } : baseOpts,
    );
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
    async getList() {
      return lobby.getList();
    },
    async listAdminRooms() {
      return lobby.listAdminRooms();
    },
    getEntry(roomId: string) {
      return lobby.getEntry(roomId);
    },
  };

  return { lobby, rooms, roomAdapter, lobbyAdapter, krecBucket };
}

function buildSfuBrokerConfig(env: CloudflareWorkerEnv): SfuBrokerConfig {
  const primaryProvider: SfuProviderKind = env.PRIMARY_SFU_PROVIDER === 'livekit' ? 'livekit' : 'cloudflare-realtime';
  const cfRealtimeEndpoint = env.CF_REALTIME_ENDPOINT ?? 'https://rtc.live.cloudflare.com/v1';
  const cfg: MutableSfuBrokerConfig = { primaryProvider, cfRealtimeEndpoint };
  if (env.CF_REALTIME_APP_ID) cfg.cfRealtimeAppId = env.CF_REALTIME_APP_ID;
  if (env.CF_REALTIME_API_TOKEN) cfg.cfRealtimeApiToken = env.CF_REALTIME_API_TOKEN;
  const turnBroker = getOrCreateIsolateTurnBroker(env, parseCommaList(env.STUN_URLS));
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
    async validateUploadScope(roomId: string, check: UploadScopeCheck): Promise<UploadScopeResult> {
      if (!roomNs) return { ok: false, reason: 'ROOM_DO binding not configured' };
      const stub = roomNs.get(roomNs.idFromName(roomId));
      const resp = await stub.fetch(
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
      const stub = roomNs.get(roomNs.idFromName(roomId));
      const resp = await stub.fetch(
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
      if (resp.status === 429) {
        return {
          ok: false,
          changed: false,
          rateLimited: true,
          reason: parsed.success ? (parsed.data.reason ?? null) : null,
        };
      }
      if (!resp.ok) throw new Error(`RoomDO /sfu-session/register failed with HTTP ${resp.status}`);
      return { ok: true, changed: parsed.success ? (parsed.data.changed ?? true) : true, rateLimited: false };
    },
    async verifySfuSessionOwner(roomId: string, input: VerifySfuSessionInput): Promise<VerifySfuSessionResult> {
      if (!roomNs) return { ok: false, reason: 'ROOM_DO binding not configured' };
      const stub = roomNs.get(roomNs.idFromName(roomId));
      const resp = await stub.fetch(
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
      const stub = roomNs.get(roomNs.idFromName(roomId));
      return stub.fetch(request);
    },
  };

  const lobby: LobbyDirectoryAdapter = {
    async getList() {
      if (!lobbyNs) return [];
      const stub = lobbyNs.get(lobbyNs.idFromName('global-lobby'));
      const resp = await stub.fetch(new Request('https://lobby.internal/list'));
      return LobbyListResponseSchema.parse(await resp.json());
    },
    async listAdminRooms(): Promise<readonly AdminRoomSummary[]> {
      if (!lobbyNs) return [];
      const stub = lobbyNs.get(lobbyNs.idFromName('global-lobby'));
      const resp = await stub.fetch(new Request('https://lobby.internal/admin/rooms'));
      const body = await resp.json();
      if (typeof body === 'object' && body !== null && 'rooms' in body && Array.isArray(body.rooms)) {
        return body.rooms;
      }
      return [];
    },
  };

  const sfuBroker = new SfuCredentialBroker(buildSfuBrokerConfig(env));
  const allowedWsOrigins = parseCommaList(env.ALLOWED_WS_ORIGINS);

  // Fail closed by default unless explicitly running in local `development` or `test`.
  const isProd = env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'test';
  const adminKey = env.ADMIN_KEY ?? '';
  const assets = env.ASSETS;

  const deps: MutableWorkerAppDeps = {
    tokenSigningSecret: env.TOKEN_SIGNING_SECRET ?? '',
    ipHashSalt: env.IP_HASH_SALT ?? '',
    adminKey,
    isProd,
    rooms,
    lobby,
    sfuBroker,
    adminGuard: getOrCreateIsolateAdminGuard(adminKey),
    uploadIdempotencyCache: isolateUploadIdempotencyCache,
    sfuCredentialLimiter: isolateSfuCredentialLimiter,
    feedbackLimiter: getIsolateFeedbackLimiter(),
    roomLookupLimiter: getIsolateRoomLookupLimiter(),
  };
  if (env.KREC_BUCKET) deps.krecBucket = env.KREC_BUCKET;
  if (allowedWsOrigins.length > 0) deps.allowedWsOrigins = allowedWsOrigins;
  if (assets) deps.assetsFetcher = (req: Request) => assets.fetch(req);
  return deps;
}
