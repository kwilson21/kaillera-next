import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchSfuCredentials } from '../../web/play/sfu-credentials.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import {
  DEFAULT_LOW_WATER_BYTES,
  toRtcIceServers,
  wrapBrowserDataChannel,
  type BrowserRtcDataChannelLike,
  type MinimalDataChannel,
  type MinimalPeerConnection,
} from '../../web/transport/cf-realtime-channels.ts';
import type { IceServerConfig } from '../../web/transport/sfu-adapter.ts';

interface TestGrantPayload {
  readonly provider: 'cloudflare-realtime';
  readonly roomId: string;
  readonly attemptId: number;
  readonly slot: number;
  readonly canPublishMedia: boolean;
  readonly canSendInputs: boolean;
  readonly endpointUrl: string;
  readonly token: string;
  iceServers?: readonly IceServerConfig[];
}

function makeGrantBody(iceServers?: readonly IceServerConfig[]): TestGrantPayload {
  const base: TestGrantPayload = {
    provider: 'cloudflare-realtime',
    roomId: 'room-ice',
    attemptId: 4,
    slot: 1,
    canPublishMedia: false,
    canSendInputs: true,
    endpointUrl: 'https://edge.test/api/v2/sfu/cf',
    token: 'tok-ice',
  };
  if (iceServers !== undefined) base.iceServers = iceServers;
  return base;
}

function makeCfControlHarness() {
  const passedIce: Array<readonly IceServerConfig[]> = [];
  const dcs = new Map<string, MinimalDataChannel>();
  const pc: MinimalPeerConnection = {
    createDataChannel(label) {
      const dc: MinimalDataChannel = {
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
      dcs.set(label, dc);
      return dc;
    },
    async createOffer() {
      return { type: 'offer', sdp: 'v=0-offer' };
    },
    async setLocalDescription() {},
    async setRemoteDescription() {},
    close() {},
  };

  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/sessions/new')) return Response.json({ sessionId: 'cf-sess-ice' });
    if (url.endsWith('/datachannels/new')) {
      return Response.json({
        dataChannels: [
          { location: 'local', dataChannelName: 'inputs', id: 10 },
          { location: 'local', dataChannelName: 'control', id: 11 },
        ],
      });
    }
    if (url.endsWith('/datachannels/establish')) {
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0-answer' } });
    }
    return new Response('not found', { status: 404 });
  };

  const adapter = new CfRealtimeAdapter({
    localSlot: 1,
    fetchImpl,
    createPeerConnection: (iceServers) => {
      passedIce.push(iceServers);
      return pc;
    },
  });

  return { adapter, dcs, passedIce };
}

test('fetchSfuCredentials validates ICE URL schemes and forwards non-empty iceServers only', async () => {
  const validIce: readonly IceServerConfig[] = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: ['turn:turn.example:3478?transport=udp', 'turns:turn.example:5349'], username: 'u', credential: 'p' },
  ];

  const withIce = await fetchSfuCredentials(async () => Response.json(makeGrantBody(validIce)), {
    roomId: 'room-ice',
    reconnectToken: 'rt',
    provider: 'cloudflare-realtime',
  });
  assert.deepEqual(withIce.iceServers, validIce);

  const withoutIce = await fetchSfuCredentials(async () => Response.json(makeGrantBody()), {
    roomId: 'room-ice',
    reconnectToken: 'rt',
    provider: 'cloudflare-realtime',
  });
  assert.equal('iceServers' in withoutIce, false);

  const emptyIce = await fetchSfuCredentials(async () => Response.json(makeGrantBody([])), {
    roomId: 'room-ice',
    reconnectToken: 'rt',
    provider: 'cloudflare-realtime',
  });
  assert.equal('iceServers' in emptyIce, false);

  for (const badUrl of ['http://evil.example/turn', 'https://evil.example/turn', 'javascript:alert(1)']) {
    await assert.rejects(
      () =>
        fetchSfuCredentials(async () => Response.json(makeGrantBody([{ urls: badUrl }])), {
          roomId: 'room-ice',
          reconnectToken: 'rt',
          provider: 'cloudflare-realtime',
        }),
      /invalid_string|Too small|Invalid/,
    );
  }
});

test('CfRealtimeAdapter forwards iceServers, configures bufferedAmountLowThreshold, and cleans up low handlers on disconnect', async () => {
  const { adapter, dcs, passedIce } = makeCfControlHarness();
  const iceServers: readonly IceServerConfig[] = [
    { urls: 'turn:turn.cloudflare.test:3478?transport=udp', username: 'u1', credential: 'c1' },
  ];
  assert.equal(adapter.getControlBufferedAmount(), 0);

  let lowCalls = 0;
  const unsub = adapter.onControlBufferLow(() => {
    lowCalls += 1;
  });

  await adapter.connect({
    provider: 'cloudflare-realtime',
    endpointUrl: 'https://edge.test/api/v2/sfu/cf',
    sessionId: 'room-ice:4',
    token: 'tok-ice',
    role: 'player',
    expiresAtMs: Date.now() + 60_000,
    iceServers,
  });

  assert.deepEqual(passedIce, [iceServers]);
  const controlDc = dcs.get('control');
  assert.ok(controlDc);
  assert.equal(controlDc.bufferedAmountLowThreshold, DEFAULT_LOW_WATER_BYTES);

  // Trigger bufferedAmountLow and check getControlBufferedAmount reflection.
  Object.defineProperty(controlDc, 'bufferedAmount', { value: 98_304, configurable: true });
  assert.equal(adapter.getControlBufferedAmount(), 98_304);
  assert.ok(controlDc.onbufferedamountlow);
  controlDc.onbufferedamountlow();
  assert.equal(lowCalls, 1);

  // Unsubscribe removes handler cleanly.
  unsub();
  controlDc.onbufferedamountlow();
  assert.equal(lowCalls, 1);

  // Re-register then disconnect: clears channel listener and adapter handler set.
  let postDisconnectCalls = 0;
  adapter.onControlBufferLow(() => {
    postDisconnectCalls += 1;
  });
  adapter.disconnect();
  assert.equal(adapter.getControlBufferedAmount(), 0);
  assert.equal(controlDc.onbufferedamountlow, null);
  assert.equal(postDisconnectCalls, 0);
});

test('wrapBrowserDataChannel bridges bufferedAmountLowThreshold/onbufferedamountlow and toRtcIceServers strips omitted optionals', () => {
  const fakeRtcDc: BrowserRtcDataChannelLike = {
    label: 'control',
    readyState: 'open',
    bufferedAmount: 12_345,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null,
    binaryType: 'arraybuffer',
    onopen: null,
    onclose: null,
    onmessage: null,
    send() {},
    close() {},
  };

  const wrapped = wrapBrowserDataChannel(fakeRtcDc);
  wrapped.bufferedAmountLowThreshold = DEFAULT_LOW_WATER_BYTES;
  assert.equal(fakeRtcDc.bufferedAmountLowThreshold, DEFAULT_LOW_WATER_BYTES);
  assert.equal(wrapped.bufferedAmountLowThreshold, DEFAULT_LOW_WATER_BYTES);

  let fired = 0;
  wrapped.onbufferedamountlow = () => {
    fired += 1;
  };
  fakeRtcDc.onbufferedamountlow?.(new Event('bufferedamountlow'));
  assert.equal(fired, 1);

  const rtcServers = toRtcIceServers([
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: ['turn:a:3478', 'turns:b:5349'], username: 'u', credential: 'c' },
  ]);
  assert.deepEqual(rtcServers, [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: ['turn:a:3478', 'turns:b:5349'], username: 'u', credential: 'c' },
  ]);
  assert.equal('username' in rtcServers[0]!, false);
});
