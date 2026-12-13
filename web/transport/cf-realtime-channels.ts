import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { DEFAULT_LOW_WATER_BYTES } from './resumable-transfer.ts';
import {
  CfDataChannelApiError,
  CfDataChannelBatchSchema,
  CfEstablishResponseSchema,
  ControlEnvelopeSchema,
  extractAllocatedDataChannels,
  type CfDataChannelAllocation,
} from './cf-realtime-schemas.ts';
import type {
  IceServerConfig,
  RtcStatsReportView,
  SfuMediaSenderLike,
  SfuMediaTrackLike,
  SfuRemoteStreamLike,
} from './sfu-adapter.ts';

export { DEFAULT_LOW_WATER_BYTES };
export {
  CfDataChannelAllocationSchema,
  CfDataChannelApiError,
  CfDataChannelBatchSchema,
  CfDataChannelErrorSchema,
  CfEstablishResponseSchema,
  CfNewDataChannelsResponseSchema,
  CfNewSessionResponseSchema,
  CfSessionDescriptionSchema,
  CfTopLevelErrorSchema,
  ControlEnvelopeSchema,
  extractAllocatedDataChannels,
  type CfDataChannelAllocation,
  type CfDataChannelBatch,
  type ParsedDataChannelBatch,
} from './cf-realtime-schemas.ts';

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
          | { readonly track?: SfuMediaTrackLike | undefined; playoutDelayHint?: number | undefined }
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

export function createDefaultPeerConnection(iceServers: readonly IceServerConfig[] = []): MinimalPeerConnection {
  const pc = new RTCPeerConnection({ iceServers: toRtcIceServers(iceServers) });
  let onTrackHandler:
    | ((ev: {
        readonly track: SfuMediaTrackLike;
        readonly streams?: readonly SfuRemoteStreamLike[];
        readonly receiver?:
          | { readonly track?: SfuMediaTrackLike | undefined; playoutDelayHint?: number | undefined }
          | undefined;
      }) => void)
    | null = null;
  pc.ontrack = (ev) => {
    onTrackHandler?.({ track: ev.track, streams: ev.streams, receiver: ev.receiver });
  };
  return {
    get signalingState() {
      return pc.signalingState;
    },
    createDataChannel: (label, init) => wrapBrowserDataChannel(pc.createDataChannel(label, init)),
    async createOffer(options) {
      const offer = await pc.createOffer(options);
      return offer.sdp !== undefined ? { type: 'offer' as const, sdp: offer.sdp } : { type: 'offer' as const };
    },
    async createAnswer() {
      const answer = await pc.createAnswer();
      return answer.sdp !== undefined ? { type: 'answer' as const, sdp: answer.sdp } : { type: 'answer' as const };
    },
    async setLocalDescription(desc) {
      await pc.setLocalDescription(desc);
    },
    async setRemoteDescription(desc) {
      await pc.setRemoteDescription(desc);
    },
    addTransceiver(trackOrKind, init) {
      const tx =
        typeof trackOrKind === 'string'
          ? pc.addTransceiver(trackOrKind, init)
          : typeof MediaStreamTrack !== 'undefined' && trackOrKind instanceof MediaStreamTrack
            ? pc.addTransceiver(trackOrKind, init)
            : pc.addTransceiver(trackOrKind.kind, init);
      return {
        get mid() {
          return tx.mid;
        },
        sender: {
          get track() {
            return tx.sender.track;
          },
          async replaceTrack(withTrack) {
            if (withTrack === null) return tx.sender.replaceTrack(null);
            if (typeof MediaStreamTrack !== 'undefined' && withTrack instanceof MediaStreamTrack) {
              return tx.sender.replaceTrack(withTrack);
            }
            throw new Error('replaceTrack requires a MediaStreamTrack or null');
          },
        },
        stop() {
          tx.stop?.();
        },
      };
    },
    get ontrack() {
      return onTrackHandler;
    },
    set ontrack(fn) {
      onTrackHandler = fn ?? null;
    },
    setConfiguration(cfg) {
      pc.setConfiguration?.(cfg);
    },
    restartIce() {
      pc.restartIce?.();
    },
    getStats: () => pc.getStats(),
    close() {
      onTrackHandler = null;
      pc.ontrack = null;
      pc.close();
    },
  };
}

export interface RemotePeerChannels {
  readonly slot: number;
  readonly sessionId: string;
  readonly inputsDc: MinimalDataChannel;
  readonly controlDc: MinimalDataChannel;
}

export function parseInputsPayload(
  data: DataChannelPayload,
): { fromSlot: number; payload: Uint8Array; byteLength: number } | null {
  const bytes = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
  if (!bytes || bytes.byteLength < 2) return null;
  return { fromSlot: (bytes[0] ?? 0) & 0x03, payload: bytes.subarray(1), byteLength: bytes.byteLength };
}

export function parseControlPayload(
  data: DataChannelPayload,
): { fromSlot: number; message: ControlMessage; length: number } | null {
  if (typeof data !== 'string') return null;
  try {
    const checked = ControlEnvelopeSchema.safeParse(JSON.parse(data));
    return checked.success
      ? { fromSlot: checked.data.fromSlot, message: checked.data.message, length: data.length }
      : null;
  } catch {
    return null;
  }
}

export function closeRemotePeerChannels(entry: RemotePeerChannels): void {
  entry.inputsDc.onmessage = null;
  entry.controlDc.onmessage = null;
  entry.inputsDc.close();
  entry.controlDc.close();
}

export const DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS = 10_000;
export const REMOTE_SYNC_BACKOFF_MS = [250, 500, 1000, 2000] as const;
export const MAX_REMOTE_SYNC_RETRIES = 4;

export interface PartialRemoteAllocation {
  inputs?: CfDataChannelAllocation | undefined;
  control?: CfDataChannelAllocation | undefined;
}

export interface SubscribeRemoteChannelsParams {
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly localSessionId: string;
  readonly token: string;
  readonly pc: MinimalPeerConnection;
  readonly slot: number;
  readonly peerSessionId: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly partial?: PartialRemoteAllocation | undefined;
  readonly shouldContinue: () => boolean;
  readonly onInputs: (data: DataChannelPayload) => void;
  readonly onControl: (data: DataChannelPayload) => void;
}

export function scheduleRemoteRetry(delayMs: number, fn: () => void): () => void {
  const timer = globalThis.setTimeout(() => {
    fn();
  }, delayMs);
  return () => {
    globalThis.clearTimeout(timer);
  };
}

export function createTimedRequestScope(
  rawTimeoutMs: number | undefined,
  parentSignal: AbortSignal | undefined,
  label: string,
) {
  const deadlineMs =
    rawTimeoutMs !== undefined && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? rawTimeoutMs
      : DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS;
  const reqAbort = new AbortController();
  const onParentAbort = () => reqAbort.abort();
  if (parentSignal) {
    if (parentSignal.aborted) reqAbort.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    reqAbort.abort();
  }, deadlineMs);
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const fail = () => reject(new Error(`${label} aborted`));
    if (reqAbort.signal.aborted) return fail();
    reqAbort.signal.addEventListener('abort', fail, { once: true });
  });
  abortPromise.catch(() => {});
  return {
    deadlineMs,
    reqAbort,
    abortPromise,
    isTimedOut: () => timedOut,
    cleanup: () => {
      globalThis.clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export async function subscribeRemotePeerChannels(
  p: SubscribeRemoteChannelsParams,
): Promise<RemotePeerChannels | null> {
  const scope = createTimedRequestScope(p.timeoutMs, p.signal, 'Cloudflare Realtime remote subscribe');
  try {
    const requestedChannels: Array<{ location: 'remote'; sessionId: string; dataChannelName: 'inputs' | 'control' }> =
      [];
    if (!p.partial?.inputs) {
      requestedChannels.push({ location: 'remote', sessionId: p.peerSessionId, dataChannelName: 'inputs' });
    }
    if (!p.partial?.control) {
      requestedChannels.push({ location: 'remote', sessionId: p.peerSessionId, dataChannelName: 'control' });
    }
    let inputsAlloc = p.partial?.inputs;
    let controlAlloc = p.partial?.control;
    let firstError: { readonly errorCode: string; readonly errorDescription?: string | undefined } | null = null;
    if (requestedChannels.length > 0) {
      const fetchPromise = p.fetchImpl(
        `${p.baseUrl}/sessions/${encodeURIComponent(p.localSessionId)}/datachannels/new`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${p.token}`, 'Content-Type': 'application/json' },
          signal: scope.reqAbort.signal,
          body: JSON.stringify({ dataChannels: requestedChannels }),
        },
      );
      fetchPromise.catch(() => {});
      const res = await Promise.race([fetchPromise, scope.abortPromise]);
      if (!p.shouldContinue()) return null;
      if (!res.ok) throw new Error(`Cloudflare Realtime remote DataChannel subscribe failed (HTTP ${res.status})`);
      const jsonPromise = res.json();
      jsonPromise.catch(() => {});
      const rawParsed = CfDataChannelBatchSchema.safeParse(await Promise.race([jsonPromise, scope.abortPromise]));
      if (!p.shouldContinue()) return null;
      if (!rawParsed.success) throw new Error('Cloudflare Realtime DataChannel response had unexpected shape');
      const extracted = extractAllocatedDataChannels(rawParsed.data);
      if (p.partial) {
        if (extracted.inputs) p.partial.inputs = extracted.inputs;
        if (extracted.control) p.partial.control = extracted.control;
      }
      inputsAlloc = extracted.inputs ?? inputsAlloc;
      controlAlloc = extracted.control ?? controlAlloc;
      firstError = extracted.firstError;
    }
    if (!inputsAlloc || !controlAlloc) {
      throw firstError
        ? new CfDataChannelApiError(firstError.errorCode, firstError.errorDescription)
        : new Error('Cloudflare Realtime remote response omitted inputs/control IDs');
    }
    const inputsDc = p.pc.createDataChannel(`inputs-p${p.slot}`, {
      negotiated: true,
      id: inputsAlloc.id,
      ordered: false,
      maxRetransmits: 0,
    });
    inputsDc.binaryType = 'arraybuffer';
    inputsDc.onmessage = (ev) => p.onInputs(ev.data);
    const controlDc = p.pc.createDataChannel(`control-p${p.slot}`, {
      negotiated: true,
      id: controlAlloc.id,
      ordered: true,
    });
    controlDc.onmessage = (ev) => p.onControl(ev.data);
    return { slot: p.slot, sessionId: p.peerSessionId, inputsDc, controlDc };
  } catch (err) {
    if (scope.isTimedOut()) {
      throw new Error(`Cloudflare Realtime remote DataChannel subscribe timed out after ${scope.deadlineMs}ms`);
    }
    throw err;
  } finally {
    scope.cleanup();
  }
}

export interface RenegotiateIceRestartParams {
  readonly pc: MinimalPeerConnection;
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly authToken: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly isAborted: () => boolean;
}

export async function renegotiateIceRestart(p: RenegotiateIceRestartParams): Promise<boolean> {
  const scope = createTimedRequestScope(p.timeoutMs, p.signal, 'Cloudflare Realtime ICE restart');
  try {
    if (p.isAborted()) return false;
    p.pc.restartIce?.();
    const offerPromise = p.pc.createOffer({ iceRestart: true });
    offerPromise.catch(() => {});
    const offer = await Promise.race([offerPromise, scope.abortPromise]);
    if (p.isAborted()) return false;
    const setLocalPromise = p.pc.setLocalDescription(offer);
    setLocalPromise.catch(() => {});
    await Promise.race([setLocalPromise, scope.abortPromise]);
    if (p.isAborted()) return false;
    const fetchPromise = p.fetchImpl(`${p.baseUrl}/sessions/${encodeURIComponent(p.sessionId)}/renegotiate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${p.authToken}`, 'Content-Type': 'application/json' },
      signal: scope.reqAbort.signal,
      body: JSON.stringify({ sessionDescription: { type: 'offer', sdp: offer.sdp ?? '' } }),
    });
    fetchPromise.catch(() => {});
    const res = await Promise.race([fetchPromise, scope.abortPromise]);
    if (p.isAborted() || !res.ok) return false;
    const jsonPromise = res.json();
    jsonPromise.catch(() => {});
    const parsed = CfEstablishResponseSchema.safeParse(await Promise.race([jsonPromise, scope.abortPromise]));
    if (p.isAborted() || !parsed.success) return false;
    const setRemotePromise = p.pc.setRemoteDescription(parsed.data.sessionDescription);
    setRemotePromise.catch(() => {});
    await Promise.race([setRemotePromise, scope.abortPromise]);
    return !p.isAborted();
  } finally {
    scope.cleanup();
  }
}
