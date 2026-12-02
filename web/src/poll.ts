/**
 * Waiting for something on the page by looking again at intervals.
 *
 * - `startPolling`: look now, then every `everyMs`, for at most `attempts`
 *   looks. It ends with what was found, or with nothing once the looks run
 *   out. Used for the emulator coming up (web/src/page/shared.ts).
 * - `startEvery`: run something every `everyMs` until stopped. Used for the
 *   gamepad manager's hot-plug poll (web/src/page/gamepad-manager.ts).
 * - `startAfter`: run once after a delay.
 *
 * The first look of `startPolling` is made by the caller's own call, before
 * it returns: the code this replaced did that, and callers rely on it (a
 * running emulator resolves without a timer).
 */

export interface PollOptions {
  readonly everyMs: number;
  /** How many looks in all, the first one included. */
  readonly attempts: number;
}

/** A poll in progress. */
export interface Polling<A> {
  /** What was found, or `undefined` once the looks ran out. Never settles after `cancel`. */
  readonly result: Promise<A | undefined>;
  /** Stop looking. No further look is made and `result` is left pending. */
  readonly cancel: () => void;
}

/**
 * Look now and then at intervals. `look` is given the number of the look,
 * from 0, and returns what it found or `undefined` to look again.
 */
export const startPolling = <A>(look: (attempt: number) => A | undefined, options: PollOptions): Polling<A> => {
  const found = options.attempts > 0 ? look(0) : undefined;
  if (found !== undefined || options.attempts <= 1) {
    return { result: Promise.resolve(found), cancel: () => {} };
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;
  let attempt = 1;

  const result = new Promise<A | undefined>((resolve) => {
    const step = (): void => {
      timer = null;
      if (cancelled) return;
      const value = look(attempt);
      if (value !== undefined) {
        resolve(value);
        return;
      }
      attempt += 1;
      if (attempt >= options.attempts) {
        resolve(undefined);
        return;
      }
      timer = setTimeout(step, options.everyMs);
    };
    timer = setTimeout(step, options.everyMs);
  });

  return {
    result,
    cancel: () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
};

/** Run `run` every `everyMs`, first after one interval. Returns how to stop it. */
export const startEvery = (run: () => void, everyMs: number): (() => void) => {
  const timer = setInterval(run, everyMs);
  return () => {
    clearInterval(timer);
  };
};

/** Run `run` once after `delayMs`. Returns how to cancel it. */
export const startAfter = (run: () => void, delayMs: number): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null;
    run();
  }, delayMs);
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
};
