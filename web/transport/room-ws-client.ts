import { z } from 'zod';
import { WIRE_VERSION } from '../../shared/constants.ts';
import {
  ClientWsMessageSchema,
  RoomViewSchema,
  type ClientWsMessage,
  type RoomView,
} from '../../shared/protocol/room-schemas.ts';

export const WS_CLOSE_SERVICE_RESTART = 1012;
export const WS_CLOSE_NORMAL = 1000;
export const MAX_RECONNECT_ATTEMPTS = 8;

const ServerWsMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('joined'),
      role: z.enum(['player', 'spectator']),
      slot: z.number().int().min(0).max(3).nullable(),
      seatGeneration: z.number().int().min(0),
      reconnectToken: z.string().min(1).max(512).nullable(),
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('room-view'),
      view: RoomViewSchema,
      reconnectToken: z.string().min(1).max(512).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('attempt-started'),
      attemptId: z.number().int().min(0),
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-request'),
      attemptId: z.number().int().min(0),
      departedSlot: z.number().int().min(0).max(3),
      deadlineAtMs: z.number().int().min(0).optional(),
      deadlineMs: z.number().int().min(0).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-finalized'),
      attemptId: z.number().int().min(0),
      departedSlot: z.number().int().min(0).max(3),
      sealFrame: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('match-result-settled'),
      attemptId: z.number().int().min(0),
      status: z.enum(['settled', 'unconfirmed-conflict']),
      winnerSlot: z.number().int().min(0).max(3).nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('left'),
      ignoredStale: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-reported'),
      finalized: z.number().int().min(0).nullable(),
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

export interface MinimalWebSocket {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface RoomWsClientOptions {
  readonly url: string;
  readonly pid: string;
  readonly name: string;
  readonly role: 'player' | 'spectator';
  readonly sfuOnlyPreferred: boolean;
  readonly capabilities: readonly string[];
  readonly createWebSocket: (url: string) => MinimalWebSocket;
  readonly scheduleReconnect: (delayMs: number, fn: () => void) => void;
  readonly onRoomView: (view: RoomView) => void;
  readonly onSealRequest?: (req: {
    readonly attemptId: number;
    readonly departedSlot: number;
    readonly deadlineMs: number;
  }) => void;
  readonly onError?: (code: string, message: string) => void;
}

/**
 * RoomDO WebSocket Client (ADR v3.1 D10, D18):
 * - Validates every outbound/inbound control message with Zod `.strict()`
 * - Stores HMAC `reconnectToken` and automatically reconnects on `1012` (DO restart)
 *   or unexpected close with bounded exponential backoff
 * - Enforces monotonic `roomVersion` (never regresses UI/session state on stale snapshots)
 */
export class RoomWsClient {
  private readonly opts: RoomWsClientOptions;
  private ws: MinimalWebSocket | null = null;
  private reconnectToken: string | null = null;
  private lastRoomVersion = -1;
  private reconnectAttempts = 0;
  private closedByClient = false;

  constructor(opts: RoomWsClientOptions) {
    this.opts = opts;
  }

  connect(): void {
    this.closedByClient = false;
    this.openSocket();
  }

  getReconnectToken(): string | null {
    return this.reconnectToken;
  }

  getLastRoomVersion(): number {
    return this.lastRoomVersion;
  }

  send(msg: ClientWsMessage): boolean {
    const validated = ClientWsMessageSchema.parse(msg);
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(validated));
    return true;
  }

  reportSealFrame(attemptId: number, departedSlot: number, highestContiguousFrame: number): boolean {
    return this.send({
      type: 'seal-report',
      attemptId,
      departedSlot,
      highestContiguousFrame,
    });
  }

  sendLeave(): boolean {
    return this.send({ type: 'leave' });
  }

  close(): void {
    this.closedByClient = true;
    this.ws?.close(WS_CLOSE_NORMAL, 'client-close');
    this.ws = null;
  }

  private openSocket(): void {
    const ws = this.opts.createWebSocket(this.opts.url);
    this.ws = ws;

    ws.onopen = () => {
      const joinMsg: Extract<ClientWsMessage, { readonly type: 'join' }> = {
        type: 'join',
        wireVersion: WIRE_VERSION,
        pid: this.opts.pid,
        name: this.opts.name,
        role: this.opts.role,
        sfuOnlyPreferred: this.opts.sfuOnlyPreferred,
        capabilities: [...this.opts.capabilities],
      };
      if (this.reconnectToken) {
        joinMsg.reconnectToken = this.reconnectToken;
      }
      this.send(joinMsg);
    };

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const parsed = ServerWsMessageSchema.safeParse(JSON.parse(event.data));
        if (!parsed.success) return;
        const msg = parsed.data;
        if (msg.type === 'joined' || msg.type === 'room-view' || msg.type === 'attempt-started') {
          const tokenUpdated =
            msg.type === 'joined' &&
            msg.reconnectToken !== null &&
            msg.reconnectToken !== this.reconnectToken &&
            msg.view.roomVersion >= this.lastRoomVersion;
          if (tokenUpdated && msg.reconnectToken) {
            this.reconnectToken = msg.reconnectToken;
          }
          if (msg.view.roomVersion > this.lastRoomVersion || tokenUpdated) {
            this.lastRoomVersion = Math.max(this.lastRoomVersion, msg.view.roomVersion);
            // Reset backoff & update reconnectToken ONLY on an accepted higher-version room-view.
            this.reconnectAttempts = 0;
            if ('reconnectToken' in msg && msg.reconnectToken) {
              this.reconnectToken = msg.reconnectToken;
            }
            this.opts.onRoomView(msg.view);
          }
        } else if (msg.type === 'seal-request') {
          const deadlineMs = msg.deadlineAtMs ?? msg.deadlineMs;
          if (deadlineMs !== undefined) {
            this.opts.onSealRequest?.({
              attemptId: msg.attemptId,
              departedSlot: msg.departedSlot,
              deadlineMs,
            });
          }
        } else if (msg.type === 'error') {
          this.opts.onError?.(msg.code, msg.message);
        }
      } catch {
        // Ignore malformed server payload.
      }
    };

    ws.onclose = (event) => {
      if (this.closedByClient || event.code === WS_CLOSE_NORMAL) return;
      if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        this.opts.onError?.('reconnect-exhausted', `Failed to reconnect after ${MAX_RECONNECT_ATTEMPTS} attempts`);
        return;
      }
      // Fast first retry on 1012 (DO hibernation/restart), capped exponential backoff otherwise.
      const baseMs = event.code === WS_CLOSE_SERVICE_RESTART ? 150 : 400;
      const delayMs = Math.min(5000, baseMs * Math.pow(2, this.reconnectAttempts));
      this.reconnectAttempts += 1;
      this.opts.scheduleReconnect(delayMs, () => {
        if (!this.closedByClient) this.openSocket();
      });
    };
  }
}
