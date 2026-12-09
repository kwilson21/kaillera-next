import type { CoordinatedSfu } from '../transport/room-transport-coordinator.ts';
import { RoomTransportCoordinator } from '../transport/room-transport-coordinator.ts';
import { ControlTransferManager } from '../transport/control-transfer-manager.ts';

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

export interface MountedPlayTransport {
  readonly coordinator: RoomTransportCoordinator;
  readonly transfers: ControlTransferManager;
  readonly runtime: PlayTransportRuntime;
  dispose(): void;
}

/** Composes coordinator + transfer manager + runtime over the deferred SFU transport. */
export function mountPlayTransport(sfu: CoordinatedSfu): MountedPlayTransport {
  const coordinator = new RoomTransportCoordinator({ sfu });
  const transfers = new ControlTransferManager({ transport: coordinator, buffer: coordinator });
  const runtime = createPlayTransportRuntime({ coordinator, transfers });
  return {
    coordinator,
    transfers,
    runtime,
    dispose(): void {
      runtime.dispose();
      transfers.dispose();
    },
  };
}
