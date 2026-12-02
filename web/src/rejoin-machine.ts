/**
 * The rejoin state controller: after its signaling socket returns, a page
 * with a game on takes its place in the room back.
 *
 * Entering `rejoining` starts a `startRejoin` attempt (deadline per attempt,
 * bounded retries). Leaving `rejoining` (`socketDown`, `gameOver`, or a newer
 * `socketUp`) cancels the in-flight attempt so its outcome is never delivered
 * after the state has moved on.
 */
import { startRejoin, type RejoinHandle, type RejoinOptions, type RejoinOutcome } from './rejoin-attempt.ts';

export type RejoinState = 'idle' | 'rejoining';

/** The room as the server sends it with an accepted rejoin; the page reads the rest. */
export type RejoinedRoom = { readonly status?: string };

export type RejoinEvent =
  | { readonly type: 'socketUp'; readonly gameOn: boolean }
  | { readonly type: 'socketDown' }
  | { readonly type: 'gameOver' };

export interface RejoinStep {
  readonly state: RejoinState;
  readonly start: boolean;
  readonly cancel: boolean;
}

/** Pure transition step for the rejoin state machine. */
export const stepRejoin = (state: RejoinState, event: RejoinEvent): RejoinStep => {
  if (state === 'idle') {
    if (event.type === 'socketUp' && event.gameOn) {
      return { state: 'rejoining', start: true, cancel: false };
    }
    return { state: 'idle', start: false, cancel: false };
  }
  // state === 'rejoining'
  if (event.type === 'socketUp') {
    return event.gameOn
      ? { state: 'rejoining', start: true, cancel: true }
      : { state: 'idle', start: false, cancel: true };
  }
  return { state: 'idle', start: false, cancel: true };
};

export interface RejoinControllerOptions {
  readonly options: () => RejoinOptions<RejoinedRoom>;
  readonly deliver: (outcome: RejoinOutcome<RejoinedRoom>) => void;
}

export interface RejoinController {
  readonly state: () => RejoinState;
  readonly send: (event: RejoinEvent) => void;
  readonly stop: () => void;
}

export const createRejoinController = (config: RejoinControllerOptions): RejoinController => {
  let currentState: RejoinState = 'idle';
  let activeHandle: RejoinHandle<RejoinedRoom> | null = null;
  let generation = 0;

  const cancelActive = (): void => {
    generation += 1;
    if (activeHandle !== null) {
      activeHandle.cancel();
      activeHandle = null;
    }
  };

  const startAttempt = (): void => {
    const gen = ++generation;
    let opts: RejoinOptions<RejoinedRoom>;
    try {
      opts = config.options();
    } catch {
      currentState = 'idle';
      return;
    }
    const handle = startRejoin(opts);
    activeHandle = handle;
    void handle.outcome.then((outcome) => {
      if (gen !== generation) return;
      activeHandle = null;
      currentState = 'idle';
      config.deliver(outcome);
    });
  };

  return {
    state: () => currentState,
    send: (event) => {
      const next = stepRejoin(currentState, event);
      if (next.cancel) cancelActive();
      currentState = next.state;
      if (next.start) startAttempt();
    },
    stop: () => {
      cancelActive();
      currentState = 'idle';
    },
  };
};
