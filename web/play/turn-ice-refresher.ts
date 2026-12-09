import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { IceServerConfig } from '../transport/sfu-adapter.ts';
import {
  computeTurnRenewDelayMs,
  fetchTurnIceServersWithTtl,
  hasTurnUrl,
  isRoomTurnEligible,
  MAX_TURN_RENEW_FAILURES,
  TURN_RENEW_ERROR_BACKOFF_MS,
  TURN_RENEW_POLL_INTERVAL_MS,
} from './sfu-credentials.ts';

export interface TurnIceRefresher {
  noteInitialIceServers(attemptId: number, iceServers?: readonly IceServerConfig[], ttlSec?: number): void;
  syncRoomView(view: RoomView): void;
  tick(nowMs?: number): Promise<void>;
  dispose(): void;
}

export function createTurnIceRefresher(opts: {
  readonly fetchImpl: typeof fetch;
  readonly roomId: string;
  readonly localPid: string;
  readonly getReconnectToken: () => string | null;
  readonly onIceServers: (iceServers: readonly IceServerConfig[]) => boolean | void | Promise<boolean | void>;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
}): TurnIceRefresher {
  const nowMsFn = opts.nowMs ?? (() => Date.now());
  let activeView: RoomView | null = null;
  let activeAttemptId: number | null = null;
  let nextRefreshAtMs: number | null = null;
  let inFlight = false;
  let pendingResync = false;
  let consecutiveFailures = 0;
  let disposed = false;
  let pollTimer: ReturnType<typeof globalThis.setInterval> | null = null;

  const stopPolling = (): void => {
    if (pollTimer === null) return;
    globalThis.clearInterval(pollTimer);
    pollTimer = null;
  };
  const ensurePolling = (): void => {
    if (disposed || pollTimer !== null) return;
    pollTimer = globalThis.setInterval(() => void tick(), TURN_RENEW_POLL_INTERVAL_MS);
    if (
      typeof pollTimer === 'object' &&
      pollTimer !== null &&
      'unref' in pollTimer &&
      typeof pollTimer.unref === 'function'
    ) {
      pollTimer.unref();
    }
  };
  const scheduleFailureRetry = (): void => {
    consecutiveFailures += 1;
    if (consecutiveFailures < MAX_TURN_RENEW_FAILURES) {
      nextRefreshAtMs = nowMsFn() + TURN_RENEW_ERROR_BACKOFF_MS;
      ensurePolling();
    } else {
      stopPolling();
      nextRefreshAtMs = Number.POSITIVE_INFINITY;
    }
  };

  const tick = async (nowMs: number = nowMsFn()): Promise<void> => {
    if (disposed || !activeView || !isRoomTurnEligible(activeView, opts.localPid)) return;
    if (nextRefreshAtMs !== null && nowMs < nextRefreshAtMs) return;
    const reconnectToken = opts.getReconnectToken();
    if (!reconnectToken) return;
    if (inFlight) {
      pendingResync = true;
      return;
    }
    const targetAttempt = activeView.attemptId;
    inFlight = true;
    try {
      const res = await fetchTurnIceServersWithTtl(opts.fetchImpl, {
        roomId: opts.roomId,
        reconnectToken,
        timeoutMs: opts.timeoutMs,
      });
      if (
        disposed ||
        activeAttemptId !== targetAttempt ||
        !activeView ||
        !isRoomTurnEligible(activeView, opts.localPid)
      ) {
        return;
      }
      if (hasTurnUrl(res.iceServers)) {
        const applied = await opts.onIceServers(res.iceServers);
        if (
          disposed ||
          activeAttemptId !== targetAttempt ||
          !activeView ||
          !isRoomTurnEligible(activeView, opts.localPid)
        ) {
          return;
        }
        if (applied === false) {
          scheduleFailureRetry();
        } else {
          consecutiveFailures = 0;
          nextRefreshAtMs = nowMsFn() + computeTurnRenewDelayMs(res.ttlSec);
          ensurePolling();
        }
      } else if (res.turnDegraded === true) {
        scheduleFailureRetry();
        if (res.iceServers.length > 0) opts.onIceServers(res.iceServers);
      } else {
        stopPolling();
        nextRefreshAtMs = Number.POSITIVE_INFINITY;
        if (res.iceServers.length > 0) opts.onIceServers(res.iceServers);
      }
    } catch {
      if (disposed || activeAttemptId !== targetAttempt) return;
      scheduleFailureRetry();
    } finally {
      inFlight = false;
      if (pendingResync && !disposed) {
        pendingResync = false;
        void tick();
      }
    }
  };

  return {
    noteInitialIceServers(attemptId: number, iceServers?: readonly IceServerConfig[], ttlSec?: number): void {
      if (disposed || !hasTurnUrl(iceServers)) return;
      if (activeView !== null && attemptId < activeView.attemptId) return;
      if (activeAttemptId !== null && attemptId < activeAttemptId) return;
      activeAttemptId = attemptId;
      nextRefreshAtMs = nowMsFn() + computeTurnRenewDelayMs(ttlSec);
      consecutiveFailures = 0;
      if (activeView && isRoomTurnEligible(activeView, opts.localPid)) ensurePolling();
    },
    syncRoomView(view: RoomView): void {
      activeView = view;
      if (!isRoomTurnEligible(view, opts.localPid)) {
        pendingResync = false;
        stopPolling();
        nextRefreshAtMs = null;
        return;
      }
      if (activeAttemptId !== view.attemptId) {
        activeAttemptId = view.attemptId;
        nextRefreshAtMs = null;
        consecutiveFailures = 0;
      }
      void tick();
    },
    tick,
    dispose(): void {
      disposed = true;
      pendingResync = false;
      stopPolling();
      activeView = null;
    },
  };
}
