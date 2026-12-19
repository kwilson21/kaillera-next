import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { resolveAbsoluteApiUrl, type RuntimeConfig } from '../site/runtime-config.ts';
import { ControlTransferManager } from '../transport/control-transfer-manager.ts';
import { DeferredSfuTransport, DEFAULT_SFU_ATTACH_TIMEOUT_MS } from '../transport/deferred-sfu-transport.ts';
import type { SfuProviderKind, SfuTransportAdapter } from '../transport/sfu-adapter.ts';
import {
  extractIceServers,
  RoomTransportCoordinator,
  type CoordinatedSfu,
} from '../transport/room-transport-coordinator.ts';
import { DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS, fetchSfuCredentials } from './sfu-credentials.ts';
import { startShellWait, type ShellWaitHandle } from './shell-waits.ts';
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

const transportCleanupHooks = new WeakMap<MountedPlayTransport, Set<() => void>>();

/** Composes coordinator + transfer manager + runtime + TURN ICE refresh over the deferred SFU transport. */
export function mountPlayTransport(opts: MountPlayTransportOptions): MountedPlayTransport {
  const pid = (): string => opts.getLocalPid?.() ?? opts.localPid;
  const coordinator = new RoomTransportCoordinator({ sfu: opts.sfu });
  const transfers = new ControlTransferManager({ transport: coordinator, buffer: coordinator });
  const runtime = createPlayTransportRuntime({ coordinator, transfers });
  const cleanupHooks = new Set<() => void>();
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
  const mounted: MountedPlayTransport = {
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
      for (const hook of cleanupHooks) hook();
      cleanupHooks.clear();
      turnIce.dispose();
      runtime.dispose();
      transfers.dispose();
    },
  };
  transportCleanupHooks.set(mounted, cleanupHooks);
  return mounted;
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
  readonly getSpectatorToken?: (() => string | null) | undefined;
  readonly createTransport: (provider: SfuProviderKind, slot: number) => Promise<SfuTransportAdapter>;
  readonly onConnected: (slot: number, provider: SfuProviderKind) => void;
  readonly onError: (message: string) => void;
  readonly nowMs?: (() => number) | undefined;
  readonly runtimeConfig?: RuntimeConfig | undefined;
}

const SFU_RECONNECT_COOLDOWN_MS = 2_000;

export function createRoomSfuConnector(opts: RoomSfuConnectorOptions): (view: RoomView) => void {
  let connectedKey: string | null = null;
  let wasPlayer = false;
  let activeAdapter: SfuTransportAdapter | null = null;
  let lastAttempt: { readonly key: string; readonly atMs: number } | null = null;
  let pendingRetry: ShellWaitHandle | null = null;
  let latestView: RoomView | null = null;
  let disposed = false;
  let attemptGen = 0;
  const nowMs = opts.nowMs ?? (() => Date.now());
  const clearRetry = (): void => {
    pendingRetry?.cancel();
    pendingRetry = null;
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    attemptGen += 1;
    latestView = null;
    clearRetry();
    activeAdapter?.close();
    activeAdapter = null;
    connectedKey = null;
  };
  const hooks = transportCleanupHooks.get(opts.playTransport);
  if (hooks) {
    hooks.add(dispose);
  } else {
    const origDispose = opts.playTransport.dispose.bind(opts.playTransport);
    opts.playTransport.dispose = () => {
      dispose();
      origDispose();
    };
  }
  const run = (view: RoomView): void => {
    if (disposed) return;
    const mySeat = view.seats.find((s) => s.pid === opts.pid);
    if (mySeat) wasPlayer = true;
    const isSpectator = !mySeat && (wasPlayer || opts.role === 'spectator');
    const roleKey = mySeat ? `player:${mySeat.slot}` : isSpectator ? 'spectator:0' : null;
    const assignedSlot = mySeat ? mySeat.slot : isSpectator ? 0 : null;
    if (roleKey === null || assignedSlot === null || roleKey === connectedKey) {
      latestView = null;
      clearRetry();
      return;
    }
    const reconnectToken = opts.getReconnectToken();
    const spectatorToken = opts.getSpectatorToken ? opts.getSpectatorToken() : reconnectToken;
    if (mySeat && !reconnectToken) return;
    if (!mySeat && opts.getSpectatorToken && !spectatorToken) return;
    const now = nowMs();
    if (lastAttempt && lastAttempt.key === roleKey && now - lastAttempt.atMs < SFU_RECONNECT_COOLDOWN_MS) {
      latestView = view;
      if (!pendingRetry) {
        const remainingMs = Math.max(1, SFU_RECONNECT_COOLDOWN_MS - (now - lastAttempt.atMs));
        pendingRetry = startShellWait(
          'sfu-attach-connect',
          () => {
            pendingRetry = null;
            const retryView = latestView;
            latestView = null;
            if (!disposed && retryView && connectedKey === null) run(retryView);
          },
          remainingMs,
        );
      }
      return;
    }
    clearRetry();
    latestView = null;
    if (connectedKey !== null) {
      activeAdapter?.close();
      activeAdapter = null;
      connectedKey = null;
    }
    lastAttempt = { key: roleKey, atMs: now };
    connectedKey = roleKey;
    const gen = ++attemptGen;
    void (async () => {
      try {
        const baseCred = {
          roomId: opts.roomId,
          provider: opts.sfuProvider,
          timeoutMs: DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS,
        };
        const rawCreds = await fetchSfuCredentials(
          opts.fetchImpl,
          mySeat && reconnectToken
            ? { ...baseCred, reconnectToken }
            : spectatorToken
              ? { ...baseCred, spectatorToken }
              : baseCred,
        );
        if (disposed || attemptGen !== gen) return;
        opts.playTransport.turnIce.noteInitialIceServers(
          view.attemptId,
          rawCreds.iceServers,
          rawCreds.iceServersTtlSec,
        );
        const creds =
          rawCreds.provider === 'cloudflare-realtime'
            ? {
                ...rawCreds,
                endpointUrl: resolveAbsoluteApiUrl('/api/v2/sfu/cf', opts.runtimeConfig),
                token: (mySeat ? reconnectToken : null) ?? rawCreds.token,
              }
            : rawCreds;
        const connected = await opts.transport.attachAndConnect(
          assignedSlot,
          creds,
          (provider, slot) =>
            opts.playTransport.track(
              opts.createTransport(provider, slot).then((adapter) => {
                if (disposed || attemptGen !== gen) {
                  adapter.close();
                  throw new Error('Stale SFU transport attach cancelled');
                }
                activeAdapter = adapter;
                return adapter;
              }),
            ),
          DEFAULT_SFU_ATTACH_TIMEOUT_MS,
        );
        if (disposed || attemptGen !== gen) return;
        if (connected) {
          opts.playTransport.onSfuConnected(creds);
          opts.onConnected(assignedSlot, creds.provider);
        } else {
          activeAdapter?.close();
          activeAdapter = null;
          connectedKey = null;
        }
      } catch (err) {
        if (disposed || attemptGen !== gen) return;
        activeAdapter?.close();
        activeAdapter = null;
        connectedKey = null;
        opts.onError(err instanceof Error ? err.message : 'SFU connect failed');
      }
    })();
  };
  return run;
}
