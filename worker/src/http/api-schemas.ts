import { z } from 'zod';
import { KrecHeaderSchema } from '../../../shared/protocol/krec-schemas.ts';
import { GameModeSchema, RoomIdSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import type { LobbyRoomEntry } from '../do/lobby-view-store.ts';
import type { AllocateRoomInput, UploadScopeCheck } from '../do/room-do-storage.ts';
import type { LobbyDOController } from '../do/lobby-do.ts';
import type { RoomDOController } from '../do/room-do.ts';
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
    captureAllowed: z.boolean().default(false),
  })
  .strict();

export const SfuCredentialsBodySchema = z
  .object({
    roomId: RoomIdSchema,
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3),
    role: z.enum(['host', 'player', 'streaming-guest', 'spectator']),
    preferredProvider: z.enum(['cloudflare-realtime', 'livekit']).optional(),
  })
  .strict();

export const UploadTokenBodySchema = z
  .object({
    roomId: RoomIdSchema,
    slot: z.number().int().min(0).max(3),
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
  validateUploadScope(
    roomId: string,
    check: UploadScopeCheck,
  ): Promise<{ readonly ok: boolean; readonly reason: string | null }>;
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
}

export interface LocalWorkerHarness {
  readonly lobby: LobbyDOController;
  readonly rooms: Map<string, RoomDOController>;
  readonly roomAdapter: RoomDirectoryAdapter;
  readonly lobbyAdapter: LobbyDirectoryAdapter;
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
    pathname === '/demo'
  ) {
    return true;
  }
  return pathname.endsWith('.html');
}
