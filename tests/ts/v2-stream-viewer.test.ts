import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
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

const makeTrack = (kind: 'video' | 'audio'): FakeTrack => {
  const track: FakeTrack = {
    kind,
    readyState: 'live',
    enabled: true,
    stopCount: 0,
    stop: () => {
      track.stopCount += 1;
    },
  };
  return track;
};

const makeStream = (tracks: readonly StreamTrackLike[]): RemoteMediaStreamLike => ({
  getTracks: () => tracks,
  getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
  getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
});

interface DeferredPlay {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason: Error) => void;
}

interface FakeMediaEl extends ViewerMediaElementLike {
  readonly playQueue: DeferredPlay[];
}

const makeEl = (id = ''): ViewerElementLike => ({
  id,
  hidden: false,
  parentNode: null,
  appendChild: (n) => n,
  removeChild: (n) => n,
  remove: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
});

const makeMediaEl = (): FakeMediaEl => {
  const playQueue: DeferredPlay[] = [];
  return {
    ...makeEl(),
    autoplay: false,
    muted: false,
    paused: true,
    srcObject: null,
    playQueue,
    play: () =>
      new Promise<void>((resolve, reject) => {
        playQueue.push({ promise: Promise.resolve(), resolve, reject });
      }),
    pause: () => {},
  };
};

interface FakeEnv {
  readonly doc: ViewerDocumentLike;
  readonly stage: ViewerElementLike;
  readonly unmuteBanner: ViewerElementLike;
  readonly mediaEls: FakeMediaEl[];
}

function makeFakeEnv(): FakeEnv {
  const stage = makeEl(PLAY_IDS.stage);
  const unmuteBanner = makeEl(PLAY_IDS.unmuteBanner);
  unmuteBanner.hidden = true;
  const mediaEls: FakeMediaEl[] = [];
  const byId = new Map<string, ViewerElementLike>([
    [PLAY_IDS.stage, stage],
    [PLAY_IDS.game, makeEl(PLAY_IDS.game)],
    [PLAY_IDS.playCanvas, makeEl(PLAY_IDS.playCanvas)],
    [PLAY_IDS.unmuteBanner, unmuteBanner],
  ]);
  const doc: ViewerDocumentLike = {
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => {
      if (tag !== 'video' && tag !== 'audio') return makeEl();
      const el = makeMediaEl();
      mediaEls.push(el);
      return el;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return { doc, stage, unmuteBanner, mediaEls };
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

test('attachStream and attachAudioStream stop superseded tracks while preserving shared tracks', () => {
  const env = makeFakeEnv();
  const viewer = createStreamViewer({ doc: env.doc, stage: env.stage });
  const [v1, a1, v2, a2, a3] = [
    makeTrack('video'),
    makeTrack('audio'),
    makeTrack('video'),
    makeTrack('audio'),
    makeTrack('audio'),
  ];

  viewer.attachStream(makeStream([v1, a1]));
  viewer.attachStream(makeStream([v1, v2]));
  assert.equal(v1.stopCount, 0);
  assert.equal(a1.stopCount, 1);
  viewer.attachAudioStream(makeStream([a2]));
  viewer.attachAudioStream(makeStream([a3]));
  assert.equal(a2.stopCount, 1);
  assert.equal(v1.stopCount + v2.stopCount, 0);
  viewer.dispose();
  assert.deepEqual([v1.stopCount, v2.stopCount, a3.stopCount], [1, 1, 1]);
});

test('stale play() rejection after detach or replacement cannot mutate unmute/blocked state', async () => {
  const env = makeFakeEnv();
  let blockedCalls = 0;
  const viewer = createStreamViewer({
    doc: env.doc,
    stage: env.stage,
    onAutoplayBlocked: () => {
      blockedCalls += 1;
    },
  });

  viewer.attachStream(makeStream([makeTrack('video'), makeTrack('audio')]));
  const play1 = env.mediaEls[0]?.playQueue[0];
  viewer.attachStream(makeStream([makeTrack('video')]));
  const play2 = env.mediaEls[0]?.playQueue[1];
  assert.ok(play1 && play2);

  play1.reject(new Error('AbortError: replaced'));
  await flush();
  assert.equal(blockedCalls, 0);
  assert.equal(viewer.needsAudioGesture(), false);
  assert.equal(env.unmuteBanner.hidden, true);
  play2.resolve();
  await flush();
  viewer.detach();

  viewer.attachAudioStream(makeStream([makeTrack('audio')]));
  const audioPlay1 = env.mediaEls[1]?.playQueue[0];
  assert.ok(audioPlay1);
  viewer.detach();
  audioPlay1.reject(new Error('AbortError: detached'));
  await flush();
  assert.equal(blockedCalls, 0);
  assert.equal(viewer.needsAudioGesture(), false);
  assert.equal(env.unmuteBanner.hidden, true);

  viewer.attachAudioStream(makeStream([makeTrack('audio')]));
  const activePlay = env.mediaEls[2]?.playQueue[0];
  assert.ok(activePlay);
  activePlay.reject(new Error('NotAllowedError'));
  await flush();
  assert.equal(blockedCalls, 1);
  assert.equal(viewer.needsAudioGesture(), true);
  assert.equal(env.unmuteBanner.hidden, false);
  viewer.dispose();
});
