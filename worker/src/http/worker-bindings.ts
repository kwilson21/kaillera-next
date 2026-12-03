import { LobbyListResponseSchema, RoomViewSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import { LobbyDOController } from '../do/lobby-do.ts';
import {
  RoomDOController,
  type AllocateRoomInput,
  type DurableObjectNamespaceLike,
  type UploadScopeCheck,
} from '../do/room-do.ts';
import { SfuCredentialBroker, type SfuBrokerConfig, type SfuProviderKind } from '../sfu/provider.ts';
import type {
  AdminRoomSummary,
  LobbyDirectoryAdapter,
  LocalWorkerHarness,
  RoomDirectoryAdapter,
} from './api-schemas.ts';

export interface WorkerAppDeps {
  readonly tokenSigningSecret: string;
  readonly ipHashSalt: string;
  readonly adminKey: string;
  readonly isProd: boolean;
  readonly rooms: RoomDirectoryAdapter;
  readonly lobby: LobbyDirectoryAdapter;
  readonly sfuBroker: SfuCredentialBroker;
  readonly allowedWsOrigins?: readonly string[];
  readonly assetsFetcher?: (request: Request) => Promise<Response>;
  readonly nowMs?: () => number;
  readonly uploadTokenTtlSec?: number;
  readonly adminMaxFailures?: number;
  readonly adminLockoutMs?: number;
}

export interface CloudflareWorkerEnv {
  readonly TOKEN_SIGNING_SECRET?: string;
  readonly IP_HASH_SALT?: string;
  readonly ADMIN_KEY?: string;
  readonly ENVIRONMENT?: string;
  readonly PRIMARY_SFU_PROVIDER?: string;
  readonly CF_REALTIME_ENDPOINT?: string;
  readonly LIVEKIT_ENDPOINT?: string;
  readonly ALLOWED_WS_ORIGINS?: string;
  readonly ROOM_DO?: DurableObjectNamespaceLike;
  readonly LOBBY_DO?: DurableObjectNamespaceLike;
  readonly ASSETS?: { fetch(request: Request): Promise<Response> };
}

export interface ScheduledControllerLike {
  readonly cron: string;
  readonly scheduledTime: number;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Create a portable in-memory `RoomDOController` + `LobbyDOController` harness
 * for testing `createWorkerApp()` directly without Wrangler.
 */
export function createLocalWorkerHarness(
  tokenSigningSecret: string,
  opts: { readonly nowMs?: () => number } = {},
): LocalWorkerHarness {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const lobby = new LobbyDOController({ nowMs });
  const rooms = new Map<string, RoomDOController>();

  const getOrCreateRoom = (roomId: string): RoomDOController => {
    const existing = rooms.get(roomId);
    if (existing) return existing;
    const created = new RoomDOController({ tokenSigningSecret, lobby, nowMs });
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
    async validateUploadScope(roomId: string, check: UploadScopeCheck) {
      const controller = rooms.get(roomId);
      if (!controller) return { ok: false, reason: 'Room does not exist' };
      return controller.validateUploadScope(check);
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

  return { lobby, rooms, roomAdapter, lobbyAdapter };
}

export function createCloudflareDeps(env: CloudflareWorkerEnv): WorkerAppDeps {
  const roomNs = env.ROOM_DO;
  const lobbyNs = env.LOBBY_DO;

  const rooms: RoomDirectoryAdapter = {
    async allocateRoom(input: AllocateRoomInput): Promise<RoomView> {
      if (!roomNs) throw new Error('ROOM_DO binding not configured');
      const stub = roomNs.get(roomNs.idFromName(input.roomId));
      const resp = await stub.fetch(
        new Request('https://room.internal/allocate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
      );
      return RoomViewSchema.parse(await resp.json());
    },
    async getRoomView(roomId: string): Promise<RoomView | null> {
      if (!roomNs) return null;
      const stub = roomNs.get(roomNs.idFromName(roomId));
      const resp = await stub.fetch(new Request('https://room.internal/view'));
      if (resp.status === 404) return null;
      return RoomViewSchema.parse(await resp.json());
    },
    async validateUploadScope(roomId: string, check: UploadScopeCheck) {
      if (!roomNs) return { ok: false, reason: 'ROOM_DO binding not configured' };
      const stub = roomNs.get(roomNs.idFromName(roomId));
      const resp = await stub.fetch(
        new Request('https://room.internal/validate-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(check),
        }),
      );
      const body = await resp.json();
      if (typeof body === 'object' && body !== null && 'ok' in body) {
        const ok = body.ok === true;
        const reason = 'reason' in body && typeof body.reason === 'string' ? body.reason : null;
        return { ok, reason };
      }
      return { ok: false, reason: 'Invalid RoomDO response' };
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

  const primaryProvider: SfuProviderKind = env.PRIMARY_SFU_PROVIDER === 'livekit' ? 'livekit' : 'cloudflare-realtime';
  const tokenSigningSecret = env.TOKEN_SIGNING_SECRET ?? '';
  const cfRealtimeEndpoint = env.CF_REALTIME_ENDPOINT ?? 'https://rtc.live.cloudflare.com/v1/apps/default';
  const brokerCfg: SfuBrokerConfig = env.LIVEKIT_ENDPOINT
    ? {
        primaryProvider,
        cfRealtimeEndpoint,
        livekitEndpoint: env.LIVEKIT_ENDPOINT,
        signingSecret: tokenSigningSecret,
      }
    : {
        primaryProvider,
        cfRealtimeEndpoint,
        signingSecret: tokenSigningSecret,
      };
  const sfuBroker = new SfuCredentialBroker(brokerCfg);

  const allowedWsOrigins: string[] = [];
  if (env.ALLOWED_WS_ORIGINS) {
    for (const part of env.ALLOWED_WS_ORIGINS.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) allowedWsOrigins.push(trimmed);
    }
  }

  const assets = env.ASSETS;
  const base = {
    tokenSigningSecret,
    ipHashSalt: env.IP_HASH_SALT ?? '',
    adminKey: env.ADMIN_KEY ?? '',
    isProd: env.ENVIRONMENT === 'production',
    rooms,
    lobby,
    sfuBroker,
  };
  if (allowedWsOrigins.length > 0 && assets) {
    return { ...base, allowedWsOrigins, assetsFetcher: (req: Request) => assets.fetch(req) };
  }
  if (allowedWsOrigins.length > 0) {
    return { ...base, allowedWsOrigins };
  }
  if (assets) {
    return { ...base, assetsFetcher: (req: Request) => assets.fetch(req) };
  }
  return base;
}
