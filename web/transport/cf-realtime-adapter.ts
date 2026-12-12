import { ControlMessageSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportPath } from '../netcode/transport-iface.ts';
import {
  CfEstablishResponseSchema,
  CfNewDataChannelsResponseSchema,
  CfNewSessionResponseSchema,
  DEFAULT_LOW_WATER_BYTES,
  DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS,
  MAX_REMOTE_SYNC_RETRIES,
  REMOTE_SYNC_BACKOFF_MS,
  closeRemotePeerChannels,
  createDefaultPeerConnection,
  parseControlPayload,
  parseInputsPayload,
  renegotiateIceRestart,
  scheduleRemoteRetry,
  subscribeRemotePeerChannels,
  toRtcIceServers,
  type DataChannelPayload,
  type MinimalDataChannel,
  type MinimalPeerConnection,
  type RemotePeerChannels,
} from './cf-realtime-channels.ts';
import { createCfMediaState, type CfMediaRequestBase } from './cf-realtime-media.ts';
import type {
  IceServerConfig,
  SfuConnectionState,
  SfuDiagnostics,
  SfuMediaTrackLike,
  SfuPublishedTrack,
  SfuRemoteMediaEvent,
  SfuRemotePeer,
  SfuSessionCredentials,
  SfuTransportAdapter,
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
  private readonly inFlightRemote = new Set<string>();
  private readonly media = createCfMediaState();

  private state: SfuConnectionState = 'disconnected';
  private sessionId: string | null = null;
  private baseUrl: string | null = null;
  private authToken: string | null = null;
  private pc: MinimalPeerConnection | null = null;
  private iceServers: readonly IceServerConfig[] = [];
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

  constructor(opts: CfRealtimeAdapterOptions) {
    this.localSlot = opts.localSlot;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.createPeerConnection = opts.createPeerConnection ?? createDefaultPeerConnection;
    this.subscribeTimeoutMs =
      opts.subscribeTimeoutMs !== undefined && Number.isFinite(opts.subscribeTimeoutMs) && opts.subscribeTimeoutMs > 0
        ? opts.subscribeTimeoutMs
        : DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS;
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
    this.inputsDc?.close();
    this.controlDc?.close();
    for (const entry of this.remoteChannels.values()) closeRemotePeerChannels(entry);
    this.remoteChannels.clear();
    this.inFlightRemote.clear();
    this.media.reset(this.pc);
    this.pc?.close();
    [this.inputsDc, this.controlDc, this.pc] = [null, null, null];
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
    this.state = 'connecting';
    const baseUrl = credentials.endpointUrl.replace(/\/$/, '');
    this.baseUrl = baseUrl;
    this.authToken = credentials.token;
    const authHeaders = { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json' };

    try {
      // Step 1: Allocate Realtime session ID (empty POST).
      const sessionRes = await this.fetchImpl(`${baseUrl}/sessions/new`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${credentials.token}` },
        signal: ac.signal,
      });
      if (this.isAbortedConnect(gen)) return;
      if (!sessionRes.ok) throw new Error(`Cloudflare Realtime session creation failed (HTTP ${sessionRes.status})`);
      const parsedSession = CfNewSessionResponseSchema.parse(await sessionRes.json());
      if (this.isAbortedConnect(gen)) return;
      const { sessionId } = parsedSession;
      this.sessionId = sessionId;
      const dcRes = await this.fetchImpl(`${baseUrl}/sessions/${encodeURIComponent(sessionId)}/datachannels/new`, {
        method: 'POST',
        headers: authHeaders,
        signal: ac.signal,
        body: JSON.stringify({
          dataChannels: [
            { location: 'local', dataChannelName: 'inputs' },
            { location: 'local', dataChannelName: 'control' },
          ],
        }),
      });
      if (this.isAbortedConnect(gen)) return;
      if (!dcRes.ok) throw new Error(`Cloudflare Realtime DataChannel allocation failed (HTTP ${dcRes.status})`);
      const { dataChannels } = CfNewDataChannelsResponseSchema.parse(await dcRes.json());
      if (this.isAbortedConnect(gen)) return;
      const inputsAlloc = dataChannels.find((ch) => ch.dataChannelName === 'inputs');
      const controlAlloc = dataChannels.find((ch) => ch.dataChannelName === 'control');
      if (!inputsAlloc || !controlAlloc)
        throw new Error('Cloudflare Realtime response omitted required inputs/control DataChannel IDs');
      if (this.iceServers.length === 0 && credentials.iceServers) this.iceServers = credentials.iceServers;
      const pc = this.createPeerConnection(
        this.iceServers.length > 0 ? this.iceServers : (credentials.iceServers ?? []),
      );
      this.pc = pc;
      pc.ontrack = (ev) => {
        if (!this.isAbortedConnect(gen) && this.pc === pc) this.media.emitTrack(ev);
      };
      this.inputsDc = pc.createDataChannel('inputs', {
        negotiated: true,
        id: inputsAlloc.id,
        ordered: false,
        maxRetransmits: 0,
      });
      this.inputsDc.binaryType = 'arraybuffer';
      this.inputsDc.onmessage = (ev) => this.handleInputsMessage(ev.data);

      this.controlDc = pc.createDataChannel('control', { negotiated: true, id: controlAlloc.id, ordered: true });
      this.controlDc.bufferedAmountLowThreshold = DEFAULT_LOW_WATER_BYTES;
      this.controlDc.onbufferedamountlow = () => Array.from(this.controlLowHandlers).forEach((h) => h());
      this.controlDc.onmessage = (ev) => this.handleControlMessage(ev.data);

      const offer = await pc.createOffer();
      if (this.isAbortedConnect(gen)) return this.cleanupResources();
      await pc.setLocalDescription(offer);
      if (this.isAbortedConnect(gen)) return this.cleanupResources();

      const establishRes = await this.fetchImpl(
        `${baseUrl}/sessions/${encodeURIComponent(sessionId)}/datachannels/establish`,
        {
          method: 'POST',
          headers: authHeaders,
          signal: ac.signal,
          body: JSON.stringify({ sessionDescription: { type: 'offer', sdp: offer.sdp ?? '' } }),
        },
      );
      if (this.isAbortedConnect(gen)) return this.cleanupResources();
      if (!establishRes.ok) throw new Error(`Cloudflare Realtime establish failed (HTTP ${establishRes.status})`);
      const established = CfEstablishResponseSchema.parse(await establishRes.json());
      if (this.isAbortedConnect(gen)) return this.cleanupResources();
      await pc.setRemoteDescription(established.sessionDescription);
      if (this.isAbortedConnect(gen)) return this.cleanupResources();
      this.state = 'connected';
      if (this.desiredRemotePeers.size > 0) await this.syncDesiredRemotePeers();
    } catch (err) {
      if (this.connectGeneration === gen) {
        this.cleanupResources();
        this.state = 'disconnected';
      }
      throw err;
    }
  }

  async syncRemotePeers(peers: readonly SfuRemotePeer[]): Promise<void> {
    const next = new Map<number, string>();
    for (const peer of peers)
      if (peer.slot !== this.localSlot && peer.sessionId !== this.sessionId) next.set(peer.slot, peer.sessionId);
    this.desiredRemotePeers = next;
    for (const [slot, entry] of this.remoteChannels.entries()) {
      if (next.get(slot) !== entry.sessionId) {
        closeRemotePeerChannels(entry);
        this.remoteChannels.delete(slot);
      }
    }
    if (!this.hasMissingDesiredPeers()) {
      this.clearRemoteRetryTimer();
      this.remoteRetryAttempt = 0;
      return;
    }
    this.clearRemoteRetryTimer();
    await this.syncDesiredRemotePeers();
  }

  private async syncDesiredRemotePeers(): Promise<void> {
    if (this.state !== 'connected' || !this.pc || !this.sessionId || !this.baseUrl || !this.authToken) return;
    const { connectGeneration: gen, pc, sessionId: localSessionId, baseUrl, authToken: token } = this;
    let lastErrorMsg: string | null = null;
    const tasks: Promise<void>[] = [];
    for (const [slot, peerSessionId] of this.desiredRemotePeers.entries()) {
      const key = `${slot}:${peerSessionId}`;
      if (this.remoteChannels.get(slot)?.sessionId === peerSessionId || this.inFlightRemote.has(key)) continue;
      this.inFlightRemote.add(key);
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
            const prev = this.remoteChannels.get(slot);
            if (prev) closeRemotePeerChannels(prev);
            this.remoteChannels.set(slot, entry);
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
    if (!this.hasMissingDesiredPeers()) {
      this.clearRemoteRetryTimer();
      this.remoteRetryAttempt = 0;
      return;
    }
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
    this.connectAbort?.abort();
    this.connectAbort = null;
    this.iceRestartGen += 1;
    this.iceRestartAbort?.abort();
    this.iceRestartAbort = null;
    this.desiredRemotePeers.clear();
    this.controlLowHandlers.clear();
    this.media.clearHandlers();
    this.cleanupResources();
    this.state = 'closed';
  }

  getState(): SfuConnectionState {
    return this.state;
  }
  getActivePath(): TransportPath {
    return 'sfu';
  }
  getRttMs(remoteSlot: number): number {
    return this.rttBySlot.get(remoteSlot) ?? 40;
  }

  getMeasuredRttMs(remoteSlot: number): number | null {
    return this.rttBySlot.get(remoteSlot) ?? null;
  }

  updateRttMs(remoteSlot: number, rttMs: number): void {
    if (Number.isFinite(rttMs) && rttMs >= 0) this.rttBySlot.set(remoteSlot, rttMs);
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
    const raw = JSON.stringify({ fromSlot: this.localSlot, message: validated });
    this.controlDc.send(raw);
    this.bytesSent += raw.length;
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    this.inputHandlers.add(handler);
    return () => void this.inputHandlers.delete(handler);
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
    this.controlHandlers.add(handler);
    return () => void this.controlHandlers.delete(handler);
  }

  getControlBufferedAmount(): number {
    return this.controlDc?.bufferedAmount ?? 0;
  }

  onControlBufferLow(handler: () => void): () => void {
    this.controlLowHandlers.add(handler);
    return () => void this.controlLowHandlers.delete(handler);
  }
  switchPath(_path: TransportPath): void {}
  close(): void {
    this.disconnect();
  }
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
    if (!parsed) return;
    if (
      fallbackSlot !== undefined &&
      parsed.payload.byteLength >= 16 &&
      parsed.payload[0] === 0x4b &&
      parsed.payload[1] === 0x4e &&
      ((parsed.payload[3] ?? 0) & 0x03) !== fallbackSlot
    ) {
      return;
    }
    this.bytesReceived += parsed.byteLength;
    const fromSlot = fallbackSlot ?? parsed.fromSlot;
    for (const handler of this.inputHandlers) handler(fromSlot, parsed.payload);
  }

  private handleControlMessage(data: DataChannelPayload, fallbackSlot?: number): void {
    const parsed = parseControlPayload(data);
    if (!parsed) return;
    if (fallbackSlot !== undefined && parsed.fromSlot !== fallbackSlot) return;
    if (parsed.message.type === 'rtc-signal') return;
    this.bytesReceived += parsed.length;
    const fromSlot = fallbackSlot ?? parsed.fromSlot;
    for (const handler of this.controlHandlers) handler(fromSlot, parsed.message);
  }
}
