/**
 * Taking this page's place in the room back after its signaling socket
 * returns.
 *
 * Each attempt has a deadline, an unanswered or rate-limited attempt is
 * repeated a set number of times, and every way it can end is an outcome the
 * page must handle. What an answer means is `rejoinAnswer` (web/src/rejoin.ts).
 */
import { rejoinAnswer } from './rejoin.ts';

/** How the rejoin ended; `Room` is whatever the server sends with a success. */
export type RejoinOutcome<Room> =
  /** Back in the room. `room` says what it is doing now (absent for a host). */
  | { readonly kind: 'resumed'; readonly room: Room | undefined }
  /** Not in the room any more: end the game and join again as a fresh page. */
  | { readonly kind: 'dropped'; readonly reason: string }
  /** No attempt was answered. */
  | { readonly kind: 'noAnswer' };

export interface RejoinOptions<Room> {
  /**
   * Send the rejoin. `answer` is the server's acknowledgement: the error
   * text (null or empty for none) and, on success, the room.
   */
  readonly send: (answer: (error: string | null | undefined, room?: Room) => void) => void;
  /** How long one attempt waits for its answer. */
  readonly answerWithinMs: number;
  /** The pause before asking again. */
  readonly retryAfterMs: number;
  /** How many times to ask in all. */
  readonly attempts: number;
}

type Answer<Room> = { readonly error: string; readonly room: Room | undefined };

/** A running rejoin, for the plain-script page. */
export interface RejoinHandle<Room> {
  /** Give up: the socket dropped again or the game ended. `outcome` never settles. */
  readonly cancel: () => void;
  readonly outcome: Promise<RejoinOutcome<Room>>;
}

const waitAttempt = <Room>(options: RejoinOptions<Room>, signal: AbortSignal): Promise<Answer<Room> | null> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value: Answer<Room> | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(null);
    const timer = setTimeout(() => finish(null), options.answerWithinMs);
    signal.addEventListener('abort', onAbort, { once: true });
    options.send((error, room) => finish({ error: error ?? '', room }));
  });

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

export const startRejoin = <Room>(options: RejoinOptions<Room>): RejoinHandle<Room> => {
  const controller = new AbortController();
  const { signal } = controller;

  const outcome = new Promise<RejoinOutcome<Room>>((resolve) => {
    void (async () => {
      for (let asked = 1; asked <= options.attempts; asked += 1) {
        const answer = await waitAttempt(options, signal);
        if (signal.aborted) return;
        if (answer !== null) {
          const verdict = rejoinAnswer(answer.error);
          if (verdict === 'resumed') {
            resolve({ kind: 'resumed', room: answer.room });
            return;
          }
          if (verdict === 'dropped') {
            resolve({ kind: 'dropped', reason: answer.error });
            return;
          }
        }
        if (asked < options.attempts) {
          await sleep(options.retryAfterMs, signal);
          if (signal.aborted) return;
        }
      }
      if (!signal.aborted) resolve({ kind: 'noAnswer' });
    })();
  });

  return {
    cancel: () => {
      controller.abort();
    },
    outcome,
  };
};
