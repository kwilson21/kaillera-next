import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomView, SeatView } from '../../shared/protocol/room-schemas.ts';
import {
  computeTurnRenewDelayMs,
  DEFAULT_TURN_RENEW_TTL_SEC,
  fetchSfuCredentials,
  MAX_TURN_RENEW_FAILURES,
  TURN_RENEW_ERROR_BACKOFF_MS,
} from '../../web/play/sfu-credentials.ts';
import { createTurnIceRefresher } from '../../web/play/turn-ice-refresher.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import {
  DEFAULT_LOW_WATER_BYTES,
  toRtcIceServers,
  wrapBrowserDataChannel,
  type BrowserRtcDataChannelLike,
  type MinimalDataChannel,
  type MinimalPeerConnection,
} from '../../web/transport/cf-realtime-channels.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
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

function makeCfControlHarness(opts?: {
  readonly subscribeTimeoutMs?: number;
  readonly onRenegotiate?: (init?: RequestInit) => Promise<Response> | Response;
}) {
  const passedIce: Array<readonly IceServerConfig[]> = [];
  const updatedCfgs: Array<RTCConfiguration> = [];
  const offerOptions: Array<{ readonly iceRestart?: boolean } | undefined> = [];
  const localDescs: Array<{ readonly type: 'offer' | 'answer'; readonly sdp?: string }> = [];
  const remoteDescs: Array<{ readonly type: 'offer' | 'answer'; readonly sdp: string }> = [];
  const renegotiateRequests: Array<{
    readonly url: string;
    readonly method: string | undefined;
    readonly body: string;
  }> = [];
  let restartCalls = 0;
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
    async createOffer(offerOpts) {
      offerOptions.push(offerOpts);
      return { type: 'offer', sdp: offerOpts?.iceRestart ? 'v=0-ice-restart-offer' : 'v=0-offer' };
    },
    async setLocalDescription(desc) {
      localDescs.push(desc);
    },
    async setRemoteDescription(desc) {
      remoteDescs.push(desc);
    },
    setConfiguration(cfg) {
      updatedCfgs.push(cfg);
    },
    restartIce() {
      restartCalls += 1;
    },
    close() {},
  };

  const fetchImpl: typeof fetch = async (input, init) => {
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
    if (url.endsWith('/renegotiate')) {
      renegotiateRequests.push({ url, method: init?.method, body: String(init?.body ?? '') });
      if (opts?.onRenegotiate) return opts.onRenegotiate(init);
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0-renegotiated-answer' } });
    }
    return new Response('not found', { status: 404 });
  };

  const adapter = new CfRealtimeAdapter({
    localSlot: 1,
    fetchImpl,
    subscribeTimeoutMs: opts?.subscribeTimeoutMs,
    createPeerConnection: (iceServers) => {
      passedIce.push(iceServers);
      return pc;
    },
  });

  return {
    adapter,
    dcs,
    passedIce,
    updatedCfgs,
    offerOptions,
    localDescs,
    remoteDescs,
    renegotiateRequests,
    getRestartCalls: () => restartCalls,
  };
}

test('fetchSfuCredentials validates ICE URL schemes and forwards non-empty iceServers only', async () => {
  const validIce: readonly IceServerConfig[] = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: ['turn:turn.example:3478?transport=udp', 'turns:turn.example:5349'], username: 'u', credential: 'p' },
  ];

  const withIce = await fetchSfuCredentials(
    async () => Response.json({ ...makeGrantBody(validIce), iceServersTtlSec: 600 }),
    {
      roomId: 'room-ice',
      reconnectToken: 'rt',
      provider: 'cloudflare-realtime',
    },
  );
  assert.deepEqual(withIce.iceServers, validIce);
  assert.equal(withIce.iceServersTtlSec, 600);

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

function makeSeat(slot: number, pid: string | null, sfuOnlyPreferred = false): SeatView {
  return {
    slot,
    pid,
    name: pid,
    seatGeneration: pid ? 1 : 0,
    connected: pid !== null,
    disconnectedAtMs: null,
    sfuOnlyPreferred,
    romReady: true,
    sealedAtFrame: null,
  };
}

function makeRoomView(opts: {
  readonly state: 'lobby' | 'playing' | 'closed';
  readonly attemptId: number;
  readonly sfuOnlyP1?: boolean;
}): RoomView {
  return {
    roomId: 'RMICE9',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'streaming',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: opts.attemptId,
    delay: 2,
    gameId: null,
    romSha256: null,
    sessionSaveHash: null,
    seats: [makeSeat(0, 'p0'), makeSeat(1, 'p1', opts.sfuOnlyP1 ?? false), makeSeat(2, null), makeSeat(3, null)],
    spectatorCount: 0,
    state: opts.state,
  };
}

test('createTurnIceRefresher refreshes ICE once on playing transition, restarts ICE via /renegotiate, and ignores stale/disposed results', async () => {
  const harness = makeCfControlHarness();
  const { adapter, updatedCfgs, offerOptions, localDescs, remoteDescs, renegotiateRequests } = harness;
  const deferred = new DeferredSfuTransport();
  let resolveSlowFetch!: (r: Response) => void;
  let fetchMode: 'normal' | 'slow' = 'normal';
  const iceFetchUrls: string[] = [];

  const refresher = createTurnIceRefresher({
    fetchImpl: async (input) => {
      iceFetchUrls.push(String(input));
      if (fetchMode === 'slow') {
        return new Promise<Response>((resolve) => {
          resolveSlowFetch = resolve;
        });
      }
      return Response.json({
        iceServers: [{ urls: 'turn:turn.edge.test:3478?transport=udp', username: 'u-live', credential: 'p-live' }],
      });
    },
    roomId: 'RMICE9',
    localPid: 'p0',
    getReconnectToken: () => 'tok-reconnect',
    onIceServers: (servers) => deferred.updateIceServers(servers),
  });

  // Connect in lobby with STUN-only initial ICE.
  await deferred.attachAndConnect(
    0,
    {
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'RMICE9:0',
      token: 'tok-ice',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    },
    async () => adapter,
  );
  refresher.syncRoomView(makeRoomView({ state: 'lobby', attemptId: 0 }));
  assert.equal(iceFetchUrls.length, 0);

  // sfuOnlyPreferred peer skips refresh.
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 1, sfuOnlyP1: true }));
  assert.equal(iceFetchUrls.length, 0);

  // Initial grant containing turn: marks attempt already satisfied.
  refresher.noteInitialIceServers(2, [{ urls: 'turns:already.test:5349', username: 'a', credential: 'b' }]);
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 2 }));
  assert.equal(iceFetchUrls.length, 0);

  // Eligible playing transition triggers 1 /api/v2/sfu/ice call, setConfiguration, restartIce, offer({iceRestart:true}), & /renegotiate.
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 3 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 20));
  assert.deepEqual(iceFetchUrls, ['/api/v2/sfu/ice']);
  assert.equal(adapter.getState(), 'connected');
  assert.equal(updatedCfgs.length, 1);
  assert.equal(updatedCfgs[0]?.iceServers?.[0]?.urls, 'turn:turn.edge.test:3478?transport=udp');
  assert.equal(harness.getRestartCalls(), 1);
  assert.deepEqual(offerOptions.at(-1), { iceRestart: true });
  assert.equal(localDescs.at(-1)?.sdp, 'v=0-ice-restart-offer');
  assert.equal(renegotiateRequests.length, 1);
  assert.equal(renegotiateRequests[0]?.url, 'https://edge.test/api/v2/sfu/cf/sessions/cf-sess-ice/renegotiate');
  assert.equal(renegotiateRequests[0]?.method, 'POST');
  assert.deepEqual(JSON.parse(renegotiateRequests[0]?.body ?? '{}'), {
    sessionDescription: { type: 'offer', sdp: 'v=0-ice-restart-offer' },
  });
  assert.deepEqual(remoteDescs.at(-1), { type: 'answer', sdp: 'v=0-renegotiated-answer' });

  // Repeat syncRoomView on same attemptId does not re-fetch.
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 3 }));
  assert.equal(iceFetchUrls.length, 1);

  // Stale attempt completion is ignored cleanly.
  fetchMode = 'slow';
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 4 }));
  refresher.syncRoomView(makeRoomView({ state: 'lobby', attemptId: 5 }));
  resolveSlowFetch(Response.json({ iceServers: [{ urls: 'turn:stale.test:3478' }] }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 10));
  assert.equal(updatedCfgs.length, 1);

  // DeferredSfuTransport applies cached ICE refresh if updateIceServers arrived before attach completes.
  const harness2 = makeCfControlHarness();
  const deferred2 = new DeferredSfuTransport();
  deferred2.updateIceServers([{ urls: 'turn:queued.test:3478', username: 'q', credential: 'p' }]);
  await deferred2.attachAndConnect(
    1,
    {
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'RMICE9:6',
      token: 'tok-ice',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    },
    async () => harness2.adapter,
  );
  assert.equal(harness2.updatedCfgs.length, 1);
  assert.equal(harness2.updatedCfgs[0]?.iceServers?.[0]?.urls, 'turn:queued.test:3478');

  refresher.dispose();
  deferred.close();
  deferred2.close();
});

test('createTurnIceRefresher renews TURN before TTL expiry, skips initial TURN until 75% TTL, backs off errors, and stops on 3 failures/empty/lobby/dispose', async () => {
  assert.equal(computeTurnRenewDelayMs(DEFAULT_TURN_RENEW_TTL_SEC), 450_000);
  let clockMs = 1_700_000_000_000;
  let seq = 0;
  let mode: 'turn' | 'error' | 'empty' = 'turn';
  const harness = makeCfControlHarness();
  const deferred = new DeferredSfuTransport();
  const iceCalls: number[] = [];

  await deferred.attachAndConnect(
    0,
    {
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'RMICE9:1',
      token: 'tok-ice',
      role: 'player',
      expiresAtMs: clockMs + 60_000,
    },
    async () => harness.adapter,
  );

  const refresher = createTurnIceRefresher({
    fetchImpl: async () => {
      seq += 1;
      iceCalls.push(clockMs);
      if (mode === 'error') return new Response('err', { status: 500 });
      if (mode === 'empty') return Response.json({ iceServers: [] });
      return Response.json({
        iceServers: [{ urls: `turn:renew-${seq}.test:3478`, username: `u-${seq}`, credential: `c-${seq}` }],
        ttlSec: 600,
      });
    },
    roomId: 'RMICE9',
    localPid: 'p0',
    getReconnectToken: () => 'tok-reconnect',
    onIceServers: (servers) => deferred.updateIceServers(servers),
    nowMs: () => clockMs,
  });

  // Playing transition fetches 1st TURN grant (ttlSec 600 -> renew at +450_000ms).
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 1 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 15));
  assert.equal(iceCalls.length, 1);
  assert.equal(harness.renegotiateRequests.length, 1);

  // Before 450_000ms elapses, tick makes 0 calls; at +450_000ms it renews & restarts ICE.
  clockMs += 449_999;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 1);

  clockMs += 1;
  await refresher.tick(clockMs);
  await new Promise<void>((r) => globalThis.setTimeout(r, 10));
  assert.equal(iceCalls.length, 2);
  assert.equal(harness.updatedCfgs.at(-1)?.iceServers?.[0]?.urls, 'turn:renew-2.test:3478');
  assert.equal(harness.renegotiateRequests.length, 2);

  // Error backoff: backs off 60_000ms per failure and stops permanently after MAX_TURN_RENEW_FAILURES (3).
  mode = 'error';
  clockMs += 450_000;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 3);
  clockMs += TURN_RENEW_ERROR_BACKOFF_MS - 1;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 3);

  clockMs += 1;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 4);
  clockMs += TURN_RENEW_ERROR_BACKOFF_MS;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 5);
  assert.equal(MAX_TURN_RENEW_FAILURES, 3);
  clockMs += TURN_RENEW_ERROR_BACKOFF_MS * 10;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 5);

  // New attempt with initial TURN + ttlSec=600 skips immediate fetch and renews at +450_000ms.
  mode = 'turn';
  refresher.noteInitialIceServers(2, [{ urls: 'turns:init.test:5349', username: 'i', credential: 'p' }], 600);
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 2 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 10));
  assert.equal(iceCalls.length, 5);
  clockMs += 450_000;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 6);

  // Non-TURN / empty response stops polling for that attempt.
  mode = 'empty';
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 3 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 10));
  assert.equal(iceCalls.length, 7);
  clockMs += 500_000;
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 7);

  // Lobby & dispose stop polling cleanly.
  mode = 'turn';
  refresher.syncRoomView(makeRoomView({ state: 'lobby', attemptId: 4 }));
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 7);
  refresher.dispose();
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 5 }));
  await refresher.tick(clockMs);
  assert.equal(iceCalls.length, 7);

  deferred.close();
});

test('CfRealtimeAdapter updateIceServers aborts stalled /renegotiate at subscribeTimeoutMs and on disconnect', async () => {
  let stalledAborted = false;
  const stalledHarness = makeCfControlHarness({
    subscribeTimeoutMs: 25,
    onRenegotiate: (init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            stalledAborted = true;
            reject(new Error('aborted'));
          },
          { once: true },
        );
      }),
  });
  await stalledHarness.adapter.connect({
    provider: 'cloudflare-realtime',
    endpointUrl: 'https://edge.test/api/v2/sfu/cf',
    sessionId: 'RMICE:0',
    token: 'tok-ice',
    role: 'player',
    expiresAtMs: Date.now() + 60_000,
  });
  const initialRemoteCount = stalledHarness.remoteDescs.length;
  stalledHarness.adapter.updateIceServers([{ urls: 'turn:timeout.test:3478' }]);
  await new Promise<void>((r) => globalThis.setTimeout(r, 50));
  assert.equal(stalledAborted, true);
  assert.equal(stalledHarness.remoteDescs.length, initialRemoteCount);
  assert.equal(stalledHarness.adapter.getState(), 'connected');
  stalledHarness.adapter.disconnect();

  let resolveHung!: (r: Response) => void;
  let disconnectAborted = false;
  const disconnectHarness = makeCfControlHarness({
    onRenegotiate: (init) =>
      new Promise<Response>((resolve) => {
        resolveHung = resolve;
        init?.signal?.addEventListener(
          'abort',
          () => {
            disconnectAborted = true;
          },
          { once: true },
        );
      }),
  });
  await disconnectHarness.adapter.connect({
    provider: 'cloudflare-realtime',
    endpointUrl: 'https://edge.test/api/v2/sfu/cf',
    sessionId: 'RMICE:1',
    token: 'tok-ice',
    role: 'player',
    expiresAtMs: Date.now() + 60_000,
  });
  const countBeforeDisconnect = disconnectHarness.remoteDescs.length;
  disconnectHarness.adapter.updateIceServers([{ urls: 'turn:disconnect.test:3478' }]);
  await new Promise<void>((r) => globalThis.setTimeout(r, 5));
  disconnectHarness.adapter.disconnect();
  assert.equal(disconnectAborted, true);
  resolveHung(Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0-stale-answer' } }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 10));
  assert.equal(disconnectHarness.remoteDescs.length, countBeforeDisconnect);
});

test('createTurnIceRefresher retries turnDegraded after backoff and queues new attempt while prior fetch is inFlight', async () => {
  let clockMs = 1_700_000_000_000;
  let phase: 'degraded' | 'recovered' = 'degraded';
  const delivered: Array<readonly IceServerConfig[]> = [];
  let calls = 0;

  const refresher = createTurnIceRefresher({
    fetchImpl: async () => {
      calls += 1;
      if (phase === 'degraded') {
        return Response.json({ iceServers: [{ urls: 'stun:fallback.test:3478' }], turnDegraded: true });
      }
      return Response.json({
        iceServers: [{ urls: 'turn:recovered.test:3478', username: 'rec', credential: 'sec' }],
        ttlSec: 600,
      });
    },
    roomId: 'RMDEG2',
    localPid: 'p0',
    getReconnectToken: () => 'tok-deg',
    onIceServers: (servers) => {
      delivered.push(servers);
    },
    nowMs: () => clockMs,
  });

  // Degraded TURN response triggers backoff retry (not permanent disable) and recovers cleanly.
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 1 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 15));
  assert.equal(calls, 1);
  assert.deepEqual(delivered.at(-1), [{ urls: 'stun:fallback.test:3478' }]);

  phase = 'recovered';
  clockMs += TURN_RENEW_ERROR_BACKOFF_MS - 1;
  await refresher.tick(clockMs);
  assert.equal(calls, 1);

  clockMs += 1;
  await refresher.tick(clockMs);
  assert.equal(calls, 2);
  assert.deepEqual(delivered.at(-1), [{ urls: 'turn:recovered.test:3478', username: 'rec', credential: 'sec' }]);
  refresher.dispose();

  // Attempt 2 arriving while Attempt 1 fetch is still pending discards Attempt 1 and auto-triggers Attempt 2 in finally.
  let resolveAttempt1!: (r: Response) => void;
  let raceCalls = 0;
  const raceDelivered: Array<readonly IceServerConfig[]> = [];
  const raceRefresher = createTurnIceRefresher({
    fetchImpl: async () => {
      raceCalls += 1;
      if (raceCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveAttempt1 = resolve;
        });
      }
      return Response.json({
        iceServers: [{ urls: 'turn:attempt2.test:3478', username: 'u2', credential: 'c2' }],
        ttlSec: 600,
      });
    },
    roomId: 'RMRACE',
    localPid: 'p0',
    getReconnectToken: () => 'tok-race',
    onIceServers: (servers) => {
      raceDelivered.push(servers);
    },
    nowMs: () => clockMs,
  });

  raceRefresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 1 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 5));
  assert.equal(raceCalls, 1);

  // Start Attempt 2 while Attempt 1 is still inFlight -> queues pendingResync instead of dropping Attempt 2.
  raceRefresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 2 }));
  resolveAttempt1(
    Response.json({
      iceServers: [{ urls: 'turn:attempt1-stale.test:3478', username: 'u1', credential: 'c1' }],
      ttlSec: 600,
    }),
  );
  await new Promise<void>((r) => globalThis.setTimeout(r, 20));
  assert.equal(raceCalls, 2);
  assert.equal(raceDelivered.length, 1);
  assert.equal(raceDelivered[0]?.[0]?.urls, 'turn:attempt2.test:3478');
  raceRefresher.dispose();
});

test('failed or timed-out /renegotiate makes updateIceServers resolve false and keeps TurnIceRefresher on 60s backoff until recovery', async () => {
  let clockMs = 1_700_000_000_000;
  let renegMode: 'http500' | 'timeout' | 'ok' = 'http500';
  const harness = makeCfControlHarness({
    subscribeTimeoutMs: 15,
    onRenegotiate: (init) => {
      if (renegMode === 'http500') return new Response('fail', { status: 500 });
      if (renegMode === 'timeout') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0-recovered-answer' } });
    },
  });
  const deferred = new DeferredSfuTransport();
  await deferred.attachAndConnect(
    0,
    {
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://edge.test/api/v2/sfu/cf',
      sessionId: 'RMRETRY:1',
      token: 'tok-retry',
      role: 'player',
      expiresAtMs: clockMs + 60_000,
    },
    async () => harness.adapter,
  );

  // Direct adapter/deferred false contract on HTTP 500 and timeout.
  assert.equal(await deferred.updateIceServers([{ urls: 'turn:retry-0.test:3478' }]), false);
  renegMode = 'timeout';
  assert.equal(await deferred.updateIceServers([{ urls: 'turn:retry-timeout.test:3478' }]), false);

  let iceCalls = 0;
  renegMode = 'http500';
  const refresher = createTurnIceRefresher({
    fetchImpl: async () => {
      iceCalls += 1;
      return Response.json({
        iceServers: [{ urls: `turn:retry-${iceCalls}.test:3478`, username: 'u', credential: 'c' }],
        ttlSec: 600,
      });
    },
    roomId: 'RMRETRY',
    localPid: 'p0',
    getReconnectToken: () => 'tok-retry',
    onIceServers: (servers) => deferred.updateIceServers(servers),
    nowMs: () => clockMs,
  });

  // Initial playing refresh fails /renegotiate (HTTP 500) -> stays on 60s backoff (NOT 450s).
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 1 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 20));
  assert.equal(iceCalls, 1);

  clockMs += TURN_RENEW_ERROR_BACKOFF_MS - 1;
  await refresher.tick(clockMs);
  assert.equal(iceCalls, 1);

  // At +60_000ms, retry succeeds and then advances nextRefreshAtMs by 450_000ms.
  renegMode = 'ok';
  clockMs += 1;
  await refresher.tick(clockMs);
  assert.equal(iceCalls, 2);
  assert.equal(harness.remoteDescs.at(-1)?.sdp, 'v=0-recovered-answer');

  clockMs += 449_999;
  await refresher.tick(clockMs);
  assert.equal(iceCalls, 2);

  clockMs += 1;
  await refresher.tick(clockMs);
  assert.equal(iceCalls, 3);

  refresher.dispose();
  deferred.close();
});

test('noteInitialIceServers ignores stale attemptId without rewinding activeAttemptId or blocking subsequent ticks', async () => {
  let clockMs = 1_700_000_000_000;
  let seq = 0;
  const delivered: Array<readonly IceServerConfig[]> = [];

  const refresher = createTurnIceRefresher({
    fetchImpl: async () => {
      seq += 1;
      return Response.json({
        iceServers: [{ urls: `turn:attempt2-${seq}.test:3478`, username: 'u', credential: 'c' }],
        ttlSec: 600,
      });
    },
    roomId: 'RMSTALE',
    localPid: 'p0',
    getReconnectToken: () => 'tok-stale',
    onIceServers: (servers) => {
      delivered.push(servers);
    },
    nowMs: () => clockMs,
  });

  // Advance directly to attempt 2, then deliver late noteInitialIceServers for stale attempt 1.
  refresher.syncRoomView(makeRoomView({ state: 'playing', attemptId: 2 }));
  await new Promise<void>((r) => globalThis.setTimeout(r, 15));
  assert.equal(seq, 1);
  assert.equal(delivered.length, 1);

  refresher.noteInitialIceServers(1, [{ urls: 'turn:stale-init.test:3478', username: 's', credential: 'p' }], 600);

  // Subsequent TTL renewal for attempt 2 must still fire at +450_000ms and apply attempt 2's response cleanly.
  clockMs += 450_000;
  await refresher.tick(clockMs);
  assert.equal(seq, 2);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1]?.[0]?.urls, 'turn:attempt2-2.test:3478');

  refresher.dispose();
});
