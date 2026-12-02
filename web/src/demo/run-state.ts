/**
 * What the demo page is doing, as a pure synchronous state reducer: whether its
 * engine has started, whether the emulator's loader is on the page, whether the
 * game is in a match, whether the Pause button has the engine's tick stopped,
 * what auto-compare is doing, which mode is on, and whether the player has
 * touched the controls this match. Stop and Reset end it: the page reloads.
 */

/** What the machine asks of the page. */
export type RunCommand =
  | { readonly type: 'fakePeerActive'; readonly active: boolean }
  | { readonly type: 'matchEntered' }
  | { readonly type: 'matchLeft'; readonly stopAutoCompare: boolean; readonly rollbackChanged: boolean }
  | { readonly type: 'startAutoCompare'; readonly rollbackChanged: boolean }
  | { readonly type: 'stopAutoCompare' }
  | { readonly type: 'switchMode'; readonly rollback: boolean }
  | { readonly type: 'applyMode'; readonly changed: boolean }
  | { readonly type: 'pauseTick'; readonly pauseAutoCompare: boolean }
  | { readonly type: 'resumeTick'; readonly resumeAutoCompare: boolean }
  | { readonly type: 'stop' };

export type RunEvent =
  | { readonly type: 'engineStarted' }
  | { readonly type: 'loaderInjected' }
  | { readonly type: 'loaderSettled' }
  | { readonly type: 'frame'; readonly strict: boolean; readonly inclusive: boolean }
  | { readonly type: 'interacted' }
  | { readonly type: 'rollbackToggleClicked' }
  | { readonly type: 'modeSwitched'; readonly rollback: boolean }
  | { readonly type: 'pauseClicked'; readonly tickControl: boolean }
  | { readonly type: 'autoCompareClicked' }
  | { readonly type: 'autoStartDue' }
  | { readonly type: 'stopClicked'; readonly emulator: boolean }
  | { readonly type: 'reset' };

/** The regions of `open`. */
export const RUN_REGIONS = ['engine', 'loader', 'match', 'tick', 'autoCompare', 'mode', 'interaction'] as const;
export type RunRegion = (typeof RUN_REGIONS)[number];

export interface OpenRegions {
  readonly engine: 'idle' | 'running';
  readonly loader: 'none' | 'loading' | 'done';
  readonly match: 'menus' | 'playing' | 'gamePaused';
  readonly tick: 'running' | 'paused';
  readonly autoCompare: 'off' | 'running' | 'paused';
  readonly mode: 'rollback' | 'lockstep';
  readonly interaction: 'untouched' | 'touched';
}

export type RunStateValue = 'leaving' | { readonly open: OpenRegions };

export interface RunSnapshot {
  readonly value: RunStateValue;
  readonly status: 'active' | 'done';
  readonly context: { readonly autoCompareDisabled: boolean };
}

export const initialRunState = (autoCompareDisabled: boolean): RunSnapshot => ({
  value: {
    open: {
      engine: 'idle',
      loader: 'none',
      match: 'menus',
      tick: 'running',
      autoCompare: 'off',
      mode: 'rollback',
      interaction: 'untouched',
    },
  },
  status: 'active',
  context: { autoCompareDisabled },
});

/** The state of one region of `open`, or `leaving` once the page is reloading. */
export const region = (value: RunStateValue, name: RunRegion): string =>
  value === 'leaving' ? 'leaving' : value.open[name];

type MatchState = 'menus' | 'playing' | 'gamePaused';

const matchFrom = (frame: { readonly strict: boolean; readonly inclusive: boolean }): MatchState => {
  if (!frame.inclusive) return 'menus';
  return frame.strict ? 'playing' : 'gamePaused';
};

/** Pure synchronous step for the demo run-state machine. */
export const transitionRunState = (
  snapshot: RunSnapshot,
  event: RunEvent,
): readonly [RunSnapshot, readonly RunCommand[]] => {
  if (snapshot.status === 'done' || snapshot.value === 'leaving') return [snapshot, []];
  const cur = snapshot.value.open;
  const { context } = snapshot;

  if (event.type === 'reset') {
    return [{ value: 'leaving', status: 'done', context }, []];
  }

  switch (event.type) {
    case 'engineStarted':
      if (cur.engine === 'running') return [snapshot, []];
      return [{ ...snapshot, value: { open: { ...cur, engine: 'running' } } }, []];

    case 'loaderInjected':
      if (cur.loader !== 'none') return [snapshot, []];
      return [{ ...snapshot, value: { open: { ...cur, loader: 'loading' } } }, []];

    case 'loaderSettled':
      if (cur.loader !== 'loading') return [snapshot, []];
      return [{ ...snapshot, value: { open: { ...cur, loader: 'done' } } }, []];

    case 'frame': {
      const after = matchFrom(event);
      // Hot-path fast exit (H21): no-op frames allocate zero objects or commands.
      if (after === cur.match) return [snapshot, []];
      const commands: RunCommand[] = [];
      if ((cur.match === 'playing') !== (after === 'playing')) {
        commands.push({ type: 'fakePeerActive', active: after === 'playing' });
      }
      const wasInMatch = cur.match !== 'menus';
      const nowInMatch = after !== 'menus';
      const entering = !wasInMatch && nowInMatch;
      const leaving = wasInMatch && !nowInMatch;
      if (entering) commands.push({ type: 'matchEntered' });
      if (leaving) {
        commands.push({
          type: 'matchLeft',
          stopAutoCompare: cur.autoCompare !== 'off',
          rollbackChanged: cur.mode === 'lockstep',
        });
      }
      const nextOpen: OpenRegions = {
        ...cur,
        match: after,
        autoCompare: leaving ? 'off' : cur.autoCompare,
        mode: leaving ? 'rollback' : cur.mode,
        interaction: entering ? 'untouched' : cur.interaction,
      };
      return [{ ...snapshot, value: { open: nextOpen } }, commands];
    }

    case 'interacted':
      if (cur.interaction === 'touched') return [snapshot, []];
      return [{ ...snapshot, value: { open: { ...cur, interaction: 'touched' } } }, []];

    case 'rollbackToggleClicked': {
      const commands: RunCommand[] = [];
      if (cur.autoCompare !== 'off') commands.push({ type: 'stopAutoCompare' });
      commands.push({ type: 'switchMode', rollback: cur.mode !== 'rollback' });
      const nextOpen: OpenRegions = {
        ...cur,
        autoCompare: 'off',
        interaction: 'touched',
      };
      return [{ ...snapshot, value: { open: nextOpen } }, commands];
    }

    case 'modeSwitched': {
      const changed = (cur.mode === 'rollback') !== event.rollback;
      const nextMode: OpenRegions['mode'] = event.rollback ? 'rollback' : 'lockstep';
      const nextOpen = nextMode === cur.mode ? cur : { ...cur, mode: nextMode };
      return [{ ...snapshot, value: { open: nextOpen } }, [{ type: 'applyMode', changed }]];
    }

    case 'pauseClicked': {
      const commands: RunCommand[] = [];
      let nextTick = cur.tick;
      let nextAutoCompare = cur.autoCompare;
      if (event.tickControl) {
        if (cur.tick === 'running') {
          const pauseAutoCompare = cur.autoCompare === 'running';
          commands.push({ type: 'pauseTick', pauseAutoCompare });
          nextTick = 'paused';
          if (pauseAutoCompare) nextAutoCompare = 'paused';
        } else {
          const resumeAutoCompare = cur.autoCompare === 'paused';
          commands.push({ type: 'resumeTick', resumeAutoCompare });
          nextTick = 'running';
          if (resumeAutoCompare) nextAutoCompare = 'running';
        }
      }
      const nextOpen: OpenRegions = {
        ...cur,
        tick: nextTick,
        autoCompare: nextAutoCompare,
        interaction: 'touched',
      };
      return [{ ...snapshot, value: { open: nextOpen } }, commands];
    }

    case 'autoCompareClicked': {
      if (cur.autoCompare === 'off') {
        const command: RunCommand = { type: 'startAutoCompare', rollbackChanged: cur.mode === 'lockstep' };
        const nextOpen: OpenRegions = {
          ...cur,
          autoCompare: 'running',
          mode: 'rollback',
          interaction: 'touched',
        };
        return [{ ...snapshot, value: { open: nextOpen } }, [command]];
      }
      const nextOpen: OpenRegions = {
        ...cur,
        autoCompare: 'off',
        interaction: 'touched',
      };
      return [{ ...snapshot, value: { open: nextOpen } }, [{ type: 'stopAutoCompare' }]];
    }

    case 'autoStartDue': {
      const shouldStart =
        cur.match !== 'menus' &&
        cur.interaction === 'untouched' &&
        !context.autoCompareDisabled &&
        cur.autoCompare === 'off';
      if (!shouldStart) return [snapshot, []];
      const command: RunCommand = { type: 'startAutoCompare', rollbackChanged: cur.mode === 'lockstep' };
      const nextOpen: OpenRegions = {
        ...cur,
        autoCompare: 'running',
        mode: 'rollback',
      };
      return [{ ...snapshot, value: { open: nextOpen } }, [command]];
    }

    case 'stopClicked': {
      if (!event.emulator && cur.loader === 'none') {
        return [{ ...snapshot, value: { open: { ...cur, interaction: 'touched' } } }, []];
      }
      return [{ value: 'leaving', status: 'done', context }, [{ type: 'stop' }]];
    }
  }
};

/** What the page reads of the run state. */
export interface RunFlags {
  readonly engineStarted: boolean;
  readonly loaderInjected: boolean;
  readonly bootInFlight: boolean;
  /** In a match, the game's pause menu included. */
  readonly inMatch: boolean;
  /** In a match and playing: the fake peer sends random input. */
  readonly fakePeerActive: boolean;
  /** The Pause button has the engine's tick stopped. */
  readonly tickPaused: boolean;
  /** Auto-compare is on, running or paused. */
  readonly autoCompareOn: boolean;
  readonly rollbackEnabled: boolean;
  /** The player touched the controls this match. */
  readonly userInteracted: boolean;
}

/** The run state of a state of `open`, as the page reads it. */
export const runFlags = (value: RunStateValue): RunFlags => {
  if (value === 'leaving') {
    return {
      engineStarted: false,
      loaderInjected: true,
      bootInFlight: false,
      inMatch: true,
      fakePeerActive: false,
      tickPaused: false,
      autoCompareOn: true,
      rollbackEnabled: false,
      userInteracted: false,
    };
  }
  const { open } = value;
  return {
    engineStarted: open.engine === 'running',
    loaderInjected: open.loader !== 'none',
    bootInFlight: open.loader === 'loading',
    inMatch: open.match !== 'menus',
    fakePeerActive: open.match === 'playing',
    tickPaused: open.tick === 'paused',
    autoCompareOn: open.autoCompare !== 'off',
    rollbackEnabled: open.mode === 'rollback',
    userInteracted: open.interaction === 'touched',
  };
};

/** A state as one line: `leaving`, or each region's state in `RUN_REGIONS` order. */
export const runStateName = (value: RunStateValue): string => {
  if (value === 'leaving') return 'leaving';
  return RUN_REGIONS.map((name) => `${name}:${value.open[name]}`).join(' ');
};

/** The page's handler for each command. */
export interface RunHandlers {
  readonly fakePeerActive: (active: boolean) => void;
  readonly matchEntered: () => void;
  readonly matchLeft: (stopAutoCompare: boolean, rollbackChanged: boolean) => void;
  readonly startAutoCompare: (rollbackChanged: boolean) => void;
  readonly stopAutoCompare: () => void;
  readonly switchMode: (rollback: boolean) => void;
  readonly applyMode: (changed: boolean) => void;
  readonly pauseTick: (pauseAutoCompare: boolean) => void;
  readonly resumeTick: (resumeAutoCompare: boolean) => void;
  readonly stop: () => void;
}

const handle = (handlers: RunHandlers, command: RunCommand): void => {
  switch (command.type) {
    case 'fakePeerActive':
      handlers.fakePeerActive(command.active);
      break;
    case 'matchEntered':
      handlers.matchEntered();
      break;
    case 'matchLeft':
      handlers.matchLeft(command.stopAutoCompare, command.rollbackChanged);
      break;
    case 'startAutoCompare':
      handlers.startAutoCompare(command.rollbackChanged);
      break;
    case 'stopAutoCompare':
      handlers.stopAutoCompare();
      break;
    case 'switchMode':
      handlers.switchMode(command.rollback);
      break;
    case 'applyMode':
      handlers.applyMode(command.changed);
      break;
    case 'pauseTick':
      handlers.pauseTick(command.pauseAutoCompare);
      break;
    case 'resumeTick':
      handlers.resumeTick(command.resumeAutoCompare);
      break;
    case 'stop':
      handlers.stop();
      break;
  }
};

export interface RunStateOptions {
  readonly autoCompareDisabled: boolean;
  readonly handlers: RunHandlers;
}

/**
 * The page's run state. `send` takes what happened, moves the machine, then
 * runs the page's handler for each command the move issued, in order. A
 * handler may send again; that event is taken at once. Once Stop or Reset
 * has left, every event is ignored.
 */
export const createRunState = (options: RunStateOptions) => {
  let snapshot = initialRunState(options.autoCompareDisabled);

  const send = (event: RunEvent): void => {
    if (snapshot.status === 'done') return;
    const [next, commands] = transitionRunState(snapshot, event);
    snapshot = next;
    for (const command of commands) handle(options.handlers, command);
  };

  return {
    send,
    /** The run state as the page reads it. */
    flags: (): RunFlags => runFlags(snapshot.value),
    /** The machine's state as one line. */
    state: (): string => runStateName(snapshot.value),
  };
};
