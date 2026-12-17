import type { ControlRtcSignal } from '../../../shared/protocol/control-schemas.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { DISCONNECT_GRACE_S, LOBBY_OWNER_GRACE_S, SILENT_ROOM_GRACE_S } from '../../../shared/constants.ts';
import {
  GameModeSchema,
  RoomIdSchema,
  SfuProviderSchema,
  type DeviceType,
  type GameMode,
  type InputType,
  type RoomView,
  type SfuProvider,
  type TrainingConsentStatus,
} from '../../../shared/protocol/room-schemas.ts';
import type { FinalizedSeal, ResultSettlement, RoomDomain } from '../domain/room-state.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import type { DurableObjectStateLike, DurableObjectStorageLike } from './lobby-do.ts';
import type { UpsertRoomInput, UpsertRoomResult } from './lobby-view-store.ts';
import { CF_SESSION_ID_REGEX, type EvictedSfuSession, type VerifyMemberResult } from './room-do-types.ts';
export { StoredRoomMatchSchema, type MarkKrecUploadedResult, type StoredRoomMatch } from './room-match-history.ts';

export {
  CF_SESSION_ID_REGEX,
  type EvictedSfuSession,
  type RecordSfuSessionMidsInput,
  type RecordSfuSessionMidsResult,
  type RegisterSfuSessionInput,
  type RegisterSfuSessionResult,
  type SfuSessionRecord,
  type VerifyMemberInput,
  type VerifyMemberResult,
  type VerifySfuSessionInput,
  type VerifySfuSessionResult,
} from './room-do-types.ts';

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
  readonly passwordHash?: string | null | undefined;
  readonly passwordSalt?: string | null | undefined;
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
  readonly payload: ControlRtcSignal | { readonly type: 'error'; readonly code: string; readonly message: string };
}

export interface RoomCloseConnection {
  readonly connectionId: string;
  readonly code: number;
  readonly reason: string;
}

export interface RoomWsOutcome {
  readonly ok: boolean;
  readonly error: string | null;
  readonly reply: Record<string, string | number | boolean | null | RoomView | ResultSettlement>;
  readonly broadcasts: readonly RoomBroadcastEvent[];
  readonly unicasts?: readonly RoomUnicastEvent[];
  readonly closeConnections?: readonly RoomCloseConnection[];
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
  readonly allAttemptConsented?: boolean;
  readonly anyContributorWithdrawn?: boolean;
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
  readonly romSharingAllowed?: boolean;
  /** Test-only K4 mutant hook: disables stale connectionId guard when true. */
  readonly mutantIgnoreConnectionId?: boolean;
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
    passwordHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable()
      .optional(),
    passwordSalt: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .nullable()
      .optional(),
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
  allAttemptConsented: z.boolean().optional(),
  anyContributorWithdrawn: z.boolean().optional(),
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
  allAttemptConsented?: boolean;
  anyContributorWithdrawn?: boolean;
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
  if (parsed.allAttemptConsented !== undefined) result.allAttemptConsented = parsed.allAttemptConsented;
  if (parsed.anyContributorWithdrawn !== undefined) result.anyContributorWithdrawn = parsed.anyContributorWithdrawn;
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
  readonly playerName?: string | undefined;
  readonly sfuOnlyPreferred?: boolean | undefined;
  readonly deviceType?: DeviceType | undefined;
  readonly inputType?: InputType | undefined;
  readonly trainingConsent?: TrainingConsentStatus | undefined;
  readonly clientIp?: string | undefined;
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

export async function scheduleNextRoomAlarm(
  storage: DurableObjectStorageLike | null,
  room: RoomDomain | null,
  nowMs: number,
  lastLobbyPublishMs: number,
): Promise<void> {
  if (!storage?.setAlarm) return;
  const nextMs = computeNextRoomAlarmMs(room, nowMs, lastLobbyPublishMs);
  if (nextMs !== null) await storage.setAlarm(nextMs); // portable-deadline-reeval: re-evaluated on every wake
  else if (storage.deleteAlarm) await storage.deleteAlarm();
}

export async function publishRoomToLobby(
  lobby: LobbyPublisher | null,
  view: RoomView,
  roomName: string,
  gameTitle: string,
  startedAtMs: number | null,
  nowMs: number,
  forceRepublish: boolean,
): Promise<UpsertRoomResult | null> {
  if (!lobby) return null;
  const base = { view, roomName, gameTitle, startedAtMs, nowMs };
  return lobby.upsertRoom(forceRepublish ? { ...base, forceRepublish: true } : base);
}
