/**
 * A wait at the start of a match with a deadline: it ends when what it waits
 * for comes (`done`), or at the deadline, when it calls back once. Stopping the
 * engine cancels it, timer included.
 */
import { type Polling, startPolling } from './poll.ts';

/** How the wait ended. */
export type StartDeadlineOutcome = 'done' | 'deadline';

/** A running wait, for the plain-script engine. */
export interface StartDeadlineHandle {
  /** What the wait was for has come. */
  readonly done: () => void;
  /** Give up the wait (the engine stopped, or the wait starts again): `onDeadline` is not called. */
  readonly cancel: () => void;
  readonly outcome: Promise<StartDeadlineOutcome>;
}

export interface StartDeadlineOptions {
  readonly deadlineMs: number;
  /** Called once, at the deadline, unless the wait was done or cancelled first. */
  readonly onDeadline: () => void;
}

export const startDeadline = ({ deadlineMs, onDeadline }: StartDeadlineOptions): StartDeadlineHandle => {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveOutcome: ((value: StartDeadlineOutcome) => void) | null = null;

  const outcome = new Promise<StartDeadlineOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    timer = null;
    onDeadline();
    resolveOutcome?.('deadline');
  }, deadlineMs);

  return {
    done: () => {
      if (settled) return;
      settled = true;
      clear();
      resolveOutcome?.('done');
    },
    cancel: () => {
      if (settled) return;
      settled = true;
      clear();
    },
    outcome,
  };
};

export interface SayUntilHeardOptions {
  readonly everyMs: number;
  /** How many times in all, the first included. */
  readonly times: number;
  /** The word has been acted on (or no longer matters): stop saying it. */
  readonly heard: () => boolean;
  /** Say it; `n` counts from 0. */
  readonly say: (n: number) => void;
}

/**
 * A word said again until it is heard: now, then every `everyMs`, at most
 * `times` in all, until `heard()`. Its `result` is `true` once heard, or
 * `undefined` once the times ran out; `cancel` stops it (the engine stopped).
 */
export const sayUntilHeard = ({ everyMs, times, heard, say }: SayUntilHeardOptions): Polling<true> =>
  startPolling<true>(
    (n) => {
      if (heard()) return true;
      say(n);
      return undefined;
    },
    { everyMs, attempts: times },
  );
