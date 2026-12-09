import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from '../../shared/zod-jitless.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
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
    if (url.endsWith('/sessions/new')) return Response.json({ sessionId });
    if (url.endsWith('/datachannels/establish'))
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0-ans' } });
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

  // Even if wire slot byte is mismatched, authoritative peer.slot overrides on remote channels.
  remoteIn0.dc.onmessage?.({ data: new Uint8Array([3, 42, 43]) });
  const ctrlMsg: ControlMessage = { type: 'gap-ask', attemptId: 1, targetSlot: 0, fromFrame: 4, toFrame: 8 };
  remoteCtrl0.dc.onmessage?.({ data: JSON.stringify({ fromSlot: 3, message: ctrlMsg }) });
  remoteIn1.dc.onmessage?.({ data: new Uint8Array([0, 99]) });

  assert.deepEqual(rxInputs0, [{ slot: 1, payload: [42, 43] }]);
  assert.deepEqual(rxCtrl0, [{ slot: 1, msg: ctrlMsg }]);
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
