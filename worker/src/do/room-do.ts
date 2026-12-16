import type { ClientWsMessage, RoomView } from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { RoomDomain } from '../domain/room-state.ts';
import { migrateDoStorage } from './do-migrate.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import type { DurableObjectStorageLike } from './lobby-do.ts';
import type { UpsertRoomResult } from './lobby-view-store.ts';
import {
  buildAttemptStartedOutcome,
  buildLeftOutcome,
  buildRoomViewOutcome,
  buildSealReportOutcome,
  collectUnbroadcastedSealRequests,
  collectWakeBroadcasts,
  evaluateMatchResult,
  evaluateRoomMember,
  evaluateRtcSignalRelay,
  evaluateUploadScope,
  handleRoomDoHttpFetch,
  isSocketConnectionSuperseded,
  parseClientWsMessage,
  seedActiveSealBroadcasts,
} from './room-do-http.ts';
import { createRoomDO, type RoomDoEnv } from './room-do-binding.ts';
import {
  handleJoinWsMessage,
  handleLobbyWsMessage,
  isLobbyClientWsMessage,
  restoreLobbySocketAttachment,
  upsertPlayerProfile,
  type LobbyWsContext,
  type PlayerProfile,
} from './room-do-lobby-ws.ts';
import { loadPersistedRoomState, persistRoomState, persistSealReportRow } from './room-do-persistence.ts';
import {
  LOBBY_HEARTBEAT_INTERVAL_MS,
  RoomAlreadyExistsError,
  computeNextRoomAlarmMs,
  type AllocateRoomInput,
  type LobbyPublisher,
  type RecordSfuSessionMidsInput,
  type RecordSfuSessionMidsResult,
  type RegisterSfuSessionInput,
  type RegisterSfuSessionResult,
  type RoomAlarmOutcome,
  type RoomBroadcastEvent,
  type RoomCloseOutcome,
  type RoomDOControllerOptions,
  type RoomSocketAttachment,
  type RoomWsOutcome,
  type SfuSessionRecord,
  type UploadScopeCheck,
  type UploadScopeResult,
  type VerifyMemberInput,
  type VerifyMemberResult,
  type VerifySfuSessionInput,
  type VerifySfuSessionResult,
} from './room-do-storage.ts';
import {
  applySfuVerifyRateLimit,
  attachSfuPeers,
  clearSfuSessions,
  disconnectSpectator,
  pruneOrphanedSfuSessions,
  recordSfuSessionMids,
  registerSfuSession,
  verifySfuSessionOwner,
  type SfuSessionsEvictedHook,
} from './room-sfu-sessions.ts';

export { LOBBY_HEARTBEAT_INTERVAL_MS, RoomAlreadyExistsError };
export type * from './room-do-storage.ts';

/** Authoritative RoomDO controller (ADR v3.1 D4, D5, D7, D17, D18). */
export class RoomDOController {
  private readonly tokenSigningSecret: string;
  private readonly sql: PortableSqlStorage | null;
  private readonly storage: DurableObjectStorageLike | null;
  private readonly lobby: LobbyPublisher | null;
  private readonly nowMsFn: () => number;
  private readonly reconnectTokenTtlSec: number;
  private readonly mutantIgnoreConnectionId: boolean;
  private readonly onBroadcast: ((event: RoomBroadcastEvent) => void) | null;
  private readonly onSfuSessionsEvicted: SfuSessionsEvictedHook | null;

  private room: RoomDomain | null = null;
  private roomName = '';
  private gameTitle = '';
  private passwordHash: string | null = null;
  private passwordSalt: string | null = null;
  private passwordEpoch = 0;
  private migrated = false;
  private hydrated = false;
  private lastLobbyPublishMs = 0;
  private readonly attachments = new Map<string, RoomSocketAttachment>();
  private readonly playerProfiles = new Map<string, PlayerProfile>();
  private readonly activeSealBroadcasted = new Set<string>();
  private readonly sfuSessionRateLog = new Map<number | string, number[]>();
  private sfuSessions = new Map<string, SfuSessionRecord>();
  private sfuSessionMids = new Map<string, string[]>();

  constructor(opts: RoomDOControllerOptions) {
    this.tokenSigningSecret = opts.tokenSigningSecret;
    this.sql = opts.sql ?? null;
    this.storage = opts.storage ?? null;
    this.lobby = opts.lobby ?? null;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    this.reconnectTokenTtlSec = opts.reconnectTokenTtlSec ?? 3600;
    this.mutantIgnoreConnectionId = opts.mutantIgnoreConnectionId ?? false;
    this.onBroadcast = opts.onBroadcast ?? null;
    this.onSfuSessionsEvicted = opts.onSfuSessionsEvicted ?? null;
  }

  private viewOf(room: RoomDomain): RoomView {
    return attachSfuPeers(room, this.sfuSessions);
  }

  ensureInitialized(): void {
    if (!this.sql) return;
    if (!this.migrated) {
      migrateDoStorage(this.sql, { nowMs: this.nowMsFn });
      this.migrated = true;
    }
    if (this.hydrated) return;
    this.hydrated = true;
    if (this.room !== null) return;
    const loaded = loadPersistedRoomState(this.sql, { mutantIgnoreConnectionId: this.mutantIgnoreConnectionId });
    if (!loaded) return;
    this.room = loaded.room;
    this.roomName = loaded.roomName;
    this.gameTitle = loaded.gameTitle;
    this.passwordHash = loaded.passwordHash;
    this.passwordSalt = loaded.passwordSalt;
    this.lastLobbyPublishMs = loaded.lastLobbyPublishMs;
    this.sfuSessions = loaded.sfuSessions;
    this.sfuSessionMids = loaded.sfuSessionMids;
    seedActiveSealBroadcasts(loaded.room, this.activeSealBroadcasted);
  }

  ensureMigrated = (): void => this.ensureInitialized();
  isAllocated = (): boolean => (this.ensureInitialized(), this.room !== null);
  getDomain = (): RoomDomain | null => (this.ensureInitialized(), this.room);
  getAttachment = (connectionId: string): RoomSocketAttachment | null => this.attachments.get(connectionId) ?? null;

  /** Restore a hibernated socket attachment after DO cold wake. */
  restoreSocketAttachment(att: RoomSocketAttachment): void {
    this.ensureInitialized();
    if (this.room?.bannedPids.has(att.pid)) return;
    this.attachments.set(att.connectionId, att);
    restoreLobbySocketAttachment(this.room, this.playerProfiles, att);
  }

  async allocateRoom(input: AllocateRoomInput): Promise<RoomView> {
    this.ensureInitialized();
    const nowMs = input.nowMs ?? this.nowMsFn();
    if (this.room !== null) {
      await this.handleAlarm(nowMs);
      if (this.viewOf(this.room).state !== 'closed') throw new RoomAlreadyExistsError(input.roomId);
    }
    const domain = new RoomDomain({
      roomId: input.roomId,
      mode: input.mode,
      listed: input.listed,
      hasPassword: input.hasPassword,
      captureAllowed: input.captureAllowed,
      sfuProvider: input.sfuProvider ?? null,
      nowMs,
      mutantIgnoreConnectionId: this.mutantIgnoreConnectionId,
    });
    domain.gameId = input.gameId ?? null;
    this.room = domain;
    this.roomName = sanitizeUserText(input.roomName, 64) || input.roomId;
    this.gameTitle = sanitizeUserText(input.gameTitle ?? '', 64);
    this.passwordHash = input.passwordHash ?? null;
    this.passwordSalt = input.passwordSalt ?? null;
    this.attachments.clear();
    this.playerProfiles.clear();
    this.activeSealBroadcasted.clear();
    clearSfuSessions(
      this.sfuSessions,
      this.sfuSessionRateLog,
      this.sql,
      this.sfuSessionMids,
      this.onSfuSessionsEvicted,
    );
    await this.commitAndPublish(nowMs, false);
    return this.viewOf(domain);
  }

  async getView(nowMs: number = this.nowMsFn()): Promise<RoomView | null> {
    this.ensureInitialized();
    if (!this.room) return null;
    await this.handleAlarm(nowMs);
    return this.viewOf(this.room);
  }

  async validateUploadScope(check: UploadScopeCheck, nowMs: number = this.nowMsFn()): Promise<UploadScopeResult> {
    this.ensureInitialized();
    if (!this.room) return { ok: false, reason: 'Room does not exist' };
    await this.handleAlarm(nowMs);
    return evaluateUploadScope(this.room, check);
  }

  async verifyMember(input: VerifyMemberInput, nowMs: number = this.nowMsFn()): Promise<VerifyMemberResult> {
    this.ensureInitialized();
    if (!this.room) return { ok: false, reason: 'Room not found' };
    await this.handleAlarm(nowMs);
    const evaluated = evaluateRoomMember(this.room, input);
    return applySfuVerifyRateLimit(this.sfuSessions, this.sfuSessionRateLog, evaluated, input, nowMs);
  }

  async registerSfuSession(
    input: RegisterSfuSessionInput,
    nowMs: number = this.nowMsFn(),
  ): Promise<RegisterSfuSessionResult> {
    this.ensureInitialized();
    if (!this.room || this.room.state === 'closed') return { ok: false, changed: false, rateLimited: false };
    const res = registerSfuSession(
      this.sfuSessions,
      this.sfuSessionRateLog,
      this.sql,
      input,
      nowMs,
      this.sfuSessionMids,
      this.onSfuSessionsEvicted,
    );
    if (!res.ok || !res.changed || input.slot < 0) return res;
    this.room.roomVersion += 1;
    if (this.sql)
      persistRoomState(this.sql, this.room, nowMs, this.roomName, this.gameTitle, this.passwordHash, this.passwordSalt);
    this.onBroadcast?.({ type: 'room-view', view: this.viewOf(this.room) });
    return res;
  }

  async recordSfuSessionMids(input: RecordSfuSessionMidsInput): Promise<RecordSfuSessionMidsResult> {
    this.ensureInitialized();
    return recordSfuSessionMids(this.room, this.sfuSessions, this.sfuSessionMids, this.sql, input);
  }

  async verifySfuSessionOwner(
    input: VerifySfuSessionInput,
    nowMs: number = this.nowMsFn(),
  ): Promise<VerifySfuSessionResult> {
    this.ensureInitialized();
    if (!this.room) return { ok: false, reason: 'Room not found' };
    await this.handleAlarm(nowMs);
    return verifySfuSessionOwner(this.room, this.sfuSessions, this.sql, input);
  }

  async handleWsMessage(
    connectionId: string,
    rawMessage: string | ClientWsMessage,
    nowMs: number = this.nowMsFn(),
    clientIp?: string,
  ): Promise<RoomWsOutcome> {
    this.ensureInitialized();
    if (!this.room) return this.err('ROOM_NOT_FOUND', 'Room not initialized', []);

    const alarmRes = await this.handleAlarm(nowMs);
    const wakeBroadcasts = collectWakeBroadcasts(this.room.attemptId, alarmRes);

    const parsed = parseClientWsMessage(rawMessage);
    if (!parsed.ok) return this.err(parsed.code, parsed.message, wakeBroadcasts);

    const msg = parsed.data;
    const room = this.room;

    let att = this.attachments.get(connectionId);
    if (!att && clientIp) {
      att = { connectionId, pid: '', role: 'player', slot: null, seatGeneration: 0, joined: false, clientIp };
    }
    if (msg.type === 'join') {
      return handleJoinWsMessage(this.buildLobbyCtx(room, connectionId, att, nowMs, wakeBroadcasts), msg);
    }

    if (att?.joined && room.bannedPids.has(att.pid)) {
      this.attachments.delete(connectionId);
      return this.err('BANNED', 'You have been banned from this room', wakeBroadcasts);
    }

    if (att?.joined && isSocketConnectionSuperseded(room, att)) {
      return this.err('superseded_connection', 'Socket connection has been superseded', wakeBroadcasts);
    }

    if (isLobbyClientWsMessage(msg)) {
      return handleLobbyWsMessage(this.buildLobbyCtx(room, connectionId, att, nowMs, wakeBroadcasts), msg);
    }

    if (msg.type === 'leave') {
      const closed = await this.handleSocketClose(connectionId, nowMs, true);
      return buildLeftOutcome(closed.ignoredStale, closed.broadcasts, wakeBroadcasts);
    }

    if (msg.type === 'rtc-signal') return evaluateRtcSignalRelay(room, att, msg, wakeBroadcasts);

    if (msg.type === 'start-attempt' || msg.type === 'end-attempt') {
      if (!att || !att.joined || att.role !== 'player') {
        return this.err('UNAUTHORIZED', 'Player join required', wakeBroadcasts);
      }
      const res =
        msg.type === 'start-attempt'
          ? room.startAttempt(att.pid, msg.mode, msg.delay, msg.romSha256, msg.sessionSaveHash, nowMs)
          : room.endAttempt(att.pid, msg.attemptId, nowMs);
      if (!res.ok) {
        const code = msg.type === 'start-attempt' ? 'START_REJECTED' : 'END_REJECTED';
        return this.err(code, res.reason ?? 'Attempt transition rejected', wakeBroadcasts);
      }
      this.activeSealBroadcasted.clear();
      if (msg.type === 'start-attempt') {
        const known = findKnownRom(msg.romSha256);
        if (known) this.gameTitle = known.game;
        else if (room.romName) this.gameTitle = sanitizeUserText(room.romName, 64);
      }
      await this.commitAndPublish(nowMs, false);
      const view = this.viewOf(room);
      return msg.type === 'start-attempt'
        ? buildAttemptStartedOutcome(room.attemptId, view, wakeBroadcasts)
        : buildRoomViewOutcome(view, wakeBroadcasts);
    }

    if (msg.type === 'seal-report') {
      if (!att || !att.joined || att.role !== 'player' || att.slot === null) {
        return this.err('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
      }
      const finalized = room.submitSealReport(
        msg.attemptId,
        msg.departedSlot,
        att.slot,
        msg.highestContiguousFrame,
        nowMs,
      );
      if (this.sql) {
        persistSealReportRow(this.sql, msg.attemptId, msg.departedSlot, att.slot, msg.highestContiguousFrame, nowMs);
      }
      if (finalized !== null) await this.commitAndPublish(nowMs, false);
      return buildSealReportOutcome(msg, finalized, finalized !== null ? this.viewOf(room) : null, wakeBroadcasts);
    }

    if (msg.type === 'match-result') return evaluateMatchResult(room, att, msg, wakeBroadcasts);

    return { ok: true, error: null, reply: { type: 'room-view', view: this.viewOf(room) }, broadcasts: wakeBroadcasts };
  }

  private buildLobbyCtx(
    room: RoomDomain,
    connectionId: string,
    attachment: RoomSocketAttachment | undefined,
    nowMs: number,
    wakeBroadcasts: readonly RoomBroadcastEvent[],
  ): LobbyWsContext {
    return {
      room,
      connectionId,
      attachment,
      nowMs,
      wakeBroadcasts,
      tokenSigningSecret: this.tokenSigningSecret,
      reconnectTokenTtlSec: this.reconnectTokenTtlSec,
      passwordHash: this.passwordHash,
      passwordSalt: this.passwordSalt,
      viewOf: (r) => this.viewOf(r),
      setAttachment: (next) => this.attachments.set(connectionId, next),
      setGameTitle: (title) => {
        this.gameTitle = title;
      },
      getPlayerProfile: (pid) => this.playerProfiles.get(pid),
      setPlayerProfile: (pid, profile) => upsertPlayerProfile(this.playerProfiles, room, pid, profile),
      setRoomPassword: (h, s) => void ([this.passwordHash, this.passwordSalt] = [h, s]),
      bumpPasswordEpoch: () => (this.passwordEpoch += 1),
      getPasswordEpoch: () => this.passwordEpoch,
      attachments: this.attachments,
      activeSealBroadcasted: this.activeSealBroadcasted,
      pruneSfu: () =>
        pruneOrphanedSfuSessions(room, this.sfuSessions, this.sql, this.sfuSessionMids, this.onSfuSessionsEvicted),
      commitAndPublish: (ts, force) => this.commitAndPublish(ts, force),
    };
  }

  async handleSocketClose(
    connectionId: string,
    nowMs: number = this.nowMsFn(),
    explicitLeave = false,
  ): Promise<RoomCloseOutcome> {
    this.ensureInitialized();
    const att = this.attachments.get(connectionId);
    this.attachments.delete(connectionId);
    if (!this.room || !att || !att.joined) {
      return { ignoredStale: true, view: this.room ? this.viewOf(this.room) : null, broadcasts: [] };
    }
    const closeOk =
      att.role === 'spectator'
        ? disconnectSpectator(
            this.room,
            this.sfuSessions,
            this.sfuSessionRateLog,
            this.sql,
            att.pid,
            connectionId,
            this.sfuSessionMids,
            this.onSfuSessionsEvicted,
          )
        : att.slot !== null &&
          !this.room.handleSocketClose(att.slot, att.seatGeneration, att.connectionId, nowMs, explicitLeave)
            .ignoredStale;
    if (!closeOk) return { ignoredStale: true, view: this.viewOf(this.room), broadcasts: [] };
    if (explicitLeave && att.role === 'player')
      pruneOrphanedSfuSessions(this.room, this.sfuSessions, this.sql, this.sfuSessionMids, this.onSfuSessionsEvicted);
    await this.commitAndPublish(nowMs, false);
    const view = this.viewOf(this.room);
    return { ignoredStale: false, view, broadcasts: [{ type: 'room-view', view }] };
  }

  async handleAlarm(nowMs: number = this.nowMsFn()): Promise<RoomAlarmOutcome> {
    this.ensureInitialized();
    if (!this.room) return { finalizedSeals: [], sealRequests: [], view: null };
    const prevVersion = this.room.roomVersion;
    const sweep = this.room.sweepDeadlines(nowMs);
    pruneOrphanedSfuSessions(this.room, this.sfuSessions, this.sql, this.sfuSessionMids, this.onSfuSessionsEvicted);
    const sealRequests = collectUnbroadcastedSealRequests(this.room, this.activeSealBroadcasted);
    const connectedCount =
      this.room.seats.filter((s) => s.pid !== null && s.connected).length + this.room.spectators.size;
    const heartbeatDue =
      this.room.state !== 'closed' &&
      connectedCount > 0 &&
      nowMs - this.lastLobbyPublishMs >= LOBBY_HEARTBEAT_INTERVAL_MS;
    const stateChanged = this.room.roomVersion !== prevVersion || sealRequests.length > 0;
    let heartbeatPublished = false;
    if (stateChanged) {
      await this.commitAndPublish(nowMs, heartbeatDue);
      heartbeatPublished = heartbeatDue;
    } else {
      if (heartbeatDue) {
        await this.pushToLobby(nowMs, true);
        heartbeatPublished = true;
      }
      await this.scheduleNextDeadlineAlarm(nowMs);
    }
    const view = this.viewOf(this.room);
    return { finalizedSeals: sweep.finalizedSeals, sealRequests, view, stateChanged, heartbeatPublished };
  }

  async republishToLobby(nowMs: number = this.nowMsFn()): Promise<UpsertRoomResult | null> {
    this.ensureInitialized();
    if (!this.room || !this.lobby) return null;
    return this.pushToLobby(nowMs, true);
  }

  computeNextAlarmMs(nowMs: number = this.nowMsFn()): number | null {
    return computeNextRoomAlarmMs(this.room, nowMs, this.lastLobbyPublishMs);
  }

  private async commitAndPublish(nowMs: number, forceRepublish: boolean): Promise<void> {
    if (this.sql && this.room)
      persistRoomState(this.sql, this.room, nowMs, this.roomName, this.gameTitle, this.passwordHash, this.passwordSalt);
    await this.pushToLobby(nowMs, forceRepublish);
    await this.scheduleNextDeadlineAlarm(nowMs);
  }

  private async scheduleNextDeadlineAlarm(nowMs: number): Promise<void> {
    if (!this.storage?.setAlarm) return;
    const nextMs = computeNextRoomAlarmMs(this.room, nowMs, this.lastLobbyPublishMs);
    if (nextMs !== null) await this.storage.setAlarm(nextMs); // portable-deadline-reeval: re-evaluated on every wake
    else if (this.storage.deleteAlarm) await this.storage.deleteAlarm();
  }

  private async pushToLobby(nowMs: number, forceRepublish: boolean): Promise<UpsertRoomResult | null> {
    if (!this.room) return null;
    this.lastLobbyPublishMs = nowMs;
    if (!this.lobby) return null;
    const base = {
      view: this.viewOf(this.room),
      roomName: this.roomName,
      gameTitle: this.gameTitle,
      startedAtMs: this.room.startedAtMs,
      nowMs,
    };
    return await this.lobby.upsertRoom(forceRepublish ? { ...base, forceRepublish: true } : base);
  }

  private err(code: string, message: string, broadcasts: readonly RoomBroadcastEvent[]): RoomWsOutcome {
    return { ok: false, error: message, reply: { type: 'error', code, message }, broadcasts };
  }

  async handleFetch(request: Request): Promise<Response> {
    return handleRoomDoHttpFetch(this, request);
  }
}

export type { RoomDoEnv };
export const RoomDO = createRoomDO((opts) => new RoomDOController(opts));
export type RoomDO = InstanceType<typeof RoomDO>;
