import { z } from '../../../shared/zod-jitless.ts';
import { KrecHeaderSchema } from '../../../shared/protocol/krec-schemas.ts';
import {
  GameModeSchema,
  LobbyListResponseSchema,
  RoomIdSchema,
  SfuProviderSchema,
  type RoomView,
} from '../../../shared/protocol/room-schemas.ts';
import type { R2BucketLike, R2ObjectLike, R2PutOptionsLike } from '../cron/cf-adapters.ts';
import type { LobbyDOController, RoomReservationVerdict } from '../do/lobby-do.ts';
import type { LobbyRoomEntry } from '../do/lobby-view-store.ts';
import type {
  AllocateRoomInput,
  RecordSfuSessionMidsInput,
  RecordSfuSessionMidsResult,
  RegisterSfuSessionInput,
  RegisterSfuSessionResult,
  UploadScopeCheck,
  UploadScopeResult,
  VerifyMemberInput,
  VerifyMemberResult,
  VerifySfuSessionInput,
  VerifySfuSessionResult,
} from '../do/room-do-storage.ts';
import type { DurableObjectNamespaceLike, RoomDOController } from '../do/room-do.ts';
import type { SfuProviderKind } from '../sfu/provider.ts';

export const CreateRoomBodySchema = z
  .object({
    roomId: RoomIdSchema.optional(),
    roomName: z.string().min(1).max(64),
    gameId: z.string().max(64).nullable().optional(),
    gameTitle: z.string().max(64).optional(),
    mode: GameModeSchema.default('rollback'),
    listed: z.boolean().default(true),
    hasPassword: z.boolean().default(false),
    password: z.string().min(1).max(128).optional(),
    captureAllowed: z.boolean().optional(),
    sfuProvider: SfuProviderSchema.optional(),
  })
  .strict()
  .refine((d) => !d.hasPassword || (typeof d.password === 'string' && d.password.length > 0), {
    message: 'password is required when hasPassword is true',
    path: ['password'],
  });

export const SfuCredentialsBodySchema = z
  .object({
    roomId: RoomIdSchema,
    reconnectToken: z.string().min(1).max(512).optional(),
    spectatorToken: z.string().min(1).max(512).optional(),
    spectatorPid: z.string().min(1).max(64).optional(),
    preferredProvider: z.enum(['cloudflare-realtime', 'livekit']).optional(),
  })
  .strict();

export const SfuIceBodySchema = z
  .object({
    roomId: RoomIdSchema,
    reconnectToken: z.string().min(1).optional(),
  })
  .strict();

export const UploadTokenBodySchema = z
  .object({
    roomId: RoomIdSchema,
    reconnectToken: z.string().min(1).max(512).optional(),
    slot: z.number().int().min(0).max(3).optional(),
    seatGeneration: z.number().int().min(1).optional(),
    idempotencyKey: z.string().min(8).max(128),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(64 * 1024 * 1024),
    hasMismatch: z.boolean(),
    anyContributorWithdrawn: z.boolean(),
    unresolvedFlagged: z.boolean().optional(),
    receiverSlot: z.number().int().min(0).max(3).optional(),
    segment: z.string().min(1).max(64).optional(),
    artifactKind: z.enum(['krec', 'session-save']).optional(),
    trainingReceipt: z.string().min(16).max(256).optional(),
    header: KrecHeaderSchema,
  })
  .strict();

export interface IssuedUploadRecord {
  readonly fingerprint: string;
  readonly token: string;
  readonly objectKey: string;
  readonly retentionDays: number;
  readonly sessionSaveKey: string | null;
  readonly expiresAtSec: number;
}

export interface RoomDirectoryAdapter {
  allocateRoom(input: AllocateRoomInput): Promise<RoomView>;
  getRoomView(roomId: string): Promise<RoomView | null>;
  validateUploadScope(roomId: string, check: UploadScopeCheck): Promise<UploadScopeResult>;
  verifyMember(roomId: string, input: VerifyMemberInput): Promise<VerifyMemberResult>;
  registerSfuSession(roomId: string, input: RegisterSfuSessionInput): Promise<RegisterSfuSessionResult>;
  recordSfuSessionMids(roomId: string, input: RecordSfuSessionMidsInput): Promise<RecordSfuSessionMidsResult>;
  verifySfuSessionOwner(roomId: string, input: VerifySfuSessionInput): Promise<VerifySfuSessionResult>;
  upgradeWebSocket(roomId: string, request: Request): Promise<Response>;
}

export interface AdminRoomSummary {
  readonly roomId: string;
  readonly roomName: string;
  readonly gameTitle: string;
  readonly roomVersion: number;
  readonly mode: string;
  readonly state: string;
  readonly listed: boolean;
  readonly hasPassword: boolean;
  readonly playerCount: number;
  readonly spectatorCount: number;
  readonly updatedAtMs: number;
}

export interface LobbyDirectoryAdapter {
  getList(): Promise<ReturnType<LobbyDOController['getList']>>;
  listAdminRooms(): Promise<readonly AdminRoomSummary[]>;
  getEntry?(roomId: string): LobbyRoomEntry | null;
  noteRoomFrame?(roomId: string, updatedAtMs: number): Promise<boolean> | boolean;
  reserveRoomSlot?(roomId: string, maxRooms: number): Promise<RoomReservationVerdict> | RoomReservationVerdict;
  releaseRoomSlot?(roomId: string): Promise<boolean | void> | boolean | void;
}

export interface InMemoryR2StoredObject {
  readonly bytes: Uint8Array;
  readonly uploadedAtMs: number;
  readonly contentType?: string;
  readonly customMetadata?: Record<string, string>;
}

export interface InMemoryR2Bucket extends R2BucketLike {
  readonly objects: Map<string, InMemoryR2StoredObject>;
}

interface MutableR2StoredObject {
  bytes: Uint8Array;
  uploadedAtMs: number;
  contentType?: string;
  customMetadata?: Record<string, string>;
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
        text: async () => new TextDecoder().decode(entry.bytes),
        arrayBuffer: async () => new Uint8Array(entry.bytes).buffer,
      };
    },
    async put(key: string, value: string | Uint8Array | ArrayBuffer, options?: R2PutOptionsLike): Promise<void> {
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
      const record: MutableR2StoredObject = { bytes, uploadedAtMs: nowMs() };
      if (options?.httpMetadata?.contentType) record.contentType = options.httpMetadata.contentType;
      if (options?.customMetadata) record.customMetadata = { ...options.customMetadata };
      objects.set(key, record);
    },
    async delete(keys: string | string[]): Promise<void> {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list(options?: {
      readonly prefix?: string;
    }): Promise<{ readonly objects: readonly R2ObjectLike[]; readonly truncated: boolean }> {
      const prefix = options?.prefix ?? '';
      return {
        objects: [...objects.entries()].flatMap(([k, e]) =>
          k.startsWith(prefix) ? [{ key: k, uploaded: new Date(e.uploadedAtMs), size: e.bytes.byteLength }] : [],
        ),
        truncated: false,
      };
    },
  };
}

export interface LocalWorkerHarness {
  readonly lobby: LobbyDOController;
  readonly rooms: Map<string, RoomDOController>;
  readonly roomAdapter: RoomDirectoryAdapter;
  readonly lobbyAdapter: LobbyDirectoryAdapter;
  readonly krecBucket: InMemoryR2Bucket;
}

export interface SfuEnvConfig {
  readonly primaryProvider: SfuProviderKind;
  readonly cfRealtimeEndpoint: string;
  readonly livekitEndpoint?: string;
}

export function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += alphabet[bytes[i]! % alphabet.length]!;
  }
  return out;
}

export function isHtmlPagePath(pathname: string, contentType: string | null): boolean {
  if (contentType && contentType.toLowerCase().includes('text/html')) return true;
  if (
    pathname === '/' ||
    pathname === '/join' ||
    pathname === '/privacy' ||
    pathname === '/play' ||
    pathname === '/demo' ||
    pathname === '/error' ||
    pathname === '/admin' ||
    pathname === '/admin/'
  ) {
    return true;
  }
  return pathname.endsWith('.html');
}

const ReserveVerdictSchema = z.object({ verdict: z.enum(['reserved', 'full', 'conflict']) }).strict();

export function createCloudflareLobbyAdapter(lobbyNs: DurableObjectNamespaceLike | undefined): LobbyDirectoryAdapter {
  const getStub = () => lobbyNs?.get(lobbyNs.idFromName('global-lobby'));
  return {
    async getList() {
      const stub = getStub();
      if (!stub) return [];
      const resp = await stub.fetch(new Request('https://lobby.internal/list'));
      return LobbyListResponseSchema.parse(await resp.json());
    },
    async listAdminRooms(): Promise<readonly AdminRoomSummary[]> {
      const stub = getStub();
      if (!stub) return [];
      const resp = await stub.fetch(new Request('https://lobby.internal/admin/rooms'));
      const body = await resp.json();
      return typeof body === 'object' && body !== null && 'rooms' in body && Array.isArray(body.rooms)
        ? body.rooms
        : [];
    },
    async noteRoomFrame(roomId: string, updatedAtMs: number): Promise<boolean> {
      const stub = getStub();
      if (!stub) return false;
      const resp = await stub.fetch(
        new Request('https://lobby.internal/rooms/frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId, updatedAtMs }),
        }),
      );
      if (!resp.ok) return false;
      const body: unknown = await resp.json();
      return typeof body === 'object' && body !== null && 'updated' in body && body.updated === true;
    },
    async reserveRoomSlot(roomId: string, maxRooms: number): Promise<RoomReservationVerdict> {
      const stub = getStub();
      if (!stub) return 'reserved';
      const resp = await stub.fetch(
        new Request('https://lobby.internal/rooms/reserve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId, maxRooms }),
        }),
      );
      if (!resp.ok) return 'full';
      const parsed = ReserveVerdictSchema.safeParse(await resp.json());
      return parsed.success ? parsed.data.verdict : 'full';
    },
    async releaseRoomSlot(roomId: string): Promise<boolean> {
      const stub = getStub();
      if (!stub) return false;
      const resp = await stub.fetch(
        new Request('https://lobby.internal/rooms/release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId }),
        }),
      );
      return resp.ok;
    },
  };
}
