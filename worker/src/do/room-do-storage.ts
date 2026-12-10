import type { ControlRtcSignal } from '../../../shared/protocol/control-schemas.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { DISCONNECT_GRACE_S, LOBBY_OWNER_GRACE_S, SILENT_ROOM_GRACE_S } from '../../../shared/constants.ts';
import {
  GameModeSchema,
  RoomIdSchema,
  SfuProviderSchema,
  type GameMode,
  type RoomView,
  type SfuProvider,
} from '../../../shared/protocol/room-schemas.ts';
import type { FinalizedSeal, ResultSettlement, RoomDomain } from '../domain/room-state.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import type { DurableObjectStateLike, DurableObjectStorageLike } from './lobby-do.ts';
import type { UpsertRoomInput, UpsertRoomResult } from './lobby-view-store.ts';

export const CF_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{4,128}$/;

export {
  loadPersistedRoomState,
  persistRoomState,
  persistSealReportRow,
  type HydratedRoomState,
} from './room-do-persistence.ts';

export const LOBBY_HEARTBEAT_INTERVAL_MS = 60_000;

export class RoomAlreadyExistsError extends Error {
  readonly code = 'room_already_exists' as const;
  readonly status = 409 as const;

  constructor(roomId: string) {
    super(`Room ${roomId} already exists`);
    this.name = 'RoomAlreadyExistsError';
  }
}

export interface AllocateRoomInput {
  readonly roomId: string;
  readonly roomName: string;
  readonly gameId?: string | null;
  readonly gameTitle?: string;
  readonly mode: GameMode;
  readonly listed: boolean;
  readonly hasPassword: boolean;
  readonly captureAllowed: boolean;
  readonly sfuProvider?: SfuProvider | undefined;
  readonly nowMs?: number;
}

export interface SealRequestEvent {
  readonly type: 'seal-request';
  readonly attemptId: number;
  readonly departedSlot: number;
  readonly deadlineAtMs: number;
}

export interface SealFinalizedEvent {
  readonly type: 'seal-finalized';
  readonly attemptId: number;
  readonly departedSlot: number;
  readonly sealFrame: number;
}

export interface MatchResultSettledEvent {
  readonly type: 'match-result-settled';
  readonly attemptId: number;
  readonly status: 'settled' | 'unconfirmed-conflict';
  readonly winnerSlot: number | null;
}

export type RoomBroadcastEvent =
  | { readonly type: 'room-view'; readonly view: RoomView }
  | SealRequestEvent
  | SealFinalizedEvent
  | MatchResultSettledEvent;

export interface RoomUnicastEvent {
  readonly connectionId: string;
  readonly payload: ControlRtcSignal;
}

export interface RoomWsOutcome {
  readonly ok: boolean;
  readonly error: string | null;
  readonly reply: Record<string, string | number | boolean | null | RoomView | ResultSettlement>;
  readonly broadcasts: readonly RoomBroadcastEvent[];
  readonly unicasts?: readonly RoomUnicastEvent[];
}

export interface RoomCloseOutcome {
  readonly ignoredStale: boolean;
  readonly view: RoomView | null;
  readonly broadcasts: readonly RoomBroadcastEvent[];
}

export interface RoomAlarmOutcome {
  readonly finalizedSeals: readonly FinalizedSeal[];
  readonly sealRequests: readonly SealRequestEvent[];
  readonly view: RoomView | null;
  readonly stateChanged?: boolean;
  readonly heartbeatPublished?: boolean;
}

export interface UploadScopeCheck {
  readonly pid: string;
  readonly seatGeneration: number;
  readonly attemptId: number;
  readonly tokenAttemptId?: number;
  readonly slot?: number;
}

export interface UploadScopeResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly slot?: number;
  readonly seatGeneration?: number;
  readonly attemptId?: number;
  readonly romSha256?: string | null;
  readonly sessionSaveHash?: string | null;
  readonly captureAllowed?: boolean;
}

export interface VerifyMemberInput {
  readonly pid?: string;
  readonly seatGeneration?: number;
  readonly tokenAttemptId?: number;
  readonly spectatorPid?: string;
  readonly forNewSfuSession?: boolean | undefined;
  readonly forSfuCredentials?: boolean | undefined;
  readonly forSfuProxy?: boolean | undefined;
}

export interface VerifyMemberResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly role?: 'host' | 'player' | 'spectator';
  readonly slot?: number;
  readonly attemptId?: number;
  readonly pinnedSfuProvider?: SfuProvider | undefined;
  readonly rateLimited?: boolean | undefined;
  readonly turnEligible?: boolean | undefined;
}

export interface EvictedSfuSession {
  readonly sessionId: string;
  readonly mids: readonly string[];
}

export interface RecordSfuSessionMidsInput {
  readonly sessionId: string;
  readonly pid: string;
  readonly slot: number;
  readonly seatGeneration: number;
  readonly mids: readonly string[];
}

export interface RecordSfuSessionMidsResult {
  readonly ok: boolean;
  readonly reason?: string | null | undefined;
}

export interface RoomDOControllerOptions {
  readonly tokenSigningSecret: string;
  readonly sql?: PortableSqlStorage;
  readonly storage?: DurableObjectStorageLike;
  readonly lobby?: LobbyPublisher;
  readonly nowMs?: () => number;
  readonly reconnectTokenTtlSec?: number;
  readonly onBroadcast?: ((event: RoomBroadcastEvent) => void) | undefined;
  readonly onSfuSessionsEvicted?: ((sessions: readonly EvictedSfuSession[]) => void | Promise<void>) | undefined;
  /** Test-only K4 mutant hook: disables stale connectionId guard when true. */
  readonly mutantIgnoreConnectionId?: boolean;
}

export interface SfuSessionRecord {
  readonly sessionId: string;
  readonly slot: number;
  readonly pid: string;
  readonly seatGeneration: number;
  readonly attemptId: number;
  readonly createdAtMs: number;
}

export interface RegisterSfuSessionInput {
  readonly sessionId: string;
  readonly slot: number;
  readonly pid: string;
  readonly seatGeneration: number;
  readonly attemptId: number;
}

export interface RegisterSfuSessionResult {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly rateLimited: boolean;
  readonly reason?: string | null | undefined;
  readonly evictedSessions?: readonly EvictedSfuSession[] | undefined;
}

export interface VerifySfuSessionInput {
  readonly sessionId: string;
  readonly pid: string;
  readonly slot: number;
  readonly seatGeneration: number;
  readonly remoteSessionIds?: readonly string[] | undefined;
}

export interface VerifySfuSessionResult {
  readonly ok: boolean;
  readonly reason: string | null;
}

export const AllocateRoomRequestSchema = z
  .object({
    roomId: RoomIdSchema,
    roomName: z.string().min(1).max(64),
    gameId: z.string().max(64).nullable().optional(),
    gameTitle: z.string().max(64).optional(),
    mode: GameModeSchema,
    listed: z.boolean(),
    hasPassword: z.boolean(),
    captureAllowed: z.boolean(),
    sfuProvider: SfuProviderSchema.optional(),
  })
  .strict();

export const RegisterSfuSessionSchema = z
  .object({
    sessionId: z.string().regex(CF_SESSION_ID_REGEX),
    slot: z.number().int().min(-1).max(3),
    pid: z.string().min(1).max(64),
    seatGeneration: z.number().int().min(0),
    attemptId: z.number().int().min(0),
  })
  .strict()
  .refine((d) => (d.slot === -1 && d.seatGeneration === 0) || (d.slot >= 0 && d.seatGeneration >= 1), {
    message: 'Invalid SFU session slot/seatGeneration pairing',
  });

export const VerifySfuSessionSchema = z
  .object({
    sessionId: z.string().regex(CF_SESSION_ID_REGEX),
    pid: z.string().min(1).max(64),
    slot: z.number().int().min(-1).max(3),
    seatGeneration: z.number().int().min(0),
    remoteSessionIds: z.array(z.string().regex(CF_SESSION_ID_REGEX)).max(8).optional(),
  })
  .strict()
  .refine((d) => (d.slot === -1 && d.seatGeneration === 0) || (d.slot >= 0 && d.seatGeneration >= 1), {
    message: 'Invalid SFU session slot/seatGeneration pairing',
  });

export const ValidateUploadScopeSchema = z
  .object({
    pid: z.string().min(1).max(64),
    seatGeneration: z.number().int().min(1),
    attemptId: z.number().int().min(0),
    tokenAttemptId: z.number().int().min(0).optional(),
    slot: z.number().int().min(0).max(3).optional(),
  })
  .strict();

export const VerifyMemberRequestSchema = z
  .object({
    pid: z.string().min(1).max(64).optional(),
    seatGeneration: z.number().int().min(1).optional(),
    tokenAttemptId: z.number().int().min(0).optional(),
    spectatorPid: z.string().min(1).max(64).optional(),
    forNewSfuSession: z.boolean().optional(),
    forSfuCredentials: z.boolean().optional(),
    forSfuProxy: z.boolean().optional(),
  })
  .strict();

export const UploadScopeResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
  slot: z.number().int().optional(),
  seatGeneration: z.number().int().optional(),
  attemptId: z.number().int().optional(),
  romSha256: z.string().nullable().optional(),
  sessionSaveHash: z.string().nullable().optional(),
  captureAllowed: z.boolean().optional(),
});

export const VerifyMemberResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
  role: z.enum(['host', 'player', 'spectator']).optional(),
  slot: z.number().int().optional(),
  attemptId: z.number().int().optional(),
  pinnedSfuProvider: SfuProviderSchema.optional(),
  rateLimited: z.boolean().optional(),
  turnEligible: z.boolean().optional(),
});

export const VerifySfuSessionResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
});

export const EvictedSfuSessionSchema = z.object({
  sessionId: z.string(),
  mids: z.array(z.string()),
});

export const RecordSfuSessionMidsSchema = z
  .object({
    sessionId: z.string().regex(CF_SESSION_ID_REGEX),
    pid: z.string().min(1).max(64),
    slot: z.number().int().min(-1).max(3),
    seatGeneration: z.number().int().min(0),
    mids: z.array(z.string().min(1).max(64)).max(32),
  })
  .strict();

export const RecordSfuSessionMidsResponseSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable().optional(),
});

export const RegisterSfuSessionResponseSchema = z.object({
  ok: z.boolean(),
  changed: z.boolean().optional(),
  rateLimited: z.boolean().optional(),
  reason: z.string().nullable().optional(),
  evictedSessions: z.array(EvictedSfuSessionSchema).optional(),
});

interface MutableUploadScopeRes {
  ok: boolean;
  reason: string | null;
  slot?: number;
  seatGeneration?: number;
  attemptId?: number;
  romSha256?: string | null;
  sessionSaveHash?: string | null;
  captureAllowed?: boolean;
}

interface MutableVerifyMemberRes {
  ok: boolean;
  reason: string | null;
  role?: 'host' | 'player' | 'spectator';
  slot?: number;
  attemptId?: number;
  pinnedSfuProvider?: SfuProvider;
  rateLimited?: boolean;
  turnEligible?: boolean;
}

export function toUploadScopeResult(parsed: z.infer<typeof UploadScopeResponseSchema>): UploadScopeResult {
  if (!parsed.ok) return { ok: false, reason: parsed.reason ?? null };
  const result: MutableUploadScopeRes = { ok: true, reason: null };
  if (parsed.slot !== undefined) result.slot = parsed.slot;
  if (parsed.seatGeneration !== undefined) result.seatGeneration = parsed.seatGeneration;
  if (parsed.attemptId !== undefined) result.attemptId = parsed.attemptId;
  if (parsed.romSha256 !== undefined) result.romSha256 = parsed.romSha256;
  if (parsed.sessionSaveHash !== undefined) result.sessionSaveHash = parsed.sessionSaveHash;
  if (parsed.captureAllowed !== undefined) result.captureAllowed = parsed.captureAllowed;
  return result;
}

export function toVerifyMemberResult(parsed: z.infer<typeof VerifyMemberResponseSchema>): VerifyMemberResult {
  if (!parsed.ok) {
    const denied: MutableVerifyMemberRes = { ok: false, reason: parsed.reason ?? null };
    if (parsed.rateLimited !== undefined) denied.rateLimited = parsed.rateLimited;
    return denied;
  }
  if (!parsed.role) return { ok: false, reason: 'Invalid member role from RoomDO' };
  const result: MutableVerifyMemberRes = { ok: true, reason: null, role: parsed.role };
  if (parsed.slot !== undefined) result.slot = parsed.slot;
  if (parsed.attemptId !== undefined) result.attemptId = parsed.attemptId;
  if (parsed.pinnedSfuProvider !== undefined) result.pinnedSfuProvider = parsed.pinnedSfuProvider;
  if (parsed.turnEligible !== undefined) result.turnEligible = parsed.turnEligible;
  return result;
}

export function buildRoomControllerOptions(
  tokenSigningSecret: string,
  storage: DurableObjectStorageLike,
  lobbyNs?: DurableObjectNamespaceLike,
): RoomDOControllerOptions {
  const lobby = lobbyNs ? createNamespaceLobbyPublisher(lobbyNs) : undefined;
  if (storage.sql && lobby) return { tokenSigningSecret, storage, sql: storage.sql, lobby };
  if (storage.sql) return { tokenSigningSecret, storage, sql: storage.sql };
  if (lobby) return { tokenSigningSecret, storage, lobby };
  return { tokenSigningSecret, storage };
}

export interface DurableObjectIdLike {
  toString(): string;
}

export interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

export interface RoomSocketAttachment {
  readonly connectionId: string;
  readonly pid: string;
  readonly role: 'player' | 'spectator';
  readonly slot: number | null;
  readonly seatGeneration: number;
  readonly joined: boolean;
}

export interface WorkerWebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment?(attachment: RoomSocketAttachment): void;
  deserializeAttachment?(): RoomSocketAttachment | null;
}

export interface RoomDurableObjectStateLike extends DurableObjectStateLike {
  acceptWebSocket?(ws: WorkerWebSocketLike, tags?: string[]): void;
  getWebSockets?(tag?: string): readonly WorkerWebSocketLike[];
}

export interface LobbyPublisher {
  upsertRoom(input: UpsertRoomInput): Promise<UpsertRoomResult> | UpsertRoomResult;
  removeRoom?(roomId: string): Promise<boolean> | boolean;
}

export const UpsertRoomResultSchema = z
  .object({
    accepted: z.boolean(),
    reason: z.enum(['accepted', 'removed-closed', 'stale-version']),
  })
  .strict();

export function createNamespaceLobbyPublisher(ns: DurableObjectNamespaceLike): LobbyPublisher {
  return {
    async upsertRoom(input: UpsertRoomInput): Promise<UpsertRoomResult> {
      const lobbyId = ns.idFromName('global-lobby');
      const stub = ns.get(lobbyId);
      const resp = await stub.fetch(
        new Request('https://lobby.internal/rooms/upsert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        }),
      );
      const parsed = UpsertRoomResultSchema.safeParse(await resp.json());
      if (parsed.success) return parsed.data;
      return { accepted: false, reason: 'stale-version' };
    },
  };
}

export function computeNextRoomAlarmMs(
  room: RoomDomain | null,
  nowMs: number = Date.now(),
  lastLobbyPublishMs: number = 0,
): number | null {
  if (!room || room.state === 'closed') return null;
  let earliest: number | null = null;
  const consider = (ts: number) => {
    if (earliest === null || ts < earliest) earliest = ts;
  };
  for (const col of room.activeSeals.values()) {
    if (col.finalizedSealFrame === null) consider(col.deadlineAtMs);
  }
  const graceMs = DISCONNECT_GRACE_S * 1000;
  for (const seat of room.seats) {
    if (
      seat.pid !== null &&
      seat.disconnectedAtMs !== null &&
      seat.sealedAtFrame === null &&
      !room.activeSeals.has(seat.slot)
    ) {
      consider(seat.disconnectedAtMs + graceMs);
    }
  }
  if (room.state === 'lobby' && room.ownerDisconnectedAtMs !== null) {
    const ownerDeadline = room.ownerDisconnectedAtMs + LOBBY_OWNER_GRACE_S * 1000;
    const hasConnectedSuccessor = room.seats.some((s) => s.pid !== null && s.connected);
    if (ownerDeadline > nowMs || hasConnectedSuccessor) consider(ownerDeadline);
  }

  const connectedCount = room.seats.filter((s) => s.pid !== null && s.connected).length + room.spectators.size;
  if (connectedCount === 0) {
    consider(room.lastActivityMs + SILENT_ROOM_GRACE_S * 1000);
  } else {
    const baseline = lastLobbyPublishMs > 0 ? lastLobbyPublishMs : room.lastActivityMs;
    consider(Math.max(nowMs + 1000, baseline + LOBBY_HEARTBEAT_INTERVAL_MS));
  }

  return earliest;
}
