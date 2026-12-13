import type { DataPacket_Kind, RemoteParticipant, RemoteTrack, RemoteTrackPublication } from 'livekit-client';
import type { RoomEvent } from 'livekit-client';
import { z } from '../../shared/zod-jitless.ts';
import { ControlMessageSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportPath } from '../netcode/transport-iface.ts';
import {
  LIVEKIT_CONTROL_CHUNK_BYTES,
  asMediaStreamTrack,
  emitLiveKitSubscribedTrack,
  encodeLiveKitControlFrames,
  extractLiveKitIdentityPrefix,
  parseLiveKitSlotFromIdentity,
  publishLiveKitMediaList,
  reassembleLiveKitControlChunk,
  unpublishLiveKitMediaList,
  type LiveKitPublishedEntry,
  type LiveKitSdkOverride,
  type PendingControlChunkEntry,
} from './livekit-control-chunks.ts';
import {
  extractRtcStreamingStats,
  readLiveKitRtcStats,
  type RtcStatsReportView,
  type SfuConnectionState,
  type SfuDiagnostics,
  type SfuMediaSenderLike,
  type SfuMediaTrackLike,
  type SfuPublishedTrack,
  type SfuRemoteMediaEvent,
  type SfuSessionCredentials,
  type SfuTransportAdapter,
  type StreamBitrateSample,
  type StreamingHudStats,
} from './sfu-adapter.ts';
import { DEFAULT_LOW_WATER_BYTES } from './resumable-transfer.ts';

export const LIVEKIT_TOPIC_INPUTS = 'inputs';
export const LIVEKIT_TOPIC_CONTROL = 'control';
export { LIVEKIT_CONTROL_CHUNK_BYTES };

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

export type LiveKitDataHandler = (payload: Uint8Array, topic: string | undefined, participantIdentity?: string) => void;

export interface LiveKitRoomLike {
  connect(url: string, token: string): Promise<void>;
  disconnect(): Promise<void>;
  publishData(payload: Uint8Array<ArrayBuffer>, options: LiveKitPublishOptions): Promise<void>;
  onDataReceived(handler: LiveKitDataHandler): () => void;
  onReconnecting(handler: () => void): () => void;
  onReconnected(handler: () => void): () => void;
  onDisconnected(handler: () => void): () => void;
  publishTrack?(track: SfuMediaTrackLike, opts?: { readonly name?: string }): Promise<SfuMediaSenderLike | null>;
  unpublishTrack?(track: SfuMediaTrackLike): Promise<void>;
  onTrackSubscribed?(handler: (track: SfuMediaTrackLike, participantIdentity: string) => void): () => void;
  getRtcStatsReport?(): Promise<RtcStatsReportView | null>;
}

export interface LiveKitLoader {
  createRoom(): LiveKitRoomLike;
}

export type LoadLiveKitFn = () => Promise<LiveKitLoader>;

interface RemoteTrackWithReceiver {
  readonly mediaStreamTrack: MediaStreamTrack;
  readonly receiver?: { playoutDelayHint?: number } | null;
}

/** Dynamically imports `livekit-client` only when LiveKit is selected (ADR D7, Section 5). */
export async function loadDefaultLiveKit(sdk?: LiveKitSdkOverride<RoomEvent>): Promise<LiveKitLoader> {
  const lk = sdk ?? (await import('livekit-client'));
  return {
    createRoom(): LiveKitRoomLike {
      const room = new lk.Room();
      let roomClosed = false;
      const onEvt = (
        ev: typeof lk.RoomEvent.Reconnecting | typeof lk.RoomEvent.Reconnected | typeof lk.RoomEvent.Disconnected,
        h: () => void,
      ) => (room.on(ev, h), () => void room.off(ev, h));
      return {
        connect: (url, token) => room.connect(url, token),
        disconnect: () => ((roomClosed = true), room.disconnect()),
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
            participant?: RemoteParticipant,
            _k?: DataPacket_Kind,
            topic?: string,
          ): void => handler(payload, topic, participant?.identity);
          room.on(lk.RoomEvent.DataReceived, listener);
          return () => void room.off(lk.RoomEvent.DataReceived, listener);
        },
        onReconnecting: (h) => onEvt(lk.RoomEvent.Reconnecting, h),
        onReconnected: (h) => onEvt(lk.RoomEvent.Reconnected, h),
        onDisconnected: (h) => onEvt(lk.RoomEvent.Disconnected, h),
        async publishTrack(track, opts) {
          const mt = asMediaStreamTrack(track);
          if (!mt) throw new Error('LiveKit publishTrack requires a MediaStreamTrack');
          const pubOpts = opts?.name ? { name: opts.name } : undefined;
          let activeTrack: SfuMediaTrackLike | null = track;
          let replaceGen = 0;
          let pub: Awaited<ReturnType<typeof room.localParticipant.publishTrack>> | undefined =
            await room.localParticipant.publishTrack(mt, pubOpts);
          return {
            get track() {
              return activeTrack;
            },
            async replaceTrack(withTrack) {
              const opGen = ++replaceGen;
              if (withTrack === null) {
                const cur = pub?.track?.mediaStreamTrack ?? asMediaStreamTrack(activeTrack ?? track);
                [activeTrack, pub] = [null, undefined];
                if (cur) await room.localParticipant.unpublishTrack(cur, false);
                return;
              }
              if (roomClosed) return;
              const next = asMediaStreamTrack(withTrack);
              if (!next) throw new Error('LiveKit replaceTrack requires a MediaStreamTrack');
              const isDropped = () => roomClosed || opGen !== replaceGen;
              if (pub?.track) await pub.track.replaceTrack(next);
              else {
                const np = await room.localParticipant.publishTrack(next, pubOpts);
                if (!isDropped()) pub = np;
              }
              if (isDropped()) {
                void room.localParticipant.unpublishTrack(next, false).catch(() => {});
                return;
              }
              activeTrack = withTrack;
            },
          };
        },
        async unpublishTrack(track) {
          const mt = asMediaStreamTrack(track);
          if (mt) await room.localParticipant.unpublishTrack(mt, false);
        },
        onTrackSubscribed(handler) {
          const listener = (t: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant): void => {
            try {
              if (typeof t.setPlayoutDelay === 'function') t.setPlayoutDelay(0);
              else if ('receiver' in t && typeof t.receiver === 'object' && t.receiver !== null) {
                // SAFETY: runtime fallback for fake tracks or SDK builds exposing `receiver` without `setPlayoutDelay`.
                const rx = (t as RemoteTrackWithReceiver).receiver;
                if (rx) rx.playoutDelayHint = 0;
              } else if (typeof pub?.track?.setPlayoutDelay === 'function') pub.track.setPlayoutDelay(0);
            } catch {
              // Ignore read-only or unsupported receiver playoutDelayHint.
            }
            handler(t.mediaStreamTrack, p.identity);
          };
          room.on(lk.RoomEvent.TrackSubscribed, listener);
          return () => void room.off(lk.RoomEvent.TrackSubscribed, listener);
        },
        getRtcStatsReport: () => ('remoteParticipants' in room ? readLiveKitRtcStats(room) : Promise.resolve(null)),
      };
    },
  };
}

export interface LiveKitAdapterOptions {
  readonly localSlot: number;
  readonly loadLiveKit?: LoadLiveKitFn;
  readonly mediaTimeoutMs?: number | undefined;
}

/** Lazy-loaded LiveKit SFU Transport Adapter (ADR v3.1 D2, D7, D8). */
export class LiveKitAdapter implements SfuTransportAdapter {
  readonly provider = 'livekit' as const;
  readonly localSlot: number;

  private readonly loadLiveKit: LoadLiveKitFn;
  private readonly mediaTimeoutMs: number;
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();
  private readonly remoteMediaHandlers = new Set<(event: SfuRemoteMediaEvent) => void>();
  private readonly publishedTracks: LiveKitPublishedEntry[] = [];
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
  private mediaPubGen = 0;
  private publishingMedia = false;
  private prevStreamSample: StreamBitrateSample | null = null;
  private readonly controlLowHandlers = new Set<() => void>();
  private readonly pendingControlChunks = new Map<string, PendingControlChunkEntry>();

  constructor(opts: LiveKitAdapterOptions) {
    this.localSlot = opts.localSlot;
    this.loadLiveKit = opts.loadLiveKit ?? loadDefaultLiveKit;
    const t = opts.mediaTimeoutMs;
    this.mediaTimeoutMs = t !== undefined && Number.isFinite(t) && t > 0 ? t : 10_000;
  }

  async connect(credentials: SfuSessionCredentials): Promise<void> {
    if (credentials.provider !== 'livekit') {
      throw new Error(`LiveKitAdapter cannot connect to provider "${credentials.provider}"`);
    }
    if (this.room) this.teardownRoom();

    const gen = ++this.connectGeneration;
    this.state = 'connecting';
    this.sessionId = credentials.sessionId;
    this.identityPrefix = extractLiveKitIdentityPrefix(credentials.token);

    let room: LiveKitRoomLike | null = null;
    try {
      const loader = await this.loadLiveKit();
      if (this.connectGeneration !== gen) return;

      room = loader.createRoom();
      this.room = room;

      this.unsubscribers = [
        room.onDataReceived((p, topic, pid) => this.handleDataReceived(p, topic, pid)),
        room.onReconnecting(() => this.state !== 'closed' && (this.state = 'reconnecting')),
        room.onReconnected(() => this.state !== 'closed' && (this.state = 'connected')),
        room.onDisconnected(() => this.state !== 'closed' && (this.state = 'disconnected')),
      ];
      if (room.onTrackSubscribed) {
        this.unsubscribers.push(
          room.onTrackSubscribed((track, id) => {
            if (this.connectGeneration === gen) emitLiveKitSubscribedTrack(this.remoteMediaHandlers, track, id);
          }),
        );
      }

      await room.connect(credentials.endpointUrl, credentials.token);
      if (this.connectGeneration !== gen) return this.teardownRoom();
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
    this.remoteMediaHandlers.clear();
    this.state = 'closed';
  }
  getControlBufferedAmount(): number {
    return this.controlInFlightBytes;
  }
  onControlBufferLow(handler: () => void): () => void {
    return (this.controlLowHandlers.add(handler), () => void this.controlLowHandlers.delete(handler));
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
    const frames = encodeLiveKitControlFrames(encodedRaw, this.localSlot, this.nextChunkMsgId & 0xffff);
    if (frames.length > 1) this.nextChunkMsgId = (this.nextChunkMsgId + 1) & 0xffff;
    for (const frame of frames) {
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
        for (const h of Array.from(this.controlLowHandlers)) h();
      });
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    return (this.inputHandlers.add(handler), () => void this.inputHandlers.delete(handler));
  }
  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    return (this.controlHandlers.add(handler), () => void this.controlHandlers.delete(handler));
  }
  switchPath(_path: TransportPath): void {}

  async publishMediaTracks(tracks: readonly SfuMediaTrackLike[]): Promise<readonly SfuPublishedTrack[]> {
    if (!this.room || this.state !== 'connected') throw new Error('LiveKitAdapter is not connected');
    if (this.publishingMedia) throw new Error('LiveKitAdapter publishMediaTracks already in progress');
    if (tracks.length === 0) return [];
    const [gen, pubGen, room] = [this.connectGeneration, ++this.mediaPubGen, this.room];
    this.publishingMedia = true;
    try {
      return await publishLiveKitMediaList(
        room,
        tracks,
        this.mediaTimeoutMs,
        () => this.connectGeneration !== gen || this.mediaPubGen !== pubGen || this.room !== room,
        this.publishedTracks,
      );
    } finally {
      if (this.mediaPubGen === pubGen) this.publishingMedia = false;
    }
  }

  unpublishMediaTracks(): Promise<void> {
    [this.mediaPubGen, this.publishingMedia] = [this.mediaPubGen + 1, false];
    const [room, gen, tracks] = [this.room, this.connectGeneration, [...this.publishedTracks]];
    this.publishedTracks.length = 0;
    return unpublishLiveKitMediaList(room, tracks, this.mediaTimeoutMs, () => this.connectGeneration !== gen);
  }

  async subscribeRemoteMedia(_pub: string, _slot: number, _tracks: readonly string[]): Promise<boolean> {
    return this.room !== null && this.state === 'connected';
  }
  onRemoteMedia(handler: (event: SfuRemoteMediaEvent) => void): () => void {
    return (this.remoteMediaHandlers.add(handler), () => void this.remoteMediaHandlers.delete(handler));
  }
  async getStreamStats(): Promise<StreamingHudStats | null> {
    if (!this.room || this.state !== 'connected' || !this.room.getRtcStatsReport) return null;
    try {
      const parsed = extractRtcStreamingStats(await this.room.getRtcStatsReport(), this.prevStreamSample);
      if (!parsed) return null;
      this.prevStreamSample = parsed.nextSample;
      return parsed.stats;
    } catch {
      return null;
    }
  }
  close(): void {
    this.disconnect();
  }
  getDiagnostics(): SfuDiagnostics {
    const open = this.room !== null && this.state === 'connected';
    return {
      provider: this.provider,
      state: this.state,
      sessionId: this.sessionId,
      inputsChannelOpen: open,
      controlChannelOpen: open,
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
    };
  }
  private teardownRoom(): void {
    [this.mediaPubGen, this.publishingMedia, this.identityPrefix, this.prevStreamSample] = [
      this.mediaPubGen + 1,
      false,
      null,
      null,
    ];
    const staleTracks = [...this.publishedTracks];
    this.publishedTracks.length = 0;
    this.pendingControlChunks.clear();
    for (const unsub of this.unsubscribers.splice(0)) unsub();
    const activeRoom = this.room;
    this.room = null;
    if (activeRoom) {
      if (activeRoom.unpublishTrack) {
        for (const t of staleTracks) {
          const cur = t.sender ? t.sender.track : t.track;
          if (cur) void activeRoom.unpublishTrack(cur).catch(() => {});
        }
      }
      void activeRoom.disconnect().catch(() => {});
    }
  }

  private handleDataReceived(payload: Uint8Array, topic: string | undefined, participantIdentity?: string): void {
    const verifiedSlot = participantIdentity !== undefined ? parseLiveKitSlotFromIdentity(participantIdentity) : null;
    if (participantIdentity !== undefined && verifiedSlot === null) return;
    if (topic === LIVEKIT_TOPIC_INPUTS) {
      if (payload.byteLength < 2) return;
      const body = payload.subarray(1);
      if (
        verifiedSlot !== null &&
        body.byteLength >= 16 &&
        body[0] === 0x4b &&
        body[1] === 0x4e &&
        ((body[3] ?? 0) & 0x03) !== verifiedSlot
      ) {
        return;
      }
      this.bytesReceived += payload.byteLength;
      const fromSlot = verifiedSlot ?? (payload[0] ?? 0) & 0x03;
      for (const handler of this.inputHandlers) handler(fromSlot, body);
      return;
    }

    if (topic === LIVEKIT_TOPIC_CONTROL) {
      this.bytesReceived += payload.byteLength;
      const assembled = reassembleLiveKitControlChunk(this.pendingControlChunks, payload, verifiedSlot);
      if (!assembled) return;
      try {
        const text = this.decoder.decode(assembled);
        const checked = ControlEnvelopeSchema.safeParse(JSON.parse(text));
        if (!checked.success) return;
        const fromSlot = verifiedSlot ?? checked.data.fromSlot;
        for (const handler of this.controlHandlers) handler(fromSlot, checked.data.message);
      } catch {
        // Ignore malformed control payloads safely.
      }
    }
  }
}
