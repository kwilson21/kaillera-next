import type { RoomView, SpectatorView } from '../../../shared/protocol/room-schemas.ts';

/**
 * Scrubs raw player & spectator `pid`s and `roomOwnerId` from unauthenticated public
 * `GET /api/v2/rooms/:roomId` responses so anonymous callers cannot harvest or impersonate PIDs.
 */
export function redactPublicRoomView(view: RoomView): RoomView {
  const redactedSeats = view.seats.map((seat) => ({
    ...seat,
    pid: seat.pid !== null ? `seat-${seat.slot}` : null,
  }));
  const redacted: RoomView = {
    ...view,
    roomOwnerId: null,
    seats: redactedSeats,
  };
  if (view.spectators !== undefined) {
    const redactedSpectators: SpectatorView[] = view.spectators.map((spec, idx) => ({
      pid: `spec-${idx}`,
      name: spec.name,
    }));
    redacted.spectators = redactedSpectators;
  }
  return redacted;
}
