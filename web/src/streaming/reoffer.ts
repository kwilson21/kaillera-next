/**
 * The streaming host's deadline to offer again (`reoffer` in
 * specs/streaming_connection.qnt, HOST_REOFFERS).
 *
 * Each listed member has at most one deadline timer. With no open data
 * channel the host replaces the connection and offers again. If the channel
 * is open but its media offer still has no answer, the host resends that
 * offer on the same connection. Removal, completion and stop cancel the
 * pending wait. Retries back off from REOFFER_FIRST_MS to REOFFER_MAX_MS.
 */

export const REOFFER_FIRST_MS = 10_000;
export const REOFFER_MAX_MS = 30_000;

/** How long the host waits before offering again, after `tries` offers that brought no open channel. */
export const reofferDelayMs = (tries: number): number =>
  Math.min(REOFFER_FIRST_MS * (Math.max(0, Math.floor(tries)) + 1), REOFFER_MAX_MS);

export interface ReofferOptions {
  /** Does the member still need a new offer? Asked when its deadline expires. */
  readonly due: (sid: string) => boolean;
  /** Retry the pending offer or replace the connection. `tries` counts from 1. */
  readonly reoffer: (sid: string, tries: number) => void;
  /** The wait before offering again after `tries` offers; `reofferDelayMs` when not given. */
  readonly delayMs?: (tries: number) => number;
}

/** The host's deadlines, one per member, for the plain-script engine. */
export interface ReofferDeadlines {
  /** Start the deadline for an outstanding offer unless one is already running. */
  readonly arm: (sid: string) => void;
  /** The negotiation completed: stop its deadline and reset the backoff. */
  readonly opened: (sid: string) => void;
  /** The roster no longer lists the member: stop its deadline and forget it. */
  readonly forget: (sid: string) => void;
  /** The engine stopped: stop every deadline. */
  readonly stop: () => void;
  /** The members with a deadline running. */
  readonly armed: () => readonly string[];
}

export const startReofferDeadlines = (options: ReofferOptions): ReofferDeadlines => {
  const delayMs = options.delayMs ?? reofferDelayMs;
  const running = new Map<string, ReturnType<typeof setTimeout>>();
  const tries = new Map<string, number>();

  const cancel = (sid: string): void => {
    const timer = running.get(sid);
    if (timer === undefined) return;
    running.delete(sid);
    clearTimeout(timer);
  };

  const scheduleNext = (sid: string): void => {
    const done = tries.get(sid) ?? 0;
    const timer = setTimeout(() => {
      if (running.get(sid) !== timer) return;
      let again = false;
      try {
        if (options.due(sid)) {
          tries.set(sid, done + 1);
          options.reoffer(sid, done + 1);
          again = true;
        }
      } catch {
        again = false;
      }
      if (running.get(sid) !== timer) return;
      if (again) scheduleNext(sid);
      else running.delete(sid);
    }, delayMs(done));
    running.set(sid, timer);
  };

  return {
    arm: (sid) => {
      if (running.has(sid)) return;
      scheduleNext(sid);
    },
    opened: (sid) => {
      cancel(sid);
      tries.delete(sid);
    },
    forget: (sid) => {
      cancel(sid);
      tries.delete(sid);
    },
    stop: () => {
      for (const sid of running.keys()) cancel(sid);
      tries.clear();
    },
    armed: () => [...running.keys()],
  };
};
