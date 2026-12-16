import type { TransportAdapter } from '../netcode/transport-iface.ts';

export type SfuProviderKind = 'cloudflare-realtime' | 'livekit';

export type SfuConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'closed';

export interface SfuRemotePeer {
  readonly slot: number;
  readonly sessionId: string;
}

export interface IceServerConfig {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

export interface SfuSessionCredentials {
  readonly provider: SfuProviderKind;
  readonly endpointUrl: string;
  readonly sessionId: string;
  readonly token: string;
  readonly role: 'player' | 'watcher';
  readonly expiresAtMs: number;
  readonly iceServers?: readonly IceServerConfig[];
  readonly iceServersTtlSec?: number;
}

export interface SfuMediaTrackLike {
  readonly id?: string;
  readonly kind: string;
  readonly readyState: string;
  enabled: boolean;
  stop(): void;
}

export interface SfuRtpEncodingParameters {
  maxBitrate?: number | undefined;
  maxFramerate?: number | undefined;
  networkPriority?: 'very-low' | 'low' | 'medium' | 'high' | undefined;
  scaleResolutionDownBy?: number | undefined;
}

export interface SfuRtpSendParameters {
  encodings?: SfuRtpEncodingParameters[] | undefined;
  degradationPreference?: 'maintain-framerate' | 'maintain-resolution' | 'balanced' | undefined;
}

export interface SfuMediaSenderLike {
  readonly track: SfuMediaTrackLike | null;
  replaceTrack(withTrack: SfuMediaTrackLike | null): Promise<void>;
  getParameters?(): SfuRtpSendParameters;
  setParameters?(params: SfuRtpSendParameters): Promise<void>;
}

export interface SfuRemoteStreamLike {
  getTracks(): readonly SfuMediaTrackLike[];
  getVideoTracks(): readonly SfuMediaTrackLike[];
  getAudioTracks(): readonly SfuMediaTrackLike[];
}

export interface SfuPublishedTrack {
  readonly kind: 'video' | 'audio';
  readonly trackName: string;
  readonly mid: string | null;
  readonly sender: SfuMediaSenderLike | null;
}

export interface SfuRemoteMediaEvent {
  readonly slot: number;
  readonly sessionId: string | null;
  readonly track: SfuMediaTrackLike;
  readonly stream: SfuRemoteStreamLike | null;
}

export interface StreamingHudStats {
  readonly codec?: string | null;
  readonly resolution?: string | null;
  readonly bitrateMbps?: number | null;
  readonly jitterMs?: number | null;
  readonly lossPct?: number | null;
  readonly rttMs?: number | null;
}

export interface StreamBitrateSample {
  readonly bytes: number;
  readonly timestampMs: number;
}

export interface RtcStatsEntry {
  readonly id?: string | undefined;
  readonly type?: string | undefined;
  readonly kind?: string | undefined;
  readonly mediaType?: string | undefined;
  readonly timestamp?: number | undefined;
  readonly codecId?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly frameWidth?: number | undefined;
  readonly frameHeight?: number | undefined;
  readonly bytesReceived?: number | undefined;
  readonly bytesSent?: number | undefined;
  readonly jitter?: number | undefined;
  readonly packetsLost?: number | undefined;
  readonly packetsReceived?: number | undefined;
  readonly roundTripTime?: number | undefined;
  readonly currentRoundTripTime?: number | undefined;
  readonly state?: string | undefined;
  readonly nominated?: boolean | undefined;
}

export interface RtcStatsReportView {
  forEach(cb: (entry: RtcStatsEntry) => void): void;
}

interface RtcStatsSelection {
  inbound: RtcStatsEntry | null;
  outbound: RtcStatsEntry | null;
  remoteInbound: RtcStatsEntry | null;
  pair: RtcStatsEntry | null;
}

/** Reads an RTCStatsReport from a LiveKit-like room's remote or local video track publications. */
export async function readLiveKitRtcStats(room: {
  readonly remoteParticipants?: ReadonlyMap<
    string,
    {
      readonly videoTrackPublications?: ReadonlyMap<
        string,
        { readonly track?: { getRTCStatsReport?(): Promise<RtcStatsReportView | undefined> } | undefined }
      >;
    }
  >;
  readonly localParticipant?: {
    readonly videoTrackPublications?: ReadonlyMap<
      string,
      { readonly track?: { getRTCStatsReport?(): Promise<RtcStatsReportView | undefined> } | undefined }
    >;
  };
}): Promise<RtcStatsReportView | null> {
  const check = async (
    pubs:
      | Iterable<{ readonly track?: { getRTCStatsReport?(): Promise<RtcStatsReportView | undefined> } | undefined }>
      | undefined,
  ): Promise<RtcStatsReportView | null> => {
    if (!pubs) return null;
    for (const pub of pubs) {
      const r = await pub.track?.getRTCStatsReport?.().catch(() => undefined);
      if (r) return r;
    }
    return null;
  };
  if (room.remoteParticipants) {
    for (const p of room.remoteParticipants.values()) {
      const r = await check(p.videoTrackPublications?.values());
      if (r) return r;
    }
  }
  return await check(room.localParticipant?.videoTrackPublications?.values());
}

/** Extracts `StreamingHudStats` and next bitrate sample from a WebRTC `RTCStatsReport`. */
export function extractRtcStreamingStats(
  report: RtcStatsReportView | null | undefined,
  prevSample: StreamBitrateSample | null,
): { readonly stats: StreamingHudStats; readonly nextSample: StreamBitrateSample | null } | null {
  if (!report) return null;
  const codecs = new Map<string, string>();
  const found: RtcStatsSelection = { inbound: null, outbound: null, remoteInbound: null, pair: null };
  report.forEach((e) => {
    if (e.type === 'codec' && e.id && e.mimeType) codecs.set(e.id, e.mimeType.replace(/^video\//i, ''));
    const isVideo = e.kind === 'video' || e.mediaType === 'video';
    if (e.type === 'inbound-rtp' && isVideo) found.inbound ??= e;
    else if (e.type === 'outbound-rtp' && isVideo) found.outbound ??= e;
    else if (e.type === 'remote-inbound-rtp' && isVideo) found.remoteInbound ??= e;
    else if (e.type === 'candidate-pair' && typeof e.currentRoundTripTime === 'number') {
      if (!found.pair || e.state === 'succeeded' || e.nominated === true) found.pair = e;
    }
  });
  const rtp = found.inbound ?? found.outbound;
  const rtpInbound = found.inbound ?? found.remoteInbound;
  const candPair = found.pair;
  if (!rtp && !candPair) return null;
  const codec = rtp?.codecId ? (codecs.get(rtp.codecId) ?? null) : null;
  const resolution =
    rtp?.frameWidth && rtp.frameHeight && rtp.frameWidth > 0 && rtp.frameHeight > 0
      ? `${rtp.frameWidth}x${rtp.frameHeight}`
      : null;
  const bytes = rtp?.bytesReceived ?? rtp?.bytesSent;
  const ts = rtp?.timestamp;
  let bitrateMbps: number | null = null;
  let nextSample = prevSample;
  if (typeof bytes === 'number' && Number.isFinite(bytes) && typeof ts === 'number' && Number.isFinite(ts)) {
    if (prevSample && ts > prevSample.timestampMs && bytes >= prevSample.bytes) {
      const mbps = ((bytes - prevSample.bytes) * 8) / ((ts - prevSample.timestampMs) / 1000) / 1_000_000;
      bitrateMbps = Math.round(mbps * 100) / 100;
    }
    nextSample = { bytes, timestampMs: ts };
  }
  const jitterSrc = rtp?.jitter ?? rtpInbound?.jitter;
  const jitterMs =
    typeof jitterSrc === 'number' && Number.isFinite(jitterSrc) ? Math.round(jitterSrc * 1000 * 10) / 10 : null;
  const lost = rtp?.packetsLost ?? rtpInbound?.packetsLost;
  const recv = rtp?.packetsReceived;
  const total = typeof lost === 'number' && typeof recv === 'number' ? recv + Math.max(0, lost) : 0;
  const lossPct = total > 0 ? Math.round((Math.max(0, lost ?? 0) / total) * 1000) / 10 : null;
  const rttSrc = candPair?.currentRoundTripTime ?? rtpInbound?.roundTripTime;
  const rttMs = typeof rttSrc === 'number' && Number.isFinite(rttSrc) ? Math.round(rttSrc * 1000) : null;
  return { stats: { codec, resolution, bitrateMbps, jitterMs, lossPct, rttMs }, nextSample };
}

export interface SfuDiagnostics {
  readonly provider: SfuProviderKind;
  readonly state: SfuConnectionState;
  readonly sessionId: string | null;
  readonly inputsChannelOpen: boolean;
  readonly controlChannelOpen: boolean;
  readonly bytesSent: number;
  readonly bytesReceived: number;
}

/**
 * Provider-neutral SFU transport adapter (ADR v3.1 D8, D9).
 * Concrete implementations (`CfRealtimeAdapter`, future `LiveKitAdapter`) implement
 * this contract without importing rollback netcode or core worker internals.
 */
export interface SfuTransportAdapter extends TransportAdapter {
  readonly provider: SfuProviderKind;
  connect(credentials: SfuSessionCredentials): Promise<void>;
  syncRemotePeers?(peers: readonly SfuRemotePeer[]): Promise<void> | void;
  updateIceServers?(iceServers: readonly IceServerConfig[]): Promise<boolean> | boolean | void;
  publishMediaTracks?(tracks: readonly SfuMediaTrackLike[]): Promise<readonly SfuPublishedTrack[]>;
  unpublishMediaTracks?(): Promise<void>;
  subscribeRemoteMedia?(
    publisherSessionId: string,
    publisherSlot: number,
    trackNames: readonly string[],
  ): Promise<boolean>;
  onRemoteMedia?(handler: (event: SfuRemoteMediaEvent) => void): () => void;
  getStreamStats?(): Promise<StreamingHudStats | null>;
  refreshStatsRtt?(): Promise<number | null>;
  getControlBufferedAmount?(): number;
  onControlBufferLow?(handler: () => void): () => void;
  disconnect(): void;
  getState(): SfuConnectionState;
  getDiagnostics(): SfuDiagnostics;
}
