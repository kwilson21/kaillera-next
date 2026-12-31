import { ControlMessageSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportPath } from '../netcode/transport-iface.ts';
import {
  CfDataChannelApiError,
  DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS,
  MAX_REMOTE_SYNC_RETRIES,
  REMOTE_SYNC_BACKOFF_MS,
  closeRemotePeerChannels,
  createDefaultPeerConnection,
  parseInputsPayload,
  renegotiateIceRestart,
  scheduleRemoteRetry,
  subscribeRemotePeerChannels,
  toRtcIceServers,
  type DataChannelPayload,
  type MinimalDataChannel,
  type MinimalPeerConnection,
  type PartialRemoteAllocation,
  type RemotePeerChannels,
} from './cf-realtime-channels.ts';
import {
  decodeChunkedControlPayload,
  isValidInputOrigin,
  sendChunkedControl,
  type PendingControlChunkEntry,
} from './cf-realtime-codec.ts';
import { establishCfRealtimeSession } from './cf-realtime-handshake.ts';
import {
  applyLowLatencyReceiver,
  createCfMediaState,
  sampleCfStatsRttMs,
  type CfMediaRequestBase,
} from './cf-realtime-media.ts';
import {
  extractRtcStreamingStats,
  type IceServerConfig,
  type SfuConnectionState,
  type SfuDiagnostics,
  type SfuMediaTrackLike,
  type SfuPublishedTrack,
  type SfuRemoteMediaEvent,
  type SfuRemotePeer,
  type SfuSessionCredentials,
  type SfuTransportAdapter,
  type StreamBitrateSample,
  type StreamingHudStats,
} from './sfu-adapter.ts';

export type {
  DataChannelPayload,
  MinimalDataChannel,
  MinimalDataChannelInit,
  MinimalPeerConnection,
} from './cf-realtime-channels.ts';

export interface CfRealtimeAdapterOptions {
  readonly localSlot: number;
  readonly fetchImpl?: typeof fetch;
  readonly createPeerConnection?: (iceServers: readonly IceServerConfig[]) => MinimalPeerConnection;
  readonly subscribeTimeoutMs?: number | undefined;
  readonly onRemoteSyncError?: ((message: string) => void) | undefined;
  readonly scheduleRetry?: ((delayMs: number, fn: () => void) => () => void) | undefined;
}

/** Zero-SDK Cloudflare Realtime SFU WebRTC Adapter (ADR v3.1 D8). */
export class CfRealtimeAdapter implements SfuTransportAdapter {
  readonly provider = 'cloudflare-realtime' as const;
  readonly localSlot: number;

  private readonly fetchImpl: typeof fetch;
  private readonly createPeerConnection: (iceServers: readonly IceServerConfig[]) => MinimalPeerConnection;
  private readonly subscribeTimeoutMs: number;
  private readonly onRemoteSyncError: ((message: string) => void) | null;
  private readonly scheduleRetry: (delayMs: number, fn: () => void) => () => void;
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private readonly controlLowHandlers = new Set<() => void>();
  private readonly rttBySlot = new Map<number, number>();
  private readonly remoteChannels = new Map<number, RemotePeerChannels>();
  private readonly partialRemote = new Map<string, PartialRemoteAllocation>();
  private readonly inFlightRemote = new Set<string>();
  private readonly pendingControlChunks = new Map<string, PendingControlChunkEntry>();
  private nextChunkMsgId = 0;
  private readonly media = createCfMediaState();

  private state: SfuConnectionState = 'disconnected';
  private role: 'player' | 'watcher' = 'player';
  private sessionId: string | null = null;
  private baseUrl: string | null = null;
  private authToken: string | null = null;
  private pc: MinimalPeerConnection | null = null;
  private iceServers: readonly IceServerConfig[] = [];
  private bootstrapDc: MinimalDataChannel | null = null;
  private inputsDc: MinimalDataChannel | null = null;
  private controlDc: MinimalDataChannel | null = null;
  private desiredRemotePeers = new Map<number, string>();
  private connectGeneration = 0;
  private connectAbort: AbortController | null = null;
  private iceRestartGen = 0;
  private iceRestartAbort: AbortController | null = null;
  private cancelRemoteRetry: (() => void) | null = null;
  private remoteRetryAttempt = 0;
  private bytesSent = 0;
  private bytesReceived = 0;
  private prevStreamSample: StreamBitrateSample | null = null;
  private lastSfuRttMs: number | null = null;

  constructor(opts: CfRealtimeAdapterOptions) {
    this.localSlot = opts.localSlot;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.createPeerConnection = opts.createPeerConnection ?? createDefaultPeerConnection;
    const t = opts.subscribeTimeoutMs;
    this.subscribeTimeoutMs =
      t !== undefined && Number.isFinite(t) && t > 0 ? t : DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS;
    this.onRemoteSyncError = opts.onRemoteSyncError ?? null;
    this.scheduleRetry = opts.scheduleRetry ?? scheduleRemoteRetry;
  }

  private isAbortedConnect(gen: number): boolean {
    return this.connectGeneration !== gen || this.state === 'closed';
  }

  private clearRemoteRetryTimer(): void {
    this.cancelRemoteRetry?.();
    this.cancelRemoteRetry = null;
  }

  private hasMissingDesiredPeers(): boolean {
    for (const [slot, sid] of this.desiredRemotePeers.entries())
      if (this.remoteChannels.get(slot)?.sessionId !== sid) return true;
    return false;
  }

  private cleanupResources(): void {
    this.clearRemoteRetryTimer();
    this.iceRestartGen += 1;
    this.iceRestartAbort?.abort();
    this.iceRestartAbort = null;
    this.remoteRetryAttempt = 0;
    if (this.inputsDc) this.inputsDc.onmessage = null;
    if (this.controlDc) [this.controlDc.onbufferedamountlow, this.controlDc.onmessage] = [null, null];
    [this.bootstrapDc, this.inputsDc, this.controlDc].forEach((dc) => dc?.close());
    for (const entry of this.remoteChannels.values()) closeRemotePeerChannels(entry);
    [this.remoteChannels, this.partialRemote, this.inFlightRemote, this.pendingControlChunks].forEach((m) => m.clear());
    this.media.reset(this.pc);
    this.pc?.close();
    [this.bootstrapDc, this.inputsDc, this.controlDc, this.pc, this.prevStreamSample] = [null, null, null, null, null];
    this.lastSfuRttMs = null;
  }

  async connect(credentials: SfuSessionCredentials): Promise<void> {
    if (credentials.provider !== 'cloudflare-realtime') {
      throw new Error(`CfRealtimeAdapter cannot connect to provider "${credentials.provider}"`);
    }
    if (this.state === 'closed') return;
    const gen = ++this.connectGeneration;
    this.connectAbort?.abort();
    const ac = new AbortController();
    this.connectAbort = ac;
    this.cleanupResources();
    this.role = credentials.role;
    this.state = 'connecting';
    const baseUrl = credentials.endpointUrl.replace(/\/$/, '');
    this.baseUrl = baseUrl;
    this.authToken = credentials.token;

    try {
      if (this.iceServers.length === 0 && credentials.iceServers) this.iceServers = credentials.iceServers;
      let res = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const pc = this.createPeerConnection(
          this.iceServers.length > 0 ? this.iceServers : (credentials.iceServers ?? []),
        );
        this.pc = pc;
        pc.ontrack = (ev) => {
          if (this.isAbortedConnect(gen) || this.pc !== pc) return;
          applyLowLatencyReceiver(ev.receiver);
          this.media.emitTrack(ev);
        };
        try {
          res = await establishCfRealtimeSession(
            {
              pc,
              fetchImpl: this.fetchImpl,
              baseUrl,
              token: credentials.token,
              role: credentials.role,
              signal: ac.signal,
              isAborted: () => this.isAbortedConnect(gen),
              scheduleRetry: this.scheduleRetry,
            },
            (data) => this.handleInputsMessage(data),
            (data) => this.handleControlMessage(data),
            () => Array.from(this.controlLowHandlers).forEach((h) => h()),
          );
          break;
        } catch (err) {
          if (
            attempt === 0 &&
            !this.isAbortedConnect(gen) &&
            err instanceof CfDataChannelApiError &&
            err.errorCode === 'repeated_local_track_error'
          ) {
            pc.close();
            if (this.pc === pc) this.pc = null;
            continue;
          }
          throw err;
        }
      }
      if (!res || res.aborted || this.isAbortedConnect(gen)) {
        return void [
          res?.bootstrapDc?.close(),
          res?.inputsDc?.close(),
          res?.controlDc?.close(),
          this.cleanupResources(),
        ];
      }
      this.sessionId = res.sessionId;
      this.bootstrapDc = res.bootstrapDc;
      this.inputsDc = res.inputsDc;
      this.controlDc = res.controlDc;
      this.state = 'connected';
      if (this.role === 'player' && this.desiredRemotePeers.size > 0) await this.syncDesiredRemotePeers();
    } catch (err) {
      if (this.connectGeneration === gen) {
        this.cleanupResources();
        this.state = 'disconnected';
      }
      throw err;
    }
  }

  async syncRemotePeers(peers: readonly SfuRemotePeer[]): Promise<void> {
    if (this.role === 'watcher') return;
    const next = new Map<number, string>();
    for (const peer of peers)
      if (peer.slot !== this.localSlot && peer.sessionId !== this.sessionId) next.set(peer.slot, peer.sessionId);
    const hasNewPeer = Array.from(next.entries()).some(([slot, sid]) => this.desiredRemotePeers.get(slot) !== sid);
    this.desiredRemotePeers = next;
    const activeKeys = new Set(Array.from(next.entries(), ([slot, sid]) => `${slot}:${sid}`));
    for (const key of this.partialRemote.keys()) if (!activeKeys.has(key)) this.partialRemote.delete(key);
    for (const [slot, entry] of this.remoteChannels.entries()) {
      if (next.get(slot) !== entry.sessionId) {
        closeRemotePeerChannels(entry);
        this.remoteChannels.delete(slot);
      }
    }
    if (hasNewPeer) this.remoteRetryAttempt = 0;
    if (!this.hasMissingDesiredPeers()) return void [this.clearRemoteRetryTimer(), (this.remoteRetryAttempt = 0)];
    this.clearRemoteRetryTimer();
    await this.syncDesiredRemotePeers();
  }

  private async syncDesiredRemotePeers(): Promise<void> {
    if (
      this.role === 'watcher' ||
      this.state !== 'connected' ||
      !this.pc ||
      !this.sessionId ||
      !this.baseUrl ||
      !this.authToken
    )
      return;
    const { connectGeneration: gen, pc, sessionId: localSessionId, baseUrl, authToken: token } = this;
    let lastErrorMsg: string | null = null;
    const tasks: Promise<void>[] = [];
    for (const [slot, peerSessionId] of this.desiredRemotePeers.entries()) {
      const key = `${slot}:${peerSessionId}`;
      if (this.remoteChannels.get(slot)?.sessionId === peerSessionId || this.inFlightRemote.has(key)) continue;
      this.inFlightRemote.add(key);
      const partial = this.partialRemote.get(key) ?? {};
      this.partialRemote.set(key, partial);
      tasks.push(
        (async () => {
          try {
            const entry = await subscribeRemotePeerChannels({
              fetchImpl: this.fetchImpl,
              baseUrl,
              localSessionId,
              token,
              pc,
              slot,
              peerSessionId,
              partial,
              signal: this.connectAbort?.signal,
              timeoutMs: this.subscribeTimeoutMs,
              shouldContinue: () =>
                !this.isAbortedConnect(gen) && this.pc === pc && this.desiredRemotePeers.get(slot) === peerSessionId,
              onInputs: (data) => this.handleInputsMessage(data, slot),
              onControl: (data) => this.handleControlMessage(data, slot),
            });
            if (!entry) return;
            if (this.isAbortedConnect(gen) || this.pc !== pc || this.desiredRemotePeers.get(slot) !== peerSessionId) {
              return closeRemotePeerChannels(entry);
            }
            this.partialRemote.delete(key);
            const prev = this.remoteChannels.get(slot);
            if (prev) closeRemotePeerChannels(prev);
            this.remoteChannels.set(slot, entry);
            if (this.lastSfuRttMs !== null && !this.rttBySlot.has(slot)) this.updateRttMs(slot, this.lastSfuRttMs * 2);
          } catch (err) {
            if (!this.isAbortedConnect(gen)) {
              lastErrorMsg = err instanceof Error ? err.message : 'Remote SFU peer subscription failed';
            }
          } finally {
            this.inFlightRemote.delete(key);
          }
        })(),
      );
    }
    await Promise.all(tasks);
    if (this.isAbortedConnect(gen) || this.state !== 'connected' || this.pc !== pc) return;
    if (!this.hasMissingDesiredPeers()) return void [this.clearRemoteRetryTimer(), (this.remoteRetryAttempt = 0)];
    if (lastErrorMsg === null) return;
    if (this.remoteRetryAttempt < MAX_REMOTE_SYNC_RETRIES) {
      const delayMs = REMOTE_SYNC_BACKOFF_MS[this.remoteRetryAttempt] ?? 2000;
      this.remoteRetryAttempt += 1;
      this.clearRemoteRetryTimer();
      this.cancelRemoteRetry = this.scheduleRetry(delayMs, () => {
        this.cancelRemoteRetry = null;
        if (!this.isAbortedConnect(gen) && this.hasMissingDesiredPeers()) void this.syncDesiredRemotePeers();
      });
      return;
    }
    this.clearRemoteRetryTimer();
    this.onRemoteSyncError?.(lastErrorMsg);
  }

  disconnect(): void {
    this.connectGeneration += 1;
    this.iceRestartGen += 1;
    this.connectAbort?.abort();
    this.iceRestartAbort?.abort();
    [this.connectAbort, this.iceRestartAbort] = [null, null];
    this.desiredRemotePeers.clear();
    this.controlLowHandlers.clear();
    this.media.clearHandlers();
    this.cleanupResources();
    this.state = 'closed';
  }
  getState = (): SfuConnectionState => this.state;
  getActivePath = (): TransportPath => 'sfu';
  getRttMs = (remoteSlot: number): number => this.rttBySlot.get(remoteSlot) ?? 40;
  getMeasuredRttMs = (remoteSlot: number): number | null => this.rttBySlot.get(remoteSlot) ?? null;
  updateRttMs(remoteSlot: number, rttMs: number): void {
    if (Number.isFinite(rttMs) && rttMs >= 0) this.rttBySlot.set(remoteSlot, rttMs);
  }
  async refreshStatsRtt(): Promise<number | null> {
    const rttMs = this.state === 'connected' ? await sampleCfStatsRttMs(this.pc) : null;
    if (rttMs === null) return null;
    this.lastSfuRttMs = rttMs;
    for (const slot of this.remoteChannels.keys()) this.updateRttMs(slot, rttMs * 2);
    return rttMs * 2;
  }

  sendInputs(payload: Uint8Array, _targetSlot?: number): void {
    if (!this.inputsDc || this.inputsDc.readyState !== 'open') return;
    const framed = new Uint8Array(1 + payload.byteLength);
    framed[0] = this.localSlot & 0x03;
    framed.set(payload, 1);
    this.inputsDc.send(framed);
    this.bytesSent += framed.byteLength;
  }

  sendControl(message: ControlMessage, _targetSlot?: number): void {
    const validated = ControlMessageSchema.parse(message);
    if (validated.type === 'rtc-signal') return;
    if (!this.controlDc || this.controlDc.readyState !== 'open') return;
    const sent = sendChunkedControl((f) => this.controlDc?.send(f), this.localSlot, validated, this.nextChunkMsgId);
    this.nextChunkMsgId = sent.nextMsgId;
    this.bytesSent += sent.bytesSent;
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    return (this.inputHandlers.add(handler), () => void this.inputHandlers.delete(handler));
  }

  async updateIceServers(iceServers: readonly IceServerConfig[]): Promise<boolean> {
    this.iceServers = iceServers;
    if (!this.pc) return true;
    try {
      this.pc.setConfiguration?.({ iceServers: toRtcIceServers(iceServers) });
    } catch {
      return false;
    }
    const { pc: currentPc, baseUrl, sessionId, authToken } = this;
    if (this.state !== 'connected' || !currentPc || !sessionId || !baseUrl || !authToken) return true;
    this.iceRestartAbort?.abort();
    const ac = new AbortController();
    this.iceRestartAbort = ac;
    const connGen = this.connectGeneration;
    const restartGen = ++this.iceRestartGen;
    try {
      return await this.media.withSdpLock(() =>
        renegotiateIceRestart({
          pc: currentPc,
          fetchImpl: this.fetchImpl,
          baseUrl,
          sessionId,
          authToken,
          timeoutMs: this.subscribeTimeoutMs,
          signal: ac.signal,
          isAborted: () =>
            this.connectGeneration !== connGen || this.iceRestartGen !== restartGen || this.state !== 'connected',
        }),
      );
    } catch {
      return false;
    }
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    return (this.controlHandlers.add(handler), () => void this.controlHandlers.delete(handler));
  }
  getControlBufferedAmount = (): number => this.controlDc?.bufferedAmount ?? 0;
  onControlBufferLow = (handler: () => void): (() => void) => (
    this.controlLowHandlers.add(handler),
    () => void this.controlLowHandlers.delete(handler)
  );
  switchPath(_path: TransportPath): void {}
  close = (): void => this.disconnect();
  private mediaCtx(): CfMediaRequestBase | null {
    const { pc, sessionId, baseUrl, authToken, connectGeneration: g } = this;
    if (this.state !== 'connected' || !pc || !sessionId || !baseUrl || !authToken) return null;
    return {
      pc,
      fetchImpl: this.fetchImpl,
      baseUrl,
      sessionId,
      authToken,
      timeoutMs: this.subscribeTimeoutMs,
      signal: this.connectAbort?.signal,
      isAborted: () =>
        this.isAbortedConnect(g) || this.pc !== pc || this.sessionId !== sessionId || pc.signalingState === 'closed',
    };
  }
  publishMediaTracks(tracks: readonly SfuMediaTrackLike[]): Promise<readonly SfuPublishedTrack[]> {
    return this.media.publish(this.mediaCtx(), tracks);
  }
  unpublishMediaTracks(): Promise<void> {
    return this.media.unpublish(this.mediaCtx());
  }
  subscribeRemoteMedia(
    publisherSessionId: string,
    publisherSlot: number,
    trackNames: readonly string[],
  ): Promise<boolean> {
    return this.media.subscribe(this.mediaCtx(), publisherSessionId, publisherSlot, trackNames);
  }
  onRemoteMedia(handler: (event: SfuRemoteMediaEvent) => void): () => void {
    return this.media.onRemoteMedia(handler);
  }
  async getStreamStats(): Promise<StreamingHudStats | null> {
    const pc = this.pc;
    if (!pc?.getStats || this.state !== 'connected') return null;
    try {
      const parsed = extractRtcStreamingStats(await pc.getStats(), this.prevStreamSample);
      if (!parsed) return null;
      this.prevStreamSample = parsed.nextSample;
      return parsed.stats;
    } catch {
      return null;
    }
  }

  getDiagnostics(): SfuDiagnostics {
    return {
      provider: this.provider,
      state: this.state,
      sessionId: this.sessionId,
      inputsChannelOpen: this.inputsDc?.readyState === 'open',
      controlChannelOpen: this.controlDc?.readyState === 'open',
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
    };
  }

  private handleInputsMessage(data: DataChannelPayload, fallbackSlot?: number): void {
    const parsed = parseInputsPayload(data);
    if (!parsed || !isValidInputOrigin(parsed.payload, fallbackSlot)) return;
    this.bytesReceived += parsed.byteLength;
    const fromSlot = fallbackSlot ?? parsed.fromSlot;
    for (const handler of this.inputHandlers) handler(fromSlot, parsed.payload);
  }

  private handleControlMessage(data: DataChannelPayload, fallbackSlot?: number): void {
    const parsed = decodeChunkedControlPayload(this.pendingControlChunks, data, fallbackSlot);
    if (!parsed) return;
    if (fallbackSlot !== undefined && parsed.fromSlot !== fallbackSlot) return;
    if (parsed.message.type === 'rtc-signal') return;
    this.bytesReceived += parsed.length;
    const fromSlot = fallbackSlot ?? parsed.fromSlot;
    for (const handler of this.controlHandlers) handler(fromSlot, parsed.message);
  }
}
