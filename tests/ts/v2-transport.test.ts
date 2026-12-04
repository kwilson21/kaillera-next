import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { ClientWsMessageSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import {
  CfRealtimeAdapter,
  type MinimalDataChannel,
  type MinimalPeerConnection,
} from '../../web/transport/cf-realtime-adapter.ts';
import {
  DIRECT_CONNECT_DEADLINE_MS,
  DualPathTransport,
  isDirectFastPathAllowed,
  type FallbackReason,
} from '../../web/transport/dual-path.ts';
import {
  computeSha256Hex,
  ResumableTransferReceiver,
  ResumableTransferSender,
} from '../../web/transport/resumable-transfer.ts';
import { RoomWsClient, WS_CLOSE_SERVICE_RESTART, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';

function makeRoomView(roomVersion: number): RoomView {
  return {
    roomId: 'TEST01',
    roomVersion,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p1',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    seats: Array.from({ length: 4 }, (_, slot) => ({
      slot,
      pid: slot === 0 ? 'p1' : null,
      name: slot === 0 ? 'Alice' : null,
      seatGeneration: slot === 0 ? 1 : 0,
      connected: slot === 0,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: slot === 0,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state: 'lobby',
  };
}

describe('DualPathTransport (D8/D9 SFU-only privacy gate & bounded fallback)', () => {
  it('enforces direct fast-path policy: only 2P when BOTH peers allow direct', () => {
    assert.equal(
      isDirectFastPathAllowed({ activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false }),
      true,
    );
    assert.equal(
      isDirectFastPathAllowed({ activeSlotCount: 2, localSfuOnlyPreferred: true, remoteSfuOnlyPreferred: false }),
      false,
    );
    assert.equal(
      isDirectFastPathAllowed({ activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: true }),
      false,
    );
    assert.equal(
      isDirectFastPathAllowed({ activeSlotCount: 3, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false }),
      false,
    );
  });

  it('promotes to direct-1v1 within deadline and falls back to SFU on timeout or policy flip', () => {
    const sfuNet = new LocalFakeNetwork(1, { baseLatencyFrames: 2, jitterFrames: 0, lossRate: 0 });
    const directNet = new LocalFakeNetwork(2, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
    const fallbacks: FallbackReason[] = [];

    const dual = new DualPathTransport({
      localSlot: 0,
      sfu: sfuNet.createPeer(0),
      direct: directNet.createPeer(0),
      policy: { activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
      onFallback: (r) => fallbacks.push(r),
    });

    assert.equal(dual.beginDirectProbe(1000), true);
    assert.equal(dual.markDirectConnected(2000), true);
    assert.equal(dual.getActivePath(), 'direct-1v1');

    // Flip remote peer to sfuOnlyPreferred -> immediate fallback
    dual.updatePolicy({ activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: true });
    assert.equal(dual.getActivePath(), 'sfu');
    assert.equal(fallbacks[fallbacks.length - 1], 'policy-sfu-only');

    // Re-allow direct, then simulate ICE probe timeout > 4000 ms
    dual.updatePolicy({ activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false });
    assert.equal(dual.beginDirectProbe(5000), true);
    assert.equal(dual.evaluateHealth(5000 + DIRECT_CONNECT_DEADLINE_MS + 1, 1), 'sfu');
    assert.equal(fallbacks[fallbacks.length - 1], 'direct-connect-timeout');

    // Late markDirectConnected callback after probe timeout MUST be rejected
    assert.equal(dual.markDirectConnected(5000 + DIRECT_CONNECT_DEADLINE_MS + 50), false);
    assert.equal(dual.getActivePath(), 'sfu');
    dual.close();
  });

  it('keeps reliable control traffic pinned to SFU while routing inputs over direct-1v1', () => {
    const sfuNet = new LocalFakeNetwork(1, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const directNet = new LocalFakeNetwork(2, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const sfuPeer0 = sfuNet.createPeer(0);
    const sfuPeer1 = sfuNet.createPeer(1);
    const directPeer0 = directNet.createPeer(0);
    const directPeer1 = directNet.createPeer(1);

    const sfuControls: ControlMessage[] = [];
    const directControls: ControlMessage[] = [];
    const directInputs: Uint8Array[] = [];
    sfuPeer1.onControl((_slot, msg) => sfuControls.push(msg));
    directPeer1.onControl((_slot, msg) => directControls.push(msg));
    directPeer1.onInputs((_slot, payload) => directInputs.push(payload));

    const dual = new DualPathTransport({
      localSlot: 0,
      sfu: sfuPeer0,
      direct: directPeer0,
      policy: { activeSlotCount: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
    });

    assert.equal(dual.beginDirectProbe(100), true);
    assert.equal(dual.markDirectConnected(200), true);
    assert.equal(dual.getActivePath(), 'direct-1v1');

    dual.sendInputs(new Uint8Array([1, 2, 3]), 1);
    dual.sendControl({ type: 'manual-resync-request', attemptId: 1, requesterSlot: 0, reason: 'user-opt-in' }, 1);
    sfuNet.stepNetwork();
    directNet.stepNetwork();

    assert.equal(directInputs.length, 1);
    assert.equal(sfuControls.length, 1);
    assert.equal(directControls.length, 0);
    dual.close();
  });
});

describe('ResumableTransferSender & Receiver (D9/D18)', () => {
  it('handles bufferedAmount backpressure, disconnect resume, and SHA-256 verification', async () => {
    const payload = new Uint8Array(40_000);
    for (let i = 0; i < payload.byteLength; i += 1) payload[i] = (i * 31) & 0xff;
    const sha = await computeSha256Hex(payload);

    let simulatedBuffered = 0;
    const wireQueue: ControlMessage[] = [];

    const sender = new ResumableTransferSender({
      transferId: 'xfer-1',
      attemptId: 1,
      recipientSlot: 1,
      payload,
      payloadSha256: sha,
      chunkBytes: 8192,
      highWaterBytes: 16_384,
      sink: {
        getBufferedAmount: () => simulatedBuffered,
        sendControl: (msg) => {
          wireQueue.push(msg);
          simulatedBuffered += 8192;
        },
      },
    });

    const receiver = new ResumableTransferReceiver({
      transferId: 'xfer-1',
      totalBytes: payload.byteLength,
      expectedSha256: sha,
    });

    // First pump stops at high-water mark (2 chunks = 16384 B)
    const p1 = sender.pump();
    assert.equal(p1.pausedForBackpressure, true);
    assert.equal(p1.bytesSent, 16_384);

    // Deliver ONLY the first chunk, simulate disconnect dropping chunk 2
    const firstMsg = wireQueue.shift();
    assert.ok(firstMsg);
    const r1 = await receiver.ingest(firstMsg);
    assert.equal(r1.status, 'in-progress');
    assert.equal(receiver.getNextExpectedOffset(), 8192);
    wireQueue.length = 0;

    // Rewind sender to receiver's exact offset and drain with cleared buffer
    sender.rewindToOffset(receiver.getNextExpectedOffset());
    simulatedBuffered = 0;
    const p2 = sender.pump();
    assert.equal(p2.pausedForBackpressure, true); // hits 16384 again

    // Drain remaining chunks
    while (!sender.getProgress().complete) {
      simulatedBuffered = 0;
      sender.pump();
    }

    let finalResult = r1;
    for (const msg of wireQueue) {
      finalResult = await receiver.ingest(msg);
    }
    assert.equal(finalResult.status, 'complete');
    assert.ok(finalResult.payload);
    assert.deepEqual(finalResult.payload, payload);
  });

  it('cancels cleanly on rom-changed and catches SHA-256 corruption', async () => {
    const payload = new Uint8Array(4096).fill(0x5a);
    const sent: ControlMessage[] = [];
    const sender = new ResumableTransferSender({
      transferId: 'xfer-cancel',
      attemptId: 2,
      recipientSlot: 1,
      payload,
      payloadSha256: '0'.repeat(64), // wrong sha
      sink: {
        getBufferedAmount: () => 0,
        sendControl: (msg) => sent.push(msg),
      },
    });

    sender.cancel('rom-changed');
    assert.equal(sender.getProgress().cancelled, true);

    const rxCancel = new ResumableTransferReceiver({
      transferId: 'xfer-cancel',
      totalBytes: payload.byteLength,
      expectedSha256: '0'.repeat(64),
    });
    const cancelMsg = sent[0];
    assert.ok(cancelMsg);
    const res = await rxCancel.ingest(cancelMsg);
    assert.equal(res.status, 'cancelled');
    assert.equal(res.cancelReason, 'rom-changed');

    // Corruption test
    const badSent: ControlMessage[] = [];
    const badSender = new ResumableTransferSender({
      transferId: 'xfer-bad',
      attemptId: 2,
      recipientSlot: 1,
      payload,
      payloadSha256: 'f'.repeat(64),
      sink: { getBufferedAmount: () => 0, sendControl: (m) => badSent.push(m) },
    });
    badSender.pump();
    const rxBad = new ResumableTransferReceiver({
      transferId: 'xfer-bad',
      totalBytes: payload.byteLength,
      expectedSha256: 'f'.repeat(64),
    });
    const badChunk = badSent[0];
    assert.ok(badChunk);
    const badRes = await rxBad.ingest(badChunk);
    assert.equal(badRes.status, 'hash-mismatch');

    // Wall-clock stall deadline cancels incomplete transfers
    const rxStalled = new ResumableTransferReceiver({
      transferId: 'xfer-stall',
      totalBytes: 8192,
      expectedSha256: '0'.repeat(64),
      stallDeadlineMs: 5000,
      startedAtMs: 1000,
    });
    assert.equal(rxStalled.checkDeadline(5999).status, 'in-progress');
    const timedOut = rxStalled.checkDeadline(6001);
    assert.equal(timedOut.status, 'cancelled');
    assert.equal(timedOut.cancelReason, 'error');
  });
});

describe('RoomWsClient (1012 reconnect + HMAC token + monotonic roomVersion)', () => {
  it('reconnects on 1012 with stored reconnectToken and ignores stale roomVersion', () => {
    const sockets: Array<MinimalWebSocket & { sent: string[]; readyState: number }> = [];
    const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
    const views: RoomView[] = [];

    const client = new RoomWsClient({
      url: 'wss://example.test/room/TEST01',
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: () => {
        const sock: MinimalWebSocket & { sent: string[]; readyState: number } = {
          readyState: 1,
          sent: [],
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send(data: string) {
            this.sent.push(data);
          },
          close() {
            this.readyState = 3;
          },
        };
        sockets.push(sock);
        return sock;
      },
      scheduleReconnect: (delayMs, fn) => scheduled.push({ delayMs, fn }),
      onRoomView: (v) => views.push(v),
    });

    client.connect();
    const sock0 = sockets[0];
    assert.ok(sock0);
    sock0.onopen?.();
    assert.equal(sock0.sent.length, 1);

    // Server sends roomVersion=3 + reconnectToken (the token only ever travels in the `joined` reply)
    sock0.onmessage?.({
      data: JSON.stringify({
        type: 'joined',
        role: 'player',
        slot: 0,
        seatGeneration: 1,
        reconnectToken: 'hmac-tok-1',
        view: makeRoomView(3),
      }),
    });
    assert.equal(views.length, 1);
    assert.equal(client.getReconnectToken(), 'hmac-tok-1');

    // Stale roomVersion=2 ignored AND must not overwrite reconnectToken
    sock0.onmessage?.({
      data: JSON.stringify({
        type: 'joined',
        role: 'player',
        slot: 0,
        seatGeneration: 1,
        reconnectToken: 'stale-tok',
        view: makeRoomView(2),
      }),
    });
    assert.equal(views.length, 1);
    assert.equal(client.getReconnectToken(), 'hmac-tok-1');

    // DO restarts with 1012 -> schedules reconnect and sends join WITH reconnectToken
    sock0.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'do-restart' });
    assert.equal(scheduled.length, 1);
    const firstBackoff = scheduled.shift();
    assert.ok(firstBackoff);
    firstBackoff.fn();
    const sock1 = sockets[1];
    assert.ok(sock1);
    sock1.onopen?.();

    const firstSent = sock1.sent[0];
    assert.ok(firstSent);
    const secondJoin = ClientWsMessageSchema.parse(JSON.parse(firstSent));
    assert.equal(secondJoin.type, 'join');
    assert.equal(secondJoin.reconnectToken, 'hmac-tok-1');

    // Closing sock1 before any accepted room-view MUST increase backoff (not reset on onopen)
    sock1.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'still-restarting' });
    const secondBackoff = scheduled.shift();
    assert.ok(secondBackoff);
    assert.ok(secondBackoff.delayMs > firstBackoff.delayMs);
    secondBackoff.fn();
    const sock2 = sockets[2];
    assert.ok(sock2);
    sock2.onopen?.();

    // seal-report sends cleanly
    assert.equal(client.reportSealFrame(1, 2, 145), true);
    client.close();
  });
});

describe('CfRealtimeAdapter (zero-SDK negotiation & DataChannel routing)', () => {
  it('negotiates 3-step Realtime DataChannels via HTTP API and routes binary inputs', async () => {
    const channels = new Map<string, MinimalDataChannel>();
    const channelInits = new Map<
      string,
      { negotiated: boolean | undefined; id: number | undefined; ordered: boolean | undefined }
    >();
    const sentInputs: Uint8Array[] = [];
    const fetchUrls: string[] = [];

    const mockPc: MinimalPeerConnection = {
      createDataChannel(label, init) {
        channelInits.set(label, {
          negotiated: init?.negotiated,
          id: init?.id,
          ordered: init?.ordered,
        });
        const dc: MinimalDataChannel = {
          label,
          readyState: 'open',
          bufferedAmount: 0,
          binaryType: 'arraybuffer',
          onopen: null,
          onclose: null,
          onmessage: null,
          send(data) {
            if (data instanceof Uint8Array) sentInputs.push(data);
          },
          close() {},
        };
        channels.set(label, dc);
        return dc;
      },
      async createOffer() {
        return { type: 'offer', sdp: 'v=0-local-offer' };
      },
      async setLocalDescription() {},
      async setRemoteDescription() {},
      close() {},
    };

    const adapter = new CfRealtimeAdapter({
      localSlot: 1,
      createPeerConnection: () => mockPc,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchUrls.push(url);
        if (url.endsWith('/sessions/new')) {
          return new Response(JSON.stringify({ sessionId: 'cf-sess-99' }), { status: 200 });
        }
        if (url.endsWith('/sessions/cf-sess-99/datachannels/new')) {
          return new Response(
            JSON.stringify({
              dataChannels: [
                { location: 'local', dataChannelName: 'inputs', id: 10 },
                { location: 'local', dataChannelName: 'control', id: 11 },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/sessions/cf-sess-99/datachannels/establish')) {
          return new Response(
            JSON.stringify({
              sessionDescription: { type: 'answer', sdp: 'v=0-remote-answer' },
            }),
            { status: 200 },
          );
        }
        return new Response('unexpected url', { status: 404 });
      },
    });

    await adapter.connect({
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://rtc.live.cloudflare.com/v1/apps/demo',
      sessionId: 'pending',
      token: 'tok',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });

    assert.equal(adapter.getState(), 'connected');
    assert.equal(adapter.getDiagnostics().sessionId, 'cf-sess-99');
    assert.deepEqual(fetchUrls, [
      'https://rtc.live.cloudflare.com/v1/apps/demo/sessions/new',
      'https://rtc.live.cloudflare.com/v1/apps/demo/sessions/cf-sess-99/datachannels/new',
      'https://rtc.live.cloudflare.com/v1/apps/demo/sessions/cf-sess-99/datachannels/establish',
    ]);
    assert.deepEqual(channelInits.get('inputs'), { negotiated: true, id: 10, ordered: false });
    assert.deepEqual(channelInits.get('control'), { negotiated: true, id: 11, ordered: true });

    const received: Array<{ slot: number; len: number }> = [];
    adapter.onInputs((slot, payload) => received.push({ slot, len: payload.byteLength }));

    adapter.sendInputs(new Uint8Array([1, 2, 3]));
    assert.equal(sentInputs.length, 1);
    assert.equal(sentInputs[0]?.[0], 1); // localSlot prefix

    // Simulate inbound binary packet from slot 0
    channels.get('inputs')?.onmessage?.({ data: new Uint8Array([0, 9, 8, 7]) });
    assert.deepEqual(received, [{ slot: 0, len: 3 }]);
    adapter.close();
  });
});
