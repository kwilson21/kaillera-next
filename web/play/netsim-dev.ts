import { NetsimTransportWrapper, type NetsimOptions } from '../netcode/netsim-wrapper.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { StreamSfuPort } from './stream-binder.ts';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEFAULT_NETSIM_STATE: NetsimOptions = { enabled: false, dropRate: 0, delayMs: 0, jitterMs: 0 };

export interface DevNetsimController {
  getState(): NetsimOptions;
  configure(patch: Partial<NetsimOptions> | null): NetsimOptions;
  enable(patch?: Partial<Omit<NetsimOptions, 'enabled'>>): NetsimOptions;
  disable(): NetsimOptions;
}

export interface DevNetsimLocation {
  readonly hostname: string;
  readonly search: string;
}

export interface MountDevNetsimOptions {
  readonly inner: TransportAdapter;
  readonly location?: DevNetsimLocation | undefined;
  readonly forceEnable?: boolean | undefined;
  readonly seed?: number | undefined;
}

export interface DevNetsimHandle {
  readonly enabled: boolean;
  readonly transport: TransportAdapter;
  readonly controller: DevNetsimController | null;
  dispose(): void;
}

type OptionalTransportExtras = TransportAdapter & {
  isConnected?: () => boolean;
  getMeasuredRttMs?: (remoteSlot: number) => number | null;
};

interface MutableNetsimOptions {
  enabled: boolean;
  dropRate: number;
  delayMs: number;
  jitterMs: number;
  seed?: number;
}

function clampNum(v: number | undefined, lo: number, hi: number, fb: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb;
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

export function isDevNetsimOptIn(location: DevNetsimLocation, forceEnable?: boolean): boolean {
  if (!isLoopbackHost(location.hostname)) return false;
  if (forceEnable === true) return true;
  const params = new URLSearchParams(location.search);
  return params.get('netsim') === '1' || params.get('debug') === '1';
}

/**
 * Mounts dev-only `_knNetsim` transport wrapper strictly on loopback with `?netsim=1` or `?debug=1`
 * (or explicit test `forceEnable` on loopback). Zero `window.*`, zero exposure in prod, zero `any`.
 */
export function mountPlayNetsimDev(opts: MountDevNetsimOptions): DevNetsimHandle {
  const loc: DevNetsimLocation = opts.location ?? {
    hostname: globalThis.location?.hostname ?? '',
    search: globalThis.location?.search ?? '',
  };
  if (!isDevNetsimOptIn(loc, opts.forceEnable)) {
    return {
      enabled: false,
      transport: opts.inner,
      controller: null,
      dispose() {},
    };
  }

  let state: NetsimOptions =
    opts.seed !== undefined ? { ...DEFAULT_NETSIM_STATE, seed: opts.seed } : { ...DEFAULT_NETSIM_STATE };
  const wrapper = new NetsimTransportWrapper(opts.inner, state);
  const innerExtras: OptionalTransportExtras = opts.inner;
  let disposed = false;
  const transport: OptionalTransportExtras = {
    get localSlot() {
      return wrapper.localSlot;
    },
    getActivePath: () => wrapper.getActivePath(),
    getRttMs: (remoteSlot) => wrapper.getRttMs(remoteSlot),
    sendInputs: (payload, targetSlot) =>
      disposed ? opts.inner.sendInputs(payload, targetSlot) : wrapper.sendInputs(payload, targetSlot),
    sendControl: (message, targetSlot) => wrapper.sendControl(message, targetSlot),
    onInputs: (handler) => wrapper.onInputs(handler),
    onControl: (handler) => wrapper.onControl(handler),
    switchPath: (path) => wrapper.switchPath(path),
    close: () => wrapper.close(),
  };
  if (typeof innerExtras.isConnected === 'function') {
    const isConnectedFn = innerExtras.isConnected.bind(innerExtras);
    transport.isConnected = () => isConnectedFn();
  }
  if (typeof innerExtras.getMeasuredRttMs === 'function') {
    const getMeasuredRttFn = innerExtras.getMeasuredRttMs.bind(innerExtras);
    transport.getMeasuredRttMs = (slot: number) => {
      const base = getMeasuredRttFn(slot);
      if (base === null) return null;
      return state.enabled ? base + state.delayMs * 2 : base;
    };
  }

  const applyState = (next: NetsimOptions): NetsimOptions => {
    state = next;
    wrapper.configure(next);
    return { ...state };
  };

  const controller: DevNetsimController = {
    getState: () => ({ ...state }),
    configure(patch) {
      if (patch === null) {
        const reset: MutableNetsimOptions = { ...DEFAULT_NETSIM_STATE };
        if (state.seed !== undefined) reset.seed = state.seed;
        return applyState(reset);
      }
      const next: MutableNetsimOptions = {
        enabled: patch.enabled ?? true,
        dropRate: clampNum(patch.dropRate, 0, 1, state.dropRate),
        delayMs: Math.trunc(clampNum(patch.delayMs, 0, 5_000, state.delayMs)),
        jitterMs: Math.trunc(clampNum(patch.jitterMs, 0, 5_000, state.jitterMs)),
      };
      const nextSeed = patch.seed ?? state.seed;
      if (nextSeed !== undefined) next.seed = nextSeed;
      return applyState(next);
    },
    enable(patch) {
      return controller.configure({ ...patch, enabled: true });
    },
    disable() {
      return controller.configure(null);
    },
  };

  Object.defineProperty(globalThis, '_knNetsim', {
    value: controller,
    configurable: true,
    writable: false,
    enumerable: false,
  });

  return {
    enabled: true,
    transport,
    controller,
    dispose() {
      if (disposed) return;
      disposed = true;
      wrapper.configure({ ...DEFAULT_NETSIM_STATE });
      Reflect.deleteProperty(globalThis, '_knNetsim');
    },
  };
}

/** Routes streaming guest `sendInputs` through the coordinated/netsim transport while keeping SFU media methods. */
export function withCoordinatedInputs(
  sfu: StreamSfuPort,
  inputTransport: Pick<TransportAdapter, 'sendInputs'>,
): StreamSfuPort {
  return {
    isConnected: () => sfu.isConnected?.() ?? false,
    publishMediaTracks: (tracks) => sfu.publishMediaTracks?.(tracks) ?? Promise.resolve([]),
    unpublishMediaTracks: () => sfu.unpublishMediaTracks?.() ?? Promise.resolve(),
    subscribeRemoteMedia: (id, slot, names) => sfu.subscribeRemoteMedia?.(id, slot, names) ?? Promise.resolve(false),
    onRemoteMedia: (handler) => sfu.onRemoteMedia?.(handler) ?? (() => {}),
    sendInputs: (payload, targetSlot) => inputTransport.sendInputs(payload, targetSlot),
  };
}
