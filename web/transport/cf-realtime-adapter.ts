import { z } from 'zod';
import { ControlMessageSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportPath } from '../netcode/transport-iface.ts';
import type { SfuConnectionState, SfuDiagnostics, SfuSessionCredentials, SfuTransportAdapter } from './sfu-adapter.ts';

const CfSessionResponseSchema = z
  .object({
    sessionId: z.string().min(1),
    sessionDescription: z
      .object({
        type: z.enum(['offer', 'answer']),
        sdp: z.string().min(1),
      })
      .strict(),
  })
  .strict();

const ControlEnvelopeSchema = z
  .object({
    fromSlot: z.number().int().min(0).max(3),
    message: ControlMessageSchema,
  })
  .strict();

export type DataChannelPayload = string | ArrayBuffer | Uint8Array;

export interface MinimalDataChannel {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((event: { readonly data: DataChannelPayload }) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}

export interface MinimalPeerConnection {
  createDataChannel(label: string, init?: { ordered?: boolean; maxRetransmits?: number }): MinimalDataChannel;
  createOffer(): Promise<{ readonly type: 'offer'; readonly sdp?: string }>;
  setLocalDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp: string }): Promise<void>;
  close(): void;
}

function wrapBrowserDataChannel(dc: RTCDataChannel): MinimalDataChannel {
  let openHandler: (() => void) | null = null;
  let closeHandler: (() => void) | null = null;
  let msgHandler: ((event: { readonly data: DataChannelPayload }) => void) | null = null;

  dc.onopen = () => {
    openHandler?.();
  };
  dc.onclose = () => {
    closeHandler?.();
  };
  dc.onmessage = (ev: MessageEvent) => {
    const raw: unknown = ev.data;
    if (typeof raw === 'string' || raw instanceof ArrayBuffer || raw instanceof Uint8Array) {
      msgHandler?.({ data: raw });
    }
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
      if (typeof data === 'string') {
        dc.send(data);
        return;
      }
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      dc.send(copy);
    },
    close() {
      dc.close();
    },
  };
}

function createDefaultPeerConnection(): MinimalPeerConnection {
  const pc = new RTCPeerConnection({ iceServers: [] });
  return {
    createDataChannel(label, init) {
      return wrapBrowserDataChannel(pc.createDataChannel(label, init));
    },
    async createOffer() {
      const offer = await pc.createOffer();
      if (offer.sdp !== undefined) {
        return { type: 'offer' as const, sdp: offer.sdp };
      }
      return { type: 'offer' as const };
    },
    async setLocalDescription(desc) {
      await pc.setLocalDescription(desc);
    },
    async setRemoteDescription(desc) {
      await pc.setRemoteDescription(desc);
    },
    close() {
      pc.close();
    },
  };
}

export interface CfRealtimeAdapterOptions {
  readonly localSlot: number;
  readonly fetchImpl?: typeof fetch;
  readonly createPeerConnection?: () => MinimalPeerConnection;
}

/**
 * Zero-SDK Cloudflare Realtime SFU WebRTC Adapter (ADR v3.1 D8).
 * Uses standard `RTCPeerConnection` + two DataChannels:
 * - `inputs`: unordered, `maxRetransmits: 0` (binary wire-codec packets)
 * - `control`: reliable, ordered (Zod-validated JSON ControlMessages)
 */
export class CfRealtimeAdapter implements SfuTransportAdapter {
  readonly provider = 'cloudflare-realtime' as const;
  readonly localSlot: number;

  private readonly fetchImpl: typeof fetch;
  private readonly createPeerConnection: () => MinimalPeerConnection;
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private readonly rttBySlot = new Map<number, number>();

  private state: SfuConnectionState = 'disconnected';
  private sessionId: string | null = null;
  private pc: MinimalPeerConnection | null = null;
  private inputsDc: MinimalDataChannel | null = null;
  private controlDc: MinimalDataChannel | null = null;
  private bytesSent = 0;
  private bytesReceived = 0;

  constructor(opts: CfRealtimeAdapterOptions) {
    this.localSlot = opts.localSlot;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.createPeerConnection = opts.createPeerConnection ?? createDefaultPeerConnection;
  }

  async connect(credentials: SfuSessionCredentials): Promise<void> {
    if (credentials.provider !== 'cloudflare-realtime') {
      throw new Error(`CfRealtimeAdapter cannot connect to provider "${credentials.provider}"`);
    }
    this.state = 'connecting';
    const pc = this.createPeerConnection();
    this.pc = pc;

    this.inputsDc = pc.createDataChannel('inputs', { ordered: false, maxRetransmits: 0 });
    this.inputsDc.binaryType = 'arraybuffer';
    this.inputsDc.onmessage = (ev) => {
      this.handleInputsMessage(ev.data);
    };

    this.controlDc = pc.createDataChannel('control', { ordered: true });
    this.controlDc.onmessage = (ev) => {
      this.handleControlMessage(ev.data);
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const url = `${credentials.endpointUrl.replace(/\/$/, '')}/sessions/new`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionDescription: { type: 'offer', sdp: offer.sdp ?? '' },
      }),
    });

    if (!response.ok) {
      this.state = 'disconnected';
      throw new Error(`Cloudflare Realtime session negotiation failed (HTTP ${response.status})`);
    }

    const parsed = CfSessionResponseSchema.parse(await response.json());
    this.sessionId = parsed.sessionId;
    await pc.setRemoteDescription(parsed.sessionDescription);
    this.state = 'connected';
  }

  disconnect(): void {
    this.inputsDc?.close();
    this.controlDc?.close();
    this.pc?.close();
    this.inputsDc = null;
    this.controlDc = null;
    this.pc = null;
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

  updateRttMs(remoteSlot: number, rttMs: number): void {
    if (Number.isFinite(rttMs) && rttMs >= 0) {
      this.rttBySlot.set(remoteSlot, rttMs);
    }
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
    if (!this.controlDc || this.controlDc.readyState !== 'open') return;
    const raw = JSON.stringify({ fromSlot: this.localSlot, message });
    this.controlDc.send(raw);
    this.bytesSent += raw.length;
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

  switchPath(_path: TransportPath): void {
    // Concrete SFU adapter always routes via SFU; DualPathTransport manages switching.
  }

  close(): void {
    this.disconnect();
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

  private handleInputsMessage(data: DataChannelPayload): void {
    let bytes: Uint8Array | null = null;
    if (data instanceof Uint8Array) {
      bytes = data;
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    }
    if (!bytes || bytes.byteLength < 2) return;
    this.bytesReceived += bytes.byteLength;
    const fromSlot = (bytes[0] ?? 0) & 0x03;
    const payload = bytes.subarray(1);
    for (const handler of this.inputHandlers) {
      handler(fromSlot, payload);
    }
  }

  private handleControlMessage(data: DataChannelPayload): void {
    if (typeof data !== 'string') return;
    this.bytesReceived += data.length;
    try {
      const checked = ControlEnvelopeSchema.safeParse(JSON.parse(data));
      if (!checked.success) return;
      for (const handler of this.controlHandlers) {
        handler(checked.data.fromSlot, checked.data.message);
      }
    } catch {
      // Ignore malformed control frames safely.
    }
  }
}
