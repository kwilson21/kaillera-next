import { z } from 'zod';
import { DISCONNECT_GRACE_S, LOBBY_OWNER_GRACE_S, SILENT_ROOM_GRACE_S } from '../../../shared/constants.ts';
import { GameModeSchema, RoomIdSchema, type GameMode, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import type { FinalizedSeal, ResultSettlement, RoomDomain } from '../domain/room-state.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import type { DurableObjectStateLike, DurableObjectStorageLike } from './lobby-do.ts';
import type { UpsertRoomInput, UpsertRoomResult } from './lobby-view-store.ts';

export interface AllocateRoomInput {
  readonly roomId: string;
  readonly roomName: string;
  readonly gameId?: string | null;
  readonly gameTitle?: string;
  readonly mode: GameMode;
  readonly listed: boolean;
  readonly hasPassword: boolean;
  readonly captureAllowed: boolean;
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

export type RoomBroadcastEvent =
  | { readonly type: 'room-view'; readonly view: RoomView }
  | SealRequestEvent
  | SealFinalizedEvent;

export interface RoomWsOutcome {
  readonly ok: boolean;
  readonly error: string | null;
  readonly reply: Record<string, string | number | boolean | null | RoomView | ResultSettlement>;
  readonly broadcasts: readonly RoomBroadcastEvent[];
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
}

export interface UploadScopeCheck {
  readonly attemptId: number;
  readonly slot: number;
  readonly seatGeneration?: number;
}

export interface RoomDOControllerOptions {
  readonly tokenSigningSecret: string;
  readonly sql?: PortableSqlStorage;
  readonly storage?: DurableObjectStorageLike;
  readonly lobby?: LobbyPublisher;
  readonly nowMs?: () => number;
  readonly reconnectTokenTtlSec?: number;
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
  })
  .strict();

export const ValidateUploadScopeSchema = z
  .object({
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3),
    seatGeneration: z.number().int().min(1).optional(),
  })
  .strict();

export function buildRoomControllerOptions(
  tokenSigningSecret: string,
  storage: DurableObjectStorageLike,
  lobbyNs?: DurableObjectNamespaceLike,
): RoomDOControllerOptions {
  const lobby = lobbyNs ? createNamespaceLobbyPublisher(lobbyNs) : undefined;
  if (storage.sql && lobby) {
    return { tokenSigningSecret, storage, sql: storage.sql, lobby };
  }
  if (storage.sql) {
    return { tokenSigningSecret, storage, sql: storage.sql };
  }
  if (lobby) {
    return { tokenSigningSecret, storage, lobby };
  }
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

export function computeNextRoomAlarmMs(room: RoomDomain | null): number | null {
  if (!room || room.state === 'closed') return null;
  let earliest: number | null = null;
  const consider = (ts: number) => {
    if (earliest === null || ts < earliest) earliest = ts;
  };

  for (const col of room.activeSeals.values()) {
    if (col.finalizedSealFrame === null) {
      consider(col.deadlineAtMs);
    }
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
    consider(room.ownerDisconnectedAtMs + LOBBY_OWNER_GRACE_S * 1000);
  }

  const connectedCount = room.seats.filter((s) => s.pid !== null && s.connected).length + room.spectators.size;
  if (connectedCount === 0) {
    consider(room.lastActivityMs + SILENT_ROOM_GRACE_S * 1000);
  }

  return earliest;
}

export function persistRoomState(sql: PortableSqlStorage, room: RoomDomain, nowMs: number): void {
  sql.exec(
    `INSERT INTO room_meta (
      id, room_id, room_version, mode, listed, has_password, capture_allowed,
      room_owner_id, match_host_slot, attempt_id, delay, game_id, rom_sha256,
      session_save_hash, state, updated_at_ms, engine_version
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'v2')
    ON CONFLICT(id) DO UPDATE SET
      room_version = excluded.room_version,
      mode = excluded.mode,
      listed = excluded.listed,
      has_password = excluded.has_password,
      capture_allowed = excluded.capture_allowed,
      room_owner_id = excluded.room_owner_id,
      match_host_slot = excluded.match_host_slot,
      attempt_id = excluded.attempt_id,
      delay = excluded.delay,
      game_id = excluded.game_id,
      rom_sha256 = excluded.rom_sha256,
      session_save_hash = excluded.session_save_hash,
      state = excluded.state,
      updated_at_ms = excluded.updated_at_ms`,
    room.roomId,
    room.roomVersion,
    room.mode,
    room.listed ? 1 : 0,
    room.hasPassword ? 1 : 0,
    room.captureAllowed ? 1 : 0,
    room.roomOwnerId,
    room.matchHostSlot,
    room.attemptId,
    room.delay,
    room.gameId,
    room.romSha256,
    room.sessionSaveHash,
    room.state,
    nowMs,
  );

  for (const s of room.seats) {
    sql.exec(
      `INSERT INTO room_seats (
        slot, pid, name, seat_generation, connected, disconnected_at_ms,
        sfu_only_preferred, rom_ready, sealed_at_frame
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot) DO UPDATE SET
        pid = excluded.pid,
        name = excluded.name,
        seat_generation = excluded.seat_generation,
        connected = excluded.connected,
        disconnected_at_ms = excluded.disconnected_at_ms,
        sfu_only_preferred = excluded.sfu_only_preferred,
        rom_ready = excluded.rom_ready,
        sealed_at_frame = excluded.sealed_at_frame`,
      s.slot,
      s.pid,
      s.name,
      s.seatGeneration,
      s.connected ? 1 : 0,
      s.disconnectedAtMs,
      s.sfuOnlyPreferred ? 1 : 0,
      s.romReady ? 1 : 0,
      s.sealedAtFrame,
    );
  }
}

export function persistSealReportRow(
  sql: PortableSqlStorage,
  attemptId: number,
  departedSlot: number,
  reporterSlot: number,
  highestContiguousFrame: number,
  nowMs: number,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO seal_reports (
      attempt_id, departed_slot, reporter_slot, highest_contiguous_frame, reported_at_ms
    ) VALUES (?, ?, ?, ?, ?)`,
    attemptId,
    departedSlot,
    reporterSlot,
    highestContiguousFrame,
    nowMs,
  );
}
