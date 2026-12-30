import type { ControlMessage, ControlRtcSignal } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import type { TransportAdapter, TransportPath } from '../netcode/transport-iface.ts';
import { DirectPathController } from './direct-path-controller.ts';
import type { DirectPathControllerOptions, DirectPeerConnectionLike } from './direct-rtc-shim.ts';
import { isDirectPolicyEligible, type PeerConnectionState, type PeerPolicy } from './peer-connection-machine.ts';
import type { IceServerConfig, SfuSessionCredentials, SfuTransportAdapter } from './sfu-adapter.ts';

/** Structural ICE server shape (no DOM `RTCIceServer` dependency, so SFU grants can forward it as plain data). */
export interface IceServerLike {
  readonly urls: string | readonly string[];
  readonly username?: string | undefined;
  readonly credential?: string | undefined;
}

/** Optional control-channel backpressure surface an SFU adapter may expose (absent on adapters without it). */
export interface SfuControlBufferSource {
  getControlBufferedAmount?(): number;
  onControlBufferLow?(handler: () => void): () => void;
}

export const MAX_DIRECT_PROBE_TIMEOUT_RETRIES = 2;
export const DIRECT_PROBE_RETRY_COOLDOWN_MS = 2_000;
const MAX_PENDING_EARLY_SIGNALS = 32;

const IceServerSchema = z.object({
  urls: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  username: z.string().optional(),
  credential: z.string().optional(),
});

/** The SFU transport the coordinator wraps (`DeferredSfuTransport` satisfies this structurally). */
export interface CoordinatedSfu extends TransportAdapter {
  isConnected(): boolean;
  /** Optional hook (`DeferredSfuTransport`) that applies refreshed ICE servers to the SFU peer connection. */
  updateIceServers?(iceServers: readonly IceServerConfig[]): Promise<boolean> | boolean | void;
  refreshStatsRtt?(): Promise<number | null>;
}

export interface DirectPlan {
  readonly key: string;
  readonly localSlot: number;
  readonly remoteSlot: number;
  readonly attemptId: number;
  readonly epoch: number;
  readonly policy: PeerPolicy;
}

/** Unicast WebSocket control-plane port for private P2P signaling (`RoomWsClient` satisfies this). */
export interface DirectSignalPort {
  sendRtcSignal(message: ControlRtcSignal): void;
  onRtcSignal(handler: (fromSlot: number, message: ControlRtcSignal) => void): () => void;
}

export interface RoomTransportCoordinatorOptions {
  readonly sfu: CoordinatedSfu;
  readonly signalPort?: DirectSignalPort;
  readonly nowMs?: () => number;
  readonly createPeerConnection?: (iceServers: readonly RTCIceServer[]) => DirectPeerConnectionLike;
  readonly onDirectStateChange?: (state: PeerConnectionState | null) => void;
}

/**
 * Pure D7/D8 gate: a direct 1v1 plan exists only when the local user holds an unsealed seat, exactly two
 * connected unsealed players are active, no spectator is subscribed (prevents IP disclosure over shared SFU
 * control channels), and neither prefers SFU-only.
 */
export function planDirectPath(view: RoomView | null, localPid: string | null): DirectPlan | null {
  if (!view || localPid === null || view.spectatorCount > 0) return null;
  const active = view.seats.filter((s) => s.pid !== null && s.connected && s.sealedAtFrame === null);
  const local = active.find((s) => s.pid === localPid);
  const remote = active.find((s) => s !== local);
  if (!local || !remote || active.length !== 2) return null;
  const policy: PeerPolicy = {
    activePlayers: active.length,
    localSfuOnlyPreferred: local.sfuOnlyPreferred,
    remoteSfuOnlyPreferred: remote.sfuOnlyPreferred,
  };
  if (!isDirectPolicyEligible(policy)) return null;
  const epoch = (local.seatGeneration + remote.seatGeneration) % 0x1_0000_0000;
  return {
    key: `${view.attemptId}:${local.slot}.${local.seatGeneration}>${remote.slot}.${remote.seatGeneration}`,
    localSlot: local.slot,
    remoteSlot: remote.slot,
    attemptId: view.attemptId,
    epoch,
    policy,
  };
}

/** Reads optional `iceServers` off an SFU grant (absent until the TURN/ICE slice lands); invalid entries are skipped. */
export function extractIceServers(
  creds: SfuSessionCredentials | { readonly iceServers?: unknown },
): readonly IceServerLike[] | undefined {
  if (!('iceServers' in creds) || !Array.isArray(creds.iceServers)) return undefined;
  const out: IceServerLike[] = [];
  for (const entry of creds.iceServers) {
    const parsed = IceServerSchema.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
  }
  return out.length > 0 ? out : undefined;
}

const toRtcIceServers = (servers: readonly IceServerLike[]): RTCIceServer[] =>
  servers.map((s) => {
    const out: RTCIceServer = { urls: typeof s.urls === 'string' ? s.urls : [...s.urls] };
    if (s.username !== undefined) out.username = s.username;
    if (s.credential !== undefined) out.credential = s.credential;
    return out;
  });

type BufferAdapter = SfuTransportAdapter | SfuControlBufferSource;

const sameUrls = (a: IceServerLike['urls'], b: IceServerLike['urls']): boolean =>
  JSON.stringify(typeof a === 'string' ? [a] : a) === JSON.stringify(typeof b === 'string' ? [b] : b);

/** Deterministic, order-sensitive equality so an identical refresh never disturbs an active probe. */
export function sameIceServers(a: readonly IceServerLike[], b: readonly IceServerLike[]): boolean {
  return (
    a.length === b.length &&
    a.every((s, i) => {
      const t = b[i];
      return t !== undefined && sameUrls(s.urls, t.urls) && s.username === t.username && s.credential === t.credential;
    })
  );
}

function readBufferedAmount(adapter: BufferAdapter | null): number {
  if (!adapter || !('getControlBufferedAmount' in adapter)) return 0;
  if (typeof adapter.getControlBufferedAmount !== 'function') return 0;
  const value: unknown = adapter.getControlBufferedAmount();
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function subscribeBufferLow(adapter: BufferAdapter, handler: () => void): (() => void) | null {
  if (!('onControlBufferLow' in adapter) || typeof adapter.onControlBufferLow !== 'function') return null;
  const off: unknown = adapter.onControlBufferLow(handler);
  return typeof off === 'function' ? () => void off() : null;
}

/**
 * Room-level transport (ADR D7/D8): wraps the SFU transport and dynamically builds/tears down one
 * `DirectPathController` for the 2P direct fast path. Inputs ride exactly one path; control stays on the SFU.
 */
export class RoomTransportCoordinator implements TransportAdapter {
  private readonly sfu: CoordinatedSfu;
  private readonly nowMsFn: () => number;
  private readonly opts: RoomTransportCoordinatorOptions;
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private readonly signalHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private readonly lowHandlers = new Set<() => void>();
  private readonly sfuView: TransportAdapter;
  private readonly unsubSfu: Array<() => void>;
  private signalPort: DirectSignalPort | null = null;
  private signalPortUnsub: (() => void) | null = null;
  private view: RoomView | null = null;
  private localPid: string | null = null;
  private iceServers: readonly IceServerLike[] = [];
  private hasRefreshedIce = false;
  private controller: DirectPathController | null = null;
  private controllerKey: string | null = null;
  private pendingSignals: Array<{ readonly from: number; readonly msg: ControlRtcSignal }> = [];
  private retryKey: string | null = null;
  private timeoutRetryCount = 0;
  private timeoutRetryAtMs: number | null = null;
  private unsubDirectInputs: (() => void) | null = null;
  private bufferSource: BufferAdapter | null = null;
  private bufferUnsub: (() => void) | null = null;
  private closed = false;

  constructor(opts: RoomTransportCoordinatorOptions) {
    this.opts = opts;
    this.sfu = opts.sfu;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    const sfu = this.sfu;
    // `DualPathTransport.close()` closes its SFU; hand the controller a view whose `close()` is a no-op.
    this.sfuView = {
      get localSlot() {
        return sfu.localSlot;
      },
      getActivePath: (): TransportPath => 'sfu',
      getRttMs: (slot) => sfu.getRttMs(slot),
      getMeasuredRttMs: (slot) => (sfu.getMeasuredRttMs ? sfu.getMeasuredRttMs(slot) : sfu.getRttMs(slot)),
      sendInputs: (payload, target) => sfu.sendInputs(payload, target),
      sendControl: (message, target) =>
        message.type === 'rtc-signal' && this.signalPort
          ? this.signalPort.sendRtcSignal(message)
          : sfu.sendControl(message, target),
      onInputs: (h) => sfu.onInputs(h),
      onControl: (h) => {
        this.signalHandlers.add(h);
        return () => void this.signalHandlers.delete(h);
      },
      switchPath() {},
      close() {},
    };
    this.unsubSfu = [
      sfu.onInputs((from, payload) => {
        if (!this.controller) for (const h of this.inputHandlers) h(from, payload);
      }),
      sfu.onControl((from, msg) => {
        if (msg.type === 'rtc-signal') {
          if (!this.signalPort) this.dispatchIncomingSignal(from, msg);
          return;
        }
        for (const h of this.controlHandlers) h(from, msg);
      }),
    ];
    if (opts.signalPort) this.attachSignalPort(opts.signalPort);
  }

  /** Attaches a private unicast `rtc-signal` port (RoomDO WS) so P2P offers/ICE bypass shared SFU pub-sub. */
  attachSignalPort(port: DirectSignalPort): void {
    if (this.closed) return;
    this.signalPortUnsub?.();
    this.signalPort = port;
    this.signalPortUnsub = port.onRtcSignal((from, msg) => this.dispatchIncomingSignal(from, msg));
  }

  private dispatchIncomingSignal(from: number, msg: ControlRtcSignal): void {
    if (this.closed) return;
    if (!this.controller) this.bufferPendingSignal(from, msg);
    for (const h of this.signalHandlers) h(from, msg);
  }

  get localSlot(): number {
    return this.sfu.localSlot;
  }

  isConnected(): boolean {
    return this.sfu.isConnected();
  }

  getDirectState(): PeerConnectionState | null {
    return this.controller?.getState() ?? null;
  }

  getAdapterIceServers(): readonly IceServerLike[] {
    return this.iceServers;
  }

  getActivePath(): TransportPath {
    return this.controller ? this.controller.getTransport().getActivePath() : this.sfu.getActivePath();
  }

  getRttMs(remoteSlot: number): number {
    return this.controller ? this.controller.getTransport().getRttMs(remoteSlot) : this.sfu.getRttMs(remoteSlot);
  }

  getMeasuredRttMs(remoteSlot: number): number | null {
    const active = this.controller ? this.controller.getTransport() : this.sfu;
    return active.getMeasuredRttMs ? active.getMeasuredRttMs(remoteSlot) : active.getRttMs(remoteSlot);
  }

  syncRoomView(view: RoomView, localPid: string, nowMs: number = this.nowMsFn()): void {
    this.view = view;
    this.localPid = localPid;
    this.pendingSignals = this.pendingSignals.filter((s) => s.msg.attemptId >= view.attemptId);
    this.reconcile(nowMs);
  }

  onSfuConnected(iceServers?: readonly IceServerLike[], nowMs: number = this.nowMsFn()): void {
    if (iceServers && !this.hasRefreshedIce && !sameIceServers(this.iceServers, iceServers)) {
      this.iceServers = iceServers;
      if (this.controller) {
        const phase = this.controller.getState().phase;
        if (phase === 'direct-connected' || phase === 'direct-probing') {
          this.controller.updateIceServers(toRtcIceServers(iceServers));
        } else {
          this.dropController();
        }
      }
    }
    this.reconcile(nowMs);
  }

  onSfuDisconnected(): void {
    this.hasRefreshedIce = false;
    this.pendingSignals = [];
    this.resetRetryState();
    this.dropController();
  }

  /**
   * Applies refreshed (e.g. TURN) ICE servers: active direct/probing paths update `setConfiguration` in place so
   * signaling stays aligned, while a fallen-back controller is rebuilt to re-probe with the new servers.
   */
  updateIceServers(servers: readonly IceServerLike[], nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    this.hasRefreshedIce = true;
    if (sameIceServers(this.iceServers, servers)) return;
    this.iceServers = servers;
    if (!this.controller) return;
    const phase = this.controller.getState().phase;
    if (phase === 'direct-connected' || phase === 'direct-probing') {
      this.controller.updateIceServers(toRtcIceServers(servers));
      return;
    }
    this.dropController();
    this.reconcile(nowMs);
  }

  onNetworkChanged(nowMs: number = this.nowMsFn()): void {
    this.controller?.onNetworkChanged(nowMs);
  }

  /** Deterministic deadline driver: re-reconciles, drives direct/replay timers, and retries timed-out probes. */
  tick(nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    this.reconcile(nowMs);
    this.controller?.tick(nowMs);
    const st = this.controller?.getState();
    if (
      st &&
      st.phase === 'sfu-connected' &&
      st.lastFallbackTrigger === 'direct-probe-timeout' &&
      st.probeGeneration === 1 &&
      this.timeoutRetryCount < MAX_DIRECT_PROBE_TIMEOUT_RETRIES
    ) {
      if (this.timeoutRetryAtMs === null) {
        this.timeoutRetryAtMs = nowMs + DIRECT_PROBE_RETRY_COOLDOWN_MS;
      } else if (nowMs >= this.timeoutRetryAtMs) {
        this.timeoutRetryCount += 1;
        this.timeoutRetryAtMs = null;
        this.dropController();
        this.reconcile(nowMs);
      }
      return;
    }
    this.timeoutRetryAtMs = null;
  }

  async pollRtt(nowMs: number = this.nowMsFn()): Promise<number | null> {
    if (this.controller) {
      const directRtt = await this.controller.pollRtt(nowMs);
      if (directRtt !== null) return directRtt;
    }
    return this.sfu.refreshStatsRtt ? await this.sfu.refreshStatsRtt() : null;
  }

  /** Inputs ride exactly one path (never split): the direct transport when a controller exists, else the SFU. */
  sendInputs(payload: Uint8Array, targetSlot?: number): void {
    (this.controller ? this.controller.getTransport() : this.sfu).sendInputs(payload, targetSlot);
  }

  /** Reliable ordered control stays pinned to the SFU regardless of the active input path. */
  sendControl(message: ControlMessage, targetSlot?: number): void {
    this.sfu.sendControl(message, targetSlot);
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    this.inputHandlers.add(handler);
    return () => void this.inputHandlers.delete(handler);
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    this.controlHandlers.add(handler);
    return () => void this.controlHandlers.delete(handler);
  }

  switchPath(path: TransportPath): void {
    (this.controller ? this.controller.getTransport() : this.sfu).switchPath(path);
  }

  /** Binds the live SFU adapter so control `bufferedAmount` / low-water events can be read structurally. */
  attachSfuAdapter(adapter: BufferAdapter): void {
    this.bufferUnsub?.();
    this.bufferSource = adapter;
    this.bufferUnsub = subscribeBufferLow(adapter, () => {
      for (const h of [...this.lowHandlers]) h();
    });
  }

  getControlBufferedAmount(): number {
    return readBufferedAmount(this.bufferSource);
  }

  /** `true` when the attached SFU adapter exposes both a real `bufferedAmount` read and a low-water event. */
  hasControlBufferMonitor(): boolean {
    const a = this.bufferSource;
    return (
      a !== null &&
      'getControlBufferedAmount' in a &&
      typeof a.getControlBufferedAmount === 'function' &&
      'onControlBufferLow' in a &&
      typeof a.onControlBufferLow === 'function'
    );
  }

  onControlBufferLow(handler: () => void): () => void {
    this.lowHandlers.add(handler);
    return () => void this.lowHandlers.delete(handler);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingSignals = [];
    this.resetRetryState();
    this.dropController();
    this.signalPortUnsub?.();
    this.signalPortUnsub = null;
    this.signalHandlers.clear();
    this.bufferUnsub?.();
    this.bufferUnsub = null;
    for (const off of this.unsubSfu) off();
    this.sfu.close();
  }

  private resetRetryState(): void {
    this.retryKey = null;
    this.timeoutRetryCount = 0;
    this.timeoutRetryAtMs = null;
  }

  private bufferPendingSignal(from: number, msg: ControlRtcSignal): void {
    if (this.pendingSignals.length >= MAX_PENDING_EARLY_SIGNALS) {
      const iceIdx = this.pendingSignals.findIndex((s) => s.msg.signal.kind === 'ice');
      if (iceIdx >= 0) this.pendingSignals.splice(iceIdx, 1);
      else if (msg.signal.kind === 'ice') return;
      else this.pendingSignals.shift();
    }
    this.pendingSignals.push({ from, msg });
  }

  private drainPendingSignals(controller: DirectPathController, plan: DirectPlan): void {
    if (this.pendingSignals.length === 0) return;
    const replay: Array<{ readonly from: number; readonly msg: ControlRtcSignal }> = [];
    const keep: Array<{ readonly from: number; readonly msg: ControlRtcSignal }> = [];
    for (const entry of this.pendingSignals) {
      const m = entry.msg;
      if (
        m.attemptId === plan.attemptId &&
        m.epoch === plan.epoch &&
        entry.from === plan.remoteSlot &&
        m.targetSlot === plan.localSlot
      ) {
        replay.push(entry);
      } else if (m.attemptId >= plan.attemptId) {
        keep.push(entry);
      }
    }
    this.pendingSignals = keep;
    for (const e of replay) if (e.msg.signal.kind !== 'ice') controller.handleSignal(e.from, e.msg);
    for (const e of replay) if (e.msg.signal.kind === 'ice') controller.handleSignal(e.from, e.msg);
  }

  private reconcile(nowMs: number): void {
    if (this.closed) return;
    const plan = this.sfu.isConnected() ? planDirectPath(this.view, this.localPid) : null;
    if (!plan) {
      this.resetRetryState();
      this.dropController();
      return;
    }
    if (plan.key !== this.retryKey) {
      this.retryKey = plan.key;
      this.timeoutRetryCount = 0;
      this.timeoutRetryAtMs = null;
    }
    if (this.controller && this.controllerKey === plan.key) return;
    this.dropController();
    const { createPeerConnection, onDirectStateChange } = this.opts;
    const base: DirectPathControllerOptions = {
      localSlot: plan.localSlot,
      remoteSlot: plan.remoteSlot,
      attemptId: plan.attemptId,
      epoch: plan.epoch,
      sfu: this.sfuView,
      policy: plan.policy,
      iceServers: toRtcIceServers(this.iceServers),
      nowMs: this.nowMsFn,
      onStateChange: (state) => onDirectStateChange?.(state),
    };
    const controller = new DirectPathController(createPeerConnection ? { ...base, createPeerConnection } : base);
    this.controller = controller;
    this.controllerKey = plan.key;
    this.unsubDirectInputs = controller.getTransport().onInputs((from, payload) => {
      for (const h of this.inputHandlers) h(from, payload);
    });
    controller.onSfuOpened(nowMs);
    controller.startDirectProbe(nowMs);
    this.drainPendingSignals(controller, plan);
  }

  private dropController(): void {
    const controller = this.controller;
    if (!controller) return;
    this.controller = null;
    this.controllerKey = null;
    this.unsubDirectInputs?.();
    this.unsubDirectInputs = null;
    controller.close();
    this.opts.onDirectStateChange?.(null);
  }
}
