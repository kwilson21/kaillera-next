/**
 * Driving the per-peer connection machine (peer-connection.ts) from the
 * rollback engine's events.
 *
 * For each other player (by slot) this page runs one machine for as long as
 * it is loaded, and hands it what the engine acted on: the roster, a signal,
 * a channel that opened, a connection found lost, one of the engine's own
 * timers. The engine calls `open` before it handles such an event and
 * `close` once it has decided (before its first `await`), with the event in
 * the machine's words; `close` hands it to the machine. It is being wired in
 * to decide one rule at a time (docs/roadmap.md), and its decisions replace
 * the engine's as they are. It decides the mesh health check (`decideHeal`;
 * specs/peer_connection.qnt, peer_connection_heal_one_side): the lower slot
 * resets and offers, the higher slot treats the dead channel as a drop it
 * has just noticed and waits for that offer. The initiating page executes the
 * machine's gameplay reconnect offers, backoff and give-up
 * (specs/reconnect_attempt.qnt). The tracked answering page uses the
 * machine's give-up deadline (specs/peer_connection.qnt).
 *
 * Startup and answer timers are still observed. Their machine deadlines run
 * late by `LATE_MS` (the frame-driven health check's by an hour), so an
 * engine timer can feed the same event to the observer with `fire`.
 *
 * Which attempt a signal belongs to comes from the `attemptId` the engine
 * puts on every `webrtc-signal` (attempt-id.ts). A signal without one comes
 * from a page made before signals carried it: the machine cannot say which
 * connection it is for, so that player is left to the engine from then on
 * (`stopWatching`; specs/peer_connection.qnt, oldPageAnswersWithNoLabelTest).
 *
 * Spectators are excluded. A late joiner, or a player whose startup was
 * not observed, can still drive its own numbered gameplay reconnects.
 *
 * Nothing here may reach the engine: every method catches what it throws.
 */
import {
  createPeerConnection,
  PEER_TIMING,
  type Attempt,
  type PeerCommand,
  type PeerConnection,
  type PeerDeadline,
  type PeerEvent,
  type PeerTiming,
} from './peer-connection.ts';

/**
 * What the machine is told when a frame closes: one of its events, one of
 * the engine's timers (`deadline`), or the health check acting on a player
 * whose channel it found not open (`heal`: the attempt of the connection it
 * found, which the machine takes as lost first if it still thought it open).
 */
export type DrivenEvent =
  | PeerEvent
  | { readonly type: 'deadline'; readonly deadline: PeerDeadline }
  | { readonly type: 'heal'; readonly page: string; readonly attempt: number };

/** One event the engine is handling for one player. */
export interface Frame {
  readonly slot: number | null;
  readonly key: string;
  open: boolean;
}

export interface PeerDriverOptions {
  /** This page's id, as the engine puts it on its offers. */
  readonly page: string;
  /** This page's slot now (`_playerSlot`). */
  readonly mySlot: () => number | null | undefined;
  /** How many offers the engine has made to a slot on this page. */
  readonly offersMade: (slot: number) => number;
  /** A line for the sync log. */
  readonly log: (line: string) => void;
  readonly timing?: PeerTiming;
}

/** The machine's own deadlines run this much later than the engine's timers for the same waits. */
export const LATE_MS = 5000;

/** The engine's numbers, run late (module comment). */
export const DRIVER_TIMING: PeerTiming = {
  ...PEER_TIMING,
  startupAfterMs: PEER_TIMING.startupAfterMs + LATE_MS,
  answerAfterMs: PEER_TIMING.answerAfterMs + LATE_MS,
  healAfterMs: 60 * 60_000,
};

/** Signals a player may send before the roster names their slot; past this they are left to the engine. */
export const HELD_MAX = 64;

const isPlayerSlot = (slot: number | null | undefined): slot is number =>
  typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 && slot <= 3;

type ReconnectCommand = Extract<PeerCommand, { type: 'offer' | 'drop' | 'backoff' }>;

interface AnswererWait {
  readonly giveUp: () => void;
  readonly relinquish: () => void;
}

interface Watch {
  answererDeadline: ReturnType<PeerConnection['armedDeadline']>;
  answererWait: AnswererWait | null;
  reconnect: ((command: ReconnectCommand) => void) | null;
  readonly mySlot: number;
  readonly peer: PeerConnection;
}

export const createPeerDriver = (options: PeerDriverOptions) => {
  const timing = options.timing ?? DRIVER_TIMING;
  const watches = new Map<number, Watch>();
  /** Slots with no machine on this page, and why. */
  const unwatched = new Map<number, string>();
  /** Events for a player whose slot the roster has yet to name, by their `_peers` key. */
  const held = new Map<string, DrivenEvent[]>();
  const heldOverflow = new Set<string>();
  let frames: Frame[] = [];
  let running = false;
  let joinedLate = false;
  let failed = false;

  const relinquishAnswererWait = (watch: Watch): void => {
    const wait = watch.answererWait;
    watch.answererWait = null;
    wait?.relinquish();
  };

  const unwatch = (slot: number, reason: string): void => {
    if (unwatched.has(slot)) return;
    unwatched.set(slot, reason);
    const watch = watches.get(slot);
    if (watch) relinquishAnswererWait(watch);
    if (!watch?.reconnect) {
      watches.delete(slot);
      void watch?.peer.stop();
    }
    options.log(`PEER-DRIVER slot=${slot} not driven: ${reason}`);
  };

  const dispatch = (watch: Watch, commands: readonly PeerCommand[]) => {
    for (const command of commands) {
      if (
        command.type === 'backoff' ||
        command.type === 'drop' ||
        (command.type === 'offer' && command.mode === 'reconnect')
      ) {
        watch.reconnect?.(command);
      }
    }
  };

  const watchFor = (slot: number | null, localReconnect = false): Watch | null => {
    if (!isPlayerSlot(slot) || (unwatched.has(slot) && !localReconnect)) return null;
    const mySlot = options.mySlot();
    if (!isPlayerSlot(mySlot) || mySlot === slot) return null;
    const known = watches.get(slot);
    if (known) {
      if (known.mySlot === mySlot) return known;
      unwatch(slot, `this page's slot changed from ${known.mySlot} to ${mySlot}`);
      return null;
    }
    if (joinedLate) {
      unwatch(slot, 'this page joined a match in play');
      if (!localReconnect) return null;
    }
    // The machine numbers its offers from 1: it must see every offer the engine makes to this player.
    if (options.offersMade(slot) > 0) {
      unwatch(slot, 'the engine offered to this player before it had a machine');
      if (!localReconnect) return null;
    }
    const peer = createPeerConnection({ mySlot, theirSlot: slot, timing, page: options.page }, (deadline, commands) => {
      if (
        deadline === 'giveUpAfter' &&
        watch.answererWait &&
        commands.some((command) => command.type === 'drop' && command.reason === 'gaveUp')
      ) {
        const wait = watch.answererWait;
        watch.answererWait = null;
        wait.giveUp();
      }
      dispatch(watch, commands);
    });
    const watch: Watch = { mySlot, peer, reconnect: null, answererDeadline: undefined, answererWait: null };
    watches.set(slot, watch);
    if (!unwatched.has(slot))
      options.log(`PEER-DRIVER slot=${slot} driven (this page: slot ${mySlot}, id ${options.page})`);
    if (running) peer.send({ type: 'matchStarted' });
    return watch;
  };

  /** Hand one event to the slot's machine. */
  const process = (slot: number, event: DrivenEvent): void => {
    const watch = watchFor(slot);
    if (!watch) return;
    if (event.type === 'deadline') {
      watch.peer.fire(event.deadline);
    } else if (event.type === 'heal') {
      if (watch.peer.state() === 'open') watch.peer.send({ type: 'lost', page: event.page, attempt: event.attempt });
      watch.peer.fire('healAfter');
    } else {
      watch.peer.send(event);
    }
  };

  /** The driver must never reach the engine: a throw turns it off, once logged. */
  const guard = <A>(run: () => A, fallback?: A): A | undefined => {
    if (failed) return fallback;
    try {
      return run();
    } catch (error) {
      failed = true;
      for (const watch of watches.values()) {
        relinquishAnswererWait(watch);
        watch.reconnect = null;
        void watch.peer.stop();
      }
      watches.clear();
      frames = [];
      const message = error instanceof Error ? error.message : 'not an Error';
      options.log(`PEER-DRIVER stopped: threw ${message}`);
      return fallback;
    }
  };

  const closeFrame = (frame: Frame): void => {
    frame.open = false;
    frames = frames.filter((f) => f !== frame);
  };

  return {
    /** The engine starts handling an event for the player under `key` (slot null: not known yet). */
    open: (slot: number | null | undefined, key: string): Frame | null =>
      guard(() => {
        const frame: Frame = { slot: isPlayerSlot(slot) ? slot : null, key, open: true };
        // The machine is made before the engine acts: it must see the first offer the engine makes.
        watchFor(frame.slot);
        frames = [...frames, frame];
        // A frame lives only while the engine's handler runs. One the
        // handler did not close (it threw) is let go; that player is left to
        // the engine, since the machine did not see that event.
        queueMicrotask(() =>
          guard(() => {
            if (!frame.open) return;
            closeFrame(frame);
            if (frame.slot !== null) unwatch(frame.slot, 'an event was not closed');
          }),
        );
        return frame;
      }, null) ?? null,

    /** The engine has decided what to do with the event: hand it to the machine. Null: not for the machine. */
    close: (frame: Frame | null | undefined, event: DrivenEvent | null): void =>
      guard(() => {
        if (!frame || !frame.open) return;
        closeFrame(frame);
        if (event === null) return;
        if (frame.slot !== null) {
          process(frame.slot, event);
          return;
        }
        if (heldOverflow.has(frame.key)) return;
        const list = held.get(frame.key) ?? [];
        if (list.length >= HELD_MAX) {
          held.delete(frame.key);
          heldOverflow.add(frame.key);
          return;
        }
        held.set(frame.key, [...list, event]);
      }),

    /**
     * The mesh health check found no open channel to the player under
     * `frame`: the machine decides what is done (onLost if it still held the
     * channel open, else onHealDeadline). Its
     * commands, for the engine to carry out; null when the machine does not
     * drive that player (the engine heals as before), or has no heal
     * deadline armed (it holds another wait: the engine heals as before, and
     * this is logged). Closes the frame.
     */
    decideHeal: (
      frame: Frame | null | undefined,
      found: { readonly page: string; readonly attempt: number },
    ): readonly PeerCommand[] | null =>
      guard(() => {
        if (!frame || !frame.open) return null;
        closeFrame(frame);
        if (frame.slot === null) return null;
        const watch = watchFor(frame.slot);
        if (!watch) return null;
        // A machine that still holds the channel open takes it for lost: that
        // is its decision (the lower slot offers, the higher slot waits).
        // Otherwise its heal deadline decides.
        const commands =
          watch.peer.state() === 'open'
            ? watch.peer.send({ type: 'lost', page: found.page, attempt: found.attempt })
            : watch.peer.fire('healAfter');
        if (commands === null) {
          options.log(`PEER-DRIVER slot=${frame.slot} heal not decided: the machine is ${watch.peer.state()}`);
        }
        return commands;
      }, null) ?? null,

    /** Bind the engine's cleanup to the active deadline without rearming it. */
    waitForReconnect: (slot: number, wait: AnswererWait): (() => void) | null =>
      guard(() => {
        const watch = watches.get(slot);
        if (!watch || watch.mySlot <= slot || unwatched.has(slot)) return null;
        const deadline = watch.peer.armedDeadline('giveUpAfter');
        // An evicted entry can leave an armed deadline until its last event reaches the machine.
        if (!deadline || watch.answererDeadline === deadline) return null;
        options.log(`PEER-DRIVER slot=${slot} armed answerer give-up`);
        watch.answererDeadline = deadline;
        watch.answererWait = wait;
        return () => {
          if (watch.answererWait === wait) watch.answererWait = null;
        };
      }, null) ?? null,

    /** Drive this page's reconnect even when a late or unlabelled peer has no observable startup history. */
    reconnect: (slot: number, issue: (command: ReconnectCommand) => void) => {
      const mySlot = options.mySlot();
      if (failed || !isPlayerSlot(mySlot) || mySlot >= slot) return null;
      const watch = watchFor(slot, true);
      if (!watch) return null;
      watch.reconnect = issue;
      const send = (event: PeerEvent) => {
        if (watch.reconnect === issue) dispatch(watch, watch.peer.send(event));
      };
      return {
        current: () => watch.reconnect === issue,
        offering: () => watch.peer.state() === 'reconnecting.offering',
        start: () => send({ type: 'beginReconnect', offersMade: options.offersMade(slot) }),
        failed: (id: Attempt) => send({ type: 'attemptFailed', ...id }),
        connected: (id: Attempt) => send({ type: 'transportConnected', ...id }),
        stop: () => {
          if (watch.reconnect !== issue) return;
          watch.reconnect = null;
          if (unwatched.has(slot)) {
            watches.delete(slot);
            void watch.peer.stop();
          }
        },
      };
    },

    /** The roster names the slot of the player under `key`: what was held for them reaches their machine. */
    identify: (key: string, slot: number | null | undefined): void =>
      guard(() => {
        if (!isPlayerSlot(slot)) return;
        if (heldOverflow.delete(key)) {
          unwatch(slot, 'too many signals before the roster named the player');
          return;
        }
        const list = held.get(key);
        held.delete(key);
        for (const event of list ?? []) process(slot, event);
      }),

    /** The engine runs resetPeerState for a player it has no slot for: what was held for them goes. */
    peerReset: (slot: number | null | undefined, key: string | null | undefined): void =>
      guard(() => {
        if (isPlayerSlot(slot) || !key) return;
        held.delete(key);
        heldOverflow.delete(key);
      }),

    /** Leave this player to the engine from now on (an old page, a late joiner). */
    stopWatching: (slot: number | null | undefined, key: string, reason: string): void =>
      guard(() => {
        if (isPlayerSlot(slot)) unwatch(slot, reason);
        held.delete(key);
      }),

    /** This page joined a match in play: the machine does not cover it. */
    joinedLate: (): void =>
      guard(() => {
        joinedLate = true;
        for (const slot of watches.keys()) unwatch(slot, 'this page joined a match in play');
      }),

    matchStarted: (): void =>
      guard(() => {
        running = true;
        for (const watch of watches.values()) watch.peer.send({ type: 'matchStarted' });
      }),

    /** stopSync: the engine closes every connection. The machines are told. */
    sessionEnded: (): void =>
      guard(() => {
        running = false;
        frames = [];
        held.clear();
        heldOverflow.clear();
        for (const [slot, watch] of watches) {
          watch.answererWait = null;
          watch.reconnect = null;
          if (unwatched.has(slot)) {
            watches.delete(slot);
            void watch.peer.stop();
            continue;
          }
          watch.peer.send({ type: 'matchEnded' });
          watch.peer.send({ type: 'left' });
        }
      }),

    /** For tests and logs: the slots driven now with their state, and the ones not driven with why. */
    status: () => ({
      watched: [...watches].flatMap(([slot, watch]) =>
        unwatched.has(slot) ? [] : [{ slot, state: watch.peer.state() }],
      ),
      unwatched: Object.fromEntries(unwatched),
    }),

    stop: (): void => {
      for (const watch of watches.values()) {
        watch.answererWait = null;
        watch.reconnect = null;
        void watch.peer.stop();
      }
      watches.clear();
    },
  };
};
export type PeerDriver = ReturnType<typeof createPeerDriver>;
