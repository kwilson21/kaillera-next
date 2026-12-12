import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { ControlTransferManager } from '../transport/control-transfer-manager.ts';
import { DeferredSfuTransport, DEFAULT_SFU_ATTACH_TIMEOUT_MS } from '../transport/deferred-sfu-transport.ts';
import type { SfuProviderKind, SfuTransportAdapter } from '../transport/sfu-adapter.ts';
import {
  extractIceServers,
  RoomTransportCoordinator,
  type CoordinatedSfu,
} from '../transport/room-transport-coordinator.ts';
import { DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS, fetchSfuCredentials } from './sfu-credentials.ts';
import { createTurnIceRefresher, type TurnIceRefresher } from './turn-ice-refresher.ts';

export const TRANSPORT_RUNTIME_INTERVAL_MS = 1_000;

export interface PlayTransportRuntimeOptions {
  readonly coordinator: Pick<RoomTransportCoordinator, 'tick' | 'pollRtt' | 'onNetworkChanged'>;
  readonly transfers: Pick<ControlTransferManager, 'tick'>;
  readonly intervalMs?: number;
  readonly nowMs?: () => number;
  readonly events?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
}

export interface PlayTransportRuntime {
  /** One deterministic runtime step (also what the interval fires). */
  pollOnce(): void;
  dispose(): void;
}

/**
 * Drives the deterministic transport state machines from a single `setInterval` (no `setTimeout`) and forwards
 * `online`/`offline` browser events as network changes so a stale direct path falls back to the SFU.
 */
export function createPlayTransportRuntime(opts: PlayTransportRuntimeOptions): PlayTransportRuntime {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const events = opts.events ?? globalThis;
  let disposed = false;
  const pollOnce = (): void => {
    if (disposed) return;
    const now = nowMs();
    opts.coordinator.tick(now);
    void opts.coordinator.pollRtt(now).catch(() => null);
    opts.transfers.tick(now);
  };
  const onNetwork = (): void => {
    if (!disposed) opts.coordinator.onNetworkChanged(nowMs());
  };
  const timer = globalThis.setInterval(pollOnce, opts.intervalMs ?? TRANSPORT_RUNTIME_INTERVAL_MS);
  // Node-like hosts (tests) must not be kept alive by the poll timer; browsers return a plain number.
  const handle: unknown = timer;
  if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref();
  }
  events.addEventListener('online', onNetwork);
  events.addEventListener('offline', onNetwork);
  return {
    pollOnce,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      globalThis.clearInterval(timer);
      events.removeEventListener('online', onNetwork);
      events.removeEventListener('offline', onNetwork);
    },
  };
}

export interface MountPlayTransportOptions {
  readonly sfu: CoordinatedSfu;
  readonly fetchImpl: typeof fetch;
  readonly roomId: string;
  readonly localPid: string;
  readonly getLocalPid?: (() => string) | undefined;
  readonly getReconnectToken: () => string | null;
}

export interface MountedPlayTransport {
  readonly coordinator: RoomTransportCoordinator;
  readonly transfers: ControlTransferManager;
  readonly runtime: PlayTransportRuntime;
  readonly turnIce: TurnIceRefresher;
  /** Syncs the direct-path coordinator and transfer manager (the TURN refresher is synced separately). */
  syncRoomView(view: RoomView): void;
  /** Binds the SFU adapter once it exists so control `bufferedAmount` / low-water events are monitored. */
  track(adapter: Promise<SfuTransportAdapter>): Promise<SfuTransportAdapter>;
  onSfuConnected(creds: Parameters<typeof extractIceServers>[0]): void;
  dispose(): void;
}

/** Composes coordinator + transfer manager + runtime + TURN ICE refresh over the deferred SFU transport. */
export function mountPlayTransport(opts: MountPlayTransportOptions): MountedPlayTransport {
  const pid = (): string => opts.getLocalPid?.() ?? opts.localPid;
  const coordinator = new RoomTransportCoordinator({ sfu: opts.sfu });
  const transfers = new ControlTransferManager({ transport: coordinator, buffer: coordinator });
  const runtime = createPlayTransportRuntime({ coordinator, transfers });
  const turnIce = createTurnIceRefresher({
    fetchImpl: opts.fetchImpl,
    roomId: opts.roomId,
    localPid: opts.localPid,
    getLocalPid: pid,
    getReconnectToken: opts.getReconnectToken,
    onIceServers: (servers) => {
      coordinator.updateIceServers(servers);
      return opts.sfu.updateIceServers?.(servers);
    },
  });
  return {
    coordinator,
    transfers,
    runtime,
    turnIce,
    syncRoomView(view): void {
      coordinator.syncRoomView(view, pid());
      transfers.syncRoomView(view);
    },
    async track(adapter): Promise<SfuTransportAdapter> {
      const ready = await adapter;
      coordinator.attachSfuAdapter(ready);
      return ready;
    },
    onSfuConnected(creds): void {
      coordinator.onSfuConnected(extractIceServers(creds));
    },
    dispose(): void {
      turnIce.dispose();
      runtime.dispose();
      transfers.dispose();
    },
  };
}

export interface RoomSfuConnectorOptions {
  readonly roomId: string;
  readonly pid: string;
  readonly role: 'player' | 'spectator';
  readonly sfuProvider: SfuProviderKind;
  readonly fetchImpl: typeof fetch;
  readonly transport: DeferredSfuTransport;
  readonly playTransport: MountedPlayTransport;
  readonly getReconnectToken: () => string | null;
  readonly createTransport: (provider: SfuProviderKind, slot: number) => Promise<SfuTransportAdapter>;
  readonly onConnected: (slot: number, provider: SfuProviderKind) => void;
  readonly onError: (message: string) => void;
}

export function createRoomSfuConnector(opts: RoomSfuConnectorOptions): (view: RoomView) => void {
  let connectedSlot: number | null = null;
  let lastAttempt: { readonly slot: number; readonly atMs: number } | null = null;
  return (view: RoomView): void => {
    const mySeat = view.seats.find((s) => s.pid === opts.pid);
    const assignedSlot = mySeat ? mySeat.slot : opts.role === 'spectator' ? 0 : null;
    if (assignedSlot === null || assignedSlot === connectedSlot) return;
    const reconnectToken = opts.getReconnectToken();
    if (mySeat && !reconnectToken) return;
    const now = Date.now();
    if (lastAttempt && lastAttempt.slot === assignedSlot && now - lastAttempt.atMs < 2_000) return;
    lastAttempt = { slot: assignedSlot, atMs: now };
    connectedSlot = assignedSlot;
    void (async () => {
      try {
        const baseCred = {
          roomId: opts.roomId,
          provider: opts.sfuProvider,
          timeoutMs: DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS,
        };
        const rawCreds = await fetchSfuCredentials(
          opts.fetchImpl,
          mySeat && reconnectToken ? { ...baseCred, reconnectToken } : { ...baseCred, spectatorPid: opts.pid },
        );
        opts.playTransport.turnIce.noteInitialIceServers(
          view.attemptId,
          rawCreds.iceServers,
          rawCreds.iceServersTtlSec,
        );
        const creds =
          rawCreds.provider === 'cloudflare-realtime'
            ? {
                ...rawCreds,
                endpointUrl: `${globalThis.location.origin}/api/v2/sfu/cf`,
                token: reconnectToken ?? rawCreds.token,
              }
            : rawCreds;
        const connected = await opts.transport.attachAndConnect(
          assignedSlot,
          creds,
          (provider, slot) => opts.playTransport.track(opts.createTransport(provider, slot)),
          DEFAULT_SFU_ATTACH_TIMEOUT_MS,
        );
        if (connected) {
          opts.playTransport.onSfuConnected(creds);
          opts.onConnected(assignedSlot, creds.provider);
        }
      } catch (err) {
        connectedSlot = null;
        opts.onError(err instanceof Error ? err.message : 'SFU connect failed');
      }
    })();
  };
}
