import { ClientWsMessageSchema, type ClientWsMessage, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { issueReconnectToken, verifyReconnectToken } from '../auth/tokens.ts';
import { RoomDomain } from '../domain/room-state.ts';
import { parseStrictJson, validationErrorResponse } from '../http/zod-middleware.ts';
import { migrateDoStorage } from './do-migrate.ts';
import type { PortableSqlStorage } from './do-schema.ts';
import type { DurableObjectStorageLike } from './lobby-do.ts';
import type { UpsertRoomInput, UpsertRoomResult } from './lobby-view-store.ts';
import {
  AllocateRoomRequestSchema,
  ValidateUploadScopeSchema,
  computeNextRoomAlarmMs,
  persistRoomState,
  persistSealReportRow,
  type AllocateRoomInput,
  type DurableObjectNamespaceLike,
  type LobbyPublisher,
  type RoomAlarmOutcome,
  type RoomBroadcastEvent,
  type RoomCloseOutcome,
  type RoomDOControllerOptions,
  type RoomDurableObjectStateLike,
  type RoomSocketAttachment,
  type RoomWsOutcome,
  type SealFinalizedEvent,
  type SealRequestEvent,
  type UploadScopeCheck,
  type WorkerWebSocketLike,
} from './room-do-storage.ts';

export type {
  AllocateRoomInput,
  DurableObjectNamespaceLike,
  LobbyPublisher,
  RoomAlarmOutcome,
  RoomBroadcastEvent,
  RoomCloseOutcome,
  RoomDOControllerOptions,
  RoomDurableObjectStateLike,
  RoomSocketAttachment,
  RoomWsOutcome,
  SealFinalizedEvent,
  SealRequestEvent,
  UploadScopeCheck,
  WorkerWebSocketLike,
};

/**
 * Authoritative RoomDO controller (ADR v3.1 D4, D5, D7, D17, D18).
 */
export class RoomDOController {
  private readonly tokenSigningSecret: string;
  private readonly sql: PortableSqlStorage | null;
  private readonly storage: DurableObjectStorageLike | null;
  private readonly lobby: LobbyPublisher | null;
  private readonly nowMsFn: () => number;
  private readonly reconnectTokenTtlSec: number;
  private readonly mutantIgnoreConnectionId: boolean;

  private room: RoomDomain | null = null;
  private roomName = '';
  private gameTitle = '';
  private migrated = false;
  private readonly attachments = new Map<string, RoomSocketAttachment>();
  private readonly activeSealBroadcasted = new Set<string>();

  constructor(opts: RoomDOControllerOptions) {
    this.tokenSigningSecret = opts.tokenSigningSecret;
    this.sql = opts.sql ?? null;
    this.storage = opts.storage ?? null;
    this.lobby = opts.lobby ?? null;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    this.reconnectTokenTtlSec = opts.reconnectTokenTtlSec ?? 3600;
    this.mutantIgnoreConnectionId = opts.mutantIgnoreConnectionId ?? false;
  }

  ensureMigrated(): void {
    if (this.migrated || !this.sql) return;
    migrateDoStorage(this.sql, { nowMs: this.nowMsFn });
    this.migrated = true;
  }

  isAllocated(): boolean {
    return this.room !== null;
  }

  getDomain(): RoomDomain | null {
    return this.room;
  }

  async allocateRoom(input: AllocateRoomInput): Promise<RoomView> {
    this.ensureMigrated();
    const nowMs = input.nowMs ?? this.nowMsFn();
    const domain = new RoomDomain({
      roomId: input.roomId,
      mode: input.mode,
      listed: input.listed,
      hasPassword: input.hasPassword,
      captureAllowed: input.captureAllowed,
      nowMs,
      mutantIgnoreConnectionId: this.mutantIgnoreConnectionId,
    });
    domain.gameId = input.gameId ?? null;
    this.room = domain;
    this.roomName = sanitizeUserText(input.roomName, 64) || input.roomId;
    this.gameTitle = sanitizeUserText(input.gameTitle ?? '', 64);
    this.attachments.clear();
    this.activeSealBroadcasted.clear();
    await this.commitAndPublish(nowMs, false);
    return domain.toView();
  }

  async getView(nowMs: number = this.nowMsFn()): Promise<RoomView | null> {
    this.ensureMigrated();
    if (!this.room) return null;
    await this.handleAlarm(nowMs);
    return this.room.toView();
  }

  async validateUploadScope(
    check: UploadScopeCheck,
    nowMs: number = this.nowMsFn(),
  ): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
    this.ensureMigrated();
    if (!this.room) return { ok: false, reason: 'Room does not exist' };
    await this.handleAlarm(nowMs);
    if (this.room.state === 'closed') return { ok: false, reason: 'Room is closed' };
    if (this.room.attemptId !== check.attemptId) return { ok: false, reason: 'Attempt has closed or changed' };
    const seat = this.room.seats[check.slot];
    if (!seat || seat.pid === null || seat.sealedAtFrame !== null) {
      return { ok: false, reason: 'Seat is empty or sealed' };
    }
    if (check.seatGeneration !== undefined && seat.seatGeneration !== check.seatGeneration) {
      return { ok: false, reason: 'Seat has been reassigned' };
    }
    return { ok: true, reason: null };
  }

  async handleWsMessage(
    connectionId: string,
    rawMessage: string | ClientWsMessage,
    nowMs: number = this.nowMsFn(),
  ): Promise<RoomWsOutcome> {
    this.ensureMigrated();
    if (!this.room) {
      return this.err('ROOM_NOT_FOUND', 'Room not initialized', []);
    }

    const alarmRes = await this.handleAlarm(nowMs);
    const wakeBroadcasts: RoomBroadcastEvent[] = [...alarmRes.sealRequests];
    for (const sealed of alarmRes.finalizedSeals) {
      wakeBroadcasts.push({
        type: 'seal-finalized',
        attemptId: this.room.attemptId,
        departedSlot: sealed.slot,
        sealFrame: sealed.sealFrame,
      });
    }

    let candidate: unknown = rawMessage;
    if (typeof rawMessage === 'string') {
      try {
        candidate = JSON.parse(rawMessage);
      } catch {
        return this.err('BAD_JSON', 'Malformed JSON', wakeBroadcasts);
      }
    }

    const parsed = ClientWsMessageSchema.safeParse(candidate);
    if (!parsed.success) {
      return this.err('BAD_MESSAGE', 'Schema validation failed', wakeBroadcasts);
    }

    const msg = parsed.data;
    const room = this.room;

    if (msg.type === 'join') return this.handleJoin(room, connectionId, msg, nowMs, wakeBroadcasts);
    if (msg.type === 'leave') {
      const closed = await this.handleSocketClose(connectionId, nowMs);
      return {
        ok: true,
        error: null,
        reply: { type: 'left', ignoredStale: closed.ignoredStale },
        broadcasts: [...wakeBroadcasts, ...closed.broadcasts],
      };
    }

    const att = this.attachments.get(connectionId);
    if (msg.type === 'start-attempt') {
      if (!att || att.role !== 'player') return this.err('UNAUTHORIZED', 'Player join required', wakeBroadcasts);
      const started = room.startAttempt(att.pid, msg.mode, msg.delay, msg.romSha256, msg.sessionSaveHash, nowMs);
      if (!started.ok) return this.err('START_REJECTED', started.reason ?? 'Cannot start attempt', wakeBroadcasts);
      this.activeSealBroadcasted.clear();
      await this.commitAndPublish(nowMs, false);
      const view = room.toView();
      return {
        ok: true,
        error: null,
        reply: { type: 'attempt-started', attemptId: started.attemptId, view },
        broadcasts: [...wakeBroadcasts, { type: 'room-view', view }],
      };
    }

    if (msg.type === 'seal-report') {
      if (!att || att.role !== 'player' || att.slot === null) {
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
        const view = room.toView();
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
      if (!att || att.role !== 'player' || att.slot === null) {
        return this.err('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
      }
      const settlement = room.reportMatchResult(msg.attemptId, att.slot, msg.winnerSlot);
      return { ok: true, error: null, reply: { type: 'match-result-status', settlement }, broadcasts: wakeBroadcasts };
    }

    return { ok: true, error: null, reply: { type: 'room-view', view: room.toView() }, broadcasts: wakeBroadcasts };
  }

  private async handleJoin(
    room: RoomDomain,
    connectionId: string,
    msg: Extract<ClientWsMessage, { readonly type: 'join' }>,
    nowMs: number,
    wakeBroadcasts: readonly RoomBroadcastEvent[],
  ): Promise<RoomWsOutcome> {
    const cleanName = sanitizeUserText(msg.name, 24) || 'Player';
    if (msg.role === 'spectator') {
      room.spectators.set(msg.pid, { pid: msg.pid, connectionId });
      room.lastActivityMs = nowMs;
      room.roomVersion += 1;
      this.attachments.set(connectionId, {
        connectionId,
        pid: msg.pid,
        role: 'spectator',
        slot: null,
        seatGeneration: 0,
      });
      await this.commitAndPublish(nowMs, false);
      const view = room.toView();
      return {
        ok: true,
        error: null,
        reply: { type: 'joined', role: 'spectator', slot: null, seatGeneration: 0, reconnectToken: null, view },
        broadcasts: [...wakeBroadcasts, { type: 'room-view', view }],
      };
    }

    if (msg.reconnectToken !== undefined) {
      const claims = await verifyReconnectToken(msg.reconnectToken, this.tokenSigningSecret, Math.floor(nowMs / 1000));
      if (!claims || claims.roomId !== room.roomId || claims.pid !== msg.pid) {
        return this.err('INVALID_RECONNECT_TOKEN', 'Invalid or expired reconnect token', wakeBroadcasts);
      }
      if (room.validateReconnectClaims(claims.pid, claims.seatGeneration, claims.attemptId) === null) {
        return this.err('STALE_RECONNECT_TOKEN', 'Reconnect token does not match an active seat', wakeBroadcasts);
      }
    }

    const joined = room.joinPlayer(msg.pid, cleanName, connectionId, msg.sfuOnlyPreferred, nowMs);
    if (!joined.ok || !joined.seat) {
      return this.err('JOIN_REJECTED', joined.reason ?? 'Join rejected', wakeBroadcasts);
    }

    const seat = joined.seat;
    this.attachments.set(connectionId, {
      connectionId,
      pid: msg.pid,
      role: 'player',
      slot: seat.slot,
      seatGeneration: seat.seatGeneration,
    });
    const reconnectToken = await issueReconnectToken(
      {
        kind: 'reconnect',
        roomId: room.roomId,
        pid: msg.pid,
        seatGeneration: seat.seatGeneration,
        attemptId: room.attemptId,
        exp: Math.floor(nowMs / 1000) + this.reconnectTokenTtlSec,
      },
      this.tokenSigningSecret,
    );
    await this.commitAndPublish(nowMs, false);
    const view = room.toView();
    return {
      ok: true,
      error: null,
      reply: {
        type: 'joined',
        role: 'player',
        slot: seat.slot,
        seatGeneration: seat.seatGeneration,
        reconnectToken,
        view,
      },
      broadcasts: [...wakeBroadcasts, { type: 'room-view', view }],
    };
  }

  async handleSocketClose(connectionId: string, nowMs: number = this.nowMsFn()): Promise<RoomCloseOutcome> {
    this.ensureMigrated();
    const att = this.attachments.get(connectionId);
    this.attachments.delete(connectionId);
    if (!this.room || !att) {
      return { ignoredStale: true, view: this.room ? this.room.toView() : null, broadcasts: [] };
    }

    if (att.role === 'spectator') {
      const existing = this.room.spectators.get(att.pid);
      if (!existing || existing.connectionId !== connectionId) {
        return { ignoredStale: true, view: this.room.toView(), broadcasts: [] };
      }
      this.room.spectators.delete(att.pid);
      this.room.roomVersion += 1;
      await this.commitAndPublish(nowMs, false);
      const view = this.room.toView();
      return { ignoredStale: false, view, broadcasts: [{ type: 'room-view', view }] };
    }

    if (att.slot === null) return { ignoredStale: true, view: this.room.toView(), broadcasts: [] };
    const res = this.room.handleSocketClose(att.slot, att.seatGeneration, att.connectionId, nowMs);
    if (res.ignoredStale) return { ignoredStale: true, view: this.room.toView(), broadcasts: [] };
    await this.commitAndPublish(nowMs, false);
    const view = this.room.toView();
    return { ignoredStale: false, view, broadcasts: [{ type: 'room-view', view }] };
  }

  async handleAlarm(nowMs: number = this.nowMsFn()): Promise<RoomAlarmOutcome> {
    this.ensureMigrated();
    if (!this.room) return { finalizedSeals: [], sealRequests: [], view: null };

    const prevVersion = this.room.roomVersion;
    const sweep = this.room.sweepDeadlines(nowMs);
    const sealRequests: SealRequestEvent[] = [];

    for (const [slot, col] of this.room.activeSeals.entries()) {
      const key = `${col.attemptId}:${slot}`;
      if (col.finalizedSealFrame === null && !this.activeSealBroadcasted.has(key)) {
        this.activeSealBroadcasted.add(key);
        sealRequests.push({
          type: 'seal-request',
          attemptId: col.attemptId,
          departedSlot: slot,
          deadlineAtMs: col.deadlineAtMs,
        });
      }
    }

    if (this.room.roomVersion !== prevVersion || sealRequests.length > 0) {
      await this.commitAndPublish(nowMs, false);
    } else {
      await this.scheduleNextDeadlineAlarm();
    }
    return { finalizedSeals: sweep.finalizedSeals, sealRequests, view: this.room.toView() };
  }

  async republishToLobby(nowMs: number = this.nowMsFn()): Promise<UpsertRoomResult | null> {
    this.ensureMigrated();
    if (!this.room || !this.lobby) return null;
    return this.pushToLobby(nowMs, true);
  }

  computeNextAlarmMs(): number | null {
    return computeNextRoomAlarmMs(this.room);
  }

  private async commitAndPublish(nowMs: number, forceRepublish: boolean): Promise<void> {
    if (this.sql && this.room) persistRoomState(this.sql, this.room, nowMs);
    await this.scheduleNextDeadlineAlarm();
    await this.pushToLobby(nowMs, forceRepublish);
  }

  private async scheduleNextDeadlineAlarm(): Promise<void> {
    if (!this.storage?.setAlarm) return;
    const nextMs = computeNextRoomAlarmMs(this.room);
    if (nextMs !== null) {
      // portable-deadline-reeval: all deadlines are re-evaluated on every wake in handleAlarm()
      await this.storage.setAlarm(nextMs);
    } else if (this.storage.deleteAlarm) {
      await this.storage.deleteAlarm();
    }
  }

  private async pushToLobby(nowMs: number, forceRepublish: boolean): Promise<UpsertRoomResult | null> {
    if (!this.room || !this.lobby) return null;
    const input: UpsertRoomInput = forceRepublish
      ? { view: this.room.toView(), roomName: this.roomName, gameTitle: this.gameTitle, nowMs, forceRepublish: true }
      : { view: this.room.toView(), roomName: this.roomName, gameTitle: this.gameTitle, nowMs };
    return await this.lobby.upsertRoom(input);
  }

  private err(code: string, message: string, broadcasts: readonly RoomBroadcastEvent[]): RoomWsOutcome {
    return { ok: false, error: message, reply: { type: 'error', code, message }, broadcasts };
  }

  async handleFetch(request: Request): Promise<Response> {
    this.ensureMigrated();
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/allocate') {
      const parsed = await parseStrictJson(request, AllocateRoomRequestSchema);
      if (!parsed.ok) return validationErrorResponse(parsed);
      const d = parsed.data;
      const view = await this.allocateRoom({
        roomId: d.roomId,
        roomName: d.roomName,
        mode: d.mode,
        listed: d.listed,
        hasPassword: d.hasPassword,
        captureAllowed: d.captureAllowed,
        gameId: d.gameId ?? null,
        gameTitle: d.gameTitle ?? '',
      });
      return Response.json(view, { status: 201 });
    }
    if (request.method === 'GET' && url.pathname === '/view') {
      const view = await this.getView();
      return view ? Response.json(view) : Response.json({ error: 'Room not found' }, { status: 404 });
    }
    if (request.method === 'POST' && url.pathname === '/validate-upload') {
      const parsed = await parseStrictJson(request, ValidateUploadScopeSchema);
      if (!parsed.ok) return validationErrorResponse(parsed);
      const scope: UploadScopeCheck =
        parsed.data.seatGeneration !== undefined
          ? { attemptId: parsed.data.attemptId, slot: parsed.data.slot, seatGeneration: parsed.data.seatGeneration }
          : { attemptId: parsed.data.attemptId, slot: parsed.data.slot };
      const check = await this.validateUploadScope(scope);
      return Response.json(check, { status: check.ok ? 200 : 409 });
    }
    if (request.method === 'POST' && url.pathname === '/republish') {
      const result = await this.republishToLobby();
      return Response.json({ republished: result !== null, result });
    }
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
}

export { RoomDO, type RoomDoEnv } from './room-do-binding.ts';
