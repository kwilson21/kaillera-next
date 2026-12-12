import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { createStreamBinder, type StreamBinderOptions, type StreamSfuPort } from '../../web/play/stream-binder.ts';
import type { CaptureCanvasLike, CaptureStreamLike, CaptureTrackLike } from '../../web/streaming/stream-capture.ts';
import type { RemoteMediaStreamLike, StreamViewerHandle, ViewerRole } from '../../web/streaming/stream-viewer.ts';
import type { SfuMediaTrackLike, SfuPublishedTrack, SfuRemoteMediaEvent } from '../../web/transport/sfu-adapter.ts';

const S0 = { name: null, seatGeneration: 1, disconnectedAtMs: null, sfuOnlyPreferred: true, romReady: true };
const PIDS = ['pid-host', 'pid-guest', null, null];
const mkS = (slot: number) => ({ ...S0, slot, pid: PIDS[slot] ?? null, connected: slot < 2, sealedAtFrame: null });
const V1 = { roomId: 'RM01', roomVersion: 1, engineVersion: 'v2' as const, mode: 'streaming' as const, listed: false };
const V2 = { hasPassword: false, captureAllowed: false, roomOwnerId: 'pid-host', matchHostSlot: 0, delay: 0 };
const V3 = { gameId: 'smash64', romSha256: '0'.repeat(64), sessionSaveHash: null, attemptSlots: [0, 1] };
const V4 = { sfuProvider: 'cloudflare-realtime' as const, sfuPeers: [{ slot: 0, sessionId: 'sfu-host-1' }] };
const V5 = { attemptId: 1, spectatorCount: 0, state: 'playing' as const, seats: [0, 1, 2, 3].map(mkS) };
const mkView = (o: Partial<RoomView> = {}): RoomView => ({ ...V1, ...V2, ...V3, ...V4, ...V5, ...o });
const mkT = (kind: 'video' | 'audio', id: string): CaptureTrackLike & { stopped: boolean } => ({
  id,
  kind,
  readyState: 'live',
  enabled: true,
  stopped: false,
  stop() {
    this.stopped = true;
  },
});
const mkC = (vt: CaptureTrackLike): CaptureCanvasLike => {
  const s: CaptureStreamLike = { getTracks: () => [vt], getVideoTracks: () => [vt], getAudioTracks: () => [] };
  return { width: 640, height: 480, captureStream: () => s };
};
function mkViewerStub() {
  let role: ViewerRole = 'watcher';
  const [sv, sa]: [RemoteMediaStreamLike[], RemoteMediaStreamLike[]] = [[], []];
  const [f, no, z] = [() => {}, () => false, () => null];
  const VN = { canPublishMedia: no, isAttached: no, isWatchInsteadActive: no, needsAudioGesture: no, detach: f };
  const VM = { getVideoElement: z, getAudioElement: z, showUnsupportedWatch: f, triggerAudioUnmuteGesture: f };
  const VA = { attachedStreams: sv, attachedAudioStreams: sa, disposed: false, getRole: () => role };
  const VB = { setRole: (n: ViewerRole) => void (role = n), canSendInputs: () => role === 'streaming-guest' };
  const VC = { dispose: () => void (out.disposed = true), attachStream: (x: RemoteMediaStreamLike) => void sv.push(x) };
  const VE = { attachAudioStream: (x: RemoteMediaStreamLike) => void sa.push(x) };
  const out = { ...VN, ...VM, ...VA, ...VB, ...VC, ...VE };
  return out;
}
function mkSfuStub(onGate?: () => Promise<void>) {
  const pub: Array<readonly SfuMediaTrackLike[]> = [];
  const rep: Array<{ kind: string; id: string | null }> = [];
  const sub: Array<{ sid: string; slot: number; names: readonly string[] }> = [];
  const inp: Uint8Array[] = [];
  const remote = new Set<(ev: SfuRemoteMediaEvent) => void>();
  const subFn = async (_n: readonly string[]) => true;
  const emit = (e: SfuRemoteMediaEvent) => remote.forEach((h) => h(e));
  const stub = { pub, rep, sub, inp, unpublishes: 0, gated: false, connected: true, subFn, emit };
  const mkS = (t: SfuMediaTrackLike, i: number): SfuPublishedTrack => ({
    kind: t.kind === 'audio' ? 'audio' : 'video',
    trackName: 'k',
    mid: `${i}`,
    sender: { track: t, replaceTrack: async (n) => void rep.push({ kind: t.kind, id: n?.id ?? null }) },
  });
  const sfu: StreamSfuPort = {
    sendInputs: (p) => void inp.push(new Uint8Array(p)),
    isConnected: () => stub.connected,
    publishMediaTracks: async (tracks) => (stub.gated && onGate && (await onGate()), pub.push(tracks), tracks.map(mkS)),
    unpublishMediaTracks: async () => void (stub.unpublishes += 1),
    subscribeRemoteMedia(sid, slot, names) {
      if (this !== sfu) throw new Error('detached this');
      return (sub.push({ sid, slot, names }), stub.subFn(names));
    },
    onRemoteMedia: (h) => (remote.add(h), () => void remote.delete(h)),
  };
  return Object.assign(stub, { sfu });
}
type B = ReturnType<typeof createStreamBinder>;
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const idsOf = (c: readonly SfuMediaTrackLike[]) => c.map((t) => t.id).join();
const ok = (cond: boolean) => assert.equal(cond, true);
const mkB = (sfu: StreamSfuPort, viewer: StreamViewerHandle, slot: number, extra: Partial<StreamBinderOptions> = {}) =>
  createStreamBinder({ sfu, viewer, getLocalSlot: () => slot, ...extra });
const sync = (b: B, o: Partial<RoomView>) => (b.syncRoomView(mkView(o)), flush());
const hts = (b: B, c: boolean) => b.handleTransportState(c ? 'connected' : 'reconnecting');
const conn = (b: B, s: ReturnType<typeof mkSfuStub>, c: boolean) => ((s.connected = c), hts(b, c), flush());
test('StreamBinder host capture, updates, mid-publish swap/audio reconciliation, and teardown', async () => {
  const [v1, v2, a1, a2] = [mkT('video', 'v1'), mkT('video', 'v2'), mkT('audio', 'a1'), mkT('audio', 'a2')];
  let activeAudio: CaptureTrackLike | null = null;
  let releasePub = () => {};
  const [s, v] = [mkSfuStub(() => new Promise<void>((r) => (releasePub = r))), mkViewerStub()];
  const cfg = { getSourceCanvas: () => mkC(v1), getAudioTrack: () => activeAudio };
  const b = mkB(s.sfu, v, 0, { ...cfg, captureConfig: { storedPreference: 'direct', userAgent: 'Chrome/130' } });
  const snap = () => b.getSnapshot();
  const pm = () => snap().session.publication;
  const repHas = (kind: string, id: string | null) => s.rep.some((r) => r.kind === kind && r.id === id);
  const setA = (a: CaptureTrackLike | null) => ((activeAudio = a), b.refreshHostAudioTrack().then(flush));
  const rel = () => ((s.gated = false), releasePub(), flush());
  await sync(b, { attemptId: 1 });
  ok(s.pub.map(idsOf).join('|') === 'v1' && snap().capturing && !snap().hasAudioSender && pm()?.videoTrackId === 'v1');
  ok((await setA(a1), s.unpublishes === 1 && idsOf(s.pub.at(-1)!) === 'v1,a1' && snap().hasAudioSender));
  ok((await b.setHostCanvas(mkC(v2)), await flush(), repHas('video', 'v2')));
  ok((await conn(b, s, false), !snap().hasAudioSender));
  ok((await conn(b, s, true), s.unpublishes === 2 && s.pub.length === 3 && idsOf(s.pub[2]!) === 'v2,a1'));
  ok((await sync(b, { state: 'lobby', attemptId: 1 }), !snap().capturing && s.unpublishes === 3 && v2.stopped));
  [activeAudio, s.gated] = [null, true];
  ok((await b.setHostCanvas(mkC(v1)), await sync(b, { attemptId: 2 }), snap().publishing));
  ok(
    (await b.setHostCanvas(mkC(v2)),
    await setA(a1),
    await rel(),
    repHas('video', 'v2') && idsOf(s.pub.at(-1)!) === 'v2,a1'),
  );
  const mid = async (id: number, na: CaptureTrackLike | null, exp: string | null) => {
    [activeAudio, s.gated] = [a1, true];
    await sync(b, { attemptId: id });
    await setA(na);
    await rel();
    ok(repHas('audio', exp) && pm()?.audioTrackId === exp);
  };
  await mid(3, a2, 'a2');
  await mid(4, null, null);
  ok((b.dispose(), v.disposed));
});
test('StreamBinder guest subscription, video fallback, MediaStream wrap, input, reconnect, and retries', async () => {
  const [s, v] = [mkSfuStub(), mkViewerStub()];
  const logs: string[] = [];
  let t = 1_000;
  const gIn = () => ({ buttons: 0x8000, lx: 20, ly: -10, cx: 0, cy: 0 });
  const b = mkB(s.sfu, v, 1, { readGuestInput: gIn, now: () => t, onLog: (m) => logs.push(m) });
  const e = (track: SfuMediaTrackLike, i = 0) =>
    s.emit({ slot: i, sessionId: i ? 'x' : 'sfu-host-1', track, stream: null });
  const key = () => b.getSnapshot().subscribedKey;
  ok((await sync(b, { attemptId: 3 }), s.sub[0]?.sid === 'sfu-host-1' && key() === '3:0:sfu-host-1:pid-host'));
  const [remV, remA] = [mkT('video', 'rem-v'), mkT('audio', 'rem-a')];
  e(mkT('video', 'wrong'), 2);
  e(remV);
  e(remA);
  ok(v.attachedStreams[0]?.getVideoTracks()[0] === remV && v.attachedAudioStreams[0]?.getAudioTracks()[0] === remA);
  class FakeTrack {
    kind = '';
    readyState = 'live';
    enabled = true;
    stop() {}
  }
  class FakeStream {
    tr: FakeTrack[];
    constructor(tr: FakeTrack[] = []) {
      this.tr = tr;
    }
    getTracks = () => this.tr;
    getVideoTracks = () => this.tr.filter((x) => x.kind === 'video');
    getAudioTracks = () => this.tr.filter((x) => x.kind === 'audio');
  }
  const [dS, dT] = ['MediaStream', 'MediaStreamTrack'].map((k) => Object.getOwnPropertyDescriptor(globalThis, k));
  const rst = (k: string, d?: PropertyDescriptor) =>
    d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k);
  Object.assign(globalThis, { MediaStream: FakeStream, MediaStreamTrack: FakeTrack });
  try {
    e(Object.assign(new FakeTrack(), { kind: 'video' }));
    e(Object.assign(new FakeTrack(), { kind: 'audio' }));
    ok(v.attachedStreams.at(-1) instanceof FakeStream && v.attachedAudioStreams.at(-1) instanceof FakeStream);
  } finally {
    rst('MediaStream', dS);
    rst('MediaStreamTrack', dT);
  }
  ok(b.tick() && s.inp.length === 1);
  ok((await conn(b, s, false), key() === null));
  ok((await conn(b, s, true), s.sub.length === 2 && s.inp.length === 2));
  s.subFn = async (n) => (n.length === 2 ? Promise.reject(new Error('no audio')) : n[0] === 'kaillera-video');
  await sync(b, { attemptId: 5 });
  ok(key() === '5:0:sfu-host-1:pid-host' && s.sub.at(-2)?.names.length === 2 && s.sub.at(-1)?.names.length === 1);
  let q: Array<boolean | null> = [false, false, null, false, true];
  s.subFn = async () => (q[0] === null ? (q.shift(), Promise.reject(new Error('nope'))) : (q.shift() ?? false));
  const step = (dt: number) => ((t += dt), b.tick(), flush());
  ok((await sync(b, { attemptId: 6 }), s.sub.length === 6 && key() === null));
  ok((await step(300), s.sub.length === 6));
  ok((await step(200), s.sub.length === 8 && logs.some((m) => m.includes('nope'))));
  ok((await step(500), s.sub.length === 9 && key() === '6:0:sfu-host-1:pid-host'));
  ok((await step(500), s.sub.length === 9));
  await ((q = []), sync(b, { attemptId: 7 }));
  for (let i = 0; i < 15; i += 1) await step(500);
  ok(s.sub.length === 31);
  ok((await conn(b, s, false), (q = [true]), await conn(b, s, true), key() === '7:0:sfu-host-1:pid-host'));
  ok((b.watchInstead(), !b.sendGuestInput({ buttons: 0x4000, lx: 0, ly: 0, cx: 0, cy: 0 }, true)));
  ok((b.dispose(), v.disposed));
});
