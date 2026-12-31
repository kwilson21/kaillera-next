import type {
  DeviceType,
  GameMode,
  InputType,
  SfuProvider,
  TrainingConsentStatus,
} from '../../../shared/protocol/room-schemas.ts';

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
  deviceType?: DeviceType | undefined;
  inputType?: InputType | undefined;
  trainingConsent?: TrainingConsentStatus | undefined;
}

export interface SpectatorRecord {
  readonly pid: string;
  name: string | null;
  connectionId: string;
  clientIp?: string | undefined;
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

export interface RomMetaInput {
  readonly sha256?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly size?: number | null | undefined;
}

export interface RoomSettingsPatch {
  readonly listed?: boolean | undefined;
  readonly captureAllowed?: boolean | undefined;
  readonly mode?: GameMode | undefined;
  readonly romSharing?: boolean | undefined;
  readonly password?: string | null | undefined;
}

export interface LobbyOpResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly reason: string | null;
}

export interface SeatProfileResult extends LobbyOpResult {
  readonly changed: boolean;
}

export interface ClaimSlotResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly reason: string | null;
  readonly changed: boolean;
  readonly seat: SeatRecord | null;
}

export interface ReleaseSlotResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly reason: string | null;
  readonly changed: boolean;
}

export interface RoomDomainOptions {
  readonly roomId: string;
  readonly mode: GameMode;
  readonly listed: boolean;
  readonly hasPassword: boolean;
  readonly captureAllowed: boolean;
  readonly nowMs: number;
  readonly sfuProvider?: SfuProvider | null | undefined;
  readonly romSharingAllowed?: boolean | undefined;
  /** Test-only K4 mutant hook: disables stale connectionId guard when true. */
  readonly mutantIgnoreConnectionId?: boolean;
}

/** Structural contract used by pure lobby helpers without importing `RoomDomain`. */
export interface RoomLobbyState {
  readonly roomId: string;
  roomVersion: number;
  mode: GameMode;
  listed: boolean;
  hasPassword: boolean;
  captureAllowed: boolean;
  roomOwnerId: string | null;
  matchHostSlot: number | null;
  readonly attemptId: number;
  readonly delay: number;
  gameId: string | null;
  romSha256: string | null;
  romName: string | null;
  romSize: number | null;
  romSharing: boolean;
  readonly sessionSaveHash: string | null;
  readonly state: 'lobby' | 'playing' | 'closed';
  readonly sfuProvider: SfuProvider | null;
  readonly attemptSlots: number[] | null;
  attemptContributorWithdrawn: boolean;
  readonly attemptContributors: Map<string, TrainingConsentStatus>;
  readonly romSharingAllowed: boolean;
  lastActivityMs: number;
  ownerDisconnectedAtMs: number | null;
  readonly seats: SeatRecord[];
  readonly spectators: Map<string, SpectatorRecord>;
  readonly bannedPids: ReadonlySet<string>;
  readonly moderatedInPlayPids: Set<string>;
  readonly activeSeals: ReadonlyMap<number, unknown>;
}
