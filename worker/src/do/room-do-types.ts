import type { SfuProvider } from '../../../shared/protocol/room-schemas.ts';

export const CF_SESSION_ID_REGEX = /^[A-Za-z0-9_-]{4,128}$/;

export interface VerifyMemberInput {
  readonly pid?: string;
  readonly seatGeneration?: number;
  readonly tokenAttemptId?: number;
  readonly spectatorPid?: string;
  readonly forNewSfuSession?: boolean | undefined;
  readonly forSfuCredentials?: boolean | undefined;
  readonly forSfuProxy?: boolean | undefined;
}

export interface VerifyMemberResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly role?: 'host' | 'player' | 'spectator';
  readonly slot?: number;
  readonly attemptId?: number;
  readonly pinnedSfuProvider?: SfuProvider | undefined;
  readonly rateLimited?: boolean | undefined;
  readonly turnEligible?: boolean | undefined;
}

export interface EvictedSfuSession {
  readonly sessionId: string;
  readonly mids: readonly string[];
}

export interface RecordSfuSessionMidsInput {
  readonly sessionId: string;
  readonly pid: string;
  readonly slot: number;
  readonly seatGeneration: number;
  readonly mids: readonly string[];
}

export interface RecordSfuSessionMidsResult {
  readonly ok: boolean;
  readonly reason?: string | null | undefined;
}

export interface SfuSessionRecord {
  readonly sessionId: string;
  readonly slot: number;
  readonly pid: string;
  readonly seatGeneration: number;
  readonly attemptId: number;
  readonly createdAtMs: number;
}

export interface RegisterSfuSessionInput {
  readonly sessionId: string;
  readonly slot: number;
  readonly pid: string;
  readonly seatGeneration: number;
  readonly attemptId: number;
}

export interface RegisterSfuSessionResult {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly rateLimited: boolean;
  readonly reason?: string | null | undefined;
  readonly evictedSessions?: readonly EvictedSfuSession[] | undefined;
}

export interface VerifySfuSessionInput {
  readonly sessionId: string;
  readonly pid: string;
  readonly slot: number;
  readonly seatGeneration: number;
  readonly remoteSessionIds?: readonly string[] | undefined;
}

export interface VerifySfuSessionResult {
  readonly ok: boolean;
  readonly reason: string | null;
}
