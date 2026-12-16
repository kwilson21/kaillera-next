import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter, TransportPath } from '../netcode/transport-iface.ts';
import type {
  IceServerConfig,
  SfuMediaTrackLike,
  SfuProviderKind,
  SfuPublishedTrack,
  SfuRemoteMediaEvent,
  SfuRemotePeer,
  SfuSessionCredentials,
  SfuTransportAdapter,
  StreamingHudStats,
} from './sfu-adapter.ts';

export type SfuTransportFactory = (provider: SfuProviderKind, localSlot: number) => Promise<SfuTransportAdapter>;

export const DEFAULT_SFU_ATTACH_TIMEOUT_MS = 10_000;

/**
 * Slot-aware SFU transport proxy that defers concrete adapter creation and connection
 * until RoomDO assigns an authoritative `localSlot` in `RoomView`.
 */
export class DeferredSfuTransport implements TransportAdapter {
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private readonly remoteMediaHandlers = new Set<(event: SfuRemoteMediaEvent) => void>();
  private inner: SfuTransportAdapter | null = null;
  private innerUnsubs: Array<() => void> = [];
  private boundSlot = 0;
  private connectGen = 0;
  private closed = false;
  private cancelPendingAttach: (() => void) | null = null;
  private latestRemotePeers: readonly SfuRemotePeer[] | null = null;
  private latestIceServers: readonly IceServerConfig[] | null = null;

  get localSlot(): number {
    return this.boundSlot;
  }

  getActivePath(): TransportPath {
    return this.inner?.getActivePath() ?? 'sfu';
  }

  getRttMs(remoteSlot: number): number {
    return this.inner?.getRttMs(remoteSlot) ?? 40;
  }

  getMeasuredRttMs(remoteSlot: number): number | null {
    if (!this.isConnected() || !this.inner) return null;
    return this.inner.getMeasuredRttMs ? this.inner.getMeasuredRttMs(remoteSlot) : this.inner.getRttMs(remoteSlot);
  }

  isConnected(): boolean {
    return this.inner?.getState() === 'connected';
  }

  getStreamStats(): Promise<StreamingHudStats | null> {
    return this.inner?.getStreamStats?.() ?? Promise.resolve(null);
  }

  refreshStatsRtt(): Promise<number | null> {
    return this.inner?.refreshStatsRtt ? this.inner.refreshStatsRtt() : Promise.resolve(null);
  }

  async attachAndConnect(
    slot: number,
    credentials: SfuSessionCredentials,
    factory: SfuTransportFactory,
    timeoutMs: number = DEFAULT_SFU_ATTACH_TIMEOUT_MS,
  ): Promise<boolean> {
    if (this.closed) return false;
    const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SFU_ATTACH_TIMEOUT_MS;
    const gen = ++this.connectGen;
    this.teardownInner();
    this.boundSlot = slot;

    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let cancelAttach = (): void => {};
    const clearDeadline = (): void => {
      if (timer !== null) globalThis.clearTimeout(timer);
      timer = null;
      if (this.cancelPendingAttach === cancelAttach) this.cancelPendingAttach = null;
    };
    const deadlineRace = new Promise<boolean>((resolve, reject) => {
      cancelAttach = () => {
        if (settled) return;
        settled = true;
        clearDeadline();
        resolve(false);
      };
      this.cancelPendingAttach = cancelAttach;
      timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        if (this.cancelPendingAttach === cancelAttach) this.cancelPendingAttach = null;
        timedOut = true;
        if (this.connectGen === gen) this.connectGen += 1;
        this.teardownInner();
        reject(new Error(`SFU transport attach timed out after ${deadlineMs}ms`));
      }, deadlineMs);
    });

    const isStale = (): boolean => this.closed || timedOut || this.connectGen !== gen;
    const connectWork = (async (): Promise<boolean> => {
      const adapter = await factory(credentials.provider, slot);
      if (isStale()) {
        adapter.close();
        return false;
      }
      this.inner = adapter;
      this.innerUnsubs = [
        adapter.onInputs((fromSlot, payload) => {
          for (const h of this.inputHandlers) h(fromSlot, payload);
        }),
        adapter.onControl((fromSlot, msg) => {
          for (const h of this.controlHandlers) h(fromSlot, msg);
        }),
      ];
      if (adapter.onRemoteMedia) {
        this.innerUnsubs.push(
          adapter.onRemoteMedia((ev) => {
            for (const h of this.remoteMediaHandlers) h(ev);
          }),
        );
      }
      try {
        await adapter.connect(credentials);
      } catch (err) {
        if (this.connectGen === gen) this.closeAdapterOnly();
        else adapter.close();
        throw err;
      }
      if (isStale()) {
        if (this.inner === adapter) this.closeAdapterOnly();
        else adapter.close();
        return false;
      }
      if (this.latestIceServers && adapter.updateIceServers) {
        void adapter.updateIceServers(this.latestIceServers);
      }
      if (this.latestRemotePeers && adapter.syncRemotePeers) {
        await adapter.syncRemotePeers(this.latestRemotePeers);
        if (isStale()) {
          if (this.inner === adapter) this.closeAdapterOnly();
          else adapter.close();
          return false;
        }
      }
      return true;
    })();
    connectWork.catch(() => {});

    try {
      const ok = await Promise.race([connectWork, deadlineRace]);
      settled = true;
      return ok;
    } finally {
      settled = true;
      clearDeadline();
    }
  }

  sendInputs(payload: Uint8Array, targetSlot?: number): void {
    this.inner?.sendInputs(payload, targetSlot);
  }

  sendControl(message: ControlMessage, targetSlot?: number): void {
    this.inner?.sendControl(message, targetSlot);
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    this.inputHandlers.add(handler);
    return () => {
      this.inputHandlers.delete(handler);
    };
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    this.controlHandlers.add(handler);
    return () => {
      this.controlHandlers.delete(handler);
    };
  }

  async publishMediaTracks(tracks: readonly SfuMediaTrackLike[]): Promise<readonly SfuPublishedTrack[]> {
    if (!this.inner?.publishMediaTracks || this.inner.getState() !== 'connected') {
      throw new Error('DeferredSfuTransport is not connected');
    }
    return this.inner.publishMediaTracks(tracks);
  }

  async unpublishMediaTracks(): Promise<void> {
    if (this.inner?.unpublishMediaTracks) await this.inner.unpublishMediaTracks();
  }

  async subscribeRemoteMedia(
    publisherSessionId: string,
    publisherSlot: number,
    trackNames: readonly string[],
  ): Promise<boolean> {
    if (!this.inner?.subscribeRemoteMedia || this.inner.getState() !== 'connected') return false;
    return this.inner.subscribeRemoteMedia(publisherSessionId, publisherSlot, trackNames);
  }

  onRemoteMedia(handler: (event: SfuRemoteMediaEvent) => void): () => void {
    this.remoteMediaHandlers.add(handler);
    return () => void this.remoteMediaHandlers.delete(handler);
  }

  switchPath(path: TransportPath): void {
    this.inner?.switchPath(path);
  }

  syncRemotePeers(peers: readonly SfuRemotePeer[]): Promise<void> | void {
    this.latestRemotePeers = peers;
    if (this.inner?.syncRemotePeers && this.inner.getState() === 'connected') {
      return this.inner.syncRemotePeers(peers);
    }
  }

  async updateIceServers(iceServers: readonly IceServerConfig[]): Promise<boolean> {
    this.latestIceServers = iceServers;
    if (!this.inner?.updateIceServers) return true;
    try {
      const res = await this.inner.updateIceServers(iceServers);
      return res !== false;
    } catch {
      return false;
    }
  }

  close(): void {
    this.closed = true;
    this.connectGen += 1;
    this.latestRemotePeers = null;
    this.latestIceServers = null;
    this.remoteMediaHandlers.clear();
    this.teardownInner();
  }

  private closeAdapterOnly(): void {
    const unsubs = this.innerUnsubs;
    this.innerUnsubs = [];
    for (const u of unsubs) u();
    const prev = this.inner;
    this.inner = null;
    prev?.close();
  }

  private teardownInner(): void {
    const cancel = this.cancelPendingAttach;
    this.cancelPendingAttach = null;
    cancel?.();
    this.closeAdapterOnly();
  }
}
