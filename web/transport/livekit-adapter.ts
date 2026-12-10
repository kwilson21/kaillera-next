import type { DataPacket_Kind, RemoteParticipant } from 'livekit-client';
import { z } from '../../shared/zod-jitless.ts';
import { ControlMessageSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportPath } from '../netcode/transport-iface.ts';
import type { SfuConnectionState, SfuDiagnostics, SfuSessionCredentials, SfuTransportAdapter } from './sfu-adapter.ts';
import { DEFAULT_LOW_WATER_BYTES } from './resumable-transfer.ts';

export const LIVEKIT_TOPIC_INPUTS = 'inputs';
export const LIVEKIT_TOPIC_CONTROL = 'control';
export const LIVEKIT_CONTROL_CHUNK_BYTES = 32_768;
const CHUNK_HEADER_BYTES = 8;
const CHUNK_MAGIC_0 = 0x00;
const CHUNK_MAGIC_1 = 0x4b; // 'K'
const CHUNK_MAGIC_2 = 0x4e; // 'N'
const MAX_PENDING_CHUNKS = 32;
const MAX_CHUNKS_PER_MSG = 64;

const ControlEnvelopeSchema = z
  .object({
    fromSlot: z.number().int().min(0).max(3),
    message: ControlMessageSchema,
  })
  .strict();

export interface LiveKitPublishOptions {
  readonly reliable: boolean;
  readonly topic: string;
  readonly destinationIdentities?: readonly string[];
}

function extractLiveKitIdentityPrefix(token: string): string | null {
  const rawPayload = token.split('.')[1];
  if (!rawPayload) return null;
  try {
    const b64 = rawPayload.replaceAll('-', '+').replaceAll('_', '/');
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, '=');
    const parsed: unknown = JSON.parse(globalThis.atob(padded));
    if (typeof parsed !== 'object' || parsed === null || !('sub' in parsed) || typeof parsed.sub !== 'string') {
      return null;
    }
    const match = /^([A-Za-z0-9]{3,16}:\d+):[0-3]:(?:player|spectator)$/.exec(parsed.sub);
    return match ? `${match[1]}:` : null;
  } catch {
    return null;
  }
}

export type LiveKitDataHandler = (payload: Uint8Array, topic: string | undefined) => void;

export interface LiveKitRoomLike {
  connect(url: string, token: string): Promise<void>;
  disconnect(): Promise<void>;
  publishData(payload: Uint8Array<ArrayBuffer>, options: LiveKitPublishOptions): Promise<void>;
  onDataReceived(handler: LiveKitDataHandler): () => void;
  onReconnecting(handler: () => void): () => void;
  onReconnected(handler: () => void): () => void;
  onDisconnected(handler: () => void): () => void;
}

export interface LiveKitLoader {
  createRoom(): LiveKitRoomLike;
}

export type LoadLiveKitFn = () => Promise<LiveKitLoader>;

/**
 * Dynamically imports `livekit-client` only when the LiveKit SFU provider is selected (ADR D7, Section 5).
 * Never imported at module top level so default Cloudflare Realtime bundles stay SDK-free.
 */
async function loadDefaultLiveKit(): Promise<LiveKitLoader> {
  const lk = await import('livekit-client');
  return {
    createRoom(): LiveKitRoomLike {
      const room = new lk.Room();
      return {
        async connect(url: string, token: string): Promise<void> {
          await room.connect(url, token);
        },
        async disconnect(): Promise<void> {
          await room.disconnect();
        },
        async publishData(payload: Uint8Array<ArrayBuffer>, options: LiveKitPublishOptions): Promise<void> {
          const publishOpts =
            options.destinationIdentities && options.destinationIdentities.length > 0
              ? {
                  reliable: options.reliable,
                  topic: options.topic,
                  destinationIdentities: [...options.destinationIdentities],
                }
              : { reliable: options.reliable, topic: options.topic };
          await room.localParticipant.publishData(payload, publishOpts);
        },
        onDataReceived(handler: LiveKitDataHandler): () => void {
          const listener = (
            payload: Uint8Array,
            _participant?: RemoteParticipant,
            _kind?: DataPacket_Kind,
            topic?: string,
          ): void => {
            handler(payload, topic);
          };
          room.on(lk.RoomEvent.DataReceived, listener);
          return () => {
            room.off(lk.RoomEvent.DataReceived, listener);
          };
        },
        onReconnecting(handler: () => void): () => void {
          room.on(lk.RoomEvent.Reconnecting, handler);
          return () => {
            room.off(lk.RoomEvent.Reconnecting, handler);
          };
        },
        onReconnected(handler: () => void): () => void {
          room.on(lk.RoomEvent.Reconnected, handler);
          return () => {
            room.off(lk.RoomEvent.Reconnected, handler);
          };
        },
        onDisconnected(handler: () => void): () => void {
          room.on(lk.RoomEvent.Disconnected, handler);
          return () => {
            room.off(lk.RoomEvent.Disconnected, handler);
          };
        },
      };
    },
  };
}

export interface LiveKitAdapterOptions {
  readonly localSlot: number;
  readonly loadLiveKit?: LoadLiveKitFn;
}

/**
 * Lazy-loaded LiveKit SFU Transport Adapter (ADR v3.1 D2, D7, D8).
 * - Conforms to `SfuTransportAdapter` (`provider = 'livekit'`)
 * - Dynamically imports `livekit-client` only inside `connect()`
 * - Routes binary `inputs` with lossy/unreliable semantics (`reliable: false`)
 * - Routes Zod-validated JSON `control` messages with reliable ordered semantics (`reliable: true`)
 * - Cleans up all listeners and disconnects the room cleanly on `disconnect()` / `close()`
 */
export class LiveKitAdapter implements SfuTransportAdapter {
  readonly provider = 'livekit' as const;
  readonly localSlot: number;

  private readonly loadLiveKit: LoadLiveKitFn;
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private readonly rttBySlot = new Map<number, number>();
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  private state: SfuConnectionState = 'disconnected';
  private sessionId: string | null = null;
  private identityPrefix: string | null = null;
  private room: LiveKitRoomLike | null = null;
  private unsubscribers: Array<() => void> = [];
  private connectGeneration = 0;
  private bytesSent = 0;
  private bytesReceived = 0;
  private nextChunkMsgId = 1;
  private controlInFlightBytes = 0;
  private readonly controlLowHandlers = new Set<() => void>();
  private readonly pendingControlChunks = new Map<
    string,
    { readonly total: number; readonly parts: Map<number, Uint8Array>; readonly createdAt: number }
  >();

  constructor(opts: LiveKitAdapterOptions) {
    this.localSlot = opts.localSlot;
    this.loadLiveKit = opts.loadLiveKit ?? loadDefaultLiveKit;
  }

  async connect(credentials: SfuSessionCredentials): Promise<void> {
    if (credentials.provider !== 'livekit') {
      throw new Error(`LiveKitAdapter cannot connect to provider "${credentials.provider}"`);
    }
    if (this.room) {
      this.teardownRoom();
    }

    const gen = ++this.connectGeneration;
    this.state = 'connecting';
    this.sessionId = credentials.sessionId;
    this.identityPrefix = extractLiveKitIdentityPrefix(credentials.token);

    let room: LiveKitRoomLike | null = null;
    try {
      const loader = await this.loadLiveKit();
      if (this.connectGeneration !== gen) {
        return;
      }

      room = loader.createRoom();
      this.room = room;

      this.unsubscribers = [
        room.onDataReceived((payload, topic) => {
          this.handleDataReceived(payload, topic);
        }),
        room.onReconnecting(() => {
          if (this.state !== 'closed') {
            this.state = 'reconnecting';
          }
        }),
        room.onReconnected(() => {
          if (this.state !== 'closed') {
            this.state = 'connected';
          }
        }),
        room.onDisconnected(() => {
          if (this.state !== 'closed') {
            this.state = 'disconnected';
          }
        }),
      ];

      await room.connect(credentials.endpointUrl, credentials.token);
      if (this.connectGeneration !== gen) {
        this.teardownRoom();
        return;
      }
      this.state = 'connected';
    } catch (err) {
      if (this.connectGeneration === gen) {
        this.teardownRoom();
        this.state = 'disconnected';
      }
      throw err;
    }
  }

  disconnect(): void {
    this.connectGeneration += 1;
    this.teardownRoom();
    this.controlInFlightBytes = 0;
    this.controlLowHandlers.clear();
    this.state = 'closed';
  }

  /** Bytes of reliable control data handed to LiveKit whose `publishData` has not settled yet. */
  getControlBufferedAmount(): number {
    return this.controlInFlightBytes;
  }

  /** Fires whenever in-flight control bytes settle at or below the low-water mark (`DEFAULT_LOW_WATER_BYTES`). */
  onControlBufferLow(handler: () => void): () => void {
    this.controlLowHandlers.add(handler);
    return () => {
      this.controlLowHandlers.delete(handler);
    };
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
    if (Number.isFinite(rttMs) && rttMs >= 0) {
      this.rttBySlot.set(remoteSlot, rttMs);
    }
  }

  sendInputs(payload: Uint8Array, _targetSlot?: number): void {
    if (!this.room || this.state !== 'connected') return;
    const framed = new Uint8Array(new ArrayBuffer(1 + payload.byteLength));
    framed[0] = this.localSlot & 0x03;
    framed.set(payload, 1);
    this.bytesSent += framed.byteLength;
    void this.room.publishData(framed, { reliable: false, topic: LIVEKIT_TOPIC_INPUTS }).catch(() => {
      // Ignore transient send errors when room disconnects mid-frame.
    });
  }

  sendControl(message: ControlMessage, targetSlot?: number): void {
    if (!this.room || this.state !== 'connected') return;
    const validated = ControlMessageSchema.parse(message);
    const effectiveSlot = targetSlot ?? (validated.type === 'rtc-signal' ? validated.targetSlot : undefined);
    if (validated.type === 'rtc-signal' && (this.identityPrefix === null || effectiveSlot === undefined)) {
      return;
    }
    const destinationIdentities =
      effectiveSlot !== undefined && this.identityPrefix !== null
        ? [`${this.identityPrefix}${effectiveSlot}:player`]
        : undefined;
    const encodedRaw = this.encoder.encode(JSON.stringify({ fromSlot: this.localSlot, message: validated }));
    if (encodedRaw.byteLength <= LIVEKIT_CONTROL_CHUNK_BYTES) {
      const encoded = new Uint8Array(new ArrayBuffer(encodedRaw.byteLength));
      encoded.set(encodedRaw);
      this.bytesSent += encoded.byteLength;
      this.publishControl(this.room, encoded, destinationIdentities);
      return;
    }

    // Transparently frame >32 KiB reliable control messages so >=64 KiB payloads survive LiveKit's 64,000 B packet cap (G6).
    const totalChunks = Math.ceil(encodedRaw.byteLength / LIVEKIT_CONTROL_CHUNK_BYTES);
    if (totalChunks > MAX_CHUNKS_PER_MSG) return;
    const msgId = this.nextChunkMsgId & 0xffff;
    this.nextChunkMsgId = (this.nextChunkMsgId + 1) & 0xffff;
    for (let idx = 0; idx < totalChunks; idx += 1) {
      const start = idx * LIVEKIT_CONTROL_CHUNK_BYTES;
      const end = Math.min(encodedRaw.byteLength, start + LIVEKIT_CONTROL_CHUNK_BYTES);
      const frame = new Uint8Array(new ArrayBuffer(CHUNK_HEADER_BYTES + (end - start)));
      frame[0] = CHUNK_MAGIC_0;
      frame[1] = CHUNK_MAGIC_1;
      frame[2] = CHUNK_MAGIC_2;
      frame[3] = this.localSlot & 0x03;
      frame[4] = (msgId >> 8) & 0xff;
      frame[5] = msgId & 0xff;
      frame[6] = idx & 0xff;
      frame[7] = totalChunks & 0xff;
      frame.set(encodedRaw.subarray(start, end), CHUNK_HEADER_BYTES);
      this.bytesSent += frame.byteLength;
      this.publishControl(this.room, frame, destinationIdentities);
    }
  }

  private publishControl(
    room: LiveKitRoomLike,
    frame: Uint8Array<ArrayBuffer>,
    destinationIdentities?: readonly string[],
  ): void {
    const size = frame.byteLength;
    this.controlInFlightBytes += size;
    const publishOpts: LiveKitPublishOptions =
      destinationIdentities && destinationIdentities.length > 0
        ? { reliable: true, topic: LIVEKIT_TOPIC_CONTROL, destinationIdentities }
        : { reliable: true, topic: LIVEKIT_TOPIC_CONTROL };
    void room
      .publishData(frame, publishOpts)
      .catch(() => {
        // Ignore transient send errors when room disconnects mid-send.
      })
      .finally(() => {
        this.controlInFlightBytes = Math.max(0, this.controlInFlightBytes - size);
        if (this.controlInFlightBytes > DEFAULT_LOW_WATER_BYTES) return;
        for (const h of [...this.controlLowHandlers]) h();
      });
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
    const channelsOpen = this.room !== null && this.state === 'connected';
    return {
      provider: this.provider,
      state: this.state,
      sessionId: this.sessionId,
      inputsChannelOpen: channelsOpen,
      controlChannelOpen: channelsOpen,
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
    };
  }

  private teardownRoom(): void {
    this.identityPrefix = null;
    this.pendingControlChunks.clear();
    const unsubs = this.unsubscribers;
    this.unsubscribers = [];
    for (const unsub of unsubs) {
      unsub();
    }
    const activeRoom = this.room;
    this.room = null;
    if (activeRoom) {
      void activeRoom.disconnect().catch(() => {
        // Ignore errors from closing an already disconnected room.
      });
    }
  }

  private handleDataReceived(payload: Uint8Array, topic: string | undefined): void {
    if (topic === LIVEKIT_TOPIC_INPUTS) {
      if (payload.byteLength < 2) return;
      this.bytesReceived += payload.byteLength;
      const fromSlot = (payload[0] ?? 0) & 0x03;
      const body = payload.subarray(1);
      for (const handler of this.inputHandlers) {
        handler(fromSlot, body);
      }
      return;
    }

    if (topic === LIVEKIT_TOPIC_CONTROL) {
      this.bytesReceived += payload.byteLength;
      const assembled = this.reassembleControlPayload(payload);
      if (!assembled) return;
      try {
        const text = this.decoder.decode(assembled);
        const checked = ControlEnvelopeSchema.safeParse(JSON.parse(text));
        if (!checked.success) return;
        for (const handler of this.controlHandlers) {
          handler(checked.data.fromSlot, checked.data.message);
        }
      } catch {
        // Ignore malformed control payloads safely.
      }
    }
  }

  private reassembleControlPayload(payload: Uint8Array): Uint8Array | null {
    const isChunk =
      payload.byteLength >= CHUNK_HEADER_BYTES &&
      payload[0] === CHUNK_MAGIC_0 &&
      payload[1] === CHUNK_MAGIC_1 &&
      payload[2] === CHUNK_MAGIC_2;
    if (!isChunk) return payload;

    const senderSlot = (payload[3] ?? 0) & 0x03;
    const msgId = ((payload[4] ?? 0) << 8) | (payload[5] ?? 0);
    const idx = payload[6] ?? 0;
    const total = payload[7] ?? 0;
    if (total === 0 || total > MAX_CHUNKS_PER_MSG || idx >= total) return null;

    const key = `${senderSlot}:${msgId}`;
    let entry = this.pendingControlChunks.get(key);
    if (!entry) {
      if (this.pendingControlChunks.size >= MAX_PENDING_CHUNKS) {
        const oldestKey = this.pendingControlChunks.keys().next().value;
        if (oldestKey !== undefined) this.pendingControlChunks.delete(oldestKey);
      }
      entry = { total, parts: new Map(), createdAt: Date.now() };
      this.pendingControlChunks.set(key, entry);
    }
    if (entry.total !== total) return null;
    entry.parts.set(idx, payload.slice(CHUNK_HEADER_BYTES));
    if (entry.parts.size < total) return null;

    this.pendingControlChunks.delete(key);
    let totalLen = 0;
    for (let i = 0; i < total; i += 1) {
      totalLen += entry.parts.get(i)?.byteLength ?? 0;
    }
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < total; i += 1) {
      const part = entry.parts.get(i);
      if (!part) return null;
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }
}
