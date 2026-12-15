import { DISCONNECT_GRACE_S, LOBBY_OWNER_GRACE_S, MAX_DELAY } from '../../../shared/constants.ts';
import type {
  DeviceType,
  GameMode,
  InputType,
  RoomView,
  SfuProvider,
  TrainingConsentStatus,
} from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import { evaluateRoomDeadlines } from './deadlines.ts';
import {
  MAX_SPECTATORS,
  claimSlot as claimLobbySlot,
  createInitialSeats,
  joinSpectator as joinLobbySpectator,
  projectRoomView,
  releaseSlot as releaseLobbySlot,
  setPlayerName as setLobbyPlayerName,
  setRomReady as setLobbyRomReady,
  setSeatProfile as setLobbySeatProfile,
  setTrainingConsent as setLobbyTrainingConsent,
  updateRoomSettings as updateLobbySettings,
  vacateLobbySeat,
  validateReconnectClaims as validateLobbyReconnectClaims,
} from './room-lobby-ops.ts';
import type {
  ClaimSlotResult,
  EndAttemptResult,
  FinalizedSeal,
  JoinPlayerResult,
  JoinSpectatorResult,
  LobbyOpResult,
  ReleaseSlotResult,
  ResultSettlement,
  RomMetaInput,
  RoomDomainOptions,
  RoomSettingsPatch,
  SeatProfileResult,
  SeatRecord,
  SocketCloseResult,
  StartAttemptResult,
  SweepDeadlinesResult,
} from './room-types.ts';
import { evaluateSealDeadline, recordSealReport, startSealCollection, type SealCollection } from './seal-frame.ts';

export type * from './room-types.ts';
export { MAX_SPECTATORS };
const MAX_ENDED_ATTEMPTS = 64;

/**
 * Pure RoomDO Authoritative Domain Model (ADR v3.1 D5, D7, D18).
 * Zero Hono/Cloudflare/DO imports (enforced by boundary:worker-domain-no-cf-or-hono).
 */
export class RoomDomain {
  readonly roomId: string;
  roomVersion = 1;
  mode: GameMode;
  listed: boolean;
  hasPassword: boolean;
  captureAllowed: boolean;
  roomOwnerId: string | null = null;
  matchHostSlot: number | null = null;
  attemptId = 0;
  delay = 2;
  gameId: string | null = null;
  romSha256: string | null = null;
  romName: string | null = null;
  romSize: number | null = null;
  romSharing = false;
  sessionSaveHash: string | null = null;
  state: 'lobby' | 'playing' | 'closed' = 'lobby';
  sfuProvider: SfuProvider | null;
  attemptSlots: number[] | null = null;
  attemptContributorWithdrawn = false;
  readonly attemptContributors = new Map<string, TrainingConsentStatus>();
  romSharingAllowed: boolean;
  startedAtMs: number | null = null;
  lastActivityMs: number;
  ownerDisconnectedAtMs: number | null = null;

  readonly seats: SeatRecord[];
  readonly spectators = new Map<string, { pid: string; name: string | null; connectionId: string }>();
  readonly activeSeals = new Map<number, SealCollection>();
  private readonly resultVotes = new Map<number, number | null>();
  private readonly endedAttemptIds = new Set<number>();
  private resultConflictLocked = false;
  private readonly mutantIgnoreConnectionId: boolean;

  constructor(opts: RoomDomainOptions) {
    this.roomId = opts.roomId;
    this.mode = opts.mode;
    this.listed = opts.listed;
    this.hasPassword = opts.hasPassword;
    this.captureAllowed = opts.captureAllowed;
    this.sfuProvider = opts.sfuProvider ?? null;
    this.lastActivityMs = opts.nowMs;
    this.romSharingAllowed = opts.romSharingAllowed ?? true;
    this.mutantIgnoreConnectionId = opts.mutantIgnoreConnectionId ?? false;
    this.seats = createInitialSeats();
  }

  /** Join or reclaim a player seat. Increments roomVersion++ on any authoritative state change. */
  joinPlayer(
    pid: string,
    name: string,
    connectionId: string,
    sfuOnlyPreferred: boolean,
    nowMs: number,
  ): JoinPlayerResult {
    if (this.state === 'closed') return { ok: false, seat: null, reason: 'Room is closed' };
    this.lastActivityMs = nowMs;

    // Reconnect to existing seat owned by pid (refuse once sealing has begun or grace expired during play)
    const existing = this.seats.find((s) => s.pid === pid);
    if (existing) {
      const graceExpired =
        this.state === 'playing' &&
        existing.disconnectedAtMs !== null &&
        nowMs - existing.disconnectedAtMs >= DISCONNECT_GRACE_S * 1000;
      if (existing.sealedAtFrame !== null || this.activeSeals.has(existing.slot) || graceExpired)
        return { ok: false, seat: null, reason: 'Seat has been sealed or expired; rejoin requires a new admission' };
      existing.connectionId = connectionId;
      existing.connected = true;
      existing.disconnectedAtMs = null;
      existing.sfuOnlyPreferred = sfuOnlyPreferred;
      if (this.roomOwnerId === null) this.roomOwnerId = existing.pid;
      if (this.matchHostSlot === null) this.matchHostSlot = existing.slot;
      if (this.roomOwnerId === existing.pid) this.ownerDisconnectedAtMs = null;
      this.roomVersion += 1;
      return { ok: true, seat: existing, reason: null };
    }

    if (this.state === 'playing' && this.delay === 0)
      return {
        ok: false,
        seat: null,
        reason: 'Solo-to-2P join requires starting a new attempt with multiplayer delay >= 1',
      };

    const open = this.seats.find((s) => s.pid === null);
    if (!open) return { ok: false, seat: null, reason: 'All 4 player seats are occupied' };

    open.pid = pid;
    open.name = name;
    open.seatGeneration += 1;
    open.connectionId = connectionId;
    open.connected = true;
    open.disconnectedAtMs = null;
    open.sfuOnlyPreferred = sfuOnlyPreferred;
    open.romReady = false;
    open.sealedAtFrame = null;
    open.deviceType = undefined;
    open.inputType = undefined;
    open.trainingConsent = undefined;

    if (this.roomOwnerId === null) Object.assign(this, { roomOwnerId: pid, ownerDisconnectedAtMs: null });
    if (this.matchHostSlot === null) this.matchHostSlot = open.slot;
    if (this.state === 'playing') this.attemptContributors.set(pid, open.trainingConsent ?? 'unknown');
    this.roomVersion += 1;
    return { ok: true, seat: open, reason: null };
  }

  /** Handle socket close or explicit lobby leave carrying `(seatGeneration, connectionId)` (D5). */
  handleSocketClose(
    slot: number,
    seatGeneration: number,
    connectionId: string,
    nowMs: number,
    explicitLeave = false,
  ): SocketCloseResult {
    const seat = this.seats[slot];
    if (!seat || seat.pid === null) return { ignoredStale: true };
    if (
      !this.mutantIgnoreConnectionId &&
      (seat.seatGeneration !== seatGeneration || seat.connectionId !== connectionId)
    )
      return { ignoredStale: true };
    if (explicitLeave && this.state === 'lobby') {
      vacateLobbySeat(this, slot);
      if (this.seats.every((s) => s.pid === null) && this.spectators.size === 0) this.state = 'closed';
      this.lastActivityMs = nowMs;
      return { ignoredStale: false };
    }
    seat.connected = false;
    seat.connectionId = null;
    seat.disconnectedAtMs = nowMs;
    if (this.roomOwnerId === seat.pid) this.ownerDisconnectedAtMs = nowMs;
    if (explicitLeave && this.state === 'playing' && !this.seats.some((s) => s.pid !== null && s.connected)) {
      this.markAttemptEnded(this.attemptId);
      this.state = 'closed';
      this.startedAtMs = null;
    }
    this.roomVersion += 1;
    return { ignoredStale: false };
  }

  setRomReady(pid: string, ready: boolean, romMeta?: RomMetaInput, nowMs?: number): LobbyOpResult {
    return setLobbyRomReady(this, pid, ready, romMeta, nowMs);
  }

  setPlayerName(pid: string, cleanName: string, nowMs?: number): LobbyOpResult {
    return setLobbyPlayerName(this, pid, cleanName, nowMs);
  }

  setSeatProfile(
    pid: string,
    deviceType: DeviceType | undefined,
    inputType: InputType | undefined,
    nowMs: number,
  ): SeatProfileResult {
    return setLobbySeatProfile(this, pid, deviceType, inputType, nowMs);
  }

  setTrainingConsent(pid: string, consent: TrainingConsentStatus, nowMs: number): SeatProfileResult {
    return setLobbyTrainingConsent(this, pid, consent, nowMs);
  }

  updateRoomSettings(requesterPid: string, patch: RoomSettingsPatch, nowMs?: number): LobbyOpResult {
    return updateLobbySettings(this, requesterPid, patch, nowMs);
  }

  claimSlot(
    pid: string,
    cleanName: string | null,
    slot: number,
    connectionId: string,
    sfuOnlyPreferred: boolean,
    nowMs: number,
  ): ClaimSlotResult {
    return claimLobbySlot(this, pid, cleanName, slot, connectionId, sfuOnlyPreferred, nowMs);
  }

  releaseSlot(pid: string, connectionId: string, nowMs: number): ReleaseSlotResult {
    return releaseLobbySlot(this, pid, connectionId, nowMs);
  }

  /** Join or reconnect a spectator enforcing the hard 16-spectator capacity limit. */
  joinSpectator(pid: string, connectionId: string, nowMs: number, name: string | null = null): JoinSpectatorResult {
    return joinLobbySpectator(this, pid, connectionId, nowMs, name);
  }

  /** Validate stateless reconnectToken claims `(pid, seatGeneration, attemptId)` (D5, D17). */
  validateReconnectClaims(pid: string, seatGeneration: number, attemptId: number): number | null {
    return validateLobbyReconnectClaims(this, pid, seatGeneration, attemptId);
  }

  /** Start a new immutable attemptId epoch with fixed delay (D5, D13, D18). */
  startAttempt(
    requesterPid: string,
    mode: GameMode,
    delay: number,
    romSha256: string,
    sessionSaveHash: string | null,
    nowMs: number,
  ): StartAttemptResult {
    if (this.roomOwnerId !== requesterPid)
      return { ok: false, attemptId: this.attemptId, reason: 'Only roomOwnerId can start an attempt' };
    if (!Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY)
      return { ok: false, attemptId: this.attemptId, reason: `Invalid delay ${delay}` };
    const occupied = this.seats.filter((s) => s.pid !== null && s.connected && s.sealedAtFrame === null);
    if (occupied.length === 0) return { ok: false, attemptId: this.attemptId, reason: 'No connected players' };
    if (occupied.length === 1 && delay !== 0)
      return { ok: false, attemptId: this.attemptId, reason: 'Solo attempt delay must be 0' };
    if (occupied.length > 1 && delay < 1)
      return { ok: false, attemptId: this.attemptId, reason: 'Multiplayer delay must be >= 1' };

    const knownRom = findKnownRom(romSha256);
    if (knownRom) this.gameId = knownRom.gameId;
    else if (this.romSha256 !== romSha256) this.gameId = null;
    this.attemptId += 1;
    this.mode = mode;
    this.delay = delay;
    this.romSha256 = romSha256;
    this.sessionSaveHash = sessionSaveHash;
    this.state = 'playing';
    this.startedAtMs = nowMs;
    this.attemptSlots = occupied.map((s) => s.slot);
    this.matchHostSlot = occupied[0]!.slot;
    this.attemptContributors.clear();
    for (const s of occupied) if (s.pid) this.attemptContributors.set(s.pid, s.trainingConsent ?? 'unknown');
    this.attemptContributorWithdrawn = occupied.some((s) => s.trainingConsent === 'withdrawn');
    this.resetAttemptTracking(nowMs);
    return { ok: true, attemptId: this.attemptId, reason: null };
  }

  /** End the active attempt and return the room to the lobby while preserving monotonic attemptId. */
  endAttempt(requesterPid: string, attemptId: number, nowMs: number): EndAttemptResult {
    if (this.state !== 'playing') return { ok: false, reason: 'No active attempt' };
    if (attemptId !== this.attemptId) return { ok: false, reason: 'Attempt mismatch' };
    const isHost =
      this.roomOwnerId === requesterPid ||
      (this.matchHostSlot !== null && this.seats[this.matchHostSlot]?.pid === requesterPid);
    if (!isHost) return { ok: false, reason: 'Only host can end attempt' };
    if (requesterPid !== this.roomOwnerId) {
      const ownerSeat = this.roomOwnerId !== null ? this.seats.find((s) => s.pid === this.roomOwnerId) : undefined;
      const ownerGraceExpired =
        this.roomOwnerId === null ||
        !ownerSeat ||
        (!ownerSeat.connected &&
          this.ownerDisconnectedAtMs !== null &&
          nowMs - this.ownerDisconnectedAtMs >= LOBBY_OWNER_GRACE_S * 1000);
      if (ownerGraceExpired) Object.assign(this, { roomOwnerId: requesterPid, ownerDisconnectedAtMs: null });
    }
    this.markAttemptEnded(this.attemptId);
    this.state = 'lobby';
    this.startedAtMs = null;
    this.matchHostSlot = null;
    this.attemptSlots = null;
    this.resetAttemptTracking(nowMs);
    return { ok: true, reason: null };
  }

  isAttemptEnded(attemptId: number): boolean {
    return this.endedAttemptIds.has(attemptId);
  }

  markAttemptEnded(attemptId: number): void {
    if (attemptId <= 0) return;
    if (this.endedAttemptIds.size >= MAX_ENDED_ATTEMPTS) {
      const oldest = this.endedAttemptIds.values().next().value;
      if (oldest !== undefined) this.endedAttemptIds.delete(oldest);
    }
    this.endedAttemptIds.add(attemptId);
  }

  private resetAttemptTracking(nowMs: number): void {
    this.activeSeals.clear();
    this.resultVotes.clear();
    this.resultConflictLocked = false;
    for (const s of this.seats) s.sealedAtFrame = null;
    this.lastActivityMs = nowMs;
    this.roomVersion += 1;
  }

  /**
   * Conflict-safe result settlement (D5):
   * Conflicting results NEVER trigger winner rotation — settles as `unconfirmed-conflict` for retry.
   */
  reportMatchResult(attemptId: number, reporterSlot: number, winnerSlot: number | null): ResultSettlement {
    if (
      this.state !== 'playing' ||
      attemptId !== this.attemptId ||
      this.endedAttemptIds.has(attemptId) ||
      this.resultConflictLocked
    ) {
      return { attemptId, status: 'unconfirmed-conflict', winnerSlot: null };
    }
    if (this.attemptSlots !== null && !this.attemptSlots.includes(reporterSlot))
      return { attemptId, status: 'pending', winnerSlot: null };
    const seat = this.seats[reporterSlot];
    if (!seat || seat.pid === null || seat.sealedAtFrame !== null)
      return { attemptId, status: 'pending', winnerSlot: null };

    // Preserve first vote per slot; changing a vote to a different winner locks terminal conflict.
    if (this.resultVotes.has(reporterSlot)) {
      if (this.resultVotes.get(reporterSlot) !== winnerSlot) {
        this.resultConflictLocked = true;
        return { attemptId, status: 'unconfirmed-conflict', winnerSlot: null };
      }
    } else {
      this.resultVotes.set(reporterSlot, winnerSlot);
    }

    // Wait for participating unsealed seats frozen in attemptSlots (or all occupied unsealed seats if legacy null).
    const activeSet = this.attemptSlots;
    const requiredVoters = this.seats.filter(
      (s) => s.pid !== null && s.sealedAtFrame === null && (activeSet === null || activeSet.includes(s.slot)),
    );

    const distinctWinners = new Set<number | null>(this.resultVotes.values());
    if (distinctWinners.size > 1) {
      this.resultConflictLocked = true;
      return { attemptId, status: 'unconfirmed-conflict', winnerSlot: null };
    }
    if (requiredVoters.every((s) => this.resultVotes.has(s.slot))) return { attemptId, status: 'settled', winnerSlot };
    return { attemptId, status: 'pending', winnerSlot: null };
  }

  /**
   * Wake-time deadline sweep (D4, D5, D7):
   * Expands departed slots past 30s grace into 3s sealFrame collections and finalizes expired seals.
   */
  sweepDeadlines(nowMs: number): SweepDeadlinesResult {
    const connectedParticipants = this.seats.filter((s) => s.pid !== null && s.connected).length + this.spectators.size;
    const expired = evaluateRoomDeadlines(
      {
        roomState: this.state,
        lastActivityMs: this.lastActivityMs,
        connectedParticipants,
        ownerDisconnectedAtMs: this.ownerDisconnectedAtMs,
        seatDisconnectedAtMs: this.seats.map((s) => s.disconnectedAtMs),
      },
      nowMs,
    );

    if (expired.closeSilentRoom) {
      this.state = 'closed';
      this.startedAtMs = null;
      this.attemptSlots = null;
      this.roomVersion += 1;
      return { finalizedSeals: [] };
    }

    if (expired.transferOwnerFromGrace) {
      const nextOwner = this.seats.find((s) => s.pid !== null && s.connected);
      if (nextOwner) {
        Object.assign(this, { roomOwnerId: nextOwner.pid, ownerDisconnectedAtMs: null });
        this.roomVersion += 1;
      }
    }

    const finalizedSeals: FinalizedSeal[] = [];

    for (const slot of expired.expiredSeatSlots) {
      const seat = this.seats[slot]!;
      if (this.state === 'playing' && seat.sealedAtFrame === null && !this.activeSeals.has(slot)) {
        const remaining = this.seats
          .filter((s) => s.slot !== slot && s.pid !== null && s.connected && s.sealedAtFrame === null)
          .map((s) => s.slot);
        const col = startSealCollection(this.attemptId, slot, remaining, nowMs);
        this.activeSeals.set(slot, col);
        if (col.finalizedSealFrame !== null) {
          seat.sealedAtFrame = col.finalizedSealFrame;
          finalizedSeals.push({ slot, sealFrame: col.finalizedSealFrame });
        }
        // Reassign matchHostSlot in rollback/classic when host seals/expires; in streaming, end match cleanly.
        if (this.matchHostSlot === slot) {
          const nextSlot = this.mode === 'streaming' ? undefined : remaining.find((r) => !this.activeSeals.has(r));
          if (nextSlot !== undefined) {
            this.matchHostSlot = nextSlot;
          } else {
            this.matchHostSlot = null;
            this.state = 'lobby';
            this.startedAtMs = null;
            this.attemptSlots = null;
            this.markAttemptEnded(this.attemptId);
            if (this.mode === 'streaming') this.activeSeals.clear();
          }
        }
        this.roomVersion += 1;
      } else if (this.state === 'lobby') {
        vacateLobbySeat(this, slot);
      }
    }

    for (const [slot, col] of this.activeSeals.entries()) {
      const updated = evaluateSealDeadline(col, nowMs);
      if (updated !== col) {
        this.activeSeals.set(slot, updated);
        if (updated.finalizedSealFrame !== null) {
          const seat = this.seats[slot]!;
          seat.sealedAtFrame = updated.finalizedSealFrame;
          finalizedSeals.push({ slot, sealFrame: updated.finalizedSealFrame });
          this.roomVersion += 1;
        }
      }
    }

    return { finalizedSeals };
  }

  submitSealReport(
    attemptId: number,
    departedSlot: number,
    reporterSlot: number,
    highestContiguousFrame: number,
    nowMs: number,
  ): number | null {
    if (attemptId !== this.attemptId) return null;
    const col = this.activeSeals.get(departedSlot);
    if (!col || col.finalizedSealFrame !== null) return null;
    const updated = recordSealReport(col, reporterSlot, highestContiguousFrame, nowMs);
    this.activeSeals.set(departedSlot, updated);
    if (updated.finalizedSealFrame !== null) {
      const seat = this.seats[departedSlot]!;
      seat.sealedAtFrame = updated.finalizedSealFrame;
      this.roomVersion += 1;
      return updated.finalizedSealFrame;
    }
    return null;
  }

  /** Host-rendered OG preview privacy gate (D16). */
  isOgPreviewAllowed(): boolean {
    return this.listed && !this.hasPassword && this.captureAllowed;
  }

  /** Monotonically versioned view pushed to LobbyDO (D5). */
  toView(): RoomView {
    return projectRoomView(
      this,
      Array.from(this.spectators.values(), (s) => ({ pid: s.pid, name: s.name })),
    );
  }
}
