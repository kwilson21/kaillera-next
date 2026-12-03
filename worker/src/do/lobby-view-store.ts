import { MAX_PLAYERS } from '../../../shared/constants.ts';
import { LobbyListResponseSchema, RoomViewSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';

export interface LobbyRoomEntry {
  readonly view: RoomView;
  readonly roomName: string;
  readonly gameTitle: string;
  readonly updatedAtMs: number;
}

export interface UpsertRoomInput {
  readonly view: RoomView;
  readonly roomName: string;
  readonly gameTitle: string;
  readonly nowMs: number;
  /** Set true only when RoomDO republishes on cold wake after eviction. */
  readonly forceRepublish?: boolean;
}

export interface UpsertRoomResult {
  readonly accepted: boolean;
  readonly reason: 'accepted' | 'removed-closed' | 'stale-version';
}

export const DEFAULT_LOBBY_STALE_TTL_MS = 120_000;

/**
 * LobbyDO in-memory/materialized view store (ADR v3.1 D10):
 * - Enforces monotonic `roomVersion` ingestion (ignores stale/duplicate updates)
 * - Removes closed or unlisted rooms from public `GET /list`
 * - Preserves v1 `GET /list` response schema compatibility via `LobbyListResponseSchema`
 */
export class LobbyViewStore {
  private readonly entries = new Map<string, LobbyRoomEntry>();

  upsertRoom(input: UpsertRoomInput): UpsertRoomResult {
    const view = RoomViewSchema.parse(input.view);
    const existing = this.entries.get(view.roomId);

    if (existing && !input.forceRepublish && view.roomVersion <= existing.view.roomVersion) {
      return { accepted: false, reason: 'stale-version' };
    }

    if (view.state === 'closed') {
      this.entries.delete(view.roomId);
      return { accepted: true, reason: 'removed-closed' };
    }

    this.entries.set(view.roomId, {
      view,
      roomName: input.roomName.slice(0, 64),
      gameTitle: input.gameTitle.slice(0, 64),
      updatedAtMs: input.nowMs,
    });
    return { accepted: true, reason: 'accepted' };
  }

  removeRoom(roomId: string): boolean {
    return this.entries.delete(roomId);
  }

  pruneExpired(nowMs: number, ttlMs: number = DEFAULT_LOBBY_STALE_TTL_MS): number {
    let removed = 0;
    for (const [roomId, entry] of this.entries.entries()) {
      if (nowMs - entry.updatedAtMs > ttlMs) {
        this.entries.delete(roomId);
        removed += 1;
      }
    }
    return removed;
  }

  getEntry(roomId: string): LobbyRoomEntry | null {
    return this.entries.get(roomId) ?? null;
  }

  /** Serialize public `GET /list` payload validated against v1-compatible schema. */
  toLobbyListResponse(): ReturnType<typeof LobbyListResponseSchema.parse> {
    const rooms: Array<{
      room: string;
      room_name: string;
      game: string;
      game_id: string | null;
      mode: RoomView['mode'];
      players: number;
      max_players: number;
      spectators: number;
      has_password: boolean;
      engine: RoomView['engineVersion'];
      status: 'lobby' | 'playing';
    }> = [];

    for (const entry of this.entries.values()) {
      const { view } = entry;
      if (!view.listed || view.state === 'closed') continue;
      const seatedCount = view.seats.filter((s) => s.pid !== null).length;
      rooms.push({
        room: view.roomId,
        room_name: entry.roomName,
        game: entry.gameTitle,
        game_id: view.gameId,
        mode: view.mode,
        players: seatedCount,
        max_players: MAX_PLAYERS,
        spectators: view.spectatorCount,
        has_password: view.hasPassword,
        engine: view.engineVersion,
        status: view.state,
      });
    }

    rooms.sort((a, b) => a.room.localeCompare(b.room));
    return LobbyListResponseSchema.parse({ rooms });
  }
}
