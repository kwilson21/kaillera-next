import type { RoomView } from '../../../shared/protocol/room-schemas.ts';
import { normalizeClientIp } from '../auth/client-ip.ts';
import type { RoomDomain } from '../domain/room-state.ts';
import { SfuCredentialBroker } from '../sfu/provider.ts';
import {
  buildRoomControllerOptions,
  type DurableObjectNamespaceLike,
  type RoomAlarmOutcome,
  type RoomCloseOutcome,
  type RoomDOControllerOptions,
  type RoomDurableObjectStateLike,
  type RoomSocketAttachment,
  type RoomWsOutcome,
  type WorkerWebSocketLike,
} from './room-do-storage.ts';

export interface RoomDoEnv {
  readonly TOKEN_SIGNING_SECRET?: string;
  readonly LOBBY_DO?: DurableObjectNamespaceLike;
  readonly CF_REALTIME_ENDPOINT?: string;
  readonly CF_REALTIME_APP_ID?: string;
  readonly CF_REALTIME_API_TOKEN?: string;
  readonly ENVIRONMENT?: string;
  readonly ROM_SHARING_ENABLED?: string;
}

interface WebSocketPairLike {
  readonly 0: WorkerWebSocketLike;
  readonly 1: WorkerWebSocketLike;
}

type WebSocketPairCtor = new () => WebSocketPairLike;

interface CfUpgradeResponseInit extends ResponseInit {
  readonly webSocket: WorkerWebSocketLike;
}

interface CloudflareRuntimeGlobals {
  readonly WebSocketPair?: WebSocketPairCtor;
  readonly Response?: typeof Response;
}

function getWebSocketPairCtor(): WebSocketPairCtor | null {
  const cfGlobal: CloudflareRuntimeGlobals = globalThis;
  return typeof cfGlobal.WebSocketPair === 'function' ? cfGlobal.WebSocketPair : null;
}

function createWebSocketUpgradeResponse(clientSocket: WorkerWebSocketLike): Response {
  const init: CfUpgradeResponseInit = { status: 101, webSocket: clientSocket };
  return new Response(null, init);
}

function isRoomWebSocketPath(pathname: string): boolean {
  return pathname === '/ws' || /^\/api\/v2\/rooms\/[^/]+\/ws$/.test(pathname);
}

const MAX_WS_MESSAGE_BYTES = 16_384;
const WS_TEXT_ENCODER = new TextEncoder();

function extractWsRequestType(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && 'type' in parsed && typeof parsed.type === 'string') {
      return parsed.type;
    }
  } catch {
    // Malformed JSON is handled by controller.handleWsMessage.
  }
  return null;
}

export interface RoomDOControllerPort {
  ensureInitialized(): void;
  isAllocated(): boolean;
  getView(): Promise<RoomView | null>;
  restoreSocketAttachment(attachment: RoomSocketAttachment): void;
  handleFetch(request: Request): Promise<Response>;
  handleAlarm(): Promise<RoomAlarmOutcome>;
  handleWsMessage(connectionId: string, rawMessage: string, nowMs?: number, clientIp?: string): Promise<RoomWsOutcome>;
  getAttachment(connectionId: string): RoomSocketAttachment | null;
  getDomain(): RoomDomain | null;
  handleSocketClose(connectionId: string): Promise<RoomCloseOutcome>;
}

export type RoomDOControllerFactory = (opts: RoomDOControllerOptions) => RoomDOControllerPort;

export interface RoomDOInstance {
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
  webSocketMessage(ws: WorkerWebSocketLike, message: string | ArrayBuffer): Promise<void>;
  webSocketClose(ws: WorkerWebSocketLike, code: number, reason: string, wasClean: boolean): Promise<void>;
}

export type RoomDOConstructor = new (state: RoomDurableObjectStateLike, env: RoomDoEnv) => RoomDOInstance;

/** Creates the Cloudflare Durable Object runtime wrapper for `RoomDO` without importing `room-do.ts`. */
export function createRoomDO(createController: RoomDOControllerFactory): RoomDOConstructor {
  return class RoomDO implements RoomDOInstance {
    private readonly state: RoomDurableObjectStateLike;
    private readonly controller: RoomDOControllerPort;
    private readonly romSharingAllowed: boolean;

    constructor(state: RoomDurableObjectStateLike, env: RoomDoEnv) {
      this.state = state;
      this.romSharingAllowed =
        env.ENVIRONMENT === 'development' || env.ENVIRONMENT === 'test' || env.ROM_SHARING_ENABLED === 'true';
      const opts = buildRoomControllerOptions(env.TOKEN_SIGNING_SECRET ?? '', state.storage, env.LOBBY_DO);
      const sfuBroker =
        env.CF_REALTIME_APP_ID && env.CF_REALTIME_API_TOKEN
          ? new SfuCredentialBroker({
              cfRealtimeEndpoint: env.CF_REALTIME_ENDPOINT ?? 'https://rtc.live.cloudflare.com/v1',
              cfRealtimeAppId: env.CF_REALTIME_APP_ID,
              cfRealtimeApiToken: env.CF_REALTIME_API_TOKEN,
            })
          : null;
      this.controller = createController({
        ...opts,
        onBroadcast: (ev) => {
          const sockets = this.state.getWebSockets ? this.state.getWebSockets() : [];
          this.broadcastRaw(sockets, JSON.stringify(ev));
        },
        onSfuSessionsEvicted: sfuBroker
          ? (evicted) => {
              const task = sfuBroker.closeCloudflareRealtimeSessions(evicted);
              this.state.waitUntil?.(task);
              return task;
            }
          : undefined,
      });
      void state.blockConcurrencyWhile(async () => {
        this.controller.ensureInitialized();
        this.syncRomSharingPolicy();
        this.restoreHibernatedSockets();
      });
    }

    private syncRomSharingPolicy(): void {
      const domain = this.controller.getDomain();
      if (domain) domain.romSharingAllowed = this.romSharingAllowed;
    }

    async fetch(request: Request): Promise<Response> {
      this.controller.ensureInitialized();
      this.syncRomSharingPolicy();
      const url = new URL(request.url);
      const upgrade = request.headers.get('Upgrade');
      if (upgrade && upgrade.toLowerCase() === 'websocket' && isRoomWebSocketPath(url.pathname)) {
        if (!this.controller.isAllocated()) {
          return Response.json({ error: 'Room not found' }, { status: 404 });
        }
        const view = await this.controller.getView();
        if (!view || view.state === 'closed') {
          return Response.json({ error: 'Room is closed' }, { status: 409 });
        }
        const PairCtor = getWebSocketPairCtor();
        if (!PairCtor || !this.state.acceptWebSocket) {
          return Response.json({ error: 'WebSocket hibernation runtime unavailable' }, { status: 500 });
        }
        const pair = new PairCtor();
        const client = pair[0];
        const server = pair[1];
        const connectionId = crypto.randomUUID();
        this.state.acceptWebSocket(server);
        const initialAttachment = {
          connectionId,
          pid: '',
          role: 'player' as const,
          slot: null,
          seatGeneration: 0,
          joined: false,
          clientIp: normalizeClientIp(request.headers.get('x-kn-client-ip')),
        };
        server.serializeAttachment?.(initialAttachment);
        this.controller.restoreSocketAttachment(initialAttachment);
        return createWebSocketUpgradeResponse(client);
      }
      const resp = await this.controller.handleFetch(request);
      this.syncRomSharingPolicy();
      return resp;
    }

    async alarm(): Promise<void> {
      const res = await this.controller.handleAlarm();
      const sockets = this.state.getWebSockets ? this.state.getWebSockets() : [];
      for (const req of res.sealRequests) this.broadcastRaw(sockets, JSON.stringify(req));
      for (const s of res.finalizedSeals) {
        this.broadcastRaw(
          sockets,
          JSON.stringify({
            type: 'seal-finalized',
            attemptId: res.view?.attemptId ?? 0,
            departedSlot: s.slot,
            sealFrame: s.sealFrame,
          }),
        );
      }
      if (res.view && (res.stateChanged || res.sealRequests.length > 0 || res.finalizedSeals.length > 0)) {
        this.broadcastRaw(sockets, JSON.stringify({ type: 'room-view', view: res.view }));
      }
    }

    async webSocketMessage(ws: WorkerWebSocketLike, message: string | ArrayBuffer): Promise<void> {
      const len = typeof message === 'string' ? message.length : message.byteLength;
      if (
        len > MAX_WS_MESSAGE_BYTES ||
        (typeof message === 'string' && WS_TEXT_ENCODER.encode(message).byteLength > MAX_WS_MESSAGE_BYTES)
      ) {
        try {
          ws.close(1009, 'Message too large');
        } catch {
          // Ignore already-closed hibernated socket
        }
        return;
      }
      const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
      const existing = ws.deserializeAttachment ? ws.deserializeAttachment() : null;
      if (existing) {
        this.controller.restoreSocketAttachment(existing);
      }
      const connectionId = existing?.connectionId ?? crypto.randomUUID();
      this.syncRomSharingPolicy();
      const outcome = await this.controller.handleWsMessage(connectionId, raw);
      ws.send(JSON.stringify(outcome.reply));
      const reqType = extractWsRequestType(raw);
      if (
        outcome.ok &&
        ws.serializeAttachment &&
        (outcome.reply.type === 'joined' ||
          reqType === 'release-slot' ||
          reqType === 'claim-slot' ||
          reqType === 'set-name' ||
          reqType === 'set-input-type' ||
          reqType === 'set-training-consent')
      ) {
        const updated = this.controller.getAttachment(connectionId);
        if (updated) {
          ws.serializeAttachment(updated);
        } else if (outcome.reply.type === 'joined') {
          const slot = typeof outcome.reply.slot === 'number' ? outcome.reply.slot : null;
          const seatGeneration = typeof outcome.reply.seatGeneration === 'number' ? outcome.reply.seatGeneration : 0;
          const role = outcome.reply.role === 'spectator' ? 'spectator' : 'player';
          const pid = slot !== null ? (this.controller.getDomain()?.seats[slot]?.pid ?? '') : '';
          ws.serializeAttachment({
            connectionId,
            pid,
            role,
            slot,
            seatGeneration,
            joined: true,
            clientIp: existing?.clientIp,
          });
        }
      }
      const sockets = this.state.getWebSockets ? this.state.getWebSockets() : [];
      for (const event of outcome.broadcasts) this.broadcastRaw(sockets, JSON.stringify(event));
      for (const u of outcome.unicasts ?? []) this.unicastRaw(sockets, u.connectionId, JSON.stringify(u.payload));
      for (const c of outcome.closeConnections ?? []) this.closeRaw(sockets, c.connectionId, c.code, c.reason);
    }

    async webSocketClose(ws: WorkerWebSocketLike, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
      const existing = ws.deserializeAttachment ? ws.deserializeAttachment() : null;
      if (!existing) return;
      this.controller.restoreSocketAttachment(existing);
      const outcome = await this.controller.handleSocketClose(existing.connectionId);
      const sockets = this.state.getWebSockets ? this.state.getWebSockets() : [];
      for (const event of outcome.broadcasts) this.broadcastRaw(sockets, JSON.stringify(event));
    }

    private restoreHibernatedSockets(): void {
      if (!this.state.getWebSockets) return;
      for (const sock of this.state.getWebSockets()) {
        const att = sock.deserializeAttachment ? sock.deserializeAttachment() : null;
        if (att) {
          this.controller.restoreSocketAttachment(att);
        }
      }
    }

    private broadcastRaw(sockets: readonly WorkerWebSocketLike[], payload: string): void {
      for (const sock of sockets) {
        const att = sock.deserializeAttachment?.();
        if (!att || att.joined !== true || !att.pid) continue;
        try {
          sock.send(payload);
        } catch {
          // Ignore already-closed hibernated socket (e.g. 1012 restart)
        }
      }
    }

    private unicastRaw(sockets: readonly WorkerWebSocketLike[], connectionId: string, payload: string): void {
      for (const sock of sockets) {
        if (sock.deserializeAttachment?.()?.connectionId !== connectionId) continue;
        try {
          sock.send(payload);
        } catch {
          // Ignore already-closed hibernated socket
        }
      }
    }

    private closeRaw(
      sockets: readonly WorkerWebSocketLike[],
      connectionId: string,
      code: number,
      reason: string,
    ): void {
      for (const sock of sockets) {
        if (sock.deserializeAttachment?.()?.connectionId !== connectionId) continue;
        try {
          sock.close(code, reason);
        } catch {
          // Ignore already-closed hibernated socket
        }
      }
    }
  };
}
