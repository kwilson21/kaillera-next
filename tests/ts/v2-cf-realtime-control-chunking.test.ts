import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import {
  CfRealtimeAdapter,
  type DataChannelPayload,
  type MinimalDataChannel,
  type MinimalPeerConnection,
} from '../../web/transport/cf-realtime-adapter.ts';
import { CONTROL_CHUNK_BYTES } from '../../web/transport/cf-realtime-codec.ts';

const CF_SCTP_MAX_MESSAGE_BYTES = 65_536;

interface FakeChannelPair {
  readonly tx: MinimalDataChannel;
  readonly rx: MinimalDataChannel;
  readonly sentFrames: number[];
}

function makeSctpCappedChannel(label: string, maxBytes: number): FakeChannelPair {
  const sentFrames: number[] = [];
  const rx: MinimalDataChannel = {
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
  const tx: MinimalDataChannel = {
    label,
    readyState: 'open',
    bufferedAmount: 0,
    binaryType: 'arraybuffer',
    onopen: null,
    onclose: null,
    onmessage: null,
    send(data: DataChannelPayload) {
      const bytes =
        typeof data === 'string'
          ? new TextEncoder().encode(data)
          : data instanceof Uint8Array
            ? data
            : new Uint8Array(data);
      sentFrames.push(bytes.byteLength);
      if (bytes.byteLength > maxBytes) {
        throw new Error(`SCTP message ${bytes.byteLength}B exceeds Cloudflare Realtime cap ${maxBytes}B`);
      }
      rx.onmessage?.({ data: bytes.slice() });
    },
    close() {},
  };
  return { tx, rx, sentFrames };
}

function makeFakePc(channels: Record<string, MinimalDataChannel>): MinimalPeerConnection {
  return {
    createDataChannel(label) {
      return channels[label] ?? makeSctpCappedChannel(label, CF_SCTP_MAX_MESSAGE_BYTES).tx;
    },
    createOffer: async () => ({ type: 'offer', sdp: 'v=0' }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    close() {},
  };
}

function makeCfFetch(): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (url.endsWith('/sessions/new')) {
      return Response.json({
        sessionId: 'cf-sess-chunk',
        sessionDescription: { type: 'answer', sdp: 'v=0' },
      });
    }
    if (url.endsWith('/datachannels/new')) {
      const parsed: unknown = JSON.parse(String(init?.body ?? '{}'));
      const rawList =
        typeof parsed === 'object' && parsed !== null && 'dataChannels' in parsed && Array.isArray(parsed.dataChannels)
          ? parsed.dataChannels
          : [];
      const allocs = rawList.flatMap((dc, idx) =>
        typeof dc === 'object' && dc !== null && 'dataChannelName' in dc && typeof dc.dataChannelName === 'string'
          ? [{ location: 'local', dataChannelName: dc.dataChannelName, id: idx + 1 }]
          : [],
      );
      return Response.json({ dataChannels: allocs });
    }
    return new Response('unexpected', { status: 404 });
  };
}

describe('CfRealtimeAdapter >32 KiB control chunking', () => {
  it('chunks >= 65,536 B control messages under SCTP cap and reassembles byte-exact', async () => {
    const ctrl = makeSctpCappedChannel('control', CF_SCTP_MAX_MESSAGE_BYTES);
    const inputs = makeSctpCappedChannel('inputs', CF_SCTP_MAX_MESSAGE_BYTES);
    const txAdapter = new CfRealtimeAdapter({
      localSlot: 0,
      createPeerConnection: () => makeFakePc({ control: ctrl.tx, inputs: inputs.tx }),
      fetchImpl: makeCfFetch(),
    });
    const rxAdapter = new CfRealtimeAdapter({
      localSlot: 1,
      createPeerConnection: () => makeFakePc({ control: ctrl.rx, inputs: inputs.rx }),
      fetchImpl: makeCfFetch(),
    });

    await txAdapter.connect({
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'pending',
      token: 'tok',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });
    await rxAdapter.connect({
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'pending',
      token: 'tok',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });

    const received: ControlMessage[] = [];
    rxAdapter.onControl((_from, msg) => received.push(msg));

    const largeB64 = 'A'.repeat(65_536);
    const largeMsg: ControlMessage = {
      type: 'confirmed-hash',
      attemptId: 1,
      slot: 0,
      frame: 120,
      rdramHash: 0xdeadbeef,
      cpuHash: 0x12345678,
      pageHashesB64: largeB64,
    };
    txAdapter.sendControl(largeMsg, 1);

    assert.ok(ctrl.sentFrames.length >= 2, `expected multi-chunk send, got ${ctrl.sentFrames.length}`);
    for (const len of ctrl.sentFrames) {
      assert.ok(len <= CONTROL_CHUNK_BYTES + 8, `chunk ${len}B exceeded ${CONTROL_CHUNK_BYTES + 8}B`);
    }
    assert.equal(received.length, 1);
    assert.equal(received[0]?.type, 'confirmed-hash');
    if (received[0]?.type === 'confirmed-hash') {
      assert.equal(received[0].pageHashesB64, largeB64);
    }

    const smallMsg: ControlMessage = {
      type: 'confirmed-hash',
      attemptId: 1,
      slot: 0,
      frame: 121,
      rdramHash: 0x1,
      cpuHash: 0x2,
      pageHashesB64: 'BBBB',
    };
    ctrl.sentFrames.length = 0;
    txAdapter.sendControl(smallMsg, 1);
    assert.equal(ctrl.sentFrames.length, 1, 'small messages remain single unchunked frames');
    assert.equal(received.length, 2);

    txAdapter.disconnect();
    rxAdapter.disconnect();
  });

  it('drops incomplete/corrupted chunks cleanly and clears pending state on disconnect', async () => {
    const ctrl = makeSctpCappedChannel('control', CF_SCTP_MAX_MESSAGE_BYTES);
    const inputs = makeSctpCappedChannel('inputs', CF_SCTP_MAX_MESSAGE_BYTES);
    const txAdapter = new CfRealtimeAdapter({
      localSlot: 0,
      createPeerConnection: () => makeFakePc({ control: ctrl.tx, inputs: inputs.tx }),
      fetchImpl: makeCfFetch(),
    });
    const rxAdapter = new CfRealtimeAdapter({
      localSlot: 1,
      createPeerConnection: () => makeFakePc({ control: ctrl.rx, inputs: inputs.rx }),
      fetchImpl: makeCfFetch(),
    });

    await txAdapter.connect({
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'pending',
      token: 'tok',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });
    await rxAdapter.connect({
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'pending',
      token: 'tok',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });

    const received: ControlMessage[] = [];
    rxAdapter.onControl((_from, msg) => received.push(msg));

    const captured: Uint8Array[] = [];
    const origSend = ctrl.tx.send.bind(ctrl.tx);
    ctrl.tx.send = (data) => {
      captured.push(data instanceof Uint8Array ? data.slice() : new Uint8Array());
      return undefined;
    };

    txAdapter.sendControl(
      {
        type: 'confirmed-hash',
        attemptId: 1,
        slot: 0,
        frame: 200,
        rdramHash: 0xaa,
        cpuHash: 0xbb,
        pageHashesB64: 'C'.repeat(65_536),
      },
      1,
    );
    assert.ok(captured.length >= 2);
    // Deliver only first chunk, then disconnect rx so pending state must clear before second chunk arrives.
    const firstChunk = captured[0];
    const lastChunk = captured.at(-1);
    assert.ok(firstChunk && lastChunk);
    ctrl.rx.onmessage?.({ data: firstChunk });
    assert.equal(received.length, 0);
    rxAdapter.disconnect();
    ctrl.rx.onmessage?.({ data: lastChunk });
    assert.equal(received.length, 0);

    ctrl.tx.send = origSend;
    txAdapter.disconnect();
  });
});
