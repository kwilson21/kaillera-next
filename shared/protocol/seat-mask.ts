import { MAX_PLAYERS } from '../constants.ts';
import type { RoomView } from './room-schemas.ts';

/** Bit `slot` set for every seat that participates in the attempt: occupied and not sealed. */
export function seatMaskOf(view: RoomView): number {
  let mask = 0;
  if (view.state === 'playing' && view.attemptSlots !== undefined) {
    for (const slot of view.attemptSlots) {
      const seat = view.seats[slot];
      if (seat && seat.pid !== null && seat.sealedAtFrame === null && slot >= 0 && slot < MAX_PLAYERS) {
        mask |= 1 << slot;
      }
    }
    return mask;
  }
  for (const seat of view.seats) {
    if (seat.pid !== null && seat.sealedAtFrame === null && seat.slot >= 0 && seat.slot < MAX_PLAYERS) {
      mask |= 1 << seat.slot;
    }
  }
  return mask;
}
