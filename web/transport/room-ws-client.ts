import { z } from '../../shared/zod-jitless.ts';
import {
  AttemptIdSchema,
  ControlRtcSignalSchema,
  SlotSchema,
  type ControlRtcSignal,
} from '../../shared/protocol/control-schemas.ts';
import {
  ClientWsMessageSchema,
  RoomViewSchema,
  type ClientWsMessage,
  type InputType,
} from '../../shared/protocol/room-schemas.ts';

import { WS_RECONNECT_DEADLINE_MS } from './peer-connection-machine.ts';
import * as senders from './room-ws-senders.ts';
import type { MinimalWebSocket, RoomWsClientOptions } from './room-ws-senders.ts';
export type {
  JoinedReplyInfo,
  MinimalWebSocket,
  RomReadyMeta,
  RomReadyParams,
  RoomSettingsPatch,
  RoomWsClientOptions,
} from './room-ws-senders.ts';

export const WS_CLOSE_SERVICE_RESTART = 1012;
export const WS_CLOSE_NORMAL = 1000;
export const MAX_RECONNECT_ATTEMPTS = 8;
export const WS_CONNECT_DEADLINE_MS = 10_000;

/**
 * `sealFrame` is `max(reported) + 1` on the server (`worker/src/domain/seal-frame.ts`) and a `seal-report` may carry
 * up to `0x7fffffff`, so the legal range is one wider than `FrameSchema`.
 */
const SealFrameSchema = z.number().int().min(0).max(0x80000000);

/** `ResultSettlement` from `worker/src/domain/room-state.ts` (`pending` until every seated player has voted). */
const ResultSettlementSchema = z
  .object({
    attemptId: AttemptIdSchema,
    status: z.enum(['pending', 'settled', 'unconfirmed-conflict']),
    winnerSlot: SlotSchema.nullable(),
  })
  .strict();

/**
 * EVERY message `RoomDO` sends over the room WebSocket (`worker/src/do/room-do.ts` replies + broadcasts,
 * `room-do-http.ts` seal requests, `room-do-binding.ts` alarm broadcasts). `tests/ts/v2-room-ws-schema.test.ts`
 * drives the real server and fails if a server message type is missing here or a type here is never sent.
 */
export const ServerWsMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('joined'),
      role: z.enum(['player', 'spectator']),
      slot: SlotSchema.nullable(),
      seatGeneration: z.number().int().min(0),
      reconnectToken: z.string().min(1).max(512).nullable(),
      spectatorToken: z.string().min(1).max(512).nullable().optional(),
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('room-view'),
      spectatorToken: z.string().min(1).max(512).nullable().optional(),
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('attempt-started'),
      attemptId: AttemptIdSchema,
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-request'),
      attemptId: AttemptIdSchema,
      departedSlot: SlotSchema,
      deadlineAtMs: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-finalized'),
      attemptId: AttemptIdSchema,
      departedSlot: SlotSchema,
      sealFrame: SealFrameSchema,
    })
    .strict(),
  /** Reply to `seal-report`: `finalizedSealFrame` is `null` while other reporters are still outstanding. */
  z
    .object({
      type: z.literal('seal-report-ack'),
      attemptId: AttemptIdSchema,
      departedSlot: SlotSchema,
      finalizedSealFrame: SealFrameSchema.nullable(),
    })
    .strict(),
  /** Reply to `match-result`: the caller's own view of the settlement (may still be `pending`). */
  z
    .object({
      type: z.literal('match-result-status'),
      settlement: ResultSettlementSchema,
    })
    .strict(),
  /** Broadcast once every seated player has voted (`settled`) or votes conflict (`unconfirmed-conflict`). */
  z
    .object({
      type: z.literal('match-result-settled'),
      attemptId: AttemptIdSchema,
      status: z.enum(['settled', 'unconfirmed-conflict']),
      winnerSlot: SlotSchema.nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('left'),
      ignoredStale: z.boolean(),
    })
    .strict(),
  ControlRtcSignalSchema,
  z
    .object({
      type: z.literal('rtc-signal-ack'),
      accepted: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      code: z.string().min(1),
      message: z.string().min(1),
    })
    .strict(),
]);

export type ServerWsMessage = z.infer<typeof ServerWsMessageSchema>;

/**
 * Parse one inbound text frame. Never throws: malformed JSON, unknown `type`s and schema violations all yield
 * `null` so the caller can ignore them.
 */
export function parseServerWsMessage(frame: string): ServerWsMessage | null {
  let candidate: unknown;
  try {
    candidate = JSON.parse(frame);
  } catch {
    return null;
  }
  const parsed = ServerWsMessageSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function assertExhaustive(_msg: never): void {}

/**
 * RoomDO WebSocket Client (ADR v3.1 D10, D18):
 * - Validates every outbound/inbound control message with Zod `.strict()`
 * - Stores HMAC `reconnectToken` and automatically reconnects on `1012` (DO restart)
 *   or unexpected close with bounded exponential backoff
 * - Enforces monotonic `roomVersion` (never regresses UI/session state on stale snapshots)
 */
export class RoomWsClient {
  private readonly opts: RoomWsClientOptions;
  private readonly rtcSignalHandlers = new Set<(fromSlot: number, msg: ControlRtcSignal) => void>();
  private ws: MinimalWebSocket | null = null;
  private currentPid: string;
  private currentName: string;
  private currentRole: 'player' | 'spectator';
  private currentInputType: InputType | undefined;
  private reconnectToken: string | null;
  private password: string | undefined;
  private spectatorToken: string | null = null;
  private lastRoomVersion = -1;
  private reconnectAttempts = 0;
  private closedByClient = false;
  private socketGen = 0;
  private cancelConnectTimer: (() => void) | null = null;
  private cancelReconnectTimer: (() => void) | null = null;
  private reconnectStartedAtMs: number | null = null;
  private reconnecting = false;

  constructor(opts: RoomWsClientOptions) {
    this.opts = opts;
    [this.currentPid, this.currentName, this.currentRole] = [opts.pid, opts.name, opts.role];
    this.currentInputType = opts.inputType;
    this.reconnectToken = opts.initialReconnectToken ?? null;
    this.password = opts.password;
  }
  setIdentity = (pid: string, token: string | null): void =>
    void ([this.currentPid, this.reconnectToken] = [pid, token]);
  setReconnectToken = (token: string | null): void => void (this.reconnectToken = token);
  retryJoinWithPassword = (password: string | undefined): void => {
    this.password = password;
    if (this.ws && this.ws.readyState === 1) {
      this.armConnectTimer(this.socketGen, this.ws);
      this.sendJoin();
    } else this.connect();
  };
  private sendJoin(): void {
    this.send(
      senders.buildJoinMsg({
        ...this.opts,
        pid: this.currentPid,
        name: this.currentName,
        role: this.currentRole,
        reconnectToken: this.reconnectToken,
        password: this.password,
        deviceType: this.opts.deviceType,
        inputType: this.currentInputType,
      }),
    );
  }

  connect(): void {
    this.closedByClient = false;
    this.reconnectStartedAtMs = null;
    this.setReconnecting(false);
    this.openSocket();
  }

  getReconnectToken = (): string | null => this.reconnectToken;
  getSpectatorToken = (): string | null => this.spectatorToken;
  getLastRoomVersion = (): number => this.lastRoomVersion;
  send(msg: ClientWsMessage): boolean {
    const validated = ClientWsMessageSchema.parse(msg);
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(validated));
      return true;
    } catch {
      return false;
    }
  }
  reportSealFrame = (attemptId: number, departedSlot: number, highestContiguousFrame: number): boolean =>
    this.send({ type: 'seal-report', attemptId, departedSlot, highestContiguousFrame });
  sendLeave = (): boolean => this.send({ type: 'leave' });
  sendEndAttempt = (attemptId: number): boolean => this.send({ type: 'end-attempt', attemptId });
  sendClaimSlot = (slot: number): boolean => this.send({ type: 'claim-slot', slot });
  sendReleaseSlot = (): boolean => this.send({ type: 'release-slot' });
  updatePendingName = (name: string): void => {
    const clean = name.trim().slice(0, 24);
    if (clean) this.currentName = clean;
  };
  sendSetName = (name: string): boolean => {
    const clean = name.trim().slice(0, 24);
    return clean ? ((this.currentName = clean), this.send({ type: 'set-name', name: clean })) : false;
  };
  sendInputType = (inputType: InputType): boolean => {
    this.currentInputType = inputType;
    return this.send(senders.buildSetInputTypeMsg(inputType));
  };
  sendRomReady = (params: senders.RomReadyParams | boolean, meta?: senders.RomReadyMeta): boolean =>
    this.send(senders.buildRomReadyMsg(params, meta));
  sendUpdateRoomSettings = (patch: senders.RoomSettingsPatch): boolean => {
    const msg = senders.buildRoomSettingsMsg(patch);
    return msg ? this.send(msg) : false;
  };

  sendRtcSignal(msg: ControlRtcSignal): boolean {
    return this.send(ControlRtcSignalSchema.parse(msg));
  }

  onRtcSignal(handler: (fromSlot: number, msg: ControlRtcSignal) => void): () => void {
    this.rtcSignalHandlers.add(handler);
    return () => void this.rtcSignalHandlers.delete(handler);
  }

  close(): void {
    this.closedByClient = true;
    this.socketGen += 1;
    this.clearTimers();
    this.reconnectStartedAtMs = null;
    this.setReconnecting(false);
    this.rtcSignalHandlers.clear();
    this.detachAndCloseSocket(this.ws, 'client-close');
  }

  private handleServerMessage(msg: ServerWsMessage): void {
    switch (msg.type) {
      case 'joined':
      case 'room-view':
      case 'attempt-started':
        this.acceptRoomView(msg);
        return;
      case 'seal-request':
        this.opts.onSealRequest?.({
          attemptId: msg.attemptId,
          departedSlot: msg.departedSlot,
          deadlineMs: msg.deadlineAtMs,
        });
        return;
      case 'rtc-signal':
        for (const h of this.rtcSignalHandlers) h(msg.fromSlot, msg);
        return;
      case 'error':
        if (msg.code === 'INVALID_PASSWORD') {
          this.clearTimers();
          this.reconnectStartedAtMs = null;
          this.setReconnecting(false);
        }
        this.opts.onError?.(msg.code, msg.message);
        return;
      case 'rtc-signal-ack':
      case 'seal-finalized':
      case 'seal-report-ack':
      case 'match-result-status':
      case 'match-result-settled':
      case 'left':
        // Validated, but no consumer callback exists yet. State changes they imply (sealed seat, new attempt
        // state) always arrive as a `room-view` broadcast, which is what the UI follows.
        return;
      default:
        assertExhaustive(msg);
    }
  }

  private resolveNowMs = (): number => (this.opts.nowMs ? this.opts.nowMs() : Date.now());
  private resolvePositiveMs = (raw: number | undefined, fallback: number): number =>
    raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : fallback;

  private clearTimers(): void {
    const cancelConnect = this.cancelConnectTimer;
    this.cancelConnectTimer = null;
    cancelConnect?.();
    const cancelReconnect = this.cancelReconnectTimer;
    this.cancelReconnectTimer = null;
    cancelReconnect?.();
  }

  private armTimeout(delayMs: number, fn: () => void): () => void {
    if (this.opts.scheduleTimeout) return this.opts.scheduleTimeout(delayMs, fn);
    const timer = globalThis.setTimeout(fn, delayMs);
    return () => globalThis.clearTimeout(timer);
  }

  private remainingReconnectMs(reconnectDeadlineMs: number): number {
    return this.reconnectStartedAtMs === null
      ? reconnectDeadlineMs
      : Math.max(0, reconnectDeadlineMs - (this.resolveNowMs() - this.reconnectStartedAtMs));
  }

  private detachAndCloseSocket(ws: MinimalWebSocket | null, reason: string): void {
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    if (this.ws === ws) this.ws = null;
    try {
      ws.close(WS_CLOSE_NORMAL, reason);
    } catch {
      /* ignore */
    }
  }

  private setReconnecting(next: boolean): void {
    if (this.reconnecting !== next) void [(this.reconnecting = next), this.opts.onReconnectingChange?.(next)];
  }
  private emitReconnectDeadline(reconnectDeadlineMs: number, ws: MinimalWebSocket | null = this.ws): void {
    this.clearTimers();
    this.detachAndCloseSocket(ws, 'reconnect-deadline');
    this.setReconnecting(false);
    this.opts.onError?.('reconnect-deadline', `WebSocket reconnect exceeded ${reconnectDeadlineMs}ms deadline`);
  }

  private acceptRoomView(
    msg: Extract<ServerWsMessage, { readonly type: 'joined' | 'room-view' | 'attempt-started' }>,
  ): void {
    const reconnectDeadlineMs = this.resolvePositiveMs(this.opts.reconnectDeadlineMs, WS_RECONNECT_DEADLINE_MS);
    if (this.reconnectStartedAtMs !== null && this.remainingReconnectMs(reconnectDeadlineMs) <= 0)
      return this.emitReconnectDeadline(reconnectDeadlineMs);
    const versionOk = msg.view.roomVersion >= this.lastRoomVersion;
    if (versionOk) {
      this.clearTimers();
      this.reconnectStartedAtMs = null;
      this.setReconnecting(false);
    }
    const token = msg.type === 'joined' ? msg.reconnectToken : null;
    const specTok = msg.type === 'joined' || msg.type === 'room-view' ? (msg.spectatorToken ?? null) : null;
    const specUpdated = specTok !== null && specTok !== this.spectatorToken && versionOk;
    const tokenUpdated = token !== null && token !== this.reconnectToken && versionOk;
    if (versionOk) {
      if (msg.type === 'joined') {
        this.currentRole = msg.role;
        if (msg.role === 'spectator') [this.reconnectToken, this.spectatorToken] = [null, specTok];
        else {
          if (tokenUpdated) this.reconnectToken = token;
          this.spectatorToken = null;
        }
      } else if (msg.view.seats.some((s) => s.pid === this.currentPid)) {
        [this.currentRole, this.spectatorToken] = ['player', null];
      } else {
        [this.currentRole, this.reconnectToken] = ['spectator', null];
        if (specUpdated) this.spectatorToken = specTok;
      }
    }
    if (msg.view.roomVersion > this.lastRoomVersion || tokenUpdated || specUpdated) {
      this.lastRoomVersion = Math.max(this.lastRoomVersion, msg.view.roomVersion);
      // Reset backoff ONLY on an accepted higher-version (or token-refreshing) room view.
      this.reconnectAttempts = 0;
      if (msg.type === 'joined')
        this.opts.onJoined?.({ role: msg.role, slot: msg.slot, reconnectToken: msg.reconnectToken, view: msg.view });
      this.opts.onRoomView(msg.view);
    }
  }

  private armConnectTimer(gen: number, ws: MinimalWebSocket): void {
    this.clearTimers();
    const connectDeadlineMs = this.resolvePositiveMs(this.opts.connectDeadlineMs, WS_CONNECT_DEADLINE_MS);
    const reconnectDeadlineMs = this.resolvePositiveMs(this.opts.reconnectDeadlineMs, WS_RECONNECT_DEADLINE_MS);
    const remainingMs = this.remainingReconnectMs(reconnectDeadlineMs);
    const cappedByReconnect = this.reconnectStartedAtMs !== null && remainingMs <= connectDeadlineMs;
    this.cancelConnectTimer = this.armTimeout(cappedByReconnect ? remainingMs : connectDeadlineMs, () => {
      this.cancelConnectTimer = null;
      if (this.closedByClient || this.socketGen !== gen || this.ws !== ws) return;
      const expired =
        cappedByReconnect ||
        (this.reconnectStartedAtMs !== null && this.remainingReconnectMs(reconnectDeadlineMs) <= 0);
      if (expired) {
        this.emitReconnectDeadline(reconnectDeadlineMs, ws);
        return;
      }
      this.detachAndCloseSocket(ws, 'connect-timeout');
      this.setReconnecting(false);
      this.opts.onError?.('ws-connect-timeout', `WebSocket connection timed out after ${connectDeadlineMs}ms`);
    });
  }

  private openSocket(): void {
    const gen = ++this.socketGen;
    this.clearTimers();

    const reconnectDeadlineMs = this.resolvePositiveMs(this.opts.reconnectDeadlineMs, WS_RECONNECT_DEADLINE_MS);
    if (this.reconnectStartedAtMs !== null && this.remainingReconnectMs(reconnectDeadlineMs) <= 0) {
      this.emitReconnectDeadline(reconnectDeadlineMs, null);
      return;
    }
    const ws = this.opts.createWebSocket(this.opts.url);
    this.ws = ws;
    this.armConnectTimer(gen, ws);

    ws.onopen = () => {
      if (!this.closedByClient && this.socketGen === gen && this.ws === ws) this.sendJoin();
    };

    ws.onmessage = (event) => {
      if (this.closedByClient || this.socketGen !== gen || this.ws !== ws) return;
      if (typeof event.data !== 'string') return;
      const msg = parseServerWsMessage(event.data);
      if (msg === null) return;
      try {
        this.handleServerMessage(msg);
      } catch {
        // A throwing consumer callback must never break the socket handler.
      }
    };

    ws.onclose = (event) => {
      if (this.socketGen !== gen || this.ws !== ws) return;
      this.clearTimers();
      this.ws = null;
      if (this.closedByClient || event.code === WS_CLOSE_NORMAL) return this.setReconnecting(false);
      if (this.reconnectStartedAtMs === null) this.reconnectStartedAtMs = this.resolveNowMs();
      const reconnectDeadlineMs = this.resolvePositiveMs(this.opts.reconnectDeadlineMs, WS_RECONNECT_DEADLINE_MS);
      const remaining = this.remainingReconnectMs(reconnectDeadlineMs);
      if (remaining <= 0) return this.emitReconnectDeadline(reconnectDeadlineMs, null);
      if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        this.setReconnecting(false);
        this.opts.onError?.('reconnect-exhausted', `Failed to reconnect after ${MAX_RECONNECT_ATTEMPTS} attempts`);
        return;
      }
      this.setReconnecting(true);
      // Fast first retry on 1012 (DO hibernation/restart), capped exponential backoff otherwise.
      const baseMs = event.code === WS_CLOSE_SERVICE_RESTART ? 150 : 400;
      const delayMs = Math.min(5000, baseMs * Math.pow(2, this.reconnectAttempts));
      const clampedDelay = Math.min(delayMs, remaining);
      this.reconnectAttempts += 1;
      const retryGen = ++this.socketGen;
      const maybeCancel: unknown = this.opts.scheduleReconnect(clampedDelay, () => {
        this.cancelReconnectTimer = null;
        if (this.closedByClient || this.socketGen !== retryGen) return;
        if (this.reconnectStartedAtMs !== null && this.remainingReconnectMs(reconnectDeadlineMs) <= 0) {
          this.emitReconnectDeadline(reconnectDeadlineMs, null);
          return;
        }
        this.openSocket();
      });
      if (typeof maybeCancel === 'function') this.cancelReconnectTimer = () => void maybeCancel();
    };
  }
}
