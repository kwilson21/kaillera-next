import { MAX_PLAYERS } from '../../../shared/constants.ts';
import { LobbyListResponseSchema, RoomViewSchema, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';

export interface LobbyRoomEntry {
  readonly view: RoomView;
  readonly roomName: string;
  readonly gameTitle: string;
  readonly updatedAtMs: number;
  readonly startedAtMs: number | null;
  readonly frameUpdatedAtMs: number | null;
}

export interface UpsertRoomInput {
  readonly view: RoomView;
  readonly roomName: string;
  readonly gameTitle: string;
  readonly nowMs: number;
  readonly startedAtMs?: number | null;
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
  private lastNowMs = 0;

  upsertRoom(input: UpsertRoomInput): UpsertRoomResult {
    const view = RoomViewSchema.parse(input.view);
    const existing = this.entries.get(view.roomId);

    if (existing && !input.forceRepublish && view.roomVersion <= existing.view.roomVersion) {
      return { accepted: false, reason: 'stale-version' };
    }

    this.lastNowMs = Math.max(this.lastNowMs, input.nowMs);

    if (view.state === 'closed') {
      this.entries.delete(view.roomId);
      return { accepted: true, reason: 'removed-closed' };
    }

    const startedAtMs =
      view.state === 'playing'
        ? (input.startedAtMs ?? (existing?.view.state === 'playing' ? existing.startedAtMs : null) ?? input.nowMs)
        : null;
    const frameEligible = view.state === 'playing' && view.listed && !view.hasPassword && view.captureAllowed;
    const frameUpdatedAtMs = frameEligible ? (existing?.frameUpdatedAtMs ?? null) : null;

    this.entries.set(view.roomId, {
      view,
      roomName: input.roomName.slice(0, 64),
      gameTitle: input.gameTitle.slice(0, 64),
      updatedAtMs: input.nowMs,
      startedAtMs,
      frameUpdatedAtMs,
    });
    return { accepted: true, reason: 'accepted' };
  }

  noteRoomFrame(roomId: string, updatedAtMs: number): boolean {
    const existing = this.entries.get(roomId);
    if (
      !existing ||
      existing.view.state !== 'playing' ||
      !existing.view.listed ||
      existing.view.hasPassword ||
      !existing.view.captureAllowed
    ) {
      return false;
    }
    this.lastNowMs = Math.max(this.lastNowMs, updatedAtMs);
    this.entries.set(roomId, { ...existing, frameUpdatedAtMs: updatedAtMs });
    return true;
  }

  removeRoom(roomId: string): boolean {
    return this.entries.delete(roomId);
  }

  pruneExpired(nowMs: number, ttlMs: number = DEFAULT_LOBBY_STALE_TTL_MS): number {
    this.lastNowMs = Math.max(this.lastNowMs, nowMs);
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

  /** Return all non-closed rooms (both listed and unlisted) sorted by roomId for admin views. */
  listAllRooms(): LobbyRoomEntry[] {
    const out: LobbyRoomEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.view.state === 'closed') continue;
      out.push(entry);
    }
    out.sort((a, b) => a.view.roomId.localeCompare(b.view.roomId));
    return out;
  }

  /** Serialize public `GET /list` bare-array payload matching v1 `server/src/api/app.py:1216-1268` (ADR D10). */
  toLobbyListResponse(nowMs: number = this.lastNowMs): ReturnType<typeof LobbyListResponseSchema.parse> {
    const rooms: Array<{
      room_name: string;
      room_code: string;
      game_id: string | null;
      game: string;
      host_name: string;
      player_count: number;
      max_players: number;
      spectator_count: number;
      max_spectators: number;
      status: 'lobby' | 'playing';
      has_password: boolean;
      listed: boolean;
      started_at: number | null;
      frame_url: string | null;
      frame_age_s: number | null;
    }> = [];

    for (const entry of this.entries.values()) {
      const { view } = entry;
      if (!view.listed || view.hasPassword || view.state === 'closed') continue;
      const seated = view.seats.filter((s) => s.pid !== null);
      if (seated.length > 0 ? !seated.some((s) => s.connected) : view.roomVersion > 1) continue;
      const hostSeat = (view.matchHostSlot !== null ? view.seats[view.matchHostSlot] : undefined) ?? seated[0];
      const startedAt =
        view.state === 'playing' && entry.startedAtMs !== null ? Math.floor(entry.startedAtMs / 1000) : null;
      const hasLiveFrame =
        view.state === 'playing' &&
        view.listed &&
        !view.hasPassword &&
        view.captureAllowed &&
        entry.frameUpdatedAtMs !== null;
      const frameUrl = hasLiveFrame
        ? `/room/${encodeURIComponent(view.roomId)}/frame.jpg?t=${Math.floor(entry.frameUpdatedAtMs! / 1000)}`
        : null;
      const frameAgeS = hasLiveFrame ? Math.max(0, Math.floor((nowMs - entry.frameUpdatedAtMs!) / 1000)) : null;
      const game = (
        (view.romSha256 ? findKnownRom(view.romSha256)?.game : null) ??
        (entry.gameTitle || view.romName || '')
      ).slice(0, 64);
      rooms.push({
        room_name: entry.roomName,
        room_code: view.roomId,
        game_id: view.gameId,
        game,
        host_name: hostSeat?.name ?? '',
        player_count: seated.length,
        max_players: MAX_PLAYERS,
        spectator_count: view.spectatorCount,
        max_spectators: 16,
        status: view.state,
        has_password: view.hasPassword,
        listed: view.listed,
        started_at: startedAt,
        frame_url: frameUrl,
        frame_age_s: frameAgeS,
      });
    }

    rooms.sort((a, b) => a.room_code.localeCompare(b.room_code));
    return LobbyListResponseSchema.parse(rooms);
  }
}
