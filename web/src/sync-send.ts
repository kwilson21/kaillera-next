/**
 * The host's state for a resync, handed to its data channel a chunk at a
 * time (specs/tick_deadlines.qnt, `input_link`).
 *
 * The next chunk goes only once less than `lowWaterBytes` are waiting in the
 * channel, with each chunk waiting at most `stallMs` before giving up.
 */
import { mayHandChunk, mayReceiveState, transferStillFor } from './sync-chunk-room.ts';

export { mayHandChunk, mayReceiveState, transferStillFor };

/** How a paced transfer ended. */
export type PacedSendOutcome =
  /** Every chunk was handed to the channel. */
  | 'sent'
  /** The channel closed, or the transfer was cancelled. */
  | 'closed'
  /** No room for the next chunk before the deadline. */
  | 'stalled';

export interface PacedSendOptions {
  /** Number of chunks. */
  readonly count: number;
  /** Hand chunk `i` to the channel. */
  readonly send: (i: number) => void;
  /** The channel's `bufferedAmount`. */
  readonly buffered: () => number;
  /** False once the channel has closed or the transfer should stop. */
  readonly open: () => boolean;
  readonly lowWaterBytes: number;
  readonly pollMs: number;
  readonly stallMs: number;
}

const waitForRoom = (o: PacedSendOptions): Promise<'room' | 'closed' | 'stalled'> => {
  if (!o.open()) return Promise.resolve('closed');
  if (mayHandChunk(o.buffered(), o.lowWaterBytes)) return Promise.resolve('room');

  return new Promise((resolve) => {
    let done = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (outcome: 'room' | 'closed' | 'stalled'): void => {
      if (done) return;
      done = true;
      if (pollTimer !== null) clearInterval(pollTimer);
      if (stallTimer !== null) clearTimeout(stallTimer);
      resolve(outcome);
    };

    stallTimer = setTimeout(() => finish('stalled'), o.stallMs);
    pollTimer = setInterval(() => {
      if (!o.open()) finish('closed');
      else if (mayHandChunk(o.buffered(), o.lowWaterBytes)) finish('room');
    }, o.pollMs);
  });
};

/** Run a paced transfer from the plain-script engine. */
export const sendPaced = async (o: PacedSendOptions): Promise<PacedSendOutcome> => {
  for (let i = 0; i < o.count; i += 1) {
    const room = await waitForRoom(o);
    if (room !== 'room') return room;
    o.send(i);
  }
  return 'sent';
};
