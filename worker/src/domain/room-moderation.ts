import { vacateLobbySeat } from './room-lobby-ops.ts';
import type { RoomDomain } from './room-state.ts';
import type { LobbyOpResult } from './room-types.ts';
import { startSealCollection } from './seal-frame.ts';

export type ModerationAction = 'kick' | 'ban';

export interface ModerationOutcome extends LobbyOpResult {
  readonly evictedConnectionIds: readonly string[];
  readonly targetSlot: number | null;
  readonly departedInPlay: boolean;
}

const rej = (code: string, reason: string): ModerationOutcome => ({
  ok: false,
  code,
  reason,
  evictedConnectionIds: [],
  targetSlot: null,
  departedInPlay: false,
});

/** Evict a seated player or spectator (`kick`), optionally adding their PID to `bannedPids` (`ban`). */
export function moderateRoomMember(
  room: RoomDomain,
  requesterPid: string,
  targetPid: string,
  action: ModerationAction,
  nowMs: number,
): ModerationOutcome {
  if (room.state === 'closed') return rej('INVALID_STATE', 'Room is closed');
  if (requesterPid !== room.roomOwnerId) return rej('UNAUTHORIZED', 'Only the room owner can kick or ban members');
  if (targetPid === requesterPid) return rej('INVALID_TARGET', 'Cannot kick or ban yourself');

  const seat = room.seats.find((s) => s.pid === targetPid);
  const spectator = room.spectators.get(targetPid);
  if (!seat && !spectator) return rej('TARGET_NOT_FOUND', 'Target member is not in the room');

  const evictedConnectionIds: string[] = [];
  if (seat?.connectionId) evictedConnectionIds.push(seat.connectionId);
  if (spectator?.connectionId) evictedConnectionIds.push(spectator.connectionId);

  if (action === 'ban') room.bannedPids.add(targetPid);

  if (spectator) {
    room.spectators.delete(targetPid);
    room.lastActivityMs = nowMs;
    room.roomVersion += 1;
    if (!seat)
      return { ok: true, code: null, reason: null, evictedConnectionIds, targetSlot: null, departedInPlay: false };
  }

  if (seat) {
    const slot = seat.slot;
    if (room.state === 'playing') {
      if (seat.connectionId !== null) {
        room.handleSocketClose(slot, seat.seatGeneration, seat.connectionId, nowMs, true);
      }
      seat.seatGeneration += 1;
      seat.disconnectedAtMs = seat.disconnectedAtMs ?? nowMs;
      room.moderatedInPlayPids.add(targetPid);
      if (room.state === 'playing' && seat.sealedAtFrame === null && !room.activeSeals.has(slot)) {
        const remaining = room.seats
          .filter((s) => s.slot !== slot && s.pid !== null && s.connected && s.sealedAtFrame === null)
          .map((s) => s.slot);
        const col = startSealCollection(room.attemptId, slot, remaining, nowMs);
        room.activeSeals.set(slot, col);
        if (col.finalizedSealFrame !== null) seat.sealedAtFrame = col.finalizedSealFrame;
        if (room.matchHostSlot === slot) {
          const nextSlot = room.mode === 'streaming' ? undefined : remaining.find((r) => !room.activeSeals.has(r));
          if (nextSlot !== undefined) room.matchHostSlot = nextSlot;
          else room.endAttempt(requesterPid, room.attemptId, nowMs);
        }
      }
      room.lastActivityMs = nowMs;
      room.roomVersion += 1;
      return { ok: true, code: null, reason: null, evictedConnectionIds, targetSlot: slot, departedInPlay: true };
    }
    vacateLobbySeat(room, slot);
    room.lastActivityMs = nowMs;
    return { ok: true, code: null, reason: null, evictedConnectionIds, targetSlot: slot, departedInPlay: false };
  }

  return { ok: true, code: null, reason: null, evictedConnectionIds, targetSlot: null, departedInPlay: false };
}
