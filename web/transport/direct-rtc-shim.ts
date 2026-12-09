import type { RtcSignalPayload } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter } from '../netcode/transport-iface.ts';
import type { FallbackReason } from './dual-path.ts';
import type { PeerConnectionState, PeerPolicy } from './peer-connection-machine.ts';

export interface DirectPeerAdapterOptions {
  readonly localSlot: number;
  readonly remoteSlot: number;
  readonly iceServers?: readonly RTCIceServer[] | undefined;
  readonly createPeerConnection?: ((iceServers: readonly RTCIceServer[]) => DirectPeerConnectionLike) | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly onSignal?: ((probeGeneration: number, signal: RtcSignalPayload) => void) | undefined;
  readonly onChannelOpen?: ((probeGeneration: number) => void) | undefined;
  readonly onIceFailed?: ((probeGeneration: number) => void) | undefined;
}

export interface DirectDataChannelLike {
  readonly label?: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  binaryType?: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((event: { readonly data: string | ArrayBuffer | Uint8Array }) => void) | null;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(): void;
}

export interface DirectIceCandidateInit {
  readonly candidate: string;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
}

export interface DirectStatsEntry {
  readonly type?: unknown;
  readonly state?: unknown;
  readonly nominated?: unknown;
  readonly currentRoundTripTime?: unknown;
}

export interface DirectPeerConnectionLike {
  readonly iceConnectionState: string;
  readonly connectionState?: string;
  onicecandidate:
    | ((event: {
        readonly candidate: {
          readonly candidate: string;
          readonly sdpMid?: string | null;
          readonly sdpMLineIndex?: number | null;
        } | null;
      }) => void)
    | null;
  oniceconnectionstatechange: (() => void) | null;
  onconnectionstatechange?: (() => void) | null;
  ondatachannel: ((event: { readonly channel: DirectDataChannelLike }) => void) | null;
  createDataChannel(
    label: string,
    init?: { readonly ordered?: boolean; readonly maxRetransmits?: number },
  ): DirectDataChannelLike;
  createOffer(): Promise<{ readonly type: 'offer'; readonly sdp?: string }>;
  createAnswer(): Promise<{ readonly type: 'answer'; readonly sdp?: string }>;
  setLocalDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp: string }): Promise<void>;
  addIceCandidate(candidate: DirectIceCandidateInit): Promise<void>;
  getStats(): Promise<{ values(): Iterable<DirectStatsEntry> }>;
  setConfiguration?(config: { readonly iceServers: RTCIceServer[] }): void;
  close(): void;
}

function wrapBrowserDataChannel(dc: RTCDataChannel): DirectDataChannelLike {
  dc.binaryType = 'arraybuffer';
  const wrapper: DirectDataChannelLike = {
    label: dc.label,
    get readyState() {
      return dc.readyState;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    onopen: null,
    onclose: null,
    onmessage: null,
    send(data) {
      if (typeof data === 'string') {
        dc.send(data);
        return;
      }
      if (data instanceof ArrayBuffer) {
        dc.send(data);
        return;
      }
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      dc.send(copy);
    },
    close: () => dc.close(),
  };
  dc.onopen = () => wrapper.onopen?.();
  dc.onclose = () => wrapper.onclose?.();
  dc.onmessage = (ev: MessageEvent) => {
    const raw: unknown = ev.data;
    if (typeof raw === 'string' || raw instanceof ArrayBuffer || raw instanceof Uint8Array) {
      wrapper.onmessage?.({ data: raw });
    }
  };
  return wrapper;
}

/** Wrap browser `RTCPeerConnection` cleanly with zero `window.*` or explicit `any`. */
export function createDefaultPeerConnection(iceServers: readonly RTCIceServer[]): DirectPeerConnectionLike {
  const pc = new RTCPeerConnection({ iceServers: [...iceServers] });
  const wrapped: DirectPeerConnectionLike = {
    get iceConnectionState() {
      return pc.iceConnectionState;
    },
    get connectionState() {
      return pc.connectionState;
    },
    onicecandidate: null,
    oniceconnectionstatechange: null,
    onconnectionstatechange: null,
    ondatachannel: null,
    createDataChannel: (label, init) => wrapBrowserDataChannel(pc.createDataChannel(label, init)),
    createOffer: async () => {
      const o = await pc.createOffer();
      return o.sdp !== undefined ? { type: 'offer', sdp: o.sdp } : { type: 'offer' };
    },
    createAnswer: async () => {
      const a = await pc.createAnswer();
      return a.sdp !== undefined ? { type: 'answer', sdp: a.sdp } : { type: 'answer' };
    },
    setLocalDescription: (d) => pc.setLocalDescription(d),
    setRemoteDescription: (d) => pc.setRemoteDescription(d),
    addIceCandidate: (c) => pc.addIceCandidate(c),
    getStats: () => pc.getStats(),
    setConfiguration: (config) => pc.setConfiguration(config),
    close: () => pc.close(),
  };
  pc.onicecandidate = (ev) => wrapped.onicecandidate?.({ candidate: ev.candidate });
  pc.oniceconnectionstatechange = () => wrapped.oniceconnectionstatechange?.();
  pc.onconnectionstatechange = () => wrapped.onconnectionstatechange?.();
  pc.ondatachannel = (ev) => wrapped.ondatachannel?.({ channel: wrapBrowserDataChannel(ev.channel) });
  return wrapped;
}

export interface DirectPathControllerOptions {
  readonly localSlot: number;
  readonly remoteSlot: number;
  readonly attemptId: number;
  readonly epoch?: number;
  readonly sfu: TransportAdapter;
  readonly policy: PeerPolicy;
  readonly iceServers?: readonly RTCIceServer[];
  readonly createPeerConnection?: (iceServers: readonly RTCIceServer[]) => DirectPeerConnectionLike;
  readonly nowMs?: () => number;
  readonly onStateChange?: (state: PeerConnectionState) => void;
  readonly onFallback?: (reason: FallbackReason) => void;
}
