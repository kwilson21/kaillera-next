import type { GameMode, SfuProvider } from '../../../shared/protocol/room-schemas.ts';

export interface SeatRecord {
  readonly slot: number;
  pid: string | null;
  name: string | null;
  seatGeneration: number;
  connectionId: string | null;
  connected: boolean;
  disconnectedAtMs: number | null;
  sfuOnlyPreferred: boolean;
  romReady: boolean;
  sealedAtFrame: number | null;
}

export interface ResultSettlement {
  readonly attemptId: number;
  readonly status: 'pending' | 'settled' | 'unconfirmed-conflict';
  readonly winnerSlot: number | null;
}

export interface JoinSpectatorResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly reason: string | null;
}

export interface JoinPlayerResult {
  readonly ok: boolean;
  readonly seat: SeatRecord | null;
  readonly reason: string | null;
}

export interface SocketCloseResult {
  readonly ignoredStale: boolean;
}

export interface StartAttemptResult {
  readonly ok: boolean;
  readonly attemptId: number;
  readonly reason: string | null;
}

export interface EndAttemptResult {
  readonly ok: boolean;
  readonly reason: string | null;
}

export interface FinalizedSeal {
  readonly slot: number;
  readonly sealFrame: number;
}

export interface SweepDeadlinesResult {
  readonly finalizedSeals: ReadonlyArray<FinalizedSeal>;
}

export interface RoomDomainOptions {
  readonly roomId: string;
  readonly mode: GameMode;
  readonly listed: boolean;
  readonly hasPassword: boolean;
  readonly captureAllowed: boolean;
  readonly nowMs: number;
  readonly sfuProvider?: SfuProvider | null | undefined;
  /** Test-only K4 mutant hook: disables stale connectionId guard when true. */
  readonly mutantIgnoreConnectionId?: boolean;
}
