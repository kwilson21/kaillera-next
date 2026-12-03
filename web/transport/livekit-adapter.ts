import type { DataPacket_Kind, RemoteParticipant } from 'livekit-client';
import { z } from 'zod';
import { ControlMessageSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportPath } from '../netcode/transport-iface.ts';
import type { SfuConnectionState, SfuDiagnostics, SfuSessionCredentials, SfuTransportAdapter } from './sfu-adapter.ts';

export const LIVEKIT_TOPIC_INPUTS = 'inputs';
export const LIVEKIT_TOPIC_CONTROL = 'control';

const ControlEnvelopeSchema = z
  .object({
    fromSlot: z.number().int().min(0).max(3),
    message: ControlMessageSchema,
  })
  .strict();

export interface LiveKitPublishOptions {
  readonly reliable: boolean;
  readonly topic: string;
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
          await room.localParticipant.publishData(payload, {
            reliable: options.reliable,
            topic: options.topic,
          });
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
  private room: LiveKitRoomLike | null = null;
  private unsubscribers: Array<() => void> = [];
  private connectGeneration = 0;
  private bytesSent = 0;
  private bytesReceived = 0;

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
    if (!this.room || this.state !== 'connected') return;
    const framed = new Uint8Array(new ArrayBuffer(1 + payload.byteLength));
    framed[0] = this.localSlot & 0x03;
    framed.set(payload, 1);
    this.bytesSent += framed.byteLength;
    void this.room.publishData(framed, { reliable: false, topic: LIVEKIT_TOPIC_INPUTS }).catch(() => {
      // Ignore transient send errors when room disconnects mid-frame.
    });
  }

  sendControl(message: ControlMessage, _targetSlot?: number): void {
    if (!this.room || this.state !== 'connected') return;
    const validated = ControlMessageSchema.parse(message);
    const encodedRaw = this.encoder.encode(JSON.stringify({ fromSlot: this.localSlot, message: validated }));
    const encoded = new Uint8Array(new ArrayBuffer(encodedRaw.byteLength));
    encoded.set(encodedRaw);
    this.bytesSent += encoded.byteLength;
    void this.room.publishData(encoded, { reliable: true, topic: LIVEKIT_TOPIC_CONTROL }).catch(() => {
      // Ignore transient send errors when room disconnects mid-send.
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
      try {
        const text = this.decoder.decode(payload);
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
}
