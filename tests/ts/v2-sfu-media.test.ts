import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from '../../shared/zod-jitless.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import type {
  MinimalDataChannel,
  MinimalPeerConnection,
  MinimalRtpTransceiver,
} from '../../web/transport/cf-realtime-channels.ts';
import { ensureRecvOnlySdp } from '../../web/transport/cf-realtime-media.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import type {
  SfuMediaTrackLike,
  SfuRemoteMediaEvent,
  SfuRemoteStreamLike,
  SfuSessionCredentials,
} from '../../web/transport/sfu-adapter.ts';
import { validateSpectatorRenegotiateSdp } from '../../worker/src/do/sfu-payload-checks.ts';

const mkTrack = (kind: 'video' | 'audio', id: string): SfuMediaTrackLike => ({
  id,
  kind,
  readyState: 'live',
  enabled: true,
  stop() {},
});
const mkCreds = (): SfuSessionCredentials => ({
  provider: 'cloudflare-realtime',
  endpointUrl: 'https://edge.test/sfu',
  sessionId: 'seed-0',
  token: 'tok-0',
  role: 'player',
  expiresAtMs: Date.now() + 60_000,
});
const TrackReq = z.object({
  tracks: z.array(z.object({ location: z.string(), trackName: z.string(), sessionId: z.string().optional() })),
});
type TxRec = MinimalRtpTransceiver & { stopped: boolean; replaceCalls: Array<SfuMediaTrackLike | null> };
const defer = () => {
  let [resolve, reject]: [() => void, (e: Error) => void] = [() => {}, () => {}];
  return { promise: new Promise<void>((res, rej) => ([resolve, reject] = [res, rej])), resolve, reject };
};
const dcStub = (label: string): MinimalDataChannel =>
  Object.assign(
    { label, readyState: 'open' as const, bufferedAmount: 0, binaryType: 'arraybuffer' as const },
    { onopen: null, onclose: null, onmessage: null, send() {}, close() {} },
  );

interface HarnessOpts {
  immediateReneg?: boolean;
  hangTracksNew?: boolean;
  hangReplace?: boolean;
  onTracksNew?: (n: number, parsed: z.infer<typeof TrackReq>) => Promise<void>;
  onSetLocal?: (type: 'offer' | 'answer') => Promise<void>;
}
function mkHarness(opts?: HarnessOpts) {
  const txs: TxRec[] = [];
  const remoteDescs: Array<{ readonly type: 'offer' | 'answer'; readonly sdp: string }> = [];
  const calls: Array<{ method: string; path: string; body: string }> = [];
  const order: string[] = [];
  let [onOffer, tracksN, pcClosed, setRemoteAfterClose]: [(() => void) | null, number, boolean, number] = [
    null,
    0,
    false,
    0,
  ];
  let sig: 'stable' | 'have-local-offer' | 'have-remote-offer' = 'stable';
  const reqSig = (want: typeof sig, msg: string) => {
    if (pcClosed || sig !== want) {
      throw Object.assign(new Error(`${msg} in ${pcClosed ? 'closed' : sig}`), { name: 'InvalidStateError' });
    }
  };
  const pc: MinimalPeerConnection = {
    get signalingState() {
      return pcClosed ? 'closed' : sig;
    },
    ontrack: null,
    createDataChannel: dcStub,
    close: () => {
      pcClosed = true;
      order.push('pc.close');
    },
    createOffer: async () => (
      reqSig('stable', 'createOffer'),
      { type: 'offer', sdp: 'v=0\r\nm=video 9 RTP/SAVPF 96\r\na=sendonly\r\n' }
    ),
    createAnswer: async () => (
      reqSig('have-remote-offer', 'createAnswer'),
      {
        type: 'answer',
        sdp:
          txs.length > 0
            ? `v=0\r\nm=video 9 RTP/SAVPF 96\r\na=mid:${txs[0]?.mid ?? '0'}\r\na=sendonly\r\nm=audio 9 RTP/SAVPF 111\r\na=mid:9\r\na=sendrecv\r\n`
            : 'v=0\r\na=sendrecv \t\r\nm=video 9 RTP/SAVPF 96\r\na=sendrecv \t\r\nm=audio 9 RTP/SAVPF 111\r\n',
      }
    ),
    setLocalDescription: async (d) => {
      if (opts?.onSetLocal) await opts.onSetLocal(d.type);
      reqSig(d.type === 'offer' ? 'stable' : 'have-remote-offer', `setLocal(${d.type})`);
      sig = d.type === 'offer' ? 'have-local-offer' : 'stable';
    },
    setRemoteDescription: async (d) => {
      if (pcClosed) setRemoteAfterClose += 1;
      reqSig(d.type === 'answer' ? 'have-local-offer' : 'stable', `setRemote(${d.type})`);
      sig = d.type === 'answer' ? 'stable' : 'have-remote-offer';
      if (d.type === 'offer') onOffer?.();
      remoteDescs.push(d);
    },
    addTransceiver(trackOrKind) {
      let cur = typeof trackOrKind === 'string' ? null : trackOrKind;
      const replaceCalls: Array<SfuMediaTrackLike | null> = [];
      const rec: TxRec = {
        mid: String(txs.length),
        stopped: false,
        replaceCalls,
        stop: () => {
          if (pcClosed) throw Object.assign(new Error('stop on closed PC'), { name: 'InvalidStateError' });
          rec.stopped = true;
          order.push('tx.stop');
        },
        sender: {
          get track() {
            return cur;
          },
          replaceTrack: async (w) => (
            replaceCalls.push(w),
            opts?.hangReplace ? new Promise<void>(() => {}) : void (cur = w)
          ),
        },
      };
      return (txs.push(rec), rec);
    },
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const [url, body, method] = [String(input), String(init?.body ?? ''), init?.method ?? 'GET'];
    calls.push({ method, path: url, body });
    const ch = [
      { location: 'local', dataChannelName: 'inputs', id: 1 },
      { location: 'local', dataChannelName: 'control', id: 2 },
    ];
    if (url.endsWith('/sessions/new')) return Response.json({ sessionId: 'cf-sess-media' });
    if (url.endsWith('/datachannels/new')) return Response.json({ dataChannels: ch });
    if (url.endsWith('/datachannels/establish'))
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0-est' } });
    if (url.endsWith('/renegotiate'))
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0-reneg-ans' } });
    if (!url.endsWith('/tracks/new')) return new Response('not found', { status: 404 });
    const n = ++tracksN;
    if (opts?.hangTracksNew) return new Promise<Response>(() => {});
    const parsed = TrackReq.parse(JSON.parse(body));
    await opts?.onTracksNew?.(n, parsed);
    return parsed.tracks.some((t) => t.location === 'remote')
      ? Response.json({
          requiresImmediateRenegotiation: true,
          sessionDescription: { type: 'offer', sdp: 'v=0\r\nm=video 9 RTP/SAVPF 96\r\na=sendonly\r\n' },
          tracks: parsed.tracks,
        })
      : Response.json({
          requiresImmediateRenegotiation: Boolean(opts?.immediateReneg) && n === 1,
          sessionDescription: { type: 'answer', sdp: 'v=0-tracks-ans' },
          tracks: parsed.tracks.map((t, i) => ({ location: 'local', mid: String(i), trackName: t.trackName })),
        });
  };
  return {
    pc,
    txs,
    remoteDescs,
    calls,
    order,
    fetchImpl,
    getSigState: () => sig,
    getSetRemoteAfterClose: () => setRemoteAfterClose,
    setOnOffer: (fn: () => void) => void (onOffer = fn),
  };
}
const mkAdapter = (h: ReturnType<typeof mkHarness>, subscribeTimeoutMs?: number) =>
  new CfRealtimeAdapter({ localSlot: 0, subscribeTimeoutMs, fetchImpl: h.fetchImpl, createPeerConnection: () => h.pc });

test('ensureRecvOnlySdp & CfRealtime publish/replaceTrack/unpublish/subscribe/DeferredSfuTransport', async () => {
  const sdpIn =
    'v=0\r\na=sendrecv \t\r\nm=video 9 RTP/SAVPF 96\r\na=sendrecv \t\r\nm=audio 9 RTP/SAVPF 111\r\na=mid:1\r\nm=application 9 DTLS/SCTP wc\r\na=inactive \r\n';
  const norm = ensureRecvOnlySdp(sdpIn);
  assert.equal(!/\ba=(sendrecv|sendonly)\b/i.test(norm) && /\ba=inactive\b/i.test(norm), true);
  assert.equal(
    validateSpectatorRenegotiateSdp(JSON.stringify({ sessionDescription: { type: 'answer', sdp: norm } })).ok,
    true,
  );

  const h = mkHarness({ immediateReneg: true });
  const cf = mkAdapter(h);
  await cf.connect(mkCreds());
  const pub = await cf.publishMediaTracks([mkTrack('video', 'v1'), mkTrack('audio', 'a1')]);
  assert.deepEqual(
    pub.map((p) => `${p.kind}:${p.trackName}:${p.mid}`),
    ['video:kaillera-video:0', 'audio:kaillera-audio:1'],
  );
  assert.equal(h.getSigState(), 'stable');
  assert.ok(h.calls.some((c) => c.method === 'PUT' && c.path.endsWith('/renegotiate')));
  assert.equal(h.remoteDescs.at(-1)?.sdp, 'v=0-reneg-ans');
  await pub[0]?.sender?.replaceTrack(mkTrack('video', 'v2'));
  assert.equal(h.txs[0]?.sender.track?.id, 'v2');
  // Shared publish + subscribe on same PC preserves active published m=0 sendonly while constraining m=9 to recvonly
  assert.equal(await cf.subscribeRemoteMedia('cf-pub-shared', 1, ['kaillera-audio']), true);
  const sharedPut = h.calls.filter((c) => c.method === 'PUT' && c.path.endsWith('/renegotiate')).at(-1);
  assert.ok(sharedPut?.body.includes('a=mid:0\\r\\na=sendonly') && sharedPut.body.includes('a=mid:9\\r\\na=recvonly'));
  await cf.unpublishMediaTracks();
  assert.deepEqual(
    h.txs.map((t) => `${String(t.replaceCalls.at(-1))}:${t.stopped}`),
    ['null:true', 'null:true'],
  );
  await cf.publishMediaTracks([mkTrack('video', 'v3')]);
  cf.disconnect();
  assert.deepEqual(h.order.slice(-2), ['tx.stop', 'pc.close']);

  const hs = mkHarness();
  const deferred = new DeferredSfuTransport();
  const received: SfuRemoteMediaEvent[] = [];
  deferred.onRemoteMedia((ev) => received.push(ev));
  await deferred.attachAndConnect(0, mkCreds(), async () => mkAdapter(hs));
  const rv1 = mkTrack('video', 'rv1');
  const stream: SfuRemoteStreamLike = { getTracks: () => [rv1], getVideoTracks: () => [rv1], getAudioTracks: () => [] };
  hs.setOnOffer(() => hs.pc.ontrack?.({ track: rv1, streams: [stream] }));
  assert.equal(await deferred.subscribeRemoteMedia('cf-pub-1', 1, ['kaillera-video', 'kaillera-audio']), true);
  assert.equal(hs.getSigState(), 'stable');
  const reneg = hs.calls.find((c) => c.method === 'PUT' && c.path.endsWith('/renegotiate'));
  assert.ok(reneg && validateSpectatorRenegotiateSdp(reneg.body).ok);
  assert.deepEqual(
    received.map((r) => `${r.slot}:${r.sessionId}:${r.track.id}:${r.stream === stream}`),
    ['1:cf-pub-1:rv1:true'],
  );
  deferred.close();
  assert.equal(hs.pc.ontrack, null);
  assert.equal(await deferred.subscribeRemoteMedia('cf-pub-1', 1, ['kaillera-video']), false);
});

test('CfRealtimeAdapter rejects overlapping publish, cleans superseded mid-publish, and isolates subscribe attribution', async () => {
  const gate = defer();
  const hp = mkHarness({ onTracksNew: async () => gate.promise });
  const ap = mkAdapter(hp);
  await ap.connect(mkCreds());
  const p1 = ap.publishMediaTracks([mkTrack('video', 'v-race')]);
  await assert.rejects(() => ap.publishMediaTracks([mkTrack('audio', 'a-dup')]), /already in progress/);
  await ap.unpublishMediaTracks();
  gate.resolve();
  assert.deepEqual(await p1, []);
  assert.deepEqual([hp.txs[0]?.replaceCalls.at(-1), hp.txs[0]?.stopped], [null, true]);
  ap.disconnect();

  const gateA = defer();
  const hs = mkHarness({
    onTracksNew: async (_n, req) => {
      if (req.tracks.some((t) => t.sessionId === 'pub-A')) return gateA.promise;
    },
  });
  const asub = mkAdapter(hs);
  const events: SfuRemoteMediaEvent[] = [];
  asub.onRemoteMedia((ev) => events.push(ev));
  await asub.connect(mkCreds());
  const sA = asub.subscribeRemoteMedia('pub-A', 1, ['kaillera-video']);
  assert.equal(await asub.subscribeRemoteMedia('pub-B', 2, ['kaillera-video']), true);
  gateA.reject(new Error('late A failure'));
  await assert.rejects(() => sA, /late A failure/);
  hs.pc.ontrack?.({ track: mkTrack('video', 'rv-B') });
  assert.deepEqual(
    events.map((e) => `${e.slot}:${e.sessionId}:${e.track.id}`),
    ['2:pub-B:rv-B'],
  );
  // Concurrent succeeding subscribes serialize SDP ops without InvalidStateError
  const hser = mkHarness();
  const aser = mkAdapter(hser);
  await aser.connect(mkCreds());
  const [r1, r2] = await Promise.all([
    aser.subscribeRemoteMedia('pub-1', 1, ['kaillera-video']),
    aser.subscribeRemoteMedia('pub-2', 2, ['kaillera-audio']),
  ]);
  assert.equal(r1 === false && r2 === true && hser.getSigState() === 'stable', true);
  aser.disconnect();
  asub.disconnect();
});

test('CfRealtimeAdapter bounds hung /tracks/new and replaceTrack calls', async () => {
  const [a1, a2] = [mkAdapter(mkHarness({ hangTracksNew: true }), 25), mkAdapter(mkHarness({ hangReplace: true }), 25)];
  await a1.connect(mkCreds());
  await assert.rejects(() => a1.publishMediaTracks([mkTrack('video', 'vh')]), /timed out after 25ms/);
  a1.disconnect();
  await a2.connect(mkCreds());
  const pub = await a2.publishMediaTracks([mkTrack('video', 'v-rep')]);
  await assert.rejects(() => pub[0]!.sender!.replaceTrack(mkTrack('video', 'v-next')), /timed out after 25ms/);
  a2.disconnect();
});

test('CfRealtimeAdapter re-checks closed/superseded guards inside queued SDP lock before setRemoteDescription', async () => {
  const localGate = defer();
  const enteredAnswer = defer();
  const tracks2Seen = defer();
  let holdFirst = true;
  const h = mkHarness({
    onTracksNew: async (n) => {
      if (n === 2) tracks2Seen.resolve();
    },
    onSetLocal: async (type) => {
      if (type === 'answer' && holdFirst) {
        holdFirst = false;
        enteredAnswer.resolve();
        await localGate.promise;
      }
    },
  });
  const adapter = mkAdapter(h);
  await adapter.connect(mkCreds());
  const sub1 = adapter.subscribeRemoteMedia('pub-1', 1, ['kaillera-video']);
  await enteredAnswer.promise;
  const sub2 = adapter.subscribeRemoteMedia('pub-2', 2, ['kaillera-audio']);
  await tracks2Seen.promise;
  await new Promise((r) => globalThis.setTimeout(r, 20));
  const countBeforeClose = h.remoteDescs.length;
  adapter.disconnect();
  localGate.resolve();
  assert.deepEqual(await Promise.all([sub1, sub2]), [false, false]);
  assert.equal(h.getSetRemoteAfterClose(), 0);
  assert.equal(h.remoteDescs.length, countBeforeClose);

  // Superseded queued subscribe does NOT call setRemoteDescription on active PC either
  const gate2 = defer();
  const enter2 = defer();
  const seenQueued = defer();
  let holdAns = true;
  let queuedSdpCount = 0;
  const hs = mkHarness({
    onTracksNew: async (n, req) => {
      if (n === 2 && req.tracks.some((t) => t.sessionId === 'pub-queued')) seenQueued.resolve();
    },
    onSetLocal: async (type) => {
      if (type === 'answer' && holdAns) {
        holdAns = false;
        enter2.resolve();
        await gate2.promise;
      }
    },
  });
  const origSetRemote = hs.pc.setRemoteDescription;
  hs.pc.setRemoteDescription = async (d) => {
    if (d.type === 'offer') queuedSdpCount += 1;
    return origSetRemote(d);
  };
  const as = mkAdapter(hs);
  await as.connect(mkCreds());
  const sHold = as.subscribeRemoteMedia('pub-hold', 1, ['kaillera-video']);
  await enter2.promise;
  const sQueued = as.subscribeRemoteMedia('pub-queued', 2, ['kaillera-audio']);
  await seenQueued.promise;
  await new Promise((r) => globalThis.setTimeout(r, 20));
  const sNewer = as.subscribeRemoteMedia('pub-newer', 3, ['kaillera-video']);
  gate2.resolve();
  const [rHold, rQueued, rNewer] = await Promise.all([sHold, sQueued, sNewer]);
  assert.deepEqual([rHold, rQueued, rNewer], [false, false, true]);
  assert.equal(queuedSdpCount, 2); // pub-hold + pub-newer only (pub-queued skipped!)
  as.disconnect();
});
