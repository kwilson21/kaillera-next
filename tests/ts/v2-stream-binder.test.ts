import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { InputSabWriter, createInputSab } from '../../web/input/input-sab.ts';
import { createStreamBinder, type StreamBinderOptions, type StreamSfuPort } from '../../web/play/stream-binder.ts';
import { mountStreamingRuntime } from '../../web/play/streaming-runtime.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { CaptureCanvasLike, CaptureStreamLike, CaptureTrackLike } from '../../web/streaming/stream-capture.ts';
import type {
  RemoteMediaStreamLike,
  StreamViewerHandle,
  ViewerElementLike,
  ViewerRole,
} from '../../web/streaming/stream-viewer.ts';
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
  s.subFn = async (n) => n.length === 1 && n[0] === 'kaillera-audio';
  await ((t += 500), b.tick(), flush());
  ok(s.sub.at(-1)?.names[0] === 'kaillera-audio' && (await ((t += 500), b.tick(), flush()), s.sub.length === 5));
  let q: Array<boolean | null> = [false, false, null, false, true];
  s.subFn = async () => (q[0] === null ? (q.shift(), Promise.reject(new Error('nope'))) : (q.shift() ?? false));
  const step = (dt: number) => ((t += dt), b.tick(), flush());
  ok((await sync(b, { attemptId: 6 }), s.sub.length === 7 && key() === null));
  ok((await step(300), s.sub.length === 7));
  ok((await step(200), s.sub.length === 9 && logs.some((m) => m.includes('nope'))));
  ok((await step(500), s.sub.length === 10 && key() === '6:0:sfu-host-1:pid-host'));
  ok((await step(500), s.sub.length === 10));
  await ((q = []), sync(b, { attemptId: 7 }));
  for (let i = 0; i < 15; i += 1) await step(500);
  ok(s.sub.length === 32);
  ok((await conn(b, s, false), (q = [true]), await conn(b, s, true), key() === '7:0:sfu-host-1:pid-host'));
  ok((b.watchInstead(), !b.sendGuestInput({ buttons: 0x4000, lx: 0, ly: 0, cx: 0, cy: 0 }, true)));
  ok((b.dispose(), v.disposed));
});

test('StreamBinder bounded host publish retry recovers transient failures and mountStreamingRuntime wires guest input', async () => {
  const [scheduled, errs]: [Array<{ fn: () => void; ms: number }>, string[]] = [[], []];
  let [failOnce, s] = [true, mkSfuStub()];
  const basePub = s.sfu.publishMediaTracks!;
  s.sfu.publishMediaTracks = async (tr) =>
    failOnce ? ((failOnce = false), Promise.reject(new Error('503'))) : basePub(tr);
  const bh = createStreamBinder({
    sfu: s.sfu,
    viewer: mkViewerStub(),
    getLocalSlot: () => 0,
    getSourceCanvas: () => mkC(mkT('video', 'hv')),
    onPublicationError: (m) => errs.push(m),
    scheduleRetry: (fn, ms) => (scheduled.push({ fn, ms }), () => {}),
  });
  await sync(bh, { attemptId: 10 });
  ok(errs[0] === '503' && scheduled[0]?.ms === 500 && !bh.getSnapshot().session.publication);
  ok(
    (scheduled[0]?.fn(),
    await flush(),
    bh.getSnapshot().session.publication?.videoTrackId === 'hv' && s.pub.length === 1),
  );
  bh.dispose();

  const noop = () => {};
  const mkNode = (id: string): ViewerElementLike => ({
    id,
    hidden: false,
    parentNode: null,
    classList: { add: noop, remove: noop, toggle: () => false },
    appendChild: (n) => ((n.parentNode = stage), n),
    removeChild: (n) => ((n.parentNode = null), n),
    remove: noop,
    setAttribute: noop,
    addEventListener: noop,
    removeEventListener: noop,
  });
  const els = new Map<string, ViewerElementLike>(
    [PLAY_IDS.overlay, PLAY_IDS.game, PLAY_IDS.toolbar].map((id) => [id, mkNode(id)]),
  );
  const stage = mkNode(PLAY_IDS.stage);
  const inputSab = createInputSab();
  new InputSabWriter(inputSab).publish({ buttons: 0x2000, lx: 15, ly: -5, cx: 0, cy: 0 });
  const sg = mkSfuStub();
  let [rafCb, readyHits]: [(() => void) | null, number] = [null, 0];
  const rt = mountStreamingRuntime({
    doc: {
      getElementById: (id) => els.get(id) ?? null,
      createElement: mkNode,
      addEventListener: noop,
      removeEventListener: noop,
    },
    stage,
    inputSab,
    sfu: sg.sfu,
    getLocalSlot: () => 1,
    getSourceCanvas: () => null,
    getAudioTrack: () => null,
    onStatus: noop,
    onStreamReady: () => void (readyHits += 1),
    requestAnimationFrame: (cb) => ((rafCb = cb), 1),
    cancelAnimationFrame: () => void (rafCb = null),
  });
  rt.syncRoomView(mkView({ attemptId: 11 }));
  rt.onStreamingGuest(11, 1, 0);
  await flush();
  ok(
    !els.get(PLAY_IDS.game)?.hidden && els.get(PLAY_IDS.overlay)?.hidden === true && rafCb !== null && readyHits === 1,
  );
  rafCb!();
  rt.dispose();
  ok(sg.inp.length === 1);
});

test('Rollback/Classic host gates publish on spectatorCount > 0 and watchers receive streams without ROM', async () => {
  const [v1, a1] = [mkT('video', 'rv1'), mkT('audio', 'ra1')];
  const [sh, vh] = [mkSfuStub(), mkViewerStub()];
  const host = mkB(sh.sfu, vh, 0, { getSourceCanvas: () => mkC(v1), getAudioTrack: () => a1 });
  await sync(host, { mode: 'rollback', attemptId: 1, spectatorCount: 0 });
  ok(sh.pub.length === 0 && !host.getSnapshot().capturing);
  await host.setHostCanvas(mkC(v1));
  ok(sh.pub.length === 0 && !host.getSnapshot().capturing);
  await sync(host, { mode: 'rollback', attemptId: 1, spectatorCount: 1 });
  ok(sh.pub.length === 1 && idsOf(sh.pub[0]!) === 'rv1,ra1' && host.getSnapshot().capturing);
  await sync(host, { mode: 'rollback', attemptId: 1, spectatorCount: 0 });
  ok(!host.getSnapshot().capturing && sh.unpublishes === 1);
  await sync(host, { mode: 'lockstep', attemptId: 2, spectatorCount: 2 });
  ok(sh.pub.length === 2 && host.getSnapshot().capturing);
  host.dispose();

  const [sp, vp] = [mkSfuStub(), mkViewerStub()];
  const seated = mkB(sp.sfu, vp, 1);
  await sync(seated, { mode: 'rollback', attemptId: 1, spectatorCount: 1 });
  ok(seated.getSnapshot().session.role === null && sp.sub.length === 0);
  seated.dispose();

  const [sw, vw] = [mkSfuStub(), mkViewerStub()];
  const seatedOut = mkB(sw.sfu, vw, 2);
  await sync(seatedOut, {
    mode: 'lockstep',
    attemptId: 2,
    attemptSlots: [0, 1],
    seats: [0, 1, 2, 3].map((slot) => ({
      ...S0,
      slot,
      pid: slot < 3 ? `p${slot}` : null,
      connected: slot < 3,
      sealedAtFrame: null,
    })),
  });
  ok(seatedOut.getSnapshot().session.role === 'watcher' && sw.sub.length === 1);
  const rv = mkT('video', 'rb-v');
  sw.emit({ slot: 0, sessionId: 'sfu-host-1', track: rv, stream: null });
  ok(vw.attachedStreams[0]?.getVideoTracks()[0] === rv);
  seatedOut.dispose();
});
