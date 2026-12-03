import { DISCONNECT_GRACE_S, LOBBY_OWNER_GRACE_S, SILENT_ROOM_GRACE_S } from '../../../shared/constants.ts';

export interface DeadlineSnapshot {
  readonly roomState: 'lobby' | 'playing' | 'closed';
  readonly lastActivityMs: number;
  readonly connectedParticipants: number;
  readonly ownerDisconnectedAtMs: number | null;
  readonly seatDisconnectedAtMs: ReadonlyArray<number | null>;
}

export interface ExpiredDeadlines {
  readonly closeSilentRoom: boolean;
  readonly transferOwnerFromGrace: boolean;
  readonly expiredSeatSlots: readonly number[];
}

/**
 * Pure wake-time deadline evaluator (ADR v3.1 D4 & D18).
 * Never trusts DO alarms blindly — re-evaluates every wall-clock deadline on every wake.
 * Silent-room timeout only fires when ZERO participants are connected (60 Hz media/inputs bypass RoomDO).
 */
export function evaluateRoomDeadlines(snap: DeadlineSnapshot, nowMs: number): ExpiredDeadlines {
  if (snap.roomState === 'closed') {
    return { closeSilentRoom: false, transferOwnerFromGrace: false, expiredSeatSlots: [] };
  }

  const closeSilentRoom = snap.connectedParticipants === 0 && nowMs - snap.lastActivityMs >= SILENT_ROOM_GRACE_S * 1000;
  const transferOwnerFromGrace =
    snap.roomState === 'lobby' &&
    snap.ownerDisconnectedAtMs !== null &&
    nowMs - snap.ownerDisconnectedAtMs >= LOBBY_OWNER_GRACE_S * 1000;

  const expiredSeatSlots: number[] = [];
  const graceMs = DISCONNECT_GRACE_S * 1000;
  for (let slot = 0; slot < snap.seatDisconnectedAtMs.length; slot += 1) {
    const disAt = snap.seatDisconnectedAtMs[slot];
    if (disAt !== null && disAt !== undefined && nowMs - disAt >= graceMs) {
      expiredSeatSlots.push(slot);
    }
  }

  return { closeSilentRoom, transferOwnerFromGrace, expiredSeatSlots };
}
