/**
 * What the play page tells the player while its connection to the server is
 * down: the reconnecting banner, the "server is unreachable" note in a game,
 * the error in the lobby, and a notice when the first connection is slow.
 *
 * The rules are play.js's, unchanged:
 * - 2 s into an outage the banner says it is reconnecting;
 * - in a game (which keeps running peer to peer) it says the server is
 *   unreachable after 15 s, and stays up until the socket returns;
 * - in the lobby, where nothing works without the server, the page gives up
 *   with an error after 30 s;
 * - a first connection that has not come up after 10 s gets a notice.
 * Whether an outage is in a game or the lobby is decided when it starts.
 */

/** Where the page was when its socket went down. */
export type OutageWhere = 'game' | 'lobby';

/** The page effects the notices drive; play.js supplies them. */
export interface NoticeEffects {
  /** Show the banner: reconnecting to the server. */
  readonly showReconnecting: () => void;
  /** In a game: the server is unreachable, the game carries on. */
  readonly showServerDown: () => void;
  /** Take the banner down. */
  readonly hide: () => void;
  /** In the lobby: give up, the page cannot work without the server. */
  readonly giveUp: () => void;
  /** The first connection is taking long. */
  readonly slowFirstConnect: () => void;
}

export interface NoticeTimings {
  readonly bannerAfterMs: number;
  readonly serverDownAfterMs: number;
  readonly giveUpAfterMs: number;
  readonly slowFirstConnectMs: number;
}

export const NOTICE_TIMINGS: NoticeTimings = {
  bannerAfterMs: 2_000,
  serverDownAfterMs: 15_000,
  giveUpAfterMs: 30_000,
  slowFirstConnectMs: 10_000,
};

type Running = ReturnType<typeof setTimeout> | null;

export interface ConnectionNotices {
  /** The socket went down (or failed to connect) while the page was `where`. */
  readonly down: (where: OutageWhere) => void;
  /** The socket is connected: cancel every notice and take the banner down. */
  readonly up: () => void;
  /** The page is going away: cancel everything, show nothing. */
  readonly stop: () => void;
}

/**
 * Start the notices for a page whose first connection is under way (the
 * slow-first-connection notice starts counting now).
 */
export const startConnectionNotices = (
  effects: NoticeEffects,
  timings: NoticeTimings = NOTICE_TIMINGS,
): ConnectionNotices => {
  let firstConnect: Running = setTimeout(effects.slowFirstConnect, timings.slowFirstConnectMs);
  let banner: Running = null;
  let serverDown: Running = null;
  let giveUp: Running = null;

  const clear = (timer: Running): null => {
    if (timer !== null) clearTimeout(timer);
    return null;
  };
  const cancelAll = (): void => {
    firstConnect = clear(firstConnect);
    banner = clear(banner);
    serverDown = clear(serverDown);
    giveUp = clear(giveUp);
  };

  return {
    down: (where) => {
      banner ??= setTimeout(effects.showReconnecting, timings.bannerAfterMs);
      if (where === 'game') serverDown ??= setTimeout(effects.showServerDown, timings.serverDownAfterMs);
      else giveUp ??= setTimeout(effects.giveUp, timings.giveUpAfterMs);
    },
    up: () => {
      cancelAll();
      effects.hide();
    },
    stop: cancelAll,
  };
};
