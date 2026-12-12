import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';
import { mountStreamingRuntime } from '../../web/play/streaming-runtime.ts';
import { StreamSession } from '../../web/streaming/stream-session.ts';
import {
  createStreamViewer,
  type RemoteMediaStreamLike,
  type StreamTrackLike,
  type ViewerDocumentLike,
  type ViewerElementLike,
  type ViewerMediaElementLike,
} from '../../web/streaming/stream-viewer.ts';

interface FakeTrack extends StreamTrackLike {
  stopCount: number;
}
interface DeferredPlay {
  readonly resolve: () => void;
  readonly reject: (reason: Error) => void;
}
interface FakeMediaEl extends ViewerMediaElementLike {
  readonly playQueue: DeferredPlay[];
}

const mkTrack = (kind: 'video' | 'audio'): FakeTrack => {
  const t: FakeTrack = { kind, readyState: 'live', enabled: true, stopCount: 0, stop: () => void (t.stopCount += 1) };
  return t;
};
const mkStream = (tracks: readonly StreamTrackLike[]): RemoteMediaStreamLike => ({
  getTracks: () => tracks,
  getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
  getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
});
const noop = (): void => {};
const mkEl = (id = ''): ViewerElementLike => ({
  id,
  hidden: false,
  parentNode: null,
  addEventListener: noop,
  removeEventListener: noop,
});
const mkMedia = (): FakeMediaEl => {
  const playQueue: DeferredPlay[] = [];
  return {
    ...mkEl(),
    autoplay: false,
    muted: false,
    paused: true,
    srcObject: null,
    playQueue,
    play: () => new Promise<void>((resolve, reject) => void playQueue.push({ resolve, reject })),
  };
};
function mkEnv() {
  const stage = mkEl(PLAY_IDS.stage);
  const banner = mkEl(PLAY_IDS.unmuteBanner);
  banner.hidden = true;
  const mediaEls: FakeMediaEl[] = [];
  const doc: ViewerDocumentLike = {
    getElementById: (id) => (id === PLAY_IDS.stage ? stage : id === PLAY_IDS.unmuteBanner ? banner : null),
    createElement: (t) => {
      if (t !== 'video' && t !== 'audio') return mkEl();
      const el = mkMedia();
      mediaEls.push(el);
      return el;
    },
    addEventListener: noop,
    removeEventListener: noop,
  };
  return { doc, stage, banner, mediaEls };
}
const flush = (): Promise<void> => Promise.resolve().then(() => undefined);
const mkRoomView = (roomVersion: number): RoomView =>
  // SAFETY: test fixture supplies the RoomView fields consumed by StreamSession.syncRoomView.
  ({
    roomVersion,
    mode: 'streaming',
    state: 'playing',
    matchHostSlot: 0,
    attemptId: 1,
    attemptSlots: [0, 1],
    seats: Array.from({ length: 4 }, (_, slot) => ({
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      connected: slot < 2,
      romReady: slot === 0,
      sealedAtFrame: null,
    })),
  }) as RoomView;

test('attachStream/attachAudioStream stop superseded tracks while preserving shared tracks', () => {
  const env = mkEnv();
  const viewer = createStreamViewer({ doc: env.doc, stage: env.stage });
  const [v, a] = [() => mkTrack('video'), () => mkTrack('audio')];
  const [v1, a1, v2, a2, a3] = [v(), a(), v(), a(), a()];
  viewer.attachStream(mkStream([v1, a1]));
  viewer.attachStream(mkStream([v1, v2]));
  assert.deepEqual([v1.stopCount, a1.stopCount], [0, 1]);
  viewer.attachAudioStream(mkStream([a2]));
  viewer.attachAudioStream(mkStream([a3]));
  assert.deepEqual([a2.stopCount, v1.stopCount, v2.stopCount], [1, 0, 0]);
  viewer.dispose();
  assert.deepEqual([v1.stopCount, v2.stopCount, a3.stopCount], [1, 1, 1]);
});

test('stale play() rejection ignored; preserved unmute falls back only on rejection', async () => {
  const env = mkEnv();
  let blocked = 0;
  const viewer = createStreamViewer({ doc: env.doc, stage: env.stage, onAutoplayBlocked: () => void (blocked += 1) });
  viewer.attachStream(mkStream([mkTrack('video'), mkTrack('audio')]));
  const play1 = env.mediaEls[0]?.playQueue[0];
  viewer.attachStream(mkStream([mkTrack('video'), mkTrack('audio')]));
  const play2 = env.mediaEls[0]?.playQueue[1];
  play1?.reject(new Error('AbortError'));
  await flush();
  assert.equal(blocked, 0);
  play2?.resolve();
  await flush();
  viewer.triggerAudioUnmuteGesture();
  viewer.attachStream(mkStream([mkTrack('video'), mkTrack('audio')]));
  assert.equal(env.mediaEls[0]?.muted, false);
  env.mediaEls[0]?.playQueue[2]?.resolve();
  await flush();
  viewer.attachAudioStream(mkStream([mkTrack('audio')]));
  assert.equal(env.mediaEls[1]?.muted, false);
  env.mediaEls[1]?.playQueue[0]?.reject(new Error('NotAllowedError'));
  await flush();
  assert.deepEqual(
    [blocked, env.mediaEls[1]?.muted, viewer.needsAudioGesture(), env.banner.hidden],
    [1, true, true, false],
  );
  viewer.detach();
  viewer.attachAudioStream(mkStream([mkTrack('audio')]));
  const dPlay = env.mediaEls[2]?.playQueue[0];
  viewer.detach();
  dPlay?.reject(new Error('AbortError'));
  await flush();
  assert.deepEqual([blocked, viewer.needsAudioGesture()], [1, false]);
  viewer.dispose();
});

test('StreamSession resends unchanged guest input on interval and keeps watchInstead across RoomView syncs', () => {
  const env = mkEnv();
  const viewer = createStreamViewer({ doc: env.doc, stage: env.stage });
  let nowMs = 0;
  const sent: Uint8Array[] = [];
  const session = new StreamSession({
    viewer,
    getLocalSlot: () => 1,
    sendInputPacket: (p) => void sent.push(p),
    now: () => nowMs,
    inputResendIntervalMs: 100,
  });
  assert.equal(session.syncRoomView(mkRoomView(1)).role, 'stream-guest');
  assert.equal(session.sendGuestInput(NEUTRAL_INPUT), true);
  nowMs = 50;
  assert.deepEqual([session.sendGuestInput(NEUTRAL_INPUT), session.tick()], [false, false]);
  nowMs = 100;
  assert.deepEqual([session.tick(), sent.length], [true, 2]);
  session.watchInstead();
  assert.equal(session.syncRoomView(mkRoomView(2)).role, 'watcher');
  assert.equal(session.sendGuestInput({ ...NEUTRAL_INPUT, buttons: 1 }), false);
  session.dispose();
});

test('onUnmuteBannerChange syncs ShellBinder unmutePrompt and Rollback/Classic spectators enter playing without ROM', async () => {
  const env = mkEnv();
  const bannerChanges: boolean[] = [];
  const v = createStreamViewer({
    doc: env.doc,
    stage: env.stage,
    onUnmuteBannerChange: (open) => void bannerChanges.push(open),
  });
  v.attachStream(mkStream([mkTrack('video'), mkTrack('audio')]));
  env.mediaEls[0]?.playQueue[0]?.reject(new Error('NotAllowedError'));
  await flush();
  assert.deepEqual([bannerChanges, env.banner.hidden], [[true], true]);
  v.triggerAudioUnmuteGesture();
  assert.deepEqual(bannerChanges, [true, false]);
  v.dispose();

  const els = new Map<string, ViewerElementLike>(
    Object.values(PLAY_IDS).map((id) => [
      id,
      { ...mkEl(id), classList: { add: noop, remove: noop, toggle: (_c: string, f?: boolean) => Boolean(f) } },
    ]),
  );
  // SAFETY: fake Document supplies getElementById, createElement, and event listeners for ShellBinder/StreamingRuntime test.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: env.doc.createElement,
    addEventListener: noop,
    removeEventListener: noop,
  }) satisfies object as Document & ViewerDocumentLike;
  // SAFETY: test fixture supplies the RoomView fields consumed by ShellBinder and StreamingRuntime.
  const view = {
    ...mkRoomView(1),
    roomId: 'RM02',
    mode: 'rollback',
    roomOwnerId: 'p0',
    spectatorCount: 1,
    sfuPeers: [{ slot: 0, sessionId: 'sfu-host-1' }],
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < 3 ? `p${slot}` : null,
      name: null,
      seatGeneration: 1,
      connected: slot < 3,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: slot < 2,
      sealedAtFrame: null,
    })),
  } as RoomView;

  for (const pid of ['watcher', 'p2'] as const) {
    let onMedia:
      | ((ev: { slot: number; sessionId: string; track: StreamTrackLike; stream: RemoteMediaStreamLike }) => void)
      | null = null;
    const sb = createShellBinder({ doc, localPid: pid, soloRequested: false, debugUi: false });
    const rt = mountStreamingRuntime({
      doc,
      stage: els.get(PLAY_IDS.stage)!,
      inputSab: new SharedArrayBuffer(64),
      sfu: {
        sendInputs: noop,
        isConnected: () => true,
        subscribeRemoteMedia: async () => true,
        onRemoteMedia: (h) => ((onMedia = h), noop),
      },
      getLocalSlot: () => (pid === 'p2' ? 2 : null),
      getSourceCanvas: () => null,
      getAudioTrack: () => null,
      onStatus: noop,
      onUnmuteBannerChange: (open) => sb.dispatch({ type: 'SET_BANNER', key: 'unmutePrompt', open }),
      onStreamReady: () => {
        if (sb.getState().screen === 'lobby') sb.dispatch({ type: 'MATCH_STARTED' });
        if (sb.getState().screen !== 'playing') sb.dispatch({ type: 'CORE_READY' });
      },
    });
    rt.syncRoomView(view);
    sb.syncFromRoomView(view, false);
    assert.equal(sb.getState().screen, 'loading');
    const st = mkStream([mkTrack('video'), mkTrack('audio')]);
    onMedia!({ slot: 0, sessionId: 'sfu-host-1', track: st.getTracks()[0]!, stream: st });
    env.mediaEls.at(-1)?.playQueue[0]?.reject(new Error('NotAllowedError'));
    await flush();
    sb.syncFromRoomView(view, false);
    assert.deepEqual([sb.getState().screen, els.get(PLAY_IDS.unmuteBanner)?.hidden], ['playing', false]);
    rt.dispose();
    sb.dispose();
  }
  const seated = createShellBinder({ doc, localPid: 'p1', soloRequested: false, debugUi: false });
  seated.syncFromRoomView(view, false);
  assert.equal(seated.getState().screen, 'lobby');
  seated.dispose();

  let onMedia:
    | ((ev: { slot: number; sessionId: string; track: StreamTrackLike; stream: RemoteMediaStreamLike }) => void)
    | null = null;
  const unmuteEvents: boolean[] = [];
  const sb = createShellBinder({ doc, localPid: 'watcher', soloRequested: false, debugUi: false });
  const rt = mountStreamingRuntime({
    doc,
    stage: els.get(PLAY_IDS.stage)!,
    inputSab: new SharedArrayBuffer(64),
    sfu: {
      sendInputs: noop,
      isConnected: () => true,
      subscribeRemoteMedia: async () => true,
      onRemoteMedia: (h) => ((onMedia = h), noop),
    },
    getLocalSlot: () => null,
    getSourceCanvas: () => null,
    getAudioTrack: () => null,
    onStatus: noop,
    onUnmuteBannerChange: (open) => {
      unmuteEvents.push(open);
      sb.dispatch({ type: 'SET_BANNER', key: 'unmutePrompt', open });
    },
    onStreamReady: () => {
      if (sb.getState().screen === 'lobby') sb.dispatch({ type: 'MATCH_STARTED' });
      if (sb.getState().screen !== 'playing') sb.dispatch({ type: 'CORE_READY' });
    },
  });
  rt.syncRoomView(view);
  sb.syncFromRoomView(view, false);
  const aOnly = mkStream([mkTrack('audio')]);
  onMedia!({ slot: 0, sessionId: 'sfu-host-1', track: aOnly.getTracks()[0]!, stream: aOnly });
  env.mediaEls.at(-1)?.playQueue[0]?.reject(new Error('NotAllowedError'));
  await flush();
  assert.deepEqual(
    [sb.getState().screen, unmuteEvents, els.get(PLAY_IDS.unmuteBanner)?.hidden],
    ['loading', [false, true], true],
  );
  const vOnly = mkStream([mkTrack('video')]);
  onMedia!({ slot: 0, sessionId: 'sfu-host-1', track: vOnly.getTracks()[0]!, stream: vOnly });
  env.mediaEls.at(-1)?.playQueue[0]?.resolve();
  await flush();
  sb.syncFromRoomView(view, false);
  assert.deepEqual(
    [sb.getState().screen, unmuteEvents, els.get(PLAY_IDS.unmuteBanner)?.hidden],
    ['playing', [false, true, true], false],
  );
  rt.dispose();
  sb.dispose();
});
