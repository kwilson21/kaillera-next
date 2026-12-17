import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from '../../shared/zod-jitless.ts';
import { INPUT_WIRE_VERSION } from '../../shared/constants.ts';
import { decodeControlEnvelope, encodeControlEnvelope } from '../../shared/protocol/control-codec.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import { encodeInputPacket, NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import type {
  MinimalDataChannel,
  MinimalDataChannelInit,
  MinimalPeerConnection,
} from '../../web/transport/cf-realtime-channels.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import type { SfuSessionCredentials } from '../../web/transport/sfu-adapter.ts';

function makeCreds(slot: number): SfuSessionCredentials {
  return {
    provider: 'cloudflare-realtime',
    endpointUrl: 'https://edge.test/api/v2/sfu/cf',
    sessionId: `seed-${slot}`,
    token: `tok-${slot}`,
    role: 'player',
    expiresAtMs: Date.now() + 60_000,
  };
}

interface MockDcRecord {
  readonly label: string;
  readonly init: MinimalDataChannelInit | undefined;
  readonly dc: MinimalDataChannel & { closeCount: number };
}

function makeMockPcHarness() {
  const created: MockDcRecord[] = [];
  const pc: MinimalPeerConnection = {
    createDataChannel(label, init) {
      const dc: MinimalDataChannel & { closeCount: number } = {
        label,
        readyState: 'open',
        bufferedAmount: 0,
        binaryType: 'arraybuffer',
        onopen: null,
        onclose: null,
        onmessage: null,
        closeCount: 0,
        send() {},
        close() {
          dc.closeCount += 1;
        },
      };
      created.push({ label, init, dc });
      return dc;
    },
    async createOffer() {
      return { type: 'offer', sdp: 'v=0-offer' };
    },
    async setLocalDescription() {},
    async setRemoteDescription() {},
    close() {},
  };
  return { created, pc };
}

function makeCfFetch(
  sessionId: string,
  remoteDcCalls: Array<{ url: string; body: unknown }>,
  pauseRemote?: () => Promise<void>,
) {
  let idSeq = 20;
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/sessions/new')) {
      return Response.json({ sessionId, sessionDescription: { type: 'answer', sdp: 'v=0-ans' } });
    }
    const reqSchema = z.object({
      dataChannels: z.array(
        z.object({
          location: z.enum(['local', 'remote']),
          dataChannelName: z.string(),
          sessionId: z.string().optional(),
        }),
      ),
    });
    const parsed = reqSchema.parse(JSON.parse(String(init?.body ?? '{}')));
    const isRemote = parsed.dataChannels.some((d) => d.location === 'remote');
    if (isRemote) {
      remoteDcCalls.push({ url, body: parsed });
      if (pauseRemote) await pauseRemote();
    }
    return Response.json({
      dataChannels: parsed.dataChannels.map((ch) => {
        const base = { location: ch.location, dataChannelName: ch.dataChannelName, id: idSeq++ };
        return ch.sessionId ? { ...base, sessionId: ch.sessionId } : base;
      }),
    });
  };
}

test('CfRealtimeAdapter syncRemotePeers delivers bidirectional inputs/control, dedupes, and cleans departed/rotated peers', async () => {
  const pc0 = makeMockPcHarness();
  const pc1 = makeMockPcHarness();
  const calls0: Array<{ url: string; body: unknown }> = [];
  const calls1: Array<{ url: string; body: unknown }> = [];

  const a0 = new CfRealtimeAdapter({
    localSlot: 0,
    createPeerConnection: () => pc0.pc,
    fetchImpl: makeCfFetch('cf-sess-0', calls0),
  });
  const a1 = new CfRealtimeAdapter({
    localSlot: 1,
    createPeerConnection: () => pc1.pc,
    fetchImpl: makeCfFetch('cf-sess-1', calls1),
  });
  await a0.connect(makeCreds(0));
  await a1.connect(makeCreds(1));

  const rxInputs0: Array<{ slot: number; payload: number[] }> = [];
  const rxCtrl0: Array<{ slot: number; msg: ControlMessage }> = [];
  const rxInputs1: Array<{ slot: number; payload: number[] }> = [];
  a0.onInputs((slot, payload) => rxInputs0.push({ slot, payload: [...payload] }));
  a0.onControl((slot, msg) => rxCtrl0.push({ slot, msg }));
  a1.onInputs((slot, payload) => rxInputs1.push({ slot, payload: [...payload] }));

  const peers = [
    { slot: 0, sessionId: 'cf-sess-0' },
    { slot: 1, sessionId: 'cf-sess-1' },
  ];
  await Promise.all([a0.syncRemotePeers(peers), a0.syncRemotePeers(peers)]);
  await a1.syncRemotePeers(peers);

  assert.equal(calls0.length, 1);
  assert.equal(calls1.length, 1);

  const remoteIn0 = pc0.created.find((c) => c.label === 'inputs-p1');
  const remoteCtrl0 = pc0.created.find((c) => c.label === 'control-p1');
  const remoteIn1 = pc1.created.find((c) => c.label === 'inputs-p0');
  assert.ok(remoteIn0 && remoteCtrl0 && remoteIn1);
  assert.equal(remoteIn0.init?.negotiated, true);
  assert.equal(remoteCtrl0.init?.negotiated, true);

  // Even if wire slot byte differs on raw test payloads, fallbackSlot sets slot; KN packets & control envelopes must match peer.slot.
  remoteIn0.dc.onmessage?.({ data: new Uint8Array([3, 42, 43]) });
  const ctrlMsg: ControlMessage = { type: 'gap-ask', attemptId: 1, targetSlot: 0, fromFrame: 4, toFrame: 8 };
  const forgedKn = new Uint8Array(
    encodeInputPacket({
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: 2,
      startFrame: 5,
      ackFrame: -1,
      frames: [NEUTRAL_INPUT],
    }),
  );
  const forgedFramed = new Uint8Array(1 + forgedKn.byteLength);
  forgedFramed[0] = 1;
  forgedFramed.set(forgedKn, 1);
  remoteIn0.dc.onmessage?.({ data: forgedFramed });
  const validKn = new Uint8Array(
    encodeInputPacket({
      version: INPUT_WIRE_VERSION,
      attemptId: 1,
      slot: 1,
      startFrame: 5,
      ackFrame: -1,
      frames: [NEUTRAL_INPUT],
    }),
  );
  const validFramed = new Uint8Array(1 + validKn.byteLength);
  validFramed[0] = 1;
  validFramed.set(validKn, 1);
  remoteIn0.dc.onmessage?.({ data: validFramed });

  remoteCtrl0.dc.onmessage?.({ data: encodeControlEnvelope(2, ctrlMsg) });
  remoteCtrl0.dc.onmessage?.({ data: encodeControlEnvelope(1, ctrlMsg) });
  remoteCtrl0.dc.onmessage?.({ data: JSON.stringify({ fromSlot: 1, message: ctrlMsg }) });
  remoteIn1.dc.onmessage?.({ data: new Uint8Array([0, 99]) });

  const localCtrl0 = pc0.created.find((c) => c.label === 'control');
  assert.equal(localCtrl0?.dc.binaryType, 'arraybuffer');
  assert.equal(remoteCtrl0.dc.binaryType, 'arraybuffer');
  const sentControlPayloads: Array<Uint8Array | string> = [];
  if (localCtrl0) {
    localCtrl0.dc.send = (d) => sentControlPayloads.push(d instanceof ArrayBuffer ? new Uint8Array(d) : d);
    a0.sendControl(ctrlMsg);
  }
  assert.equal(sentControlPayloads.length, 1);
  assert.ok(sentControlPayloads[0] instanceof Uint8Array);
  assert.deepEqual(decodeControlEnvelope(sentControlPayloads[0]!), { fromSlot: 0, message: ctrlMsg });

  assert.deepEqual(rxInputs0, [
    { slot: 1, payload: [42, 43] },
    { slot: 1, payload: [...validKn] },
  ]);
  assert.deepEqual(rxCtrl0, [
    { slot: 1, msg: ctrlMsg },
    { slot: 1, msg: ctrlMsg },
  ]);
  assert.deepEqual(rxInputs1, [{ slot: 0, payload: [99] }]);

  // Rotating peer sessionId closes old channels and opens new ones.
  await a0.syncRemotePeers([
    { slot: 0, sessionId: 'cf-sess-0' },
    { slot: 1, sessionId: 'cf-sess-1-v2' },
  ]);
  assert.deepEqual([remoteIn0.dc.closeCount, remoteCtrl0.dc.closeCount, calls0.length], [1, 1, 2]);
  const rotatedIn = pc0.created.find((c) => c.label === 'inputs-p1' && c.dc !== remoteIn0.dc);
  assert.ok(rotatedIn);

  // Removing departed peer closes remaining channels.
  await a0.syncRemotePeers([{ slot: 0, sessionId: 'cf-sess-0' }]);
  assert.equal(rotatedIn.dc.closeCount, 1);
  a0.close();
  a1.close();
});

test('CfRealtimeAdapter aborts in-flight remote sync on close() and DeferredSfuTransport applies buffered peers after connect', async () => {
  let releaseRemote!: () => void;
  let capturedSignal: AbortSignal | null | undefined;
  const pc = makeMockPcHarness();
  const baseFetch = makeCfFetch('cf-sess-0', [], () => new Promise<void>((r) => (releaseRemote = r)));
  const adapter = new CfRealtimeAdapter({
    localSlot: 0,
    createPeerConnection: () => pc.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        capturedSignal = init?.signal;
      }
      return baseFetch(input, init);
    },
  });

  const transport = new DeferredSfuTransport();
  transport.syncRemotePeers([
    { slot: 0, sessionId: 'cf-sess-0' },
    { slot: 1, sessionId: 'cf-sess-1' },
  ]);
  const attachPromise = transport.attachAndConnect(0, makeCreds(0), async () => adapter, 2_000);
  for (let i = 0; i < 20 && !capturedSignal; i += 1) await new Promise((r) => setTimeout(r, 2));
  assert.ok(capturedSignal);
  assert.equal(capturedSignal.aborted, false);
  const countBeforeClose = pc.created.length;
  transport.close();
  assert.equal(capturedSignal.aborted, true);
  releaseRemote();
  await attachPromise;
  assert.equal(pc.created.length, countBeforeClose);
  assert.equal(adapter.getState(), 'closed');
});

test('CfRealtimeAdapter aborts stalled remote subscribe at subscribeTimeoutMs, removes inFlightRemote, and retries cleanly', async () => {
  let remoteAttempt = 0;
  let stalledSignal: AbortSignal | null | undefined;
  const errors: string[] = [];
  const pc = makeMockPcHarness();
  const baseFetch = makeCfFetch('cf-sess-0', []);
  const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
  const adapter = new CfRealtimeAdapter({
    localSlot: 0,
    subscribeTimeoutMs: 25,
    onRemoteSyncError: (msg) => errors.push(msg),
    scheduleRetry: (delayMs, fn) => {
      scheduled.push({ delayMs, fn });
      return () => {};
    },
    createPeerConnection: () => pc.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        remoteAttempt += 1;
        if (remoteAttempt === 1) {
          stalledSignal = init?.signal;
          return new Promise<Response>(() => {});
        }
      }
      return baseFetch(input, init);
    },
  });
  await adapter.connect(makeCreds(0));
  await adapter.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  assert.equal(stalledSignal?.aborted, true);
  assert.deepEqual([remoteAttempt, scheduled.length, scheduled[0]?.delayMs], [1, 1, 250]);
  scheduled.shift()!.fn();
  for (let i = 0; i < 20 && !pc.created.some((c) => c.label === 'inputs-p1'); i += 1) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.ok(pc.created.some((c) => c.label === 'inputs-p1'));
  assert.deepEqual([remoteAttempt, errors.length], [2, 0]);
  adapter.close();
});

test('CfRealtimeAdapter recovers via bounded backoff in idle room, triggers onRemoteSyncError on exhaustion, and cancels timer on close', async () => {
  // 1) Transient 500s recover via [250, 500] backoff without a second syncRemotePeers call.
  let attempt1 = 0;
  const delays1: number[] = [];
  const errors1: string[] = [];
  const retries1: Array<() => void> = [];
  const pc1 = makeMockPcHarness();
  const baseFetch1 = makeCfFetch('cf-sess-0', []);
  const a1 = new CfRealtimeAdapter({
    localSlot: 0,
    onRemoteSyncError: (m) => errors1.push(m),
    scheduleRetry: (d, fn) => {
      delays1.push(d);
      retries1.push(fn);
      return () => {};
    },
    createPeerConnection: () => pc1.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        attempt1 += 1;
        if (attempt1 <= 2) return new Response('err', { status: 500 });
      }
      return baseFetch1(input, init);
    },
  });
  await a1.connect(makeCreds(0));
  await a1.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  assert.equal(retries1.length, 1);
  retries1.shift()!();
  for (let i = 0; i < 20 && delays1.length < 2; i += 1) await new Promise((r) => setTimeout(r, 2));
  retries1.shift()!();
  for (let i = 0; i < 20 && !pc1.created.some((c) => c.label === 'inputs-p1'); i += 1) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.deepEqual([delays1, attempt1, errors1.length], [[250, 500], 3, 0]);
  a1.close();

  // 2) Exhaustion after [250, 500, 1000, 2000] calls onRemoteSyncError; close() cancels pending retry timer.
  const delays2: number[] = [];
  const errors2: string[] = [];
  const retries2: Array<() => void> = [];
  let cancelCount = 0;
  const pc2 = makeMockPcHarness();
  const baseFetch2 = makeCfFetch('cf-sess-0', []);
  const a2 = new CfRealtimeAdapter({
    localSlot: 0,
    onRemoteSyncError: (m) => errors2.push(m),
    scheduleRetry: (d, fn) => {
      delays2.push(d);
      retries2.push(fn);
      return () => {
        cancelCount += 1;
      };
    },
    createPeerConnection: () => pc2.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        return new Response('down', { status: 503 });
      }
      return baseFetch2(input, init);
    },
  });
  await a2.connect(makeCreds(0));
  await a2.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  for (let step = 0; step < 4; step += 1) {
    assert.equal(errors2.length, 0);
    retries2.shift()!();
    for (let i = 0; i < 20 && delays2.length < step + 2 && errors2.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
  }
  assert.deepEqual(delays2, [250, 500, 1000, 2000]);
  assert.equal(errors2.length, 1);

  // Verify close() cancels an active pending retry timer.
  const a3 = new CfRealtimeAdapter({
    localSlot: 0,
    scheduleRetry: (_d, _fn) => () => {
      cancelCount += 1;
    },
    createPeerConnection: () => makeMockPcHarness().pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        return new Response('down', { status: 503 });
      }
      return baseFetch2(input, init);
    },
  });
  await a3.connect(makeCreds(0));
  const beforeCloseCancel = cancelCount;
  await a3.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  a3.close();
  assert.equal(cancelCount, beforeCloseCancel + 1);
});

test('CfRealtimeAdapter retries local datachannels/new errorCode responses (and partial allocations) cleanly via scheduleRetry', async () => {
  const localRequests: string[][] = [];
  const retryDelays: number[] = [];
  const scheduled: Array<() => void> = [];
  let attempt = 0;
  const pcHarness = makeMockPcHarness();
  const baseFetch = makeCfFetch('cf-sess-0', []);

  const adapter = new CfRealtimeAdapter({
    localSlot: 0,
    scheduleRetry: (delayMs, fn) => {
      retryDelays.push(delayMs);
      scheduled.push(fn);
      return () => {};
    },
    createPeerConnection: () => pcHarness.pc,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/datachannels/new')) {
        const body = z
          .object({ dataChannels: z.array(z.object({ location: z.string(), dataChannelName: z.string() })) })
          .parse(JSON.parse(String(init?.body ?? '{}')));
        localRequests.push(body.dataChannels.map((ch) => ch.dataChannelName));
        attempt += 1;
        if (attempt === 1) {
          return Response.json({
            dataChannels: [
              {
                location: 'local',
                dataChannelName: 'inputs',
                errorCode: 'not_ready',
                errorDescription: 'SCTP initializing',
              },
              {
                location: 'local',
                dataChannelName: 'control',
                errorCode: 'not_ready',
                errorDescription: 'SCTP initializing',
              },
            ],
          });
        }
        if (attempt === 2) {
          return Response.json({
            dataChannels: [
              { location: 'local', dataChannelName: 'inputs', id: 10 },
              {
                location: 'local',
                dataChannelName: 'control',
                errorCode: 'not_ready',
                errorDescription: 'control channel pending',
              },
            ],
          });
        }
      }
      return baseFetch(input, init);
    },
  });

  const connectPromise = adapter.connect(makeCreds(0));
  for (let i = 0; i < 20 && scheduled.length < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
  assert.equal(scheduled.length, 1);
  scheduled.shift()!();
  for (let i = 0; i < 20 && scheduled.length < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
  assert.equal(scheduled.length, 1);
  scheduled.shift()!();
  await connectPromise;

  assert.deepEqual(retryDelays, [250, 500]);
  assert.deepEqual(localRequests, [['inputs', 'control'], ['inputs', 'control'], ['control']]);
  assert.equal(adapter.getState(), 'connected');
  assert.ok(pcHarness.created.some((ch) => ch.label === 'inputs' && ch.init?.id === 10));
  assert.ok(pcHarness.created.some((ch) => ch.label === 'control'));
  adapter.close();
});

test('CfRealtimeAdapter surfaces readable error on exhausted local datachannels/new errors and cancels retry on disconnect', async () => {
  const retryDelays: number[] = [];
  const scheduled: Array<() => void> = [];
  let cancelCount = 0;
  const pc1 = makeMockPcHarness();
  const baseFetch = makeCfFetch('cf-sess-0', []);

  const failingAdapter = new CfRealtimeAdapter({
    localSlot: 0,
    scheduleRetry: (delayMs, fn) => {
      retryDelays.push(delayMs);
      scheduled.push(fn);
      return () => {};
    },
    createPeerConnection: () => pc1.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new')) {
        return Response.json({
          dataChannels: [
            {
              location: 'local',
              dataChannelName: 'inputs',
              errorCode: 'not_ready',
              errorDescription: 'SCTP initializing',
            },
            {
              location: 'local',
              dataChannelName: 'control',
              errorCode: 'not_ready',
              errorDescription: 'SCTP initializing',
            },
          ],
        });
      }
      return baseFetch(input, init);
    },
  });

  const failPromise = failingAdapter.connect(makeCreds(0));
  for (let step = 0; step < 3; step += 1) {
    for (let i = 0; i < 20 && scheduled.length < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
    scheduled.shift()!();
  }
  try {
    await failPromise;
    assert.fail('Expected failPromise to reject');
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.equal(err.message, 'Cloudflare Realtime DataChannel error (not_ready): SCTP initializing');
    assert.ok(!err.message.includes('invalid_type'));
  }
  assert.deepEqual(retryDelays, [250, 500, 1000]);

  const pc2 = makeMockPcHarness();
  let abortScheduled = false;
  const abortedAdapter = new CfRealtimeAdapter({
    localSlot: 0,
    scheduleRetry: () => {
      abortScheduled = true;
      return () => {
        cancelCount += 1;
      };
    },
    createPeerConnection: () => pc2.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new')) {
        return Response.json({
          dataChannels: [{ location: 'local', dataChannelName: 'inputs', errorCode: 'not_ready' }],
        });
      }
      return baseFetch(input, init);
    },
  });
  const abortPromise = abortedAdapter.connect(makeCreds(0));
  for (let i = 0; i < 20 && !abortScheduled; i += 1) await new Promise((r) => setTimeout(r, 2));
  abortedAdapter.disconnect();
  await abortPromise;
  assert.equal(cancelCount, 1);
  assert.equal(pc2.created.find((c) => c.label === '_bootstrap')?.dc.closeCount, 1);
});

test('CfRealtimeAdapter remote datachannels/new errorCode triggers bounded retry recovery and readable exhaustion error', async () => {
  // 1) Transient remote errorCode recovers on retry.
  let attempt1 = 0;
  const delays1: number[] = [];
  const errors1: string[] = [];
  const retries1: Array<() => void> = [];
  const pc1 = makeMockPcHarness();
  const baseFetch = makeCfFetch('cf-sess-0', []);
  const a1 = new CfRealtimeAdapter({
    localSlot: 0,
    onRemoteSyncError: (m) => errors1.push(m),
    scheduleRetry: (d, fn) => {
      delays1.push(d);
      retries1.push(fn);
      return () => {};
    },
    createPeerConnection: () => pc1.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        attempt1 += 1;
        if (attempt1 === 1) {
          return Response.json({
            dataChannels: [
              {
                location: 'remote',
                sessionId: 'cf-sess-1',
                dataChannelName: 'inputs',
                errorCode: 'session_not_ready',
                errorDescription: 'Remote peer not published',
              },
            ],
          });
        }
      }
      return baseFetch(input, init);
    },
  });
  await a1.connect(makeCreds(0));
  await a1.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  assert.equal(delays1.length, 1);
  retries1.shift()!();
  for (let i = 0; i < 20 && !pc1.created.some((c) => c.label === 'inputs-p1'); i += 1) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.deepEqual([delays1, attempt1, errors1.length], [[250], 2, 0]);
  a1.close();

  // 2) Exhausted remote errorCode reports readable CfDataChannelApiError message.
  const errors2: string[] = [];
  const retries2: Array<() => void> = [];
  const pc2 = makeMockPcHarness();
  const a2 = new CfRealtimeAdapter({
    localSlot: 0,
    onRemoteSyncError: (m) => errors2.push(m),
    scheduleRetry: (_d, fn) => {
      retries2.push(fn);
      return () => {};
    },
    createPeerConnection: () => pc2.pc,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        return Response.json({
          dataChannels: [
            {
              location: 'remote',
              sessionId: 'cf-sess-1',
              dataChannelName: 'inputs',
              errorCode: 'session_not_ready',
              errorDescription: 'Remote peer not published',
            },
          ],
        });
      }
      return baseFetch(input, init);
    },
  });
  await a2.connect(makeCreds(0));
  await a2.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  for (let step = 0; step < 4; step += 1) {
    for (let i = 0; i < 20 && retries2.length < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
    retries2.shift()!();
  }
  for (let i = 0; i < 20 && errors2.length < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
  assert.deepEqual(errors2, ['Cloudflare Realtime DataChannel error (session_not_ready): Remote peer not published']);
  a2.close();
});

test('CfRealtimeAdapter preserves partial remote allocations on retry, resets remoteRetryAttempt on new peer, and replaces poisoned local session', async () => {
  // 1) Partial remote allocation: inputs succeeds on attempt 1, control fails; retry requests ONLY control.
  const remoteRequests: string[][] = [];
  const retries1: Array<() => void> = [];
  const pc1 = makeMockPcHarness();
  const baseFetch = makeCfFetch('cf-sess-0', []);
  let remoteTry1 = 0;
  const dcReqSchema = z.object({
    dataChannels: z.array(
      z.object({ location: z.string(), sessionId: z.string().optional(), dataChannelName: z.string() }),
    ),
  });
  const a1 = new CfRealtimeAdapter({
    localSlot: 0,
    scheduleRetry: (_d, fn) => {
      retries1.push(fn);
      return () => {};
    },
    createPeerConnection: () => pc1.pc,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        const body = dcReqSchema.parse(JSON.parse(String(init?.body ?? '{}')));
        remoteRequests.push(body.dataChannels.map((ch) => ch.dataChannelName));
        remoteTry1 += 1;
        if (remoteTry1 === 1) {
          return Response.json({
            dataChannels: [
              { location: 'remote', sessionId: 'cf-sess-1', dataChannelName: 'inputs', id: 41 },
              {
                location: 'remote',
                sessionId: 'cf-sess-1',
                dataChannelName: 'control',
                errorCode: 'not_found_track_error',
                errorDescription: 'pending',
              },
            ],
          });
        }
        return Response.json({
          dataChannels: [{ location: 'remote', sessionId: 'cf-sess-1', dataChannelName: 'control', id: 43 }],
        });
      }
      return baseFetch(input, init);
    },
  });
  await a1.connect(makeCreds(0));
  await a1.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  assert.equal(retries1.length, 1);
  retries1.shift()!();
  for (let i = 0; i < 20 && !pc1.created.some((c) => c.label === 'inputs-p1'); i += 1) {
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.deepEqual(remoteRequests, [['inputs', 'control'], ['control']]);
  assert.equal(pc1.created.find((c) => c.label === 'inputs-p1')?.init?.id, 41);
  assert.equal(pc1.created.find((c) => c.label === 'control-p1')?.init?.id, 43);
  a1.close();

  // 2) Adding a new peer (slot 2) resets remoteRetryAttempt after slot 1 spent 3 retries.
  const errors2: string[] = [];
  const retries2: Array<() => void> = [];
  const delays2: number[] = [];
  let slot2Tries = 0;
  let slot1ShouldSucceed = false;
  const pc2 = makeMockPcHarness();
  const a2 = new CfRealtimeAdapter({
    localSlot: 0,
    onRemoteSyncError: (m) => errors2.push(m),
    scheduleRetry: (d, fn) => {
      delays2.push(d);
      retries2.push(fn);
      return () => {
        const idx = retries2.indexOf(fn);
        if (idx >= 0) retries2.splice(idx, 1);
      };
    },
    createPeerConnection: () => pc2.pc,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/datachannels/new') && String(init?.body ?? '').includes('remote')) {
        const bodyStr = String(init?.body ?? '');
        if (bodyStr.includes('cf-sess-1') && !slot1ShouldSucceed) {
          return Response.json({
            dataChannels: [
              { location: 'remote', sessionId: 'cf-sess-1', dataChannelName: 'inputs', errorCode: 'internal_error' },
            ],
          });
        }
        if (bodyStr.includes('cf-sess-2')) {
          slot2Tries += 1;
          if (slot2Tries <= 4) {
            return Response.json({
              dataChannels: [
                { location: 'remote', sessionId: 'cf-sess-2', dataChannelName: 'inputs', errorCode: 'internal_error' },
              ],
            });
          }
          return Response.json({
            dataChannels: [
              { location: 'remote', sessionId: 'cf-sess-2', dataChannelName: 'inputs', id: 51 },
              { location: 'remote', sessionId: 'cf-sess-2', dataChannelName: 'control', id: 53 },
            ],
          });
        }
      }
      return baseFetch(input, init);
    },
  });
  await a2.connect(makeCreds(0));
  await a2.syncRemotePeers([{ slot: 1, sessionId: 'cf-sess-1' }]);
  for (let i = 0; i < 3; i += 1) {
    retries2.shift()!();
    for (let w = 0; w < 20 && retries2.length === 0; w += 1) await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(delays2.length, 4); // [250, 500, 1000, 2000] scheduled; 4th timer still pending when slot 2 joins
  slot1ShouldSucceed = true;
  await a2.syncRemotePeers([
    { slot: 1, sessionId: 'cf-sess-1' },
    { slot: 2, sessionId: 'cf-sess-2' },
  ]);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(errors2.length, 0);
    retries2.shift()!();
    for (let w = 0; w < 20 && retries2.length === 0 && !pc2.created.some((c) => c.label === 'inputs-p2'); w += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
  }
  assert.equal(slot2Tries, 5);
  assert.equal(errors2.length, 0);
  assert.ok(pc2.created.some((c) => c.label === 'inputs-p2'));
  a2.close();

  // 3) Local repeated_local_track_error fails fast out of poisoned session and recovers on fresh sessions/new.
  let sessionCount = 0;
  let localDcCallsOnSess1 = 0;
  let retryScheduled = 0;
  const pc3List: Array<ReturnType<typeof makeMockPcHarness>> = [];
  const a3 = new CfRealtimeAdapter({
    localSlot: 0,
    scheduleRetry: (_d, _fn) => {
      retryScheduled += 1;
      return () => {};
    },
    createPeerConnection: () => {
      const h = makeMockPcHarness();
      pc3List.push(h);
      return h.pc;
    },
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/sessions/new')) {
        sessionCount += 1;
        return Response.json({
          sessionId: `cf-local-${sessionCount}`,
          sessionDescription: { type: 'answer', sdp: 'v=0-ans' },
        });
      }
      if (url.includes('/cf-local-1/datachannels/new')) {
        localDcCallsOnSess1 += 1;
        return Response.json({
          dataChannels: [
            {
              location: 'local',
              dataChannelName: 'inputs',
              errorCode: 'repeated_local_track_error',
              errorDescription: 'The DataChannel was already pushed.',
            },
          ],
        });
      }
      return baseFetch(input, init);
    },
  });
  await a3.connect(makeCreds(0));
  assert.equal(sessionCount, 2);
  assert.equal(localDcCallsOnSess1, 1);
  assert.equal(retryScheduled, 0);
  assert.equal(a3.getState(), 'connected');
  a3.close();
});
