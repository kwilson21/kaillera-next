import type { ClientWsMessage, RoomView } from '../../../shared/protocol/room-schemas.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { issueReconnectToken } from '../auth/tokens.ts';
import { RoomDomain } from '../domain/room-state.ts';
import { migrateDoStorage } from './do-migrate.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import type { DurableObjectStorageLike } from './lobby-do.ts';
import type { UpsertRoomResult } from './lobby-view-store.ts';
import {
  buildJoinedOutcome,
  collectUnbroadcastedSealRequests,
  collectWakeBroadcasts,
  evaluateRoomMember,
  evaluateRtcSignalRelay,
  evaluateUploadScope,
  handleRoomDoHttpFetch,
  isSocketConnectionSuperseded,
  parseClientWsMessage,
  seedActiveSealBroadcasts,
  validateJoinReconnectToken,
} from './room-do-http.ts';
import {
  LOBBY_HEARTBEAT_INTERVAL_MS,
  RoomAlreadyExistsError,
  computeNextRoomAlarmMs,
  loadPersistedRoomState,
  persistRoomState,
  persistSealReportRow,
  type AllocateRoomInput,
  type LobbyPublisher,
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
  registerSfuSession,
  verifySfuSessionOwner,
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

  private room: RoomDomain | null = null;
  private roomName = '';
  private gameTitle = '';
  private migrated = false;
  private hydrated = false;
  private lastLobbyPublishMs = 0;
  private readonly attachments = new Map<string, RoomSocketAttachment>();
  private readonly activeSealBroadcasted = new Set<string>();
  private readonly sfuSessionRateLog = new Map<number, number[]>();
  private sfuSessions = new Map<string, SfuSessionRecord>();

  constructor(opts: RoomDOControllerOptions) {
    this.tokenSigningSecret = opts.tokenSigningSecret;
    this.sql = opts.sql ?? null;
    this.storage = opts.storage ?? null;
    this.lobby = opts.lobby ?? null;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    this.reconnectTokenTtlSec = opts.reconnectTokenTtlSec ?? 3600;
    this.mutantIgnoreConnectionId = opts.mutantIgnoreConnectionId ?? false;
    this.onBroadcast = opts.onBroadcast ?? null;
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
    this.lastLobbyPublishMs = loaded.lastLobbyPublishMs;
    this.sfuSessions = loaded.sfuSessions;
    seedActiveSealBroadcasts(loaded.room, this.activeSealBroadcasted);
  }

  ensureMigrated(): void {
    this.ensureInitialized();
  }

  isAllocated(): boolean {
    this.ensureInitialized();
    return this.room !== null;
  }

  getDomain(): RoomDomain | null {
    this.ensureInitialized();
    return this.room;
  }

  getAttachment(connectionId: string): RoomSocketAttachment | null {
    return this.attachments.get(connectionId) ?? null;
  }

  /** Restore a hibernated socket attachment after DO cold wake. */
  restoreSocketAttachment(att: RoomSocketAttachment): void {
    this.ensureInitialized();
    this.attachments.set(att.connectionId, att);
    if (!this.room || !att.joined) return;
    if (att.role === 'player' && att.slot !== null) {
      const seat = this.room.seats[att.slot];
      if (seat && seat.pid === att.pid && seat.seatGeneration === att.seatGeneration && seat.connected)
        seat.connectionId = att.connectionId;
    } else if (att.role === 'spectator' && att.pid)
      this.room.spectators.set(att.pid, { pid: att.pid, connectionId: att.connectionId });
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
    this.attachments.clear();
    this.activeSealBroadcasted.clear();
    clearSfuSessions(this.sfuSessions, this.sfuSessionRateLog, this.sql);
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
    const res = registerSfuSession(this.sfuSessions, this.sfuSessionRateLog, this.sql, input, nowMs);
    if (!res.ok || !res.changed) return res;
    this.room.roomVersion += 1;
    if (this.sql) persistRoomState(this.sql, this.room, nowMs, this.roomName, this.gameTitle);
    this.onBroadcast?.({ type: 'room-view', view: this.viewOf(this.room) });
    return res;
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
  ): Promise<RoomWsOutcome> {
    this.ensureInitialized();
    if (!this.room) return this.err('ROOM_NOT_FOUND', 'Room not initialized', []);

    const alarmRes = await this.handleAlarm(nowMs);
    const wakeBroadcasts = collectWakeBroadcasts(this.room.attemptId, alarmRes);

    const parsed = parseClientWsMessage(rawMessage);
    if (!parsed.ok) return this.err(parsed.code, parsed.message, wakeBroadcasts);

    const msg = parsed.data;
    const room = this.room;

    if (msg.type === 'join') return this.handleJoin(room, connectionId, msg, nowMs, wakeBroadcasts);

    const att = this.attachments.get(connectionId);
    if (att?.joined && isSocketConnectionSuperseded(room, att)) {
      return this.err('superseded_connection', 'Socket connection has been superseded', wakeBroadcasts);
    }

    if (msg.type === 'leave') {
      const closed = await this.handleSocketClose(connectionId, nowMs);
      return {
        ok: true,
        error: null,
        reply: { type: 'left', ignoredStale: closed.ignoredStale },
        broadcasts: [...wakeBroadcasts, ...closed.broadcasts],
      };
    }

    if (msg.type === 'rtc-signal') return evaluateRtcSignalRelay(room, att, msg, wakeBroadcasts);

    if (msg.type === 'start-attempt') {
      if (!att || !att.joined || att.role !== 'player') {
        return this.err('UNAUTHORIZED', 'Player join required', wakeBroadcasts);
      }
      const started = room.startAttempt(att.pid, msg.mode, msg.delay, msg.romSha256, msg.sessionSaveHash, nowMs);
      if (!started.ok) return this.err('START_REJECTED', started.reason ?? 'Cannot start attempt', wakeBroadcasts);
      this.activeSealBroadcasted.clear();
      await this.commitAndPublish(nowMs, false);
      const view = this.viewOf(room);
      return {
        ok: true,
        error: null,
        reply: { type: 'attempt-started', attemptId: started.attemptId, view },
        broadcasts: [...wakeBroadcasts, { type: 'room-view', view }],
      };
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
      const broadcasts: RoomBroadcastEvent[] = [...wakeBroadcasts];
      if (finalized !== null) {
        await this.commitAndPublish(nowMs, false);
        const view = this.viewOf(room);
        broadcasts.push(
          { type: 'seal-finalized', attemptId: msg.attemptId, departedSlot: msg.departedSlot, sealFrame: finalized },
          { type: 'room-view', view },
        );
      }
      return {
        ok: true,
        error: null,
        reply: {
          type: 'seal-report-ack',
          attemptId: msg.attemptId,
          departedSlot: msg.departedSlot,
          finalizedSealFrame: finalized,
        },
        broadcasts,
      };
    }

    if (msg.type === 'match-result') {
      if (!att || !att.joined || att.role !== 'player' || att.slot === null) {
        return this.err('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
      }
      const settlement = room.reportMatchResult(msg.attemptId, att.slot, msg.winnerSlot);
      const broadcasts: RoomBroadcastEvent[] = [...wakeBroadcasts];
      if (settlement.status === 'settled' || settlement.status === 'unconfirmed-conflict') {
        broadcasts.push({
          type: 'match-result-settled',
          attemptId: settlement.attemptId,
          status: settlement.status,
          winnerSlot: settlement.winnerSlot,
        });
      }
      return { ok: true, error: null, reply: { type: 'match-result-status', settlement }, broadcasts };
    }

    return { ok: true, error: null, reply: { type: 'room-view', view: this.viewOf(room) }, broadcasts: wakeBroadcasts };
  }

  private async handleJoin(
    room: RoomDomain,
    connectionId: string,
    msg: Extract<ClientWsMessage, { readonly type: 'join' }>,
    nowMs: number,
    wakeBroadcasts: readonly RoomBroadcastEvent[],
  ): Promise<RoomWsOutcome> {
    if (this.attachments.get(connectionId)?.joined) {
      return this.err('already_joined', 'WebSocket connection has already joined this room', wakeBroadcasts);
    }

    const cleanName = sanitizeUserText(msg.name, 24) || 'Player';
    if (msg.role === 'spectator') {
      const specJoin = room.joinSpectator(msg.pid, connectionId, nowMs);
      if (!specJoin.ok)
        return this.err(specJoin.code ?? 'JOIN_REJECTED', specJoin.reason ?? 'Join rejected', wakeBroadcasts);
      this.attachments.set(connectionId, {
        connectionId,
        pid: msg.pid,
        role: 'spectator',
        slot: null,
        seatGeneration: 0,
        joined: true,
      });
      await this.commitAndPublish(nowMs, false);
      return buildJoinedOutcome(this.viewOf(room), wakeBroadcasts, 'spectator', null, 0, null);
    }

    const tokenCheck = await validateJoinReconnectToken(
      room,
      msg.pid,
      msg.reconnectToken,
      this.tokenSigningSecret,
      nowMs,
    );
    if (!tokenCheck.ok) return this.err(tokenCheck.code, tokenCheck.message, wakeBroadcasts);

    const joined = room.joinPlayer(msg.pid, cleanName, connectionId, msg.sfuOnlyPreferred, nowMs);
    if (!joined.ok || !joined.seat) return this.err('JOIN_REJECTED', joined.reason ?? 'Join rejected', wakeBroadcasts);

    const seat = joined.seat;
    this.attachments.set(connectionId, {
      connectionId,
      pid: msg.pid,
      role: 'player',
      slot: seat.slot,
      seatGeneration: seat.seatGeneration,
      joined: true,
    });
    const exp = Math.floor(nowMs / 1000) + this.reconnectTokenTtlSec;
    const reconnectToken = await issueReconnectToken(
      {
        kind: 'reconnect',
        roomId: room.roomId,
        pid: msg.pid,
        seatGeneration: seat.seatGeneration,
        attemptId: room.attemptId,
        exp,
      },
      this.tokenSigningSecret,
    );
    await this.commitAndPublish(nowMs, false);
    return buildJoinedOutcome(
      this.viewOf(room),
      wakeBroadcasts,
      'player',
      seat.slot,
      seat.seatGeneration,
      reconnectToken,
    );
  }

  async handleSocketClose(connectionId: string, nowMs: number = this.nowMsFn()): Promise<RoomCloseOutcome> {
    this.ensureInitialized();
    const att = this.attachments.get(connectionId);
    this.attachments.delete(connectionId);
    if (!this.room || !att || !att.joined) {
      return { ignoredStale: true, view: this.room ? this.viewOf(this.room) : null, broadcasts: [] };
    }

    if (att.role === 'spectator') {
      const existing = this.room.spectators.get(att.pid);
      if (!existing || existing.connectionId !== connectionId) {
        return { ignoredStale: true, view: this.viewOf(this.room), broadcasts: [] };
      }
      this.room.spectators.delete(att.pid);
      this.room.roomVersion += 1;
      await this.commitAndPublish(nowMs, false);
      const view = this.viewOf(this.room);
      return { ignoredStale: false, view, broadcasts: [{ type: 'room-view', view }] };
    }

    if (att.slot === null) return { ignoredStale: true, view: this.viewOf(this.room), broadcasts: [] };
    const res = this.room.handleSocketClose(att.slot, att.seatGeneration, att.connectionId, nowMs);
    if (res.ignoredStale) return { ignoredStale: true, view: this.viewOf(this.room), broadcasts: [] };
    await this.commitAndPublish(nowMs, false);
    const view = this.viewOf(this.room);
    return { ignoredStale: false, view, broadcasts: [{ type: 'room-view', view }] };
  }

  async handleAlarm(nowMs: number = this.nowMsFn()): Promise<RoomAlarmOutcome> {
    this.ensureInitialized();
    if (!this.room) return { finalizedSeals: [], sealRequests: [], view: null };

    const prevVersion = this.room.roomVersion;
    const sweep = this.room.sweepDeadlines(nowMs);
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
    } else if (heartbeatDue) {
      await this.pushToLobby(nowMs, true);
      heartbeatPublished = true;
      await this.scheduleNextDeadlineAlarm(nowMs);
    } else {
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
    if (this.sql && this.room) persistRoomState(this.sql, this.room, nowMs, this.roomName, this.gameTitle);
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
    const base = { view: this.viewOf(this.room), roomName: this.roomName, gameTitle: this.gameTitle, nowMs };
    return await this.lobby.upsertRoom(forceRepublish ? { ...base, forceRepublish: true } : base);
  }

  private err(code: string, message: string, broadcasts: readonly RoomBroadcastEvent[]): RoomWsOutcome {
    return { ok: false, error: message, reply: { type: 'error', code, message }, broadcasts };
  }

  async handleFetch(request: Request): Promise<Response> {
    return handleRoomDoHttpFetch(this, request);
  }
}

export { RoomDO, type RoomDoEnv } from './room-do-binding.ts';
