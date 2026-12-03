import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import {
  LIVEKIT_TOPIC_CONTROL,
  LIVEKIT_TOPIC_INPUTS,
  LiveKitAdapter,
  type LiveKitDataHandler,
  type LiveKitLoader,
  type LiveKitPublishOptions,
  type LiveKitRoomLike,
} from '../../web/transport/livekit-adapter.ts';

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

  emitData(payload: Uint8Array, topic: string | undefined): void {
    for (const h of this.dataHandlers) {
      h(payload, topic);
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
    const decodedEnvelope = JSON.parse(new TextDecoder().decode(controlPkt.payload));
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

    // Malformed / invalid schema control packet must be ignored safely without throwing
    fakeRoom.emitData(new TextEncoder().encode('not-json'), LIVEKIT_TOPIC_CONTROL);
    fakeRoom.emitData(
      new TextEncoder().encode(JSON.stringify({ fromSlot: 0, message: { type: 'unknown-op', extra: 1 } })),
      LIVEKIT_TOPIC_CONTROL,
    );
    assert.equal(receivedControls.length, 1);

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
});
