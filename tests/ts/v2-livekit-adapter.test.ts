import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { decodeControlEnvelope, encodeControlEnvelope } from '../../shared/protocol/control-codec.ts';
import { INPUT_WIRE_VERSION } from '../../shared/constants.ts';
import { encodeInputPacket, NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import {
  LIVEKIT_TOPIC_CONTROL,
  LIVEKIT_TOPIC_INPUTS,
  LiveKitAdapter,
  loadDefaultLiveKit,
  type LiveKitDataHandler,
  type LiveKitLoader,
  type LiveKitPublishOptions,
  type LiveKitRoomLike,
} from '../../web/transport/livekit-adapter.ts';
import type { SfuMediaTrackLike, SfuRemoteMediaEvent } from '../../web/transport/sfu-adapter.ts';

interface FakePublishedPacket {
  readonly payload: Uint8Array;
  readonly options: LiveKitPublishOptions;
}

class FakeLiveKitRoom implements LiveKitRoomLike {
  readonly published: FakePublishedPacket[] = [];
  readonly connectCalls: Array<{ readonly url: string; readonly token: string }> = [];
  disconnectCalls = 0;
  readonly dataHandlers = new Set<LiveKitDataHandler>();
  readonly reconnectingHandlers = new Set<() => void>();
  readonly reconnectedHandlers = new Set<() => void>();
  readonly disconnectedHandlers = new Set<() => void>();
  readonly publishedTracks: Array<{ readonly track: SfuMediaTrackLike; readonly name: string | undefined }> = [];
  readonly unpublishedTrackIds: Array<string | undefined> = [];
  readonly trackSubHandlers = new Set<(track: SfuMediaTrackLike, identity: string) => void>();
  onPublishTrackHook: (() => Promise<void>) | null = null;

  async connect(url: string, token: string): Promise<void> {
    this.connectCalls.push({ url, token });
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
  }

  async publishData(payload: Uint8Array<ArrayBuffer>, options: LiveKitPublishOptions): Promise<void> {
    this.published.push({ payload: new Uint8Array(payload), options });
  }

  onDataReceived(handler: LiveKitDataHandler): () => void {
    this.dataHandlers.add(handler);
    return () => {
      this.dataHandlers.delete(handler);
    };
  }

  onReconnecting(handler: () => void): () => void {
    this.reconnectingHandlers.add(handler);
    return () => {
      this.reconnectingHandlers.delete(handler);
    };
  }

  onReconnected(handler: () => void): () => void {
    this.reconnectedHandlers.add(handler);
    return () => {
      this.reconnectedHandlers.delete(handler);
    };
  }

  onDisconnected(handler: () => void): () => void {
    this.disconnectedHandlers.add(handler);
    return () => {
      this.disconnectedHandlers.delete(handler);
    };
  }

  emitData(payload: Uint8Array, topic: string | undefined, participantIdentity?: string): void {
    for (const h of this.dataHandlers) {
      h(payload, topic, participantIdentity);
    }
  }

  emitReconnecting(): void {
    for (const h of this.reconnectingHandlers) h();
  }

  emitReconnected(): void {
    for (const h of this.reconnectedHandlers) h();
  }

  emitDisconnected(): void {
    for (const h of this.disconnectedHandlers) h();
  }

  replaceTrackHang = false;
  onReplaceTrackHook: (() => Promise<void>) | null = null;
  async publishTrack(track: SfuMediaTrackLike, opts?: { readonly name?: string }) {
    if (this.onPublishTrackHook) await this.onPublishTrackHook();
    this.publishedTracks.push({ track, name: opts?.name });
    let cur: SfuMediaTrackLike | null = track;
    return {
      get track() {
        return cur;
      },
      replaceTrack: async (next: SfuMediaTrackLike | null) => {
        if (this.replaceTrackHang) return new Promise<void>(() => {});
        if (next !== null && this.onReplaceTrackHook) await this.onReplaceTrackHook();
        if (next === null) {
          const prev = cur;
          cur = null;
          if (prev) this.unpublishedTrackIds.push(prev.id);
          return;
        }
        if (cur === null) this.publishedTracks.push({ track: next, name: opts?.name });
        cur = next;
      },
    };
  }

  async unpublishTrack(track: SfuMediaTrackLike): Promise<void> {
    this.unpublishedTrackIds.push(track.id);
  }

  onTrackSubscribed(handler: (track: SfuMediaTrackLike, identity: string) => void): () => void {
    this.trackSubHandlers.add(handler);
    return () => void this.trackSubHandlers.delete(handler);
  }

  emitTrackSubscribed(track: SfuMediaTrackLike, identity: string): void {
    for (const h of this.trackSubHandlers) h(track, identity);
  }
}

describe('LiveKitAdapter (lazy SDK loading, lossy inputs, reliable control, cleanup)', () => {
  it('does NOT invoke loader on construction and lazy-loads only on connect()', async () => {
    let loaderCalls = 0;
    const fakeRoom = new FakeLiveKitRoom();
    const loader: LiveKitLoader = { createRoom: () => fakeRoom };

    const adapter = new LiveKitAdapter({
      localSlot: 2,
      loadLiveKit: async () => {
        loaderCalls += 1;
        return loader;
      },
    });

    assert.equal(adapter.provider, 'livekit');
    assert.equal(adapter.getState(), 'disconnected');
    assert.equal(adapter.getActivePath(), 'sfu');
    assert.equal(loaderCalls, 0);

    // Reject wrong provider without invoking loader
    await assert.rejects(
      () =>
        adapter.connect({
          provider: 'cloudflare-realtime',
          endpointUrl: 'https://rtc.live.cloudflare.com',
          sessionId: 'wrong-provider',
          token: 'tok',
          role: 'player',
          expiresAtMs: Date.now() + 60_000,
        }),
      /cannot connect to provider/,
    );
    assert.equal(loaderCalls, 0);

    // Connect with livekit credentials -> lazy loads once
    await adapter.connect({
      provider: 'livekit',
      endpointUrl: 'wss://livekit.example.test',
      sessionId: 'lk-room-1',
      token: 'lk-jwt-token',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });

    assert.equal(loaderCalls, 1);
    assert.equal(adapter.getState(), 'connected');
    assert.deepEqual(fakeRoom.connectCalls, [{ url: 'wss://livekit.example.test', token: 'lk-jwt-token' }]);
    assert.equal(adapter.getDiagnostics().sessionId, 'lk-room-1');
    assert.equal(adapter.getDiagnostics().inputsChannelOpen, true);
    assert.equal(adapter.getDiagnostics().controlChannelOpen, true);

    adapter.close();
  });

  it('routes binary inputs lossily and Zod-validated JSON controls reliably', async () => {
    const fakeRoom = new FakeLiveKitRoom();
    const adapter = new LiveKitAdapter({
      localSlot: 1,
      loadLiveKit: async () => ({ createRoom: () => fakeRoom }),
    });

    await adapter.connect({
      provider: 'livekit',
      endpointUrl: 'wss://livekit.example.test',
      sessionId: 'lk-room-2',
      token: 'tok-2',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });

    const receivedInputs: Array<{ readonly slot: number; readonly bytes: number[] }> = [];
    const receivedControls: Array<{ readonly slot: number; readonly msg: ControlMessage }> = [];

    adapter.onInputs((slot, payload) => {
      receivedInputs.push({ slot, bytes: [...payload] });
    });
    adapter.onControl((slot, msg) => {
      receivedControls.push({ slot, msg });
    });

    // Outbound binary input -> reliable: false, topic: 'inputs', prefixed with localSlot
    adapter.sendInputs(new Uint8Array([0xaa, 0xbb, 0xcc]));
    assert.equal(fakeRoom.published.length, 1);
    const inputPkt = fakeRoom.published[0];
    assert.ok(inputPkt);
    assert.deepEqual(inputPkt.options, { reliable: false, topic: LIVEKIT_TOPIC_INPUTS });
    assert.deepEqual([...inputPkt.payload], [1, 0xaa, 0xbb, 0xcc]);

    // Outbound control message -> reliable: true, topic: 'control'
    const resyncMsg: ControlMessage = {
      type: 'manual-resync-request',
      attemptId: 4,
      requesterSlot: 1,
      reason: 'user-opt-in',
    };
    adapter.sendControl(resyncMsg);
    assert.equal(fakeRoom.published.length, 2);
    const controlPkt = fakeRoom.published[1];
    assert.ok(controlPkt);
    assert.deepEqual(controlPkt.options, { reliable: true, topic: LIVEKIT_TOPIC_CONTROL });
    const decodedEnvelope = decodeControlEnvelope(controlPkt.payload);
    assert.deepEqual(decodedEnvelope, { fromSlot: 1, message: resyncMsg });

    // Inbound binary input from slot 3
    fakeRoom.emitData(new Uint8Array([3, 10, 20, 30]), LIVEKIT_TOPIC_INPUTS);
    assert.deepEqual(receivedInputs, [{ slot: 3, bytes: [10, 20, 30] }]);

    // Inbound valid control envelope
    const validCtrlBytes = new TextEncoder().encode(
      JSON.stringify({
        fromSlot: 0,
        message: {
          type: 'gap-ask',
          attemptId: 4,
          targetSlot: 1,
          fromFrame: 100,
          toFrame: 105,
        },
      }),
    );
    fakeRoom.emitData(validCtrlBytes, LIVEKIT_TOPIC_CONTROL);
    assert.equal(receivedControls.length, 1);
    assert.equal(receivedControls[0]?.slot, 0);
    assert.equal(receivedControls[0]?.msg.type, 'gap-ask');

    // Inbound binary control envelope (Wire v3)
    const binaryCtrlBytes = encodeControlEnvelope(2, {
      type: 'confirmed-hash',
      attemptId: 4,
      slot: 2,
      frame: 120,
      rdramHash: 0x11223344,
      cpuHash: 0x55667788,
    });
    fakeRoom.emitData(binaryCtrlBytes, LIVEKIT_TOPIC_CONTROL);
    assert.equal(receivedControls.length, 2);
    assert.equal(receivedControls[1]?.slot, 2);
    assert.equal(receivedControls[1]?.msg.type, 'confirmed-hash');

    // Malformed / invalid schema control packet must be ignored safely without throwing
    fakeRoom.emitData(new TextEncoder().encode('not-json'), LIVEKIT_TOPIC_CONTROL);
    fakeRoom.emitData(
      new TextEncoder().encode(JSON.stringify({ fromSlot: 0, message: { type: 'unknown-op', extra: 1 } })),
      LIVEKIT_TOPIC_CONTROL,
    );
    assert.equal(receivedControls.length, 2);

    // Truncated input packet (< 2 bytes) ignored safely
    fakeRoom.emitData(new Uint8Array([0]), LIVEKIT_TOPIC_INPUTS);
    assert.equal(receivedInputs.length, 1);

    // Diagnostics track bytes sent & received
    const diag = adapter.getDiagnostics();
    assert.ok(diag.bytesSent > 0);
    assert.ok(diag.bytesReceived > 0);

    // State lifecycle transitions + full listener cleanup on disconnect/close
    fakeRoom.emitReconnecting();
    assert.equal(adapter.getState(), 'reconnecting');
    fakeRoom.emitReconnected();
    assert.equal(adapter.getState(), 'connected');

    adapter.disconnect();
    assert.equal(adapter.getState(), 'closed');
    assert.equal(fakeRoom.disconnectCalls, 1);
    assert.equal(fakeRoom.dataHandlers.size, 0);
    assert.equal(fakeRoom.reconnectingHandlers.size, 0);
    assert.equal(fakeRoom.reconnectedHandlers.size, 0);
    assert.equal(fakeRoom.disconnectedHandlers.size, 0);
    assert.equal(adapter.getDiagnostics().inputsChannelOpen, false);
    assert.equal(adapter.getDiagnostics().controlChannelOpen, false);

    // Sending after close is a clean no-op
    adapter.sendInputs(new Uint8Array([1, 2]));
    adapter.sendControl(resyncMsg);
    assert.equal(fakeRoom.published.length, 2);
  });

  it('cancels pending LiveKit connect cleanly if closed mid-connection and binds DeferredSfuTransport to assigned slot', async () => {
    const fakeRoom = new FakeLiveKitRoom();
    let resolveLoader!: (loader: LiveKitLoader) => void;
    const loaderPromise = new Promise<LiveKitLoader>((r) => {
      resolveLoader = r;
    });

    const adapter = new LiveKitAdapter({
      localSlot: 2,
      loadLiveKit: () => loaderPromise,
    });

    const pendingConnect = adapter.connect({
      provider: 'livekit',
      endpointUrl: 'wss://livekit.example.test',
      sessionId: 'lk-cancel',
      token: 'tok-cancel',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });

    // Close before loader resolves -> continuation must NOT flip back to connected or create room
    adapter.close();
    resolveLoader({ createRoom: () => fakeRoom });
    await pendingConnect;
    assert.equal(adapter.getState(), 'closed');
    assert.equal(fakeRoom.connectCalls.length, 0);

    // DeferredSfuTransport binds concrete adapter to authoritative seat slot (e.g. slot 3)
    const deferred = new DeferredSfuTransport();
    const roomSlot3 = new FakeLiveKitRoom();
    const connected = await deferred.attachAndConnect(
      3,
      {
        provider: 'livekit',
        endpointUrl: 'wss://livekit.example.test',
        sessionId: 'lk-slot-3',
        token: 'tok-3',
        role: 'player',
        expiresAtMs: Date.now() + 60_000,
      },
      async (_provider, slot) =>
        new LiveKitAdapter({
          localSlot: slot,
          loadLiveKit: async () => ({ createRoom: () => roomSlot3 }),
        }),
    );
    assert.equal(connected, true);
    assert.equal(deferred.localSlot, 3);
    assert.equal(deferred.isConnected(), true);
    deferred.sendInputs(new Uint8Array([0xde, 0xad]));
    assert.equal(roomSlot3.published[0]?.payload[0], 3);
    deferred.close();
  });

  it('publishes, unpublishes, races cleanly, subscribes remote media tracks, and keeps livekit-client lazy', async () => {
    const mkTrack = (kind: 'video' | 'audio', id: string) => {
      const rec = {
        id,
        kind,
        readyState: 'live',
        enabled: true,
        stopped: false,
        stop: () => void (rec.stopped = true),
      };
      return rec;
    };
    const room = new FakeLiveKitRoom();
    const adapter = new LiveKitAdapter({
      localSlot: 0,
      mediaTimeoutMs: 25,
      loadLiveKit: async () => ({ createRoom: () => room }),
    });
    const remoteEvents: SfuRemoteMediaEvent[] = [];
    adapter.onRemoteMedia((ev) => remoteEvents.push(ev));
    const hostSub = btoa(JSON.stringify({ sub: 'RM1:1:0:host' }))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
    await adapter.connect({
      provider: 'livekit',
      endpointUrl: 'wss://lk.test',
      sessionId: 'lk-m',
      token: `h.${hostSub}.s`,
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });
    const [inBound, ctrlBound]: [Array<{ slot: number }>, Array<{ slot: number }>] = [[], []];
    adapter.onInputs((slot) => inBound.push({ slot }));
    adapter.onControl((slot) => ctrlBound.push({ slot }));
    room.emitData(new Uint8Array([0, 9, 8]), LIVEKIT_TOPIC_INPUTS, 'RM1:1:2:host');
    room.emitData(new Uint8Array([1, 9, 8]), LIVEKIT_TOPIC_INPUTS, 'unknown-intruder');
    // Wire v3 spoof check: slot 3 inside packet body sent by slot 2 identity must be rejected; slot 2 accepted.
    const spoofedV3 = encodeInputPacket({
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: 3,
      startFrame: 0,
      ackFrame: -1,
      frames: [NEUTRAL_INPUT],
    });
    const spoofedV3Framed = new Uint8Array(1 + spoofedV3.byteLength);
    spoofedV3Framed[0] = 2;
    spoofedV3Framed.set(spoofedV3, 1);
    room.emitData(spoofedV3Framed, LIVEKIT_TOPIC_INPUTS, 'RM1:1:2:host');
    const validV3 = encodeInputPacket({
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: 2,
      startFrame: 0,
      ackFrame: -1,
      frames: [NEUTRAL_INPUT],
    });
    const validV3Framed = new Uint8Array(1 + validV3.byteLength);
    validV3Framed[0] = 2;
    validV3Framed.set(validV3, 1);
    room.emitData(validV3Framed, LIVEKIT_TOPIC_INPUTS, 'RM1:1:2:host');
    const ctrlSpoof = new TextEncoder().encode(
      JSON.stringify({
        fromSlot: 0,
        message: { type: 'manual-resync-request', attemptId: 1, requesterSlot: 3, reason: 'user-opt-in' },
      }),
    );
    room.emitData(ctrlSpoof, LIVEKIT_TOPIC_CONTROL, 'RM1:1:3:player');
    assert.equal(inBound.map((x) => x.slot).join() === '2,2' && ctrlBound.map((x) => x.slot).join() === '3', true);
    adapter.sendControl(
      {
        type: 'rtc-signal',
        attemptId: 1,
        epoch: 1,
        probeGeneration: 1,
        fromSlot: 0,
        targetSlot: 1,
        signal: { kind: 'offer', sdp: 'v=0' },
      },
      1,
    );
    assert.deepEqual(room.published.at(-1)?.options.destinationIdentities, ['RM1:1:1:player']);
    const [v1, a1, v2] = [mkTrack('video', 'lk-v1'), mkTrack('audio', 'lk-a1'), mkTrack('video', 'lk-v2')];
    const pub = await adapter.publishMediaTracks([v1, a1]);
    assert.equal(pub.map((p) => `${p.kind}:${p.trackName}`).join(), 'video:kaillera-video,audio:kaillera-audio');
    await pub[0]?.sender?.replaceTrack(null);
    const getT0 = () => pub[0]?.sender?.track ?? null;
    assert.equal(getT0(), null);
    await pub[0]?.sender?.replaceTrack(v2);
    assert.equal(getT0()?.id, 'lk-v2');
    assert.equal(
      room.publishedTracks.map((t) => `${t.track.id}:${t.name}`).join(),
      'lk-v1:kaillera-video,lk-a1:kaillera-audio,lk-v2:kaillera-video',
    );
    assert.equal(await adapter.subscribeRemoteMedia('RM1:1:2:player', 2, ['kaillera-video']), true);
    room.emitTrackSubscribed(mkTrack('video', 'rk-host'), 'RM1:1:0:host');
    room.emitTrackSubscribed(mkTrack('video', 'rk-2'), 'RM1:1:2:player');
    room.emitTrackSubscribed(mkTrack('audio', 'rk-1'), 'RM1:1:1:spectator');
    assert.equal(
      remoteEvents.map((e) => `${e.slot}:${e.sessionId}:${e.track.id}:${e.stream}`).join(),
      '0:RM1:1:0:host:rk-host:null,2:RM1:1:2:player:rk-2:null,1:RM1:1:1:spectator:rk-1:null',
    );
    room.replaceTrackHang = true;
    await assert.rejects(() => pub[0]!.sender!.replaceTrack(v1), /timed out/);
    room.replaceTrackHang = false;
    await adapter.unpublishMediaTracks();
    assert.deepEqual(room.unpublishedTrackIds, ['lk-v1', 'lk-v2', 'lk-a1']);
    let releasePub = () => {};
    let rejectPub = (_e: Error) => {};
    room.onPublishTrackHook = () => new Promise<void>((r, rej) => ([releasePub, rejectPub] = [r, rej]));
    const timeoutTrack = mkTrack('video', 'lk-timeout');
    await assert.rejects(() => adapter.publishMediaTracks([timeoutTrack]), /timed out/);
    assert.equal(timeoutTrack.stopped, true);
    rejectPub(new Error('late publish failure'));
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    const raceTrack = mkTrack('video', 'lk-race');
    const pendingPub = adapter.publishMediaTracks([raceTrack]);
    await assert.rejects(() => adapter.publishMediaTracks([mkTrack('audio', 'lk-dup')]), /already in progress/);
    await adapter.unpublishMediaTracks();
    releasePub();
    assert.equal(
      (await pendingPub).length === 0 && raceTrack.stopped && room.unpublishedTrackIds.includes('lk-race'),
      true,
    );
    room.onPublishTrackHook = null;
    const pubLive = await adapter.publishMediaTracks([mkTrack('video', 'lk-keep')]);
    let releaseReplace = () => {};
    room.onReplaceTrackHook = () => new Promise<void>((r) => (releaseReplace = r));
    const repNullRace = pubLive[0]!.sender!.replaceTrack(mkTrack('video', 'lk-abandoned'));
    await pubLive[0]!.sender!.replaceTrack(null);
    releaseReplace();
    await repNullRace;
    assert.equal(pubLive[0]!.sender!.track === null && room.unpublishedTrackIds.includes('lk-abandoned'), true);
    const repDisconnectRace = pubLive[0]!.sender!.replaceTrack(mkTrack('video', 'lk-after-dc'));
    adapter.disconnect();
    releaseReplace();
    await repDisconnectRace;
    assert.equal(room.unpublishedTrackIds.includes('lk-after-dc'), true);
    await pubLive[0]!.sender!.replaceTrack(mkTrack('video', 'lk-post-dc'));
    assert.equal(
      room.publishedTracks.some((t) => t.track.id === 'lk-post-dc'),
      false,
    );
    assert.equal(room.trackSubHandlers.size === 0 && room.unpublishedTrackIds.includes('lk-keep'), true);
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const lkSrc = readFileSync(resolve(root, 'web/transport/livekit-adapter.ts'), 'utf8');
    assert.equal(
      !/import\s+(?!type\b)[^;]*livekit-client/.test(lkSrc) &&
        /await\s+import\(\s*['"]livekit-client['"]\s*\)/.test(lkSrc),
      true,
    );
    assert.equal(
      readFileSync(resolve(root, 'web/transport/livekit-control-chunks.ts'), 'utf8').includes('livekit-client'),
      false,
    );
  });

  it('loadDefaultLiveKit unpublishes with stopOnUnpublish=false across replaceTrack and unpublishMediaTracks', async () => {
    class FakeMst {
      kind = 'video';
      readyState = 'live';
      enabled = true;
      stop = () => void (this.readyState = 'ended');
    }
    const orig = Object.getOwnPropertyDescriptor(globalThis, 'MediaStreamTrack');
    Object.defineProperty(globalThis, 'MediaStreamTrack', { configurable: true, writable: true, value: FakeMst });
    try {
      const stops: boolean[] = [];
      const [pubTracks, rtTracks]: [object[], object[]] = [[], []];
      let [release, hook]: [() => void, (() => Promise<void>) | null] = [() => {}, null];
      const noop = async () => {};
      const handlers = new Map<string, (...args: never[]) => void>();
      const rt = async (x: MediaStreamTrack) => (hook && (await hook()), rtTracks.push(x), { mediaStreamTrack: x });
      const pubT = async (mt: MediaStreamTrack) => (
        pubTracks.push(mt),
        { track: { mediaStreamTrack: mt, replaceTrack: rt } }
      );
      const unpub = async (mt: MediaStreamTrack, s = true) => (stops.push(s), s !== false && mt.stop(), undefined);
      class FakeSdkRoom {
        connect = noop;
        disconnect = noop;
        on = (e: string, h: (...args: never[]) => void) => void handlers.set(e, h);
        off = (e: string) => void handlers.delete(e);
        localParticipant = { publishData: noop, publishTrack: pubT, unpublishTrack: unpub };
      }
      const { RoomEvent } = await import('livekit-client');
      const loadLiveKit = () => loadDefaultLiveKit({ Room: FakeSdkRoom, RoomEvent });
      const adapter = new LiveKitAdapter({ localSlot: 0, loadLiveKit, mediaTimeoutMs: 15 });
      const c1 = { provider: 'livekit' as const, endpointUrl: 'wss://lk.test', sessionId: 's1' };
      await adapter.connect({ ...c1, token: 'h.e30=.s', role: 'player', expiresAtMs: 9e12 });
      const subFn = handlers.get(RoomEvent.TrackSubscribed);
      assert.ok(subFn);
      let setDelayVal = -1;
      const rxFallback = { playoutDelayHint: 0.4 };
      interface FakeSubTrack {
        mediaStreamTrack: FakeMst;
        setPlayoutDelay?: (s: number) => void;
        receiver?: { playoutDelayHint?: number };
      }
      interface FakeSubPub {
        track?: FakeSubTrack;
      }
      interface FakeSubPart {
        identity: string;
      }
      const remoteTracks: unknown[] = [];
      adapter.onRemoteMedia((ev) => void remoteTracks.push(ev.track));
      // SAFETY: test invokes the TrackSubscribed handler registered by loadDefaultLiveKit with fake track/pub/participant.
      const emitSub = subFn as (t: FakeSubTrack, pub: FakeSubPub, p: FakeSubPart) => void;
      emitSub(
        { mediaStreamTrack: new FakeMst(), setPlayoutDelay: (s: number) => void (setDelayVal = s) },
        {},
        { identity: 'RM1:1:0:host' },
      );
      emitSub({ mediaStreamTrack: new FakeMst(), receiver: rxFallback }, {}, { identity: 'RM1:1:0:host' });
      const frozenRx = Object.freeze({ playoutDelayHint: 0.4 });
      const getterRx = {
        get playoutDelayHint() {
          return 0.4;
        },
      };
      emitSub({ mediaStreamTrack: new FakeMst(), receiver: frozenRx }, {}, { identity: 'RM1:1:0:host' });
      emitSub({ mediaStreamTrack: new FakeMst(), receiver: getterRx }, {}, { identity: 'RM1:1:0:host' });
      assert.deepEqual(
        [
          setDelayVal,
          rxFallback.playoutDelayHint,
          frozenRx.playoutDelayHint,
          getterRx.playoutDelayHint,
          remoteTracks.length,
        ],
        [0, 0, 0.4, 0.4, 4],
      );
      const [v1, a1, v2, vLate, vNext] = [
        new FakeMst(),
        Object.assign(new FakeMst(), { kind: 'audio' }),
        new FakeMst(),
        new FakeMst(),
        new FakeMst(),
      ];
      const pub = await adapter.publishMediaTracks([v1, a1]);
      hook = () => new Promise<void>((r) => (release = r));
      const race = pub[0]!.sender!.replaceTrack(v2);
      await pub[0]!.sender!.replaceTrack(null);
      hook = null;
      await (release(), race);
      await pub[0]!.sender!.replaceTrack(v2);
      hook = () => new Promise<void>((r) => (release = r));
      // Timed-out replaceTrack resolving late clears cached pub so the next replaceTrack republishes rather than replacing an unpublished pub.
      await assert.rejects(() => pub[0]!.sender!.replaceTrack(vLate), /timed out/);
      hook = null;
      release();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      await pub[0]!.sender!.replaceTrack(vNext);
      assert.equal(pub[0]!.sender!.track === vNext && pubTracks.includes(vNext) && !rtTracks.includes(vNext), true);
      await adapter.unpublishMediaTracks();
      assert([v1, a1, v2, vNext].every((t) => t.readyState === 'live') && stops.every((s) => !s));
    } finally {
      if (orig) Object.defineProperty(globalThis, 'MediaStreamTrack', orig);
      else Reflect.deleteProperty(globalThis, 'MediaStreamTrack');
    }
  });
});
