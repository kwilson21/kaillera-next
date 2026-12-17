import type { RoomMatchSummary } from '../../../shared/protocol/match-schemas.ts';
import type { ClientWsMessage, RoomView } from '../../../shared/protocol/room-schemas.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { RoomDomain } from '../domain/room-state.ts';
import { migrateDoStorage } from './do-migrate.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import type { DurableObjectStorageLike } from './lobby-do.ts';
import type { UpsertRoomResult } from './lobby-view-store.ts';
import * as http from './room-do-http.ts';
import { createRoomDO, type RoomDoEnv } from './room-do-binding.ts';
import * as lobbyWs from './room-do-lobby-ws.ts';
import { loadPersistedRoomState, persistRoomState, persistSealReportRow } from './room-do-persistence.ts';
import * as S from './room-do-storage.ts';
import { RoomMatchHistoryStore, evaluateMatchMember, resolveAttemptGameTitle } from './room-match-history.ts';
import * as sfu from './room-sfu-sessions.ts';

export const { LOBBY_HEARTBEAT_INTERVAL_MS, RoomAlreadyExistsError } = S;
export type * from './room-do-storage.ts';

/** Authoritative RoomDO controller (ADR v3.1 D4, D5, D7, D17, D18). */
export class RoomDOController {
  private readonly tokenSigningSecret: string;
  private readonly sql: PortableSqlStorage | null;
  private readonly storage: DurableObjectStorageLike | null;
  private readonly lobby: S.LobbyPublisher | null;
  private readonly nowMsFn: () => number;
  private readonly reconnectTokenTtlSec: number;
  private readonly mutantIgnoreConnectionId: boolean;
  private readonly onBroadcast: ((event: S.RoomBroadcastEvent) => void) | null;
  private readonly onSfuSessionsEvicted: sfu.SfuSessionsEvictedHook | null;
  private readonly matchHistory = new RoomMatchHistoryStore();

  private room: RoomDomain | null = null;
  private roomName = '';
  private gameTitle = '';
  private passwordHash: string | null = null;
  private passwordSalt: string | null = null;
  private passwordEpoch = 0;
  private migrated = false;
  private hydrated = false;
  private lastLobbyPublishMs = 0;
  private readonly attachments = new Map<string, S.RoomSocketAttachment>();
  private readonly playerProfiles = new Map<string, lobbyWs.PlayerProfile>();
  private readonly activeSealBroadcasted = new Set<string>();
  private readonly sfuSessionRateLog = new Map<number | string, number[]>();
  private sfuSessions = new Map<string, S.SfuSessionRecord>();
  private sfuSessionMids = new Map<string, string[]>();

  constructor(opts: S.RoomDOControllerOptions) {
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
    return sfu.attachSfuPeers(room, this.sfuSessions);
  }

  ensureInitialized(): void {
    if (!this.sql) return;
    if (!this.migrated) {
      migrateDoStorage(this.sql, { nowMs: this.nowMsFn });
      this.migrated = true;
    }
    if (this.hydrated) return;
    this.hydrated = true;
    this.matchHistory.hydrate(this.sql);
    if (this.room !== null) return;
    const loaded = loadPersistedRoomState(this.sql, { mutantIgnoreConnectionId: this.mutantIgnoreConnectionId });
    if (!loaded) return;
    Object.assign(this, {
      room: loaded.room,
      roomName: loaded.roomName,
      gameTitle: loaded.gameTitle,
      passwordHash: loaded.passwordHash,
      passwordSalt: loaded.passwordSalt,
      lastLobbyPublishMs: loaded.lastLobbyPublishMs,
      sfuSessions: loaded.sfuSessions,
      sfuSessionMids: loaded.sfuSessionMids,
    });
    http.seedActiveSealBroadcasts(loaded.room, this.activeSealBroadcasted);
  }

  ensureMigrated = (): void => this.ensureInitialized();
  isAllocated = (): boolean => (this.ensureInitialized(), this.room !== null);
  getDomain = (): RoomDomain | null => (this.ensureInitialized(), this.room);
  getAttachment = (connectionId: string): S.RoomSocketAttachment | null => this.attachments.get(connectionId) ?? null;

  /** Restore a hibernated socket attachment after DO cold wake. */
  restoreSocketAttachment(att: S.RoomSocketAttachment): void {
    this.ensureInitialized();
    if (this.room?.bannedPids.has(att.pid)) return;
    this.attachments.set(att.connectionId, att);
    lobbyWs.restoreLobbySocketAttachment(this.room, this.playerProfiles, att);
  }

  async allocateRoom(input: S.AllocateRoomInput): Promise<RoomView> {
    this.ensureInitialized();
    const nowMs = input.nowMs ?? this.nowMsFn();
    if (this.room !== null) {
      await this.handleAlarm(nowMs);
      if (this.viewOf(this.room).state !== 'closed') throw new S.RoomAlreadyExistsError(input.roomId);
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
    const [p, g] = [this.playerProfiles, this.attachments];
    g.clear();
    p.clear();
    this.activeSealBroadcasted.clear();
    this.matchHistory.clear();
    sfu.clearSfuSessions(
      this.sfuSessions,
      this.sfuSessionRateLog,
      this.sql,
      this.sfuSessionMids,
      this.onSfuSessionsEvicted,
    );
    await this.commitAndPublish(nowMs, false);
    return this.viewOf(domain);
  }

  private async readyRoom(nowMs: number): Promise<RoomDomain | null> {
    this.ensureInitialized();
    if (!this.room) return null;
    await this.handleAlarm(nowMs);
    return this.room;
  }

  private pruneSfu(): void {
    if (this.room)
      sfu.pruneOrphanedSfuSessions(
        this.room,
        this.sfuSessions,
        this.sql,
        this.sfuSessionMids,
        this.onSfuSessionsEvicted,
      );
  }

  async getView(nowMs: number = this.nowMsFn()): Promise<RoomView | null> {
    const r = await this.readyRoom(nowMs);
    return r ? this.viewOf(r) : null;
  }

  async validateUploadScope(check: S.UploadScopeCheck, nowMs: number = this.nowMsFn()): Promise<S.UploadScopeResult> {
    const r = await this.readyRoom(nowMs);
    return r ? http.evaluateUploadScope(r, check) : { ok: false, reason: 'Room does not exist' };
  }

  async verifyMember(input: S.VerifyMemberInput, nowMs: number = this.nowMsFn()): Promise<S.VerifyMemberResult> {
    const r = await this.readyRoom(nowMs);
    if (!r) return { ok: false, reason: 'Room not found' };
    return sfu.applySfuVerifyRateLimit(
      this.sfuSessions,
      this.sfuSessionRateLog,
      http.evaluateRoomMember(r, input),
      input,
      nowMs,
    );
  }

  getMatches = async (nowMs: number = this.nowMsFn()): Promise<readonly RoomMatchSummary[] | null> =>
    (await this.readyRoom(nowMs)) ? this.matchHistory.listSummaries() : null;

  getMatchDetail = async (attemptId: number, nowMs: number = this.nowMsFn()): Promise<S.StoredRoomMatch | null> =>
    (await this.readyRoom(nowMs)) ? this.matchHistory.getMatch(attemptId) : null;

  claimMatchKrecUpload = async (attemptId: number, claimId: string): Promise<S.MarkKrecUploadedResult> => (
    this.ensureInitialized(),
    this.room
      ? this.matchHistory.claimKrecUpload(attemptId, claimId, this.nowMsFn())
      : { ok: false, objectKey: '', deduplicated: false, rejected: 'not-found' }
  );

  releaseMatchKrecUpload = async (attemptId: number, claimId: string): Promise<void> => {
    this.ensureInitialized();
    this.matchHistory.releaseKrecUpload(attemptId, claimId);
  };

  markMatchKrecUploaded = async (
    attemptId: number,
    objectKey: string,
    claimId?: string,
  ): Promise<S.MarkKrecUploadedResult> => (
    this.ensureInitialized(),
    this.room
      ? this.matchHistory.markKrecUploaded(attemptId, objectKey, claimId, this.nowMsFn())
      : { ok: false, objectKey: '', deduplicated: false, rejected: 'not-found' }
  );

  verifyMatchMember = async (i: S.VerifyMemberInput, nowMs = this.nowMsFn()): Promise<S.VerifyMemberResult> => {
    const r = await this.readyRoom(nowMs);
    return r ? evaluateMatchMember(r, i) : { ok: false, reason: 'Room not found' };
  };

  async registerSfuSession(
    input: S.RegisterSfuSessionInput,
    nowMs: number = this.nowMsFn(),
  ): Promise<S.RegisterSfuSessionResult> {
    this.ensureInitialized();
    if (!this.room || this.room.state === 'closed') return { ok: false, changed: false, rateLimited: false };
    const res = sfu.registerSfuSession(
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
    this.persistRoom(nowMs);
    this.onBroadcast?.({ type: 'room-view', view: this.viewOf(this.room) });
    return res;
  }

  async recordSfuSessionMids(input: S.RecordSfuSessionMidsInput): Promise<S.RecordSfuSessionMidsResult> {
    this.ensureInitialized();
    return sfu.recordSfuSessionMids(this.room, this.sfuSessions, this.sfuSessionMids, this.sql, input);
  }

  verifySfuSessionOwner = async (
    i: S.VerifySfuSessionInput,
    nowMs = this.nowMsFn(),
  ): Promise<S.VerifySfuSessionResult> => {
    const r = await this.readyRoom(nowMs);
    return r ? sfu.verifySfuSessionOwner(r, this.sfuSessions, this.sql, i) : { ok: false, reason: 'Room not found' };
  };

  async handleWsMessage(
    connectionId: string,
    rawMessage: string | ClientWsMessage,
    nowMs: number = this.nowMsFn(),
    clientIp?: string,
  ): Promise<S.RoomWsOutcome> {
    this.ensureInitialized();
    if (!this.room) return this.err('ROOM_NOT_FOUND', 'Room not initialized', []);

    const alarmRes = await this.handleAlarm(nowMs);
    const wakeBroadcasts = http.collectWakeBroadcasts(this.room.attemptId, alarmRes);

    const parsed = http.parseClientWsMessage(rawMessage);
    if (!parsed.ok) return this.err(parsed.code, parsed.message, wakeBroadcasts);

    const msg = parsed.data;
    const room = this.room;

    const att =
      this.attachments.get(connectionId) ??
      (clientIp
        ? { connectionId, pid: '', role: 'player', slot: null, seatGeneration: 0, joined: false, clientIp }
        : undefined);
    if (msg.type !== 'join') {
      if (att?.joined && room.bannedPids.has(att.pid)) {
        this.attachments.delete(connectionId);
        return this.err('BANNED', 'You have been banned from this room', wakeBroadcasts);
      }
      if (att?.joined && http.isSocketConnectionSuperseded(room, att)) {
        return this.err('superseded_connection', 'Socket connection has been superseded', wakeBroadcasts);
      }
    }
    if (msg.type === 'join') {
      const out = await lobbyWs.handleJoinWsMessage(
        this.buildLobbyCtx(room, connectionId, att, nowMs, wakeBroadcasts),
        msg,
      );
      if (out.ok && msg.role === 'player') this.matchHistory.syncJoinConsent(room, msg.pid);
      return out;
    }
    if (lobbyWs.isLobbyClientWsMessage(msg)) {
      const [wasPlaying, prevAttemptId] = [room.state === 'playing', room.attemptId];
      const out = await lobbyWs.handleLobbyWsMessage(
        this.buildLobbyCtx(room, connectionId, att, nowMs, wakeBroadcasts),
        msg,
      );
      if (out.ok && wasPlaying && room.state !== 'playing') this.matchHistory.recordEnded(prevAttemptId, nowMs);
      if (out.ok && msg.type === 'set-training-consent') {
        if (msg.consent === 'withdrawn' || (msg.consent === 'declined' && room.state === 'playing')) {
          this.matchHistory.onConsentChanged(room.attemptId, msg.consent);
        }
      }
      return out;
    }

    if (msg.type === 'leave') {
      const closed = await this.handleSocketClose(connectionId, nowMs, true);
      return http.buildLeftOutcome(closed.ignoredStale, closed.broadcasts, wakeBroadcasts);
    }

    if (msg.type === 'rtc-signal') return http.evaluateRtcSignalRelay(room, att, msg, wakeBroadcasts);

    if (msg.type === 'start-attempt' || msg.type === 'end-attempt') {
      const check = http.evaluateAttemptTransition(room, att, msg, nowMs, wakeBroadcasts);
      if (!check.ok) return check.outcome;
      this.activeSealBroadcasted.clear();
      if (msg.type === 'start-attempt') {
        this.gameTitle = resolveAttemptGameTitle(msg.romSha256, room.romName, this.gameTitle);
        this.matchHistory.recordStarted(room, this.gameTitle, nowMs);
      } else {
        this.matchHistory.recordEnded(msg.attemptId, nowMs);
      }
      await this.commitAndPublish(nowMs, false);
      const view = this.viewOf(room);
      return msg.type === 'start-attempt'
        ? http.buildAttemptStartedOutcome(room.attemptId, view, wakeBroadcasts)
        : http.buildRoomViewOutcome(view, wakeBroadcasts);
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
      if (this.sql)
        persistSealReportRow(this.sql, msg.attemptId, msg.departedSlot, att.slot, msg.highestContiguousFrame, nowMs);
      if (finalized !== null) await this.commitAndPublish(nowMs, false);
      return http.buildSealReportOutcome(msg, finalized, finalized !== null ? this.viewOf(room) : null, wakeBroadcasts);
    }

    if (msg.type === 'match-result') {
      const out = http.evaluateMatchResult(room, att, msg, wakeBroadcasts);
      this.matchHistory.recordMatchResultBroadcasts(msg.attemptId, msg.finalFrame, out.broadcasts);
      return out;
    }

    return { ok: true, error: null, reply: { type: 'room-view', view: this.viewOf(room) }, broadcasts: wakeBroadcasts };
  }

  private buildLobbyCtx(
    room: RoomDomain,
    connectionId: string,
    attachment: S.RoomSocketAttachment | undefined,
    nowMs: number,
    wakeBroadcasts: readonly S.RoomBroadcastEvent[],
  ): lobbyWs.LobbyWsContext {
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
      setGameTitle: (title) => void (this.gameTitle = title),
      getPlayerProfile: (pid) => this.playerProfiles.get(pid),
      setPlayerProfile: (pid, profile) => lobbyWs.upsertPlayerProfile(this.playerProfiles, room, pid, profile),
      setRoomPassword: (h, s) => void ([this.passwordHash, this.passwordSalt] = [h, s]),
      bumpPasswordEpoch: () => (this.passwordEpoch += 1),
      getPasswordEpoch: () => this.passwordEpoch,
      attachments: this.attachments,
      activeSealBroadcasted: this.activeSealBroadcasted,
      pruneSfu: () => this.pruneSfu(),
      commitAndPublish: (ts, force) => this.commitAndPublish(ts, force),
    };
  }

  async handleSocketClose(
    connectionId: string,
    nowMs: number = this.nowMsFn(),
    explicitLeave = false,
  ): Promise<S.RoomCloseOutcome> {
    this.ensureInitialized();
    const att = this.attachments.get(connectionId);
    this.attachments.delete(connectionId);
    if (!this.room || !att || !att.joined) {
      return { ignoredStale: true, view: this.room ? this.viewOf(this.room) : null, broadcasts: [] };
    }
    const [wasPlaying, prevAttemptId] = [this.room.state === 'playing', this.room.attemptId];
    const closeOk =
      att.role === 'spectator'
        ? sfu.disconnectSpectator(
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
    if (wasPlaying && this.room.state !== 'playing') this.matchHistory.recordEnded(prevAttemptId, nowMs);
    if (explicitLeave && att.role === 'player') this.pruneSfu();
    await this.commitAndPublish(nowMs, false);
    const view = this.viewOf(this.room);
    return { ignoredStale: false, view, broadcasts: [{ type: 'room-view', view }] };
  }

  async handleAlarm(nowMs: number = this.nowMsFn()): Promise<S.RoomAlarmOutcome> {
    this.ensureInitialized();
    if (!this.room) return { finalizedSeals: [], sealRequests: [], view: null };
    const [prevVersion, wasPlaying, prevAttemptId] = [
      this.room.roomVersion,
      this.room.state === 'playing',
      this.room.attemptId,
    ];
    const sweep = this.room.sweepDeadlines(nowMs);
    if (wasPlaying && this.room.state !== 'playing') this.matchHistory.recordEnded(prevAttemptId, nowMs);
    this.pruneSfu();
    const sealRequests = http.collectUnbroadcastedSealRequests(this.room, this.activeSealBroadcasted);
    const connectedCount =
      this.room.seats.filter((s) => s.pid !== null && s.connected).length + this.room.spectators.size;
    const heartbeatDue =
      this.room.state !== 'closed' &&
      connectedCount > 0 &&
      nowMs - this.lastLobbyPublishMs >= S.LOBBY_HEARTBEAT_INTERVAL_MS;
    const stateChanged = this.room.roomVersion !== prevVersion || sealRequests.length > 0;
    const heartbeatPublished = heartbeatDue;
    if (stateChanged) await this.commitAndPublish(nowMs, heartbeatDue);
    else {
      if (heartbeatDue) await this.pushToLobby(nowMs, true);
      await S.scheduleNextRoomAlarm(this.storage, this.room, nowMs, this.lastLobbyPublishMs);
    }
    const view = this.viewOf(this.room);
    return { finalizedSeals: sweep.finalizedSeals, sealRequests, view, stateChanged, heartbeatPublished };
  }

  republishToLobby = async (nowMs: number = this.nowMsFn()): Promise<UpsertRoomResult | null> => (
    this.ensureInitialized(),
    this.room && this.lobby ? this.pushToLobby(nowMs, true) : null
  );

  computeNextAlarmMs = (nowMs: number = this.nowMsFn()): number | null =>
    S.computeNextRoomAlarmMs(this.room, nowMs, this.lastLobbyPublishMs);

  private persistRoom(nowMs: number): void {
    if (this.sql && this.room)
      persistRoomState(this.sql, this.room, nowMs, this.roomName, this.gameTitle, this.passwordHash, this.passwordSalt);
  }

  private async commitAndPublish(nowMs: number, forceRepublish: boolean): Promise<void> {
    this.persistRoom(nowMs);
    await this.pushToLobby(nowMs, forceRepublish);
    await S.scheduleNextRoomAlarm(this.storage, this.room, nowMs, this.lastLobbyPublishMs);
  }

  private async pushToLobby(nowMs: number, forceRepublish: boolean): Promise<UpsertRoomResult | null> {
    const r = this.room;
    if (!r) return null;
    this.lastLobbyPublishMs = nowMs;
    return S.publishRoomToLobby(
      this.lobby,
      this.viewOf(r),
      this.roomName,
      this.gameTitle,
      r.startedAtMs,
      nowMs,
      forceRepublish,
    );
  }

  private err(code: string, message: string, broadcasts: readonly S.RoomBroadcastEvent[]): S.RoomWsOutcome {
    return { ok: false, error: message, reply: { type: 'error', code, message }, broadcasts };
  }

  handleFetch = (request: Request): Promise<Response> => http.handleRoomDoHttpFetch(this, request);
}

export type { RoomDoEnv };
export const RoomDO = createRoomDO((opts) => new RoomDOController(opts));
export type RoomDO = InstanceType<typeof RoomDO>;
