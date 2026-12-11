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

export interface SfuMediaSenderLike {
  readonly track: SfuMediaTrackLike | null;
  replaceTrack(withTrack: SfuMediaTrackLike | null): Promise<void>;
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
  getControlBufferedAmount?(): number;
  onControlBufferLow?(handler: () => void): () => void;
  disconnect(): void;
  getState(): SfuConnectionState;
  getDiagnostics(): SfuDiagnostics;
}
