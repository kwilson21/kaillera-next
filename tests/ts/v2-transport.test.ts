import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { ClientWsMessageSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import { SabAudioRing } from '../../web/audio/sab-audio-ring.ts';
import { InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import { createRoomSfuConnector, mountPlayTransport } from '../../web/play/transport-runtime.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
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
  it('negotiates 2-step Realtime DataChannels via HTTP API and routes binary inputs', async () => {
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
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchUrls.push(url);
        if (url.endsWith('/sessions/new')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          assert.equal(body.sessionDescription?.type, 'offer');
          assert.equal(body.sessionDescription?.sdp, 'v=0-local-offer');
          assert.ok(channels.has('_bootstrap'), 'must create _bootstrap DC before offer');
          return new Response(
            JSON.stringify({
              sessionId: 'cf-sess-99',
              sessionDescription: { type: 'answer', sdp: 'v=0-remote-answer' },
            }),
            { status: 200 },
          );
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

  it('rejects player sessions/new missing SDP answer', async () => {
    const mockPc: MinimalPeerConnection = {
      createDataChannel(label) {
        return {
          label,
          readyState: 'open',
          bufferedAmount: 0,
          binaryType: 'arraybuffer',
          onopen: null,
          onclose: null,
          onmessage: null,
          send() {},
          close() {},
        };
      },
      async createOffer() {
        return { type: 'offer', sdp: 'v=0-offer' };
      },
      async setLocalDescription() {},
      async setRemoteDescription() {},
      close() {},
    };
    const adapter = new CfRealtimeAdapter({
      localSlot: 0,
      createPeerConnection: () => mockPc,
      fetchImpl: async () => new Response(JSON.stringify({ sessionId: 'cf-no-ans' }), { status: 200 }),
    });
    await assert.rejects(
      () =>
        adapter.connect({
          provider: 'cloudflare-realtime',
          endpointUrl: 'https://edge.test/api/v2/sfu/cf',
          sessionId: 'pending',
          token: 'tok',
          role: 'player',
          expiresAtMs: Date.now() + 60_000,
        }),
      /omitted SDP answer/,
    );
  });

  it('watcher role uses empty sessions/new and skips DataChannels', async () => {
    const seenCalls: Array<{ url: string; body: unknown }> = [];
    const createdChannels: string[] = [];
    const mockPc: MinimalPeerConnection = {
      createDataChannel(label) {
        createdChannels.push(label);
        return {
          label,
          readyState: 'open',
          bufferedAmount: 0,
          binaryType: 'arraybuffer',
          onopen: null,
          onclose: null,
          onmessage: null,
          send() {},
          close() {},
        };
      },
      async createOffer() {
        return { type: 'offer', sdp: 'v=0' };
      },
      async setLocalDescription() {},
      async setRemoteDescription() {},
      close() {},
    };
    const adapter = new CfRealtimeAdapter({
      localSlot: 0,
      createPeerConnection: () => mockPc,
      fetchImpl: async (input, init) => {
        const url = String(input);
        seenCalls.push({ url, body: init?.body ?? null });
        if (url.endsWith('/sessions/new')) return Response.json({ sessionId: 'cf-spec-1' });
        return new Response('forbidden for watcher', { status: 403 });
      },
    });
    await adapter.connect({
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'pending',
      token: 'spec-tok',
      role: 'watcher',
      expiresAtMs: Date.now() + 60_000,
    });
    await adapter.syncRemotePeers([{ slot: 0, sessionId: 'cf-host-1' }]);
    assert.equal(adapter.getState(), 'connected');
    assert.deepEqual(seenCalls, [{ url: 'https://edge.test/api/v2/sfu/cf/sessions/new', body: null }]);
    assert.deepEqual(createdChannels, []);
    adapter.close();
  });

  it('createRoomSfuConnector rewrites endpointUrl to /api/v2/sfu/cf for both players and spectators', async () => {
    const origLocation = globalThis.location;
    Object.defineProperty(globalThis, 'location', {
      value: { origin: 'https://v2.example.test' },
      configurable: true,
    });
    try {
      const makeConnector = async (role: 'player' | 'spectator', token: string) => {
        let capturedEndpoint = '';
        let capturedToken = '';
        const transport = new DeferredSfuTransport();
        const playTransport = mountPlayTransport({
          sfu: transport,
          fetchImpl: async () => new Response('{}', { status: 200 }),
          roomId: 'TEST01',
          localPid: role === 'player' ? 'p1' : 'spec1',
          getReconnectToken: () => (role === 'player' ? token : null),
        });
        let connected = false;
        const connector = createRoomSfuConnector({
          roomId: 'TEST01',
          pid: role === 'player' ? 'p1' : 'spec1',
          role,
          sfuProvider: 'cloudflare-realtime',
          fetchImpl: async () =>
            Response.json({
              provider: 'cloudflare-realtime',
              roomId: 'TEST01',
              attemptId: 1,
              slot: role === 'player' ? 0 : 0,
              canPublishMedia: role === 'player',
              canSendInputs: role === 'player',
              endpointUrl: 'https://rtc.live.cloudflare.com/v1/apps/raw',
              token,
            }),
          transport,
          playTransport,
          getReconnectToken: () => (role === 'player' ? token : null),
          createTransport: async (_provider, slot) => ({
            provider: 'cloudflare-realtime',
            localSlot: slot,
            connect: async (creds) => {
              capturedEndpoint = creds.endpointUrl;
              capturedToken = creds.token;
            },
            disconnect() {},
            getState: () => 'connected',
            getActivePath: () => 'sfu',
            getRttMs: () => 10,
            sendInputs() {},
            sendControl() {},
            onInputs: () => () => {},
            onControl: () => () => {},
            switchPath() {},
            close() {},
            getDiagnostics: () => ({
              provider: 'cloudflare-realtime',
              state: 'connected',
              sessionId: 's',
              inputsChannelOpen: false,
              controlChannelOpen: false,
              bytesSent: 0,
              bytesReceived: 0,
            }),
          }),
          onConnected: () => {
            connected = true;
          },
          onError: (msg) => {
            throw new Error(msg);
          },
        });
        connector(makeRoomView(1));
        for (let i = 0; i < 40 && !connected; i += 1) await new Promise((r) => setTimeout(r, 2));
        playTransport.dispose();
        transport.close();
        return { connected, capturedEndpoint, capturedToken };
      };

      const origAddEv = globalThis.addEventListener;
      const origRemoveEv = globalThis.removeEventListener;
      const evTarget = new EventTarget();
      Object.defineProperty(globalThis, 'addEventListener', {
        value: evTarget.addEventListener.bind(evTarget),
        configurable: true,
      });
      Object.defineProperty(globalThis, 'removeEventListener', {
        value: evTarget.removeEventListener.bind(evTarget),
        configurable: true,
      });
      try {
        const playerRes = await makeConnector('player', 'player-reconnect-tok');
        const specRes = await makeConnector('spectator', 'spectator-sfu-tok');
        assert.deepEqual(playerRes, {
          connected: true,
          capturedEndpoint: 'https://v2.example.test/api/v2/sfu/cf',
          capturedToken: 'player-reconnect-tok',
        });
        assert.deepEqual(specRes, {
          connected: true,
          capturedEndpoint: 'https://v2.example.test/api/v2/sfu/cf',
          capturedToken: 'spectator-sfu-tok',
        });
      } finally {
        Object.defineProperty(globalThis, 'addEventListener', { value: origAddEv, configurable: true });
        Object.defineProperty(globalThis, 'removeEventListener', { value: origRemoveEv, configurable: true });
      }
    } finally {
      Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
    }
  });

  it('createRoomSfuConnector resets connectedSlot on attach=false, auto-retries after 2s cooldown, and cancels on dispose', async () => {
    const [origLoc, origAdd, origRem] = [
      globalThis.location,
      globalThis.addEventListener,
      globalThis.removeEventListener,
    ];
    const evTarget = new EventTarget();
    Object.defineProperty(globalThis, 'location', { value: { origin: 'https://v2.example.test' }, configurable: true });
    Object.defineProperty(globalThis, 'addEventListener', {
      value: evTarget.addEventListener.bind(evTarget),
      configurable: true,
    });
    Object.defineProperty(globalThis, 'removeEventListener', {
      value: evTarget.removeEventListener.bind(evTarget),
      configurable: true,
    });
    try {
      const setup = (failFirst: boolean) => {
        let [now, attempts, connectedCount, attachSettled] = [10_000, 0, 0, 0];
        const transport = new DeferredSfuTransport();
        const playTransport = mountPlayTransport({
          sfu: transport,
          fetchImpl: async () => new Response('{}', { status: 200 }),
          roomId: 'TEST01',
          localPid: 'p1',
          getReconnectToken: () => 'tok-1',
        });
        const origAttach = transport.attachAndConnect.bind(transport);
        transport.attachAndConnect = async (slot, creds, factory, timeoutMs) => {
          const ok = failFirst && attempts === 1 ? false : await origAttach(slot, creds, factory, timeoutMs);
          attachSettled += 1;
          return ok;
        };
        const connector = createRoomSfuConnector({
          roomId: 'TEST01',
          pid: 'p1',
          role: 'player',
          sfuProvider: 'cloudflare-realtime',
          nowMs: () => now,
          fetchImpl: async () => (
            (attempts += 1),
            Response.json({
              provider: 'cloudflare-realtime',
              roomId: 'TEST01',
              attemptId: 1,
              slot: 0,
              canPublishMedia: true,
              canSendInputs: true,
              endpointUrl: 'https://rtc.live.cloudflare.com/v1/apps/raw',
              token: 'tok-1',
            })
          ),
          transport,
          playTransport,
          getReconnectToken: () => 'tok-1',
          createTransport: async (_p, slot) => ({
            provider: 'cloudflare-realtime',
            localSlot: slot,
            connect: async () => {},
            disconnect() {},
            getState: () => 'connected',
            getActivePath: () => 'sfu',
            getRttMs: () => 10,
            sendInputs() {},
            sendControl() {},
            onInputs: () => () => {},
            onControl: () => () => {},
            switchPath() {},
            close() {},
            getDiagnostics: () => ({
              provider: 'cloudflare-realtime',
              state: 'connected',
              sessionId: 's',
              inputsChannelOpen: false,
              controlChannelOpen: false,
              bytesSent: 0,
              bytesReceived: 0,
            }),
          }),
          onConnected: () => void (connectedCount += 1),
          onError: () => {},
        });
        return {
          connector,
          playTransport,
          transport,
          setNow: (v: number) => void (now = v),
          counts: () => [attempts, connectedCount, attachSettled],
        };
      };
      const r1 = setup(true);
      r1.connector(makeRoomView(1));
      for (let i = 0; i < 40 && r1.counts()[2]! < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
      r1.setNow(11_985);
      r1.connector(makeRoomView(2));
      assert.deepEqual(r1.counts().slice(0, 2), [1, 0]);
      r1.setNow(12_010);
      for (let i = 0; i < 40 && r1.counts()[1]! === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual(r1.counts().slice(0, 2), [2, 1]);
      r1.playTransport.dispose();
      r1.transport.close();

      const r2 = setup(true);
      r2.connector(makeRoomView(1));
      for (let i = 0; i < 40 && r2.counts()[2]! < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
      r2.setNow(11_985);
      r2.connector(makeRoomView(2));
      r2.playTransport.dispose();
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(r2.counts().slice(0, 2), [1, 0]);
      r2.transport.close();
    } finally {
      Object.defineProperty(globalThis, 'location', { value: origLoc, configurable: true });
      Object.defineProperty(globalThis, 'addEventListener', { value: origAdd, configurable: true });
      Object.defineProperty(globalThis, 'removeEventListener', { value: origRem, configurable: true });
    }
  });

  it('createRoomSfuConnector reconnects on player:1 <-> spectator:0 transitions and closes previous adapter', async () => {
    const [origLoc, origAdd, origRem] = [
      globalThis.location,
      globalThis.addEventListener,
      globalThis.removeEventListener,
    ];
    const evTarget = new EventTarget();
    Object.defineProperty(globalThis, 'location', { value: { origin: 'https://v2.example.test' }, configurable: true });
    Object.defineProperty(globalThis, 'addEventListener', {
      value: evTarget.addEventListener.bind(evTarget),
      configurable: true,
    });
    Object.defineProperty(globalThis, 'removeEventListener', {
      value: evTarget.removeEventListener.bind(evTarget),
      configurable: true,
    });
    try {
      let [token, specToken, closedCount]: [string | null, string | null, number] = ['tok-p1', null, 0];
      const credBodies: Array<{ spectatorToken?: string; reconnectToken?: string }> = [];
      const slotsSeen: number[] = [];
      const transport = new DeferredSfuTransport();
      const playTransport = mountPlayTransport({
        sfu: transport,
        fetchImpl: async () => new Response('{}', { status: 200 }),
        roomId: 'TEST01',
        localPid: 'p1',
        getReconnectToken: () => token,
      });
      const connector = createRoomSfuConnector({
        roomId: 'TEST01',
        pid: 'p1',
        role: 'player',
        sfuProvider: 'cloudflare-realtime',
        fetchImpl: async (_u, init) => (
          credBodies.push(JSON.parse(String(init?.body ?? '{}'))),
          Response.json({
            provider: 'cloudflare-realtime',
            roomId: 'TEST01',
            attemptId: 1,
            slot: 0,
            canPublishMedia: Boolean(token),
            canSendInputs: Boolean(token),
            endpointUrl: 'https://rtc.live.cloudflare.com/v1/apps/raw',
            token: token ?? 'spec-tok',
          })
        ),
        transport,
        playTransport,
        getReconnectToken: () => token,
        getSpectatorToken: () => specToken,
        createTransport: async (_p, slot) => ({
          provider: 'cloudflare-realtime',
          localSlot: slot,
          connect: async () => {},
          disconnect() {},
          getState: () => 'connected',
          getActivePath: () => 'sfu',
          getRttMs: () => 10,
          sendInputs() {},
          sendControl() {},
          onInputs: () => () => {},
          onControl: () => () => {},
          switchPath() {},
          close: () => void (closedCount += 1),
          getDiagnostics: () => ({
            provider: 'cloudflare-realtime',
            state: 'connected',
            sessionId: 's',
            inputsChannelOpen: false,
            controlChannelOpen: false,
            bytesSent: 0,
            bytesReceived: 0,
          }),
        }),
        onConnected: (slot) => void slotsSeen.push(slot),
        onError: (m) => {
          throw new Error(m);
        },
      });
      const seatP1 = (v: RoomView, seated: boolean): RoomView => ({
        ...v,
        seats: v.seats.map((s) => ({
          ...s,
          pid: s.slot === 1 && seated ? 'p1' : null,
          connected: s.slot === 1 && seated,
        })),
      });
      connector(seatP1(makeRoomView(1), true));
      for (let i = 0; i < 40 && slotsSeen.length < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
      token = null;
      specToken = 'spec-tok-p1';
      connector(seatP1(makeRoomView(2), false));
      for (let i = 0; i < 40 && slotsSeen.length < 2; i += 1) await new Promise((r) => setTimeout(r, 2));
      token = 'tok-p1-again';
      specToken = null;
      connector(seatP1(makeRoomView(3), true));
      for (let i = 0; i < 40 && slotsSeen.length < 3; i += 1) await new Promise((r) => setTimeout(r, 2));
      assert.deepEqual(
        [slotsSeen, closedCount >= 2, credBodies[1]?.spectatorToken, credBodies[2]?.reconnectToken],
        [[1, 0, 1], true, 'spec-tok-p1', 'tok-p1-again'],
      );
      playTransport.dispose();
      transport.close();
    } finally {
      Object.defineProperty(globalThis, 'location', { value: origLoc, configurable: true });
      Object.defineProperty(globalThis, 'addEventListener', { value: origAdd, configurable: true });
      Object.defineProperty(globalThis, 'removeEventListener', { value: origRem, configurable: true });
    }
  });

  it('stale createTransport after failed spectator transition closes adapter without connect()', async () => {
    type Ad = Awaited<ReturnType<Parameters<DeferredSfuTransport['attachAndConnect']>[2]>>;
    let [n, er, cl, cn, fired] = [0, 0, 0, 0, 0];
    let resolveTx!: (a: Ad) => void;
    const [z, w, tp] = [() => {}, (ms = 2) => new Promise((r) => setTimeout(r, ms)), new DeferredSfuTransport()];
    const p0 = { dispose: z, turnIce: { noteInitialIceServers: z }, track: (p: Promise<never>) => p };
    // SAFETY: minimal MountedPlayTransport stub for stale createTransport race test.
    const pt = Object.assign(Object.create(null), p0) satisfies object as ReturnType<typeof mountPlayTransport>;
    const c0 = { provider: 'livekit', roomId: 'T1', attemptId: 1, slot: 1, canPublishMedia: true, canSendInputs: true };
    const r1 = Response.json({ ...c0, endpointUrl: 'wss://x', token: 't' });
    const fi = async () => (++n === 1 ? r1 : new Response('err', { status: 500 }));
    const o0 = { roomId: 'T1', pid: 'p1', role: 'player' as const, sfuProvider: 'livekit' as const, transport: tp };
    const o1 = { ...o0, playTransport: pt, fetchImpl: fi, getReconnectToken: () => 'tok', onError: () => (er = 1) };
    const ct = () => new Promise<Ad>((r) => void (resolveTx = r));
    const run = createRoomSfuConnector({ ...o1, createTransport: ct, onConnected: () => void (fired += 1) });
    const s1 = makeRoomView(0).seats.map((x) => ({ ...x, pid: x.slot === 1 ? 'p1' : null }));
    for (let i = (run({ ...makeRoomView(1), seats: s1 }), 0); i < 40 && !resolveTx; i += 1) await w();
    for (let i = (run({ ...makeRoomView(2), seats: [] }), 0); i < 40 && !er; i += 1) await w();
    const a0 = { getState: () => 'connected', onInputs: () => z, onControl: () => z, close: () => void (cl += 1) };
    // SAFETY: minimal SfuTransportAdapter stub verifying close() runs and connect() never runs.
    resolveTx(Object.assign(Object.create(null), a0, { connect: async () => void (cn += 1) }) satisfies object as Ad);
    await w(10);
    return (assert.deepEqual([cl, cn, tp.isConnected(), fired], [1, 0, false, 0]), pt.dispose(), tp.close());
  });

  it('InputSabWriter, InputSabReader, and SabAudioRing safely no-op with null SharedArrayBuffer', () => {
    const [w, r, ring] = [new InputSabWriter(null), new InputSabReader(null), new SabAudioRing(null)];
    w.publish({ buttons: 0xffff, lx: 100, ly: -100, cx: 50, cy: -50 });
    w.clearOnBlurOrAttemptChange();
    const zero = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
    assert.deepEqual([r.consumeForward(), r.readLatest()], [zero, zero]);
    const [l, ri] = [new Float32Array([1, 2]), new Float32Array([3, 4])];
    assert.deepEqual(
      [ring.writeInterleaved(new Float32Array([0.5, -0.5]), false), ring.readPlanar(l, ri), [...l], [...ri]],
      [0, 0, [0, 0], [0, 0]],
    );
    ring.flush();
    assert.deepEqual(ring.getStats(), {
      bufferedFrames: 0,
      capacityFrames: 0,
      underruns: 0,
      overruns: 0,
      flushEpoch: 0,
    });
  });
});
