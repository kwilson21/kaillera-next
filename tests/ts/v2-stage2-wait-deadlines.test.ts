import assert from 'node:assert/strict';
import test from 'node:test';
import { LOBBY_OWNER_GRACE_S } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { probeRoomClosed, shouldHideJoinLinkForFatal } from '../../web/play/host-return-runtime.ts';
import { createRoomConnectGuards } from '../../web/play/room-connect-guards.ts';
import { DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS, fetchSfuCredentials } from '../../web/play/sfu-credentials.ts';
import { getShellWait, SHELL_WAIT_GAPS, SHELL_WAITS, type ShellWaitHandle } from '../../web/play/shell-waits.ts';
import { DEFAULT_SFU_ATTACH_TIMEOUT_MS, DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import {
  RoomWsClient,
  WS_CLOSE_SERVICE_RESTART,
  WS_CONNECT_DEADLINE_MS,
  type MinimalWebSocket,
} from '../../web/transport/room-ws-client.ts';
import type {
  SfuConnectionState,
  SfuSessionCredentials,
  SfuTransportAdapter,
} from '../../web/transport/sfu-adapter.ts';

const ROOM_META = {
  roomId: 'ROOM01',
  roomVersion: 1,
  engineVersion: 'v2' as const,
  mode: 'rollback' as const,
  listed: true,
  hasPassword: false,
  captureAllowed: false,
  roomOwnerId: 'p-host',
  matchHostSlot: 0,
  attemptId: 0,
  delay: 2,
  gameId: 'ssb64',
  romSha256: null,
  sessionSaveHash: null,
  spectatorCount: 0,
  state: 'lobby' as const,
};
const SEAT_REST = { sfuOnlyPreferred: false, romReady: false, sealedAtFrame: null };
const makeRoomView = (hostConnected = true): RoomView => ({
  ...ROOM_META,
  seats: [0, 1, 2, 3].map((slot) => ({
    slot,
    pid: ['p-host', 'p-guest', null, null][slot] ?? null,
    name: ['Alice', 'Bob', null, null][slot] ?? null,
    seatGeneration: slot < 2 ? 1 : 0,
    connected: slot === 0 ? hostConnected : slot === 1,
    disconnectedAtMs: slot === 0 && !hostConnected ? 500 : null,
    ...SEAT_REST,
  })),
});

function makeSfuAdapter(): SfuTransportAdapter & { closeCount: number } {
  let state: SfuConnectionState = 'disconnected';
  const noop = () => () => {};
  const zDiag = {
    sessionId: null,
    inputsChannelOpen: false,
    controlChannelOpen: false,
    bytesSent: 0,
    bytesReceived: 0,
  };
  const stub = {
    provider: 'cloudflare-realtime' as const,
    localSlot: 1,
    closeCount: 0,
    connect: async () => void (state = 'connected'),
    disconnect: async () => void (state = 'disconnected'),
    getState: () => state,
    getActivePath: () => 'sfu' as const,
    getRttMs: () => 25,
    sendInputs() {},
    sendControl() {},
    onInputs: noop,
    onControl: noop,
    switchPath() {},
    close: () => {
      stub.closeCount += 1;
      state = 'closed';
    },
    getDiagnostics: () => ({ provider: 'cloudflare-realtime' as const, state, ...zDiag }),
  };
  return stub;
}

const CREDS: SfuSessionCredentials = {
  provider: 'cloudflare-realtime',
  endpointUrl: 'https://edge.example.test/api/v2/sfu/cf',
  sessionId: 'ROOM01:0',
  token: 'tok-1',
  role: 'player',
  expiresAtMs: Date.now() + 60_000,
};

test('RoomWsClient enforces connect deadline, clears timers on joined or close(), and stops at reconnect deadline', () => {
  assert.equal(WS_CONNECT_DEADLINE_MS, 10_000);
  assert.equal(DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_SFU_ATTACH_TIMEOUT_MS, 10_000);
  assert.equal(SHELL_WAIT_GAPS.length, 0);
  assert.equal(getShellWait('host-return-wait').deadlineMs, LOBBY_OWNER_GRACE_S * 1000);
  assert.ok(SHELL_WAITS.some((w) => w.id === 'ws-room-connect'));

  let clockMs = 1_000;
  let nextTimerId = 1;
  const activeTimers = new Map<number, { fn: () => void; delayMs: number }>();
  type FakeWs = MinimalWebSocket & { closeCount: number };
  const fakeSock = (sockets: FakeWs[]): FakeWs => {
    const s: FakeWs = {
      readyState: 1,
      closeCount: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send() {},
      close() {
        s.closeCount += 1;
      },
    };
    sockets.push(s);
    return s;
  };
  const makeHarness = (connectDeadlineMs: number, reconnectDeadlineMs = 20_000) => {
    const sockets: FakeWs[] = [];
    const retries: Array<() => void> = [];
    const retryDelays: number[] = [];
    const errors: string[] = [];
    const views: unknown[] = [];
    const client = new RoomWsClient({
      url: 'wss://example.test/room/ROOM01/ws',
      pid: 'p-host',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: () => fakeSock(sockets),
      scheduleReconnect: (delayMs, fn) => {
        retryDelays.push(delayMs);
        retries.push(fn);
      },
      scheduleTimeout: (delayMs, fn) => {
        const id = nextTimerId++;
        activeTimers.set(id, { fn, delayMs });
        return () => activeTimers.delete(id);
      },
      connectDeadlineMs,
      reconnectDeadlineMs,
      nowMs: () => clockMs,
      onRoomView: (v) => views.push(v),
      onError: (code) => errors.push(code),
    });
    return { client, sockets, retries, retryDelays, errors, views };
  };

  const h1 = makeHarness(250);
  h1.client.connect();
  assert.equal(activeTimers.size, 1);
  const firstEntry = [...activeTimers.entries()][0]!;
  assert.equal(firstEntry[1].delayMs, 250);
  activeTimers.delete(firstEntry[0]);
  firstEntry[1].fn();
  assert.deepEqual([h1.sockets[0]!.closeCount, h1.errors], [1, ['ws-connect-timeout']]);
  h1.client.close();
  assert.equal(activeTimers.size, 0);

  const h2 = makeHarness(500, 2_000);
  h2.client.connect();
  const joined = {
    type: 'joined',
    role: 'player',
    slot: 0,
    seatGeneration: 1,
    reconnectToken: 'tok-1',
    view: makeRoomView(),
  };
  h2.sockets[0]!.onmessage?.({ data: JSON.stringify(joined) });
  assert.equal(activeTimers.size, 0);
  h2.sockets[0]!.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'restart' });
  clockMs += 500;
  h2.retries.shift()!();
  assert.deepEqual([h2.sockets.length, activeTimers.size], [2, 1]);
  clockMs += 1_600;
  h2.sockets[1]!.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'down' });
  assert.deepEqual([activeTimers.size, h2.retries.length, h2.errors], [0, 0, ['reconnect-deadline']]);
  h2.client.close();

  clockMs = 1_000;
  const h3 = makeHarness(10_000, 20_000);
  h3.client.connect();
  h3.sockets[0]!.onmessage?.({ data: JSON.stringify(joined) });
  h3.sockets[0]!.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'restart' });
  clockMs = 19_000;
  h3.retries.shift()!();
  assert.equal(activeTimers.size, 1);
  const clamped = [...activeTimers.entries()][0]!;
  assert.equal(clamped[1].delayMs, 2_000);
  clockMs = 21_000;
  activeTimers.delete(clamped[0]);
  clamped[1].fn();
  assert.deepEqual(
    [h3.sockets[1]!.closeCount, activeTimers.size, h3.retries.length, h3.errors],
    [1, 0, 0, ['reconnect-deadline']],
  );
  h3.client.close();

  clockMs = 1_000;
  const h4 = makeHarness(10_000, 20_000);
  h4.client.connect();
  h4.sockets[0]!.onmessage?.({ data: JSON.stringify(joined) });
  h4.sockets[0]!.onclose?.({ code: WS_CLOSE_SERVICE_RESTART, reason: 'restart' });
  clockMs = 19_000;
  h4.retries.shift()!();
  clockMs = 21_000;
  h4.sockets[1]!.onmessage?.({ data: JSON.stringify(joined) });
  assert.deepEqual(
    [h4.views.length, h4.sockets[1]!.closeCount, activeTimers.size, h4.retries.length, h4.errors],
    [1, 1, 0, 0, ['reconnect-deadline']],
  );
  h4.client.close();

  clockMs = 1_000;
  const h5 = makeHarness(10_000, 20_000);
  h5.client.connect();
  h5.sockets[0]!.onmessage?.({ data: JSON.stringify(joined) });
  for (let i = 0; i < 4; i += 1) {
    h5.sockets[i]!.onclose?.({ code: 1006, reason: 'drop' });
    h5.retries.shift()!();
  }
  clockMs = 19_000;
  h5.sockets[4]!.onclose?.({ code: 1006, reason: 'drop' });
  assert.equal(h5.retryDelays.at(-1), 2_000);
  clockMs = 21_000;
  h5.retries.shift()!();
  assert.deepEqual([h5.sockets.length, h5.errors], [5, ['reconnect-deadline']]);
  h5.client.close();
});

test('fetchSfuCredentials aborts hanging requests via AbortSignal on timeoutMs expiry', async () => {
  let aborted = false;
  const hangFetch: typeof fetch = async (_i, init) => {
    init?.signal?.addEventListener('abort', () => void (aborted = true));
    return new Promise<Response>(() => {});
  };
  const opts = { roomId: 'ROOM01', reconnectToken: 'tok', provider: 'cloudflare-realtime' as const, timeoutMs: 25 };
  await assert.rejects(() => fetchSfuCredentials(hangFetch, opts), /timed out after 25ms/);
  assert.equal(aborted, true);
});

test('DeferredSfuTransport times out hanging attachAndConnect and closes late-resolving stale adapters', async () => {
  const transport = new DeferredSfuTransport();
  let resolve1!: (a: SfuTransportAdapter) => void;
  const f1 = () => new Promise<SfuTransportAdapter>((r) => (resolve1 = r));
  await assert.rejects(() => transport.attachAndConnect(1, CREDS, f1, 25), /timed out after 25ms/);
  assert.equal(transport.isConnected(), false);
  const late1 = makeSfuAdapter();
  resolve1(late1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(late1.closeCount, 1, 'late-resolving adapter must be closed');

  let resolve2!: (a: SfuTransportAdapter) => void;
  const f2 = () => new Promise<SfuTransportAdapter>((r) => (resolve2 = r));
  const pending = transport.attachAndConnect(1, CREDS, f2, 500);
  transport.close();
  assert.equal(await pending, false);
  const late2 = makeSfuAdapter();
  resolve2(late2);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(late2.closeCount, 1);

  const transport2 = new DeferredSfuTransport();
  const failAdapter = makeSfuAdapter();
  failAdapter.connect = async () => {
    throw new Error('connect-boom');
  };
  await assert.rejects(() => transport2.attachAndConnect(1, CREDS, async () => failAdapter, 500), /connect-boom/);
  assert.equal(failAdapter.closeCount, 1);
  assert.equal(transport2.isConnected(), false);

  let createPcCount = 0;
  let pcClosed = 0;
  let capturedSignal: AbortSignal | null | undefined;
  let resolveSessionFetch!: (r: Response) => void;
  const cf = new CfRealtimeAdapter({
    localSlot: 1,
    fetchImpl: async (url, init) => {
      capturedSignal = init?.signal;
      if (String(url).endsWith('/sessions/new')) return new Promise<Response>((r) => (resolveSessionFetch = r));
      return Response.json({
        dataChannels: [
          { location: 'local', dataChannelName: 'inputs', id: 1 },
          { location: 'local', dataChannelName: 'control', id: 2 },
        ],
      });
    },
    createPeerConnection: () => {
      createPcCount += 1;
      return {
        createDataChannel: (label) => ({
          label,
          readyState: 'open',
          bufferedAmount: 0,
          binaryType: 'arraybuffer',
          onopen: null,
          onclose: null,
          onmessage: null,
          send() {},
          close() {},
        }),
        createOffer: async () => ({ type: 'offer' as const, sdp: 'v=0-offer' }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => {},
        close() {
          pcClosed += 1;
        },
      };
    },
  });
  const transport3 = new DeferredSfuTransport();
  await assert.rejects(() => transport3.attachAndConnect(1, CREDS, async () => cf, 25), /timed out after 25ms/);
  assert.equal(capturedSignal?.aborted, true);
  resolveSessionFetch(Response.json({ sessionId: 'cf-late', sessionDescription: { type: 'answer', sdp: 'v=0-ans' } }));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([createPcCount, cf.getState()], [1, 'closed']);
  assert.ok(pcClosed >= 1);
});

test('createRoomConnectGuards arms host-return grace watchdog, cancels on reconnect/dispose, and recovers WS/SFU errors', () => {
  const dispatches: string[] = [];
  const statuses: string[] = [];
  const fatalCalls: Array<{ message: string; code: string | undefined }> = [];
  const armed: Array<{ cancelCount: number; fire: () => void }> = [];
  const guards = createRoomConnectGuards({
    localPid: 'p-guest',
    getShellBinder: () => ({ dispatch: (ev) => dispatches.push(ev.type) }),
    setStatus: (msg) => statuses.push(msg),
    onFatalError: (message, code) => fatalCalls.push({ message, code }),
    startWait: (id, onDeadline): ShellWaitHandle => {
      assert.equal(id, 'host-return-wait');
      const e = { cancelCount: 0, fire: () => onDeadline('recovery:host-return-timeout') };
      armed.push(e);
      return {
        id,
        deadlineMs: LOBBY_OWNER_GRACE_S * 1000,
        done: () => void (e.cancelCount += 1),
        cancel: () => void (e.cancelCount += 1),
      };
    },
  });

  guards.syncOwnerGrace(makeRoomView(false));
  guards.syncOwnerGrace(makeRoomView(false));
  assert.deepEqual([armed.length, armed[0]!.cancelCount], [1, 0]);
  guards.syncOwnerGrace(makeRoomView(true));
  assert.equal(armed[0]!.cancelCount, 1);
  guards.syncOwnerGrace(makeRoomView(false));
  armed[1]!.fire();
  guards.handleSfuError('SFU attach timed out');
  guards.handleWsError('ws-connect-timeout', 'WS connect timed out');
  assert.deepEqual(dispatches, [
    'recovery:host-return-timeout',
    'recovery:sfu-attach-timeout',
    'recovery:ws-connect-timeout',
  ]);
  assert.deepEqual(fatalCalls, [{ message: 'WS connect timed out', code: 'ws-connect-timeout' }]);
  assert.equal(
    statuses.some((s) => /\bSFU\b/i.test(s)),
    false,
  );
  assert.equal(shouldHideJoinLinkForFatal('reconnect-deadline'), true);
  assert.equal(shouldHideJoinLinkForFatal('ROOM_FULL'), false);
  guards.dispose();
});

test('probeRoomClosed redirects on 404 or closed state and ignores open/error responses', async () => {
  let hits = 0;
  probeRoomClosed(
    async () => new Response('missing', { status: 404 }),
    'OLD1',
    () => void (hits += 1),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(hits, 1);

  probeRoomClosed(
    async () => Response.json({ state: 'closed' }),
    'OLD2',
    () => void (hits += 1),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(hits, 2);

  probeRoomClosed(
    async () => Response.json({ state: 'lobby' }),
    'OPEN1',
    () => void (hits += 1),
  );
  probeRoomClosed(
    async () => new Response('err', { status: 500 }),
    'ERR1',
    () => void (hits += 1),
  );
  probeRoomClosed(
    async () => Promise.reject(new Error('offline')),
    'NET1',
    () => void (hits += 1),
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(hits, 2);
});
