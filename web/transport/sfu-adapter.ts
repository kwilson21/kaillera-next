import type { TransportAdapter } from '../netcode/transport-iface.ts';

export type SfuProviderKind = 'cloudflare-realtime' | 'livekit';

export type SfuConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'closed';

export interface SfuRemotePeer {
  readonly slot: number;
  readonly sessionId: string;
}

export interface SfuSessionCredentials {
  readonly provider: SfuProviderKind;
  readonly endpointUrl: string;
  readonly sessionId: string;
  readonly token: string;
  readonly role: 'player' | 'watcher';
  readonly expiresAtMs: number;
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
  disconnect(): void;
  getState(): SfuConnectionState;
  getDiagnostics(): SfuDiagnostics;
}
