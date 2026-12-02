/**
 * A late joiner waiting to get into the match.
 *
 * The joiner asks the host for the match state. Two answers are possible:
 * the state itself (the host is running the match), or "join the start" (the
 * host has not started running yet and is waiting for this player to load;
 * specs/room_lifecycle.qnt, `admitToStart`).
 *
 * The request repeats on a schedule while racing the two answers against a
 * deadline. Cancelling (game ended, engine stopped) clears both timers.
 */

/** How the wait ended. */
export type LateJoinOutcome =
  /** The host sent the match state. */
  | 'state'
  /** The host is not running yet: load as a player who was there at the start. */
  | 'admitted'
  /** No answer before the deadline. */
  | 'timeout';

export interface LateJoinWaitOptions {
  /** Ask the host for the match state. Called at once and on every retry. */
  readonly request: () => void;
  readonly retryEveryMs: number;
  readonly timeoutMs: number;
}

/** A running wait, for the plain-script engine. */
export interface LateJoinWaitHandle {
  /** The host's state arrived. */
  readonly stateArrived: () => void;
  /** The host said to join the start. */
  readonly admitted: () => void;
  /** Give up: the game ended or the engine stopped. `outcome` never settles. */
  readonly cancel: () => void;
  readonly outcome: Promise<LateJoinOutcome>;
}

export const startLateJoinWait = ({ request, retryEveryMs, timeoutMs }: LateJoinWaitOptions): LateJoinWaitHandle => {
  let settled = false;
  let retryTimer: ReturnType<typeof setInterval> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveOutcome: ((value: LateJoinOutcome) => void) | null = null;

  const outcome = new Promise<LateJoinOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const clearTimers = (): void => {
    if (retryTimer !== null) {
      clearInterval(retryTimer);
      retryTimer = null;
    }
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };

  const finish = (value: LateJoinOutcome): void => {
    if (settled) return;
    settled = true;
    clearTimers();
    resolveOutcome?.(value);
  };

  // Defer the initial request by a microtask so callers holding the returned
  // handle can attach state before the first send, matching Effect.forkChild.
  retryTimer = setInterval(() => {
    if (!settled) request();
  }, retryEveryMs);

  deadlineTimer = setTimeout(() => finish('timeout'), timeoutMs);

  queueMicrotask(() => {
    if (!settled) request();
  });

  return {
    stateArrived: () => finish('state'),
    admitted: () => finish('admitted'),
    cancel: () => {
      if (settled) return;
      settled = true;
      clearTimers();
    },
    outcome,
  };
};
