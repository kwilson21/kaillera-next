import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { ShellEvent } from './shell-machine.ts';
import {
  getShellWait,
  startShellWait,
  type ShellRecoveryEvent,
  type ShellWaitHandle,
  type ShellWaitId,
} from './shell-waits.ts';

export const FATAL_WS_CODES: ReadonlySet<string> = new Set([
  'reconnect-exhausted',
  'reconnect-deadline',
  'ws-connect-timeout',
  'ROOM_NOT_FOUND',
  'ROOM_CLOSED',
  'ROOM_FULL',
  'JOIN_REJECTED',
]);

export interface RoomConnectGuardsOptions {
  readonly localPid: string;
  readonly getShellBinder: () => { dispatch(event: ShellEvent): void } | null;
  readonly setStatus: (message: string) => void;
  readonly onFatalError: (message: string, code?: string) => void;
  readonly onHostWaitChange?: ((waiting: boolean) => void) | undefined;
  readonly startWait?: (id: ShellWaitId, onDeadline: (ev: ShellRecoveryEvent) => void) => ShellWaitHandle;
}

export interface RoomConnectGuardsHandle {
  scheduleWsReconnect(delayMs: number, fn: () => void): void;
  clearWsReconnectTimer(): void;
  syncOwnerGrace(view: RoomView): void;
  handleWsError(code: string, message: string): void;
  handleSfuError(message: string): void;
  dispose(): void;
}

/** Coordinates bounded WS reconnect timers, host-return lobby grace watchdogs, and SFU/WS recovery. */
export function createRoomConnectGuards(opts: RoomConnectGuardsOptions): RoomConnectGuardsHandle {
  const launchWait = opts.startWait ?? startShellWait;
  let disposed = false;
  let wsReconnectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let ownerGraceWait: ShellWaitHandle | null = null;
  let watchedOwnerId: string | null = null;
  let lastHostWaiting = false;
  const setHostWaiting = (waiting: boolean): void => {
    if (waiting === lastHostWaiting) return;
    lastHostWaiting = waiting;
    opts.onHostWaitChange?.(waiting);
  };
  const recover = (waitId: ShellWaitId): void =>
    void opts.getShellBinder()?.dispatch({ type: getShellWait(waitId).recoveryEvent });
  const clearWsReconnectTimer = (): void => {
    if (wsReconnectTimer !== null) globalThis.clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  };
  const cancelOwnerGrace = (): void => {
    watchedOwnerId = null;
    ownerGraceWait?.cancel();
    ownerGraceWait = null;
  };
  return {
    scheduleWsReconnect(delayMs, fn) {
      if (disposed) return;
      clearWsReconnectTimer();
      wsReconnectTimer = globalThis.setTimeout(() => {
        wsReconnectTimer = null;
        if (!disposed) fn();
      }, delayMs);
    },
    clearWsReconnectTimer,
    syncOwnerGrace(view) {
      if (disposed) return;
      const ownerId = view.roomOwnerId;
      const hostSeat =
        view.matchHostSlot !== null
          ? (view.seats.find((s) => s.slot === view.matchHostSlot) ?? null)
          : ownerId !== null
            ? (view.seats.find((s) => s.pid === ownerId) ?? null)
            : null;
      const hostPid = hostSeat?.pid ?? ownerId;
      setHostWaiting(
        view.state === 'playing' &&
          hostSeat !== null &&
          hostPid !== null &&
          opts.localPid !== hostPid &&
          !hostSeat.connected &&
          hostSeat.sealedAtFrame === null,
      );
      const missing =
        view.state === 'lobby' &&
        ownerId !== null &&
        ownerId !== opts.localPid &&
        view.seats.some((s) => s.pid === ownerId && !s.connected);
      if (!missing) return cancelOwnerGrace();
      if (watchedOwnerId === ownerId && ownerGraceWait !== null) return;
      cancelOwnerGrace();
      watchedOwnerId = ownerId;
      const sec = Math.max(1, Math.round(getShellWait('host-return-wait').deadlineMs / 1000));
      opts.setStatus(`Host disconnected — waiting up to ${sec}s for host return…`);
      ownerGraceWait = launchWait('host-return-wait', () => {
        ownerGraceWait = watchedOwnerId = null;
        if (disposed) return;
        recover('host-return-wait');
        opts.setStatus('Host did not return within lobby grace window.');
      });
    },
    handleWsError(code, message) {
      if (disposed) return;
      opts.setStatus(`Room error (${code}): ${message}`);
      if (code === 'ws-connect-timeout' || code === 'reconnect-deadline') recover('ws-room-connect');
      if (FATAL_WS_CODES.has(code)) opts.onFatalError(message, code);
    },
    handleSfuError(_message) {
      if (disposed) return;
      opts.setStatus('Connection interrupted — retrying…');
      recover('sfu-attach-connect');
    },
    dispose() {
      disposed = true;
      clearWsReconnectTimer();
      cancelOwnerGrace();
      setHostWaiting(false);
    },
  };
}
