import type {
  IceServerConfig,
  RtcStatsReportView,
  SfuMediaSenderLike,
  SfuMediaTrackLike,
  SfuRemoteStreamLike,
} from './sfu-adapter.ts';

export type DataChannelPayload = string | ArrayBuffer | Uint8Array;

export interface MinimalDataChannel {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold?: number;
  onbufferedamountlow?: (() => void) | null;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((event: { readonly data: DataChannelPayload }) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}

export interface MinimalDataChannelInit {
  readonly ordered?: boolean;
  readonly maxRetransmits?: number;
  readonly negotiated?: boolean;
  readonly id?: number;
}

export interface MinimalRtpTransceiver {
  readonly mid: string | null;
  readonly sender: SfuMediaSenderLike;
  stop?(): void;
}

export interface MinimalPeerConnection {
  readonly signalingState?: string;
  createDataChannel(label: string, init?: MinimalDataChannelInit): MinimalDataChannel;
  createOffer(options?: { readonly iceRestart?: boolean }): Promise<{ readonly type: 'offer'; readonly sdp?: string }>;
  createAnswer?(): Promise<{ readonly type: 'answer'; readonly sdp?: string }>;
  setLocalDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp: string }): Promise<void>;
  addTransceiver?(
    trackOrKind: SfuMediaTrackLike | string,
    init?: { readonly direction?: 'sendonly' | 'recvonly' | 'sendrecv' | 'inactive' },
  ): MinimalRtpTransceiver;
  ontrack?:
    | ((ev: {
        readonly track: SfuMediaTrackLike;
        readonly streams?: readonly SfuRemoteStreamLike[];
        readonly receiver?:
          | {
              readonly track?: SfuMediaTrackLike | undefined;
              playoutDelayHint?: number | undefined;
              jitterBufferTarget?: number | null | undefined;
            }
          | undefined;
      }) => void)
    | null;
  setConfiguration?(cfg: RTCConfiguration): void;
  restartIce?(): void;
  getStats?(): Promise<RtcStatsReportView>;
  close(): void;
}

export interface BrowserRtcDataChannelLike {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  onbufferedamountlow: ((ev: Event) => void) | null;
  binaryType: string;
  onopen: ((ev: Event) => void) | null;
  onclose: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  send(data: string): void;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(): void;
}

export interface BrowserRtcTransceiverLike {
  readonly mid: string | null;
  readonly sender: {
    readonly track: MediaStreamTrack | null;
    replaceTrack(withTrack: MediaStreamTrack | null): Promise<void>;
    getParameters(): RTCRtpSendParameters;
    setParameters(params: RTCRtpSendParameters): Promise<void>;
  };
  stop?(): void;
}

export interface BrowserRtcPeerConnectionLike {
  readonly signalingState: string;
  ontrack: ((ev: RTCTrackEvent) => void) | null;
  createDataChannel(label: string, init?: MinimalDataChannelInit): BrowserRtcDataChannelLike;
  createOffer(options?: { readonly iceRestart?: boolean }): Promise<{ readonly sdp?: string | undefined }>;
  createAnswer(): Promise<{ readonly sdp?: string | undefined }>;
  setLocalDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp: string }): Promise<void>;
  addTransceiver(
    trackOrKind: string | MediaStreamTrack,
    init?: { readonly direction?: 'sendonly' | 'recvonly' | 'sendrecv' | 'inactive' },
  ): BrowserRtcTransceiverLike;
  setConfiguration?(cfg: RTCConfiguration): void;
  restartIce?(): void;
  getStats(): Promise<RtcStatsReportView>;
  close(): void;
}

export function wrapBrowserDataChannel(dc: BrowserRtcDataChannelLike): MinimalDataChannel {
  let openHandler: (() => void) | null = null;
  let closeHandler: (() => void) | null = null;
  let msgHandler: ((event: { readonly data: DataChannelPayload }) => void) | null = null;
  let bufferLowHandler: (() => void) | null = null;
  dc.onopen = () => openHandler?.();
  dc.onclose = () => closeHandler?.();
  dc.onbufferedamountlow = () => bufferLowHandler?.();
  dc.onmessage = (ev: MessageEvent) => {
    const raw: unknown = ev.data;
    if (typeof raw === 'string' || raw instanceof ArrayBuffer || raw instanceof Uint8Array) msgHandler?.({ data: raw });
  };
  return {
    get label() {
      return dc.label;
    },
    get readyState() {
      return dc.readyState;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return dc.bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(val: number) {
      dc.bufferedAmountLowThreshold = val;
    },
    get onbufferedamountlow() {
      return bufferLowHandler;
    },
    set onbufferedamountlow(fn) {
      bufferLowHandler = fn;
    },
    get binaryType() {
      return dc.binaryType;
    },
    set binaryType(val: string) {
      dc.binaryType = val === 'blob' ? 'blob' : 'arraybuffer';
    },
    get onopen() {
      return openHandler;
    },
    set onopen(fn) {
      openHandler = fn;
    },
    get onclose() {
      return closeHandler;
    },
    set onclose(fn) {
      closeHandler = fn;
    },
    get onmessage() {
      return msgHandler;
    },
    set onmessage(fn) {
      msgHandler = fn;
    },
    send(data: string | Uint8Array) {
      if (typeof data === 'string') return void dc.send(data);
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      dc.send(copy);
    },
    close() {
      dc.close();
    },
  };
}

export function toRtcIceServers(iceServers: readonly IceServerConfig[]): RTCIceServer[] {
  return iceServers.map((server) => {
    const entry: RTCIceServer = { urls: typeof server.urls === 'string' ? server.urls : [...server.urls] };
    if (server.username !== undefined) entry.username = server.username;
    if (server.credential !== undefined) entry.credential = server.credential;
    return entry;
  });
}
