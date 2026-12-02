/**
 * What this page is doing, as a pure synchronous state machine: showing the
 * lobby, joining a match already in play, or running a match. It is the page
 * half of specs/room_lifecycle.qnt (`Page = Lobby | Waiting | Running`). The
 * guest waiting for its host to return is modelled in
 * specs/room_member_return.qnt (room_late_join_host).
 *
 * play.js reads its lifecycle from here and keeps no flags of its own:
 *  - "is a game on" (anything but the lobby or waitingForHost);
 *  - "is the next engine start a late join" and "is the page waiting for a
 *    ROM before it can late-join" (the late-join states);
 *  - on a signaling reconnect the page reconciles with the server
 *    (`rejoined`), and a refused rejoin ends its game (`rejoinRefused`).
 */
import type { RoomStatus } from './protocol.ts';
import { reconcileRejoin } from './rejoin.ts';

export type SessionState =
  | 'lobby'
  | 'waitingForHost'
  /** An active guest has stopped its engine until its host can serve the match. */
  | 'lateJoinWaitingForHost'
  /** Joined a match in play; no usable ROM yet, the page is asking for one. */
  | 'lateJoinAwaitingRom'
  /** Joined a match in play; the next engine start is the late join. */
  | 'lateJoinStarting'
  /** The late-join engine is up and waiting for the match state. */
  | 'lateJoinSyncing'
  | 'running';

/** The questions play.js asks of the machine. */
export type SessionCheck = 'gameRunning' | 'lateJoin' | 'pendingLateJoin';

/** The answer to each question in a given state. */
export const sessionFlag = (state: SessionState, check: SessionCheck): boolean => {
  switch (check) {
    case 'gameRunning':
      return state !== 'lobby' && state !== 'waitingForHost';
    case 'pendingLateJoin':
      return state === 'lateJoinAwaitingRom';
    case 'lateJoin':
      return state === 'lateJoinAwaitingRom' || state === 'lateJoinStarting';
  }
};

/** What the machine reports. It never acts on these; the page logs them. */
export type SessionReport = { readonly type: 'late-join-stranded'; readonly matchId: string | null };

/** How long a late joiner may wait for state before it is reported. */
export const LATE_JOIN_REPORT_AFTER_MS = 20_000;

export interface SessionContext {
  readonly matchId: string | null;
  readonly socketUp: boolean;
  readonly lateJoinReportAfterMs: number;
}

export interface SessionSnapshot {
  readonly value: SessionState;
  readonly context: SessionContext;
}

export type SessionEvent =
  | {
      readonly type: 'joined';
      readonly status: RoomStatus;
      readonly matchId: string | null;
      readonly spectator: boolean;
      readonly streaming: boolean;
    }
  | { readonly type: 'gameStarted'; readonly matchId: string }
  | { readonly type: 'gameEnded' }
  | { readonly type: 'waitForHost' }
  | { readonly type: 'hostReturned' }
  | { readonly type: 'hostPeerLostDuringHold'; readonly matchId: string }
  | { readonly type: 'hostAvailableForMatch'; readonly matchId: string }
  | { readonly type: 'roomClosed' }
  | { readonly type: 'rejoined'; readonly playing: boolean; readonly matchId: string | null }
  | { readonly type: 'rejoinRefused' }
  | { readonly type: 'leftOutOfStart' }
  | { readonly type: 'lateJoinRomNeeded' }
  | { readonly type: 'lateJoinRomReady' }
  | { readonly type: 'engineStarted'; readonly connectOnly: boolean; readonly waitsForState: boolean }
  | { readonly type: 'admittedToStart' }
  | { readonly type: 'lateJoinSynced' }
  | { readonly type: 'socketDown' }
  | { readonly type: 'socketUp' };

export const initialSessionSnapshot = (lateJoinReportAfterMs: number = LATE_JOIN_REPORT_AFTER_MS): SessionSnapshot => ({
  value: 'lobby',
  context: { matchId: null, socketUp: true, lateJoinReportAfterMs },
});

const reconcileInGame = (snapshot: SessionSnapshot, playing: boolean, matchId: string | null): SessionSnapshot => {
  const verdict = reconcileRejoin(true, snapshot.context.matchId ?? '', playing, matchId ?? '');
  if (verdict === 'keep') return snapshot;
  return { value: 'lobby', context: { ...snapshot.context, matchId: null } };
};

/** Pure synchronous transition for the page session lifecycle. */
export const transitionSession = (snapshot: SessionSnapshot, event: SessionEvent): SessionSnapshot => {
  const { value, context } = snapshot;

  // Root-level transitions apply in every state.
  switch (event.type) {
    case 'socketDown':
      return { value, context: { ...context, socketUp: false } };
    case 'socketUp':
      return { value, context: { ...context, socketUp: true } };
    case 'hostPeerLostDuringHold':
      return context.matchId === event.matchId ? { value: 'lateJoinWaitingForHost', context } : snapshot;
    case 'gameEnded':
    case 'roomClosed':
    case 'rejoinRefused':
      return { value: 'lobby', context: { ...context, matchId: null } };
    default:
      break;
  }

  switch (value) {
    case 'lobby':
      if (event.type === 'waitForHost') return { value: 'waitingForHost', context };
      if (event.type === 'gameStarted') {
        return { value: 'running', context: { ...context, matchId: event.matchId } };
      }
      if (event.type === 'joined' && event.status === 'playing') {
        const target: SessionState = event.spectator && !event.streaming ? 'running' : 'lateJoinStarting';
        return { value: target, context: { ...context, matchId: event.matchId } };
      }
      return snapshot;

    case 'waitingForHost':
      if (event.type === 'hostReturned') return { value: 'lobby', context };
      if (event.type === 'gameStarted') {
        return { value: 'running', context: { ...context, matchId: event.matchId } };
      }
      return snapshot;

    case 'lateJoinWaitingForHost':
      if (event.type === 'gameStarted' && context.matchId !== event.matchId) {
        return { value: 'running', context: { ...context, matchId: event.matchId } };
      }
      if (event.type === 'hostAvailableForMatch' && context.matchId === event.matchId) {
        return { value: 'lateJoinStarting', context };
      }
      if (event.type === 'rejoined') return reconcileInGame(snapshot, event.playing, event.matchId);
      return snapshot;

    case 'lateJoinAwaitingRom':
      if (event.type === 'rejoined') return reconcileInGame(snapshot, event.playing, event.matchId);
      if (event.type === 'gameStarted') return { value, context: { ...context, matchId: event.matchId } };
      if (event.type === 'lateJoinRomReady') return { value: 'lateJoinStarting', context };
      return snapshot;

    case 'lateJoinStarting':
      if (event.type === 'rejoined') return reconcileInGame(snapshot, event.playing, event.matchId);
      if (event.type === 'gameStarted') return { value, context: { ...context, matchId: event.matchId } };
      if (event.type === 'lateJoinRomNeeded') return { value: 'lateJoinAwaitingRom', context };
      if (event.type === 'engineStarted') {
        if (event.connectOnly) return snapshot;
        return { value: event.waitsForState ? 'lateJoinSyncing' : 'running', context };
      }
      if (event.type === 'lateJoinSynced') return { value: 'running', context };
      return snapshot;

    case 'lateJoinSyncing':
      if (event.type === 'rejoined') return reconcileInGame(snapshot, event.playing, event.matchId);
      if (event.type === 'gameStarted') return { value, context: { ...context, matchId: event.matchId } };
      if (event.type === 'lateJoinSynced' || event.type === 'admittedToStart') {
        return { value: 'running', context };
      }
      if (event.type === 'leftOutOfStart') return { value: 'lateJoinStarting', context };
      return snapshot;

    case 'running':
      if (event.type === 'rejoined') return reconcileInGame(snapshot, event.playing, event.matchId);
      if (event.type === 'gameStarted') return { value, context: { ...context, matchId: event.matchId } };
      if (event.type === 'lateJoinRomNeeded') return { value: 'lateJoinAwaitingRom', context };
      if (event.type === 'leftOutOfStart') return { value: 'lateJoinStarting', context };
      return snapshot;
  }
};
