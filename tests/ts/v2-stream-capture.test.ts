import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  blitCrop,
  directScaleDownBy,
  planCanvasCapture,
  startHostStreamCapture,
  type BlitCanvas2dContextLike,
  type BlitCanvasLike,
  type CaptureCanvasLike,
  type CaptureStreamLike,
  type CaptureTrackLike,
  type MediaSenderLike,
} from '../../web/streaming/stream-capture.ts';

interface FakeTrack extends CaptureTrackLike {
  stopped: boolean;
  requestFrameCount: number;
  constraintsApplied: number;
  endExternally(): void;
}

function makeTrack(kind: 'video' | 'audio', initialState = 'live'): FakeTrack {
  let state = initialState;
  const endedListeners = new Set<() => void>();
  const track: FakeTrack = {
    id: `${kind}-${Math.random().toString(16).slice(2)}`,
    kind,
    get readyState() {
      return state;
    },
    enabled: true,
    contentHint: '',
    stopped: false,
    requestFrameCount: 0,
    constraintsApplied: 0,
    requestFrame() {
      track.requestFrameCount += 1;
    },
    async applyConstraints() {
      track.constraintsApplied += 1;
    },
    addEventListener(type, listener) {
      if (type === 'ended') endedListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'ended') endedListeners.delete(listener);
    },
    endExternally() {
      state = 'ended';
      for (const listener of Array.from(endedListeners)) listener();
    },
    stop() {
      track.stopped = true;
      state = 'ended';
    },
  };
  return track;
}

function makeStream(initial: CaptureTrackLike[]): CaptureStreamLike & { readonly tracks: CaptureTrackLike[] } {
  const tracks = [...initial];
  return {
    tracks,
    getTracks: () => [...tracks],
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    addTrack(track: CaptureTrackLike) {
      if (!tracks.includes(track)) tracks.push(track);
    },
    removeTrack(track: CaptureTrackLike) {
      const idx = tracks.indexOf(track);
      if (idx >= 0) tracks.splice(idx, 1);
    },
  };
}

describe('Host stream capture + 2D blit fallback + serialized replaceTrack', () => {
  it('captures directly at 60fps, serializes concurrent replaceTrack, and falls back to 2D blit on Safari or throw', async () => {
    assert.equal(directScaleDownBy(1280, 960), 2);
    assert.deepEqual(blitCrop(1280, 720), { sx: 160, sy: 0, sw: 960, sh: 720 });

    const directTrack = makeTrack('video');
    const srcCanvas: CaptureCanvasLike = {
      width: 1280,
      height: 960,
      captureStream: () => makeStream([directTrack]),
    };
    const audioTrack = makeTrack('audio');
    const videoReplaced: Array<CaptureTrackLike | null> = [];
    const audioReplaced: Array<CaptureTrackLike | null> = [];
    let releaseSlowReplace: () => void = () => {};
    let slowFirst = true;

    const videoSender: MediaSenderLike = {
      track: directTrack,
      replaceTrack: async (t) => {
        if (slowFirst) {
          slowFirst = false;
          await new Promise<void>((resolve) => {
            releaseSlowReplace = resolve;
          });
        }
        videoReplaced.push(t);
      },
    };
    const audioSender: MediaSenderLike = {
      track: audioTrack,
      replaceTrack: async (t) => {
        audioReplaced.push(t);
      },
    };

    const directCap = startHostStreamCapture({
      sourceCanvas: srcCanvas,
      audioTrack,
      search: '',
      userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
    });
    assert.equal(directCap.getMode(), 'direct');
    assert.equal(directCap.getScaleDownBy(), 2);
    assert.equal(directTrack.contentHint, 'motion');
    assert.equal(directTrack.constraintsApplied, 1);
    assert.equal(directCap.getStream()?.getAudioTracks().length, 1);

    directCap.bindVideoSender(videoSender);
    directCap.bindAudioSender(audioSender);
    const nextAudio = makeTrack('audio');
    await directCap.setAudioTrack(nextAudio);
    assert.deepEqual(audioReplaced, [nextAudio]);

    // Concurrent replaceVideoSource: stale first call is superseded and serialized cleanly.
    const staleCanvasTrack = makeTrack('video');
    const latestCanvasTrack = makeTrack('video');
    const firstReplace = directCap.replaceVideoSource({
      width: 640,
      height: 480,
      captureStream: () => makeStream([staleCanvasTrack]),
    });
    const secondReplace = directCap.replaceVideoSource({
      width: 640,
      height: 480,
      captureStream: () => makeStream([latestCanvasTrack]),
    });
    await new Promise((r) => setImmediate(r));
    releaseSlowReplace();
    await Promise.all([firstReplace, secondReplace]);
    assert.equal(directTrack.stopped, true);
    assert.equal(staleCanvasTrack.stopped, true);
    assert.deepEqual(videoReplaced, [latestCanvasTrack]);

    directCap.stop();
    assert.equal(latestCanvasTrack.stopped, true);
    assert.equal(nextAudio.stopped, false, 'external audio tee track is detached, not killed by video stop');

    // Fallback: direct capture throws -> 2D blit loop runs and captures 640x480.
    const drawCalls: Array<readonly number[]> = [];
    const blitTrack = makeTrack('video');
    const rafCbs = new Map<number, (nowMs: number) => void>();
    let rafSeq = 0;
    const blitCap = startHostStreamCapture({
      sourceCanvas: {
        width: 1280,
        height: 720,
        captureStream: () => {
          throw new Error('OffscreenCanvas capture unsupported');
        },
      },
      search: '',
      userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
      createBlitCanvas: (): BlitCanvasLike => ({
        width: 640,
        height: 480,
        getContext: (): BlitCanvas2dContextLike => ({
          drawImage: (_img, sx, sy, sw, sh, dx, dy, dw, dh) => {
            drawCalls.push([sx, sy, sw, sh, dx, dy, dw, dh]);
          },
        }),
        captureStream: () => makeStream([blitTrack]),
      }),
      requestAnimationFrame: (cb) => {
        const id = ++rafSeq;
        rafCbs.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        rafCbs.delete(id);
      },
      nowMs: () => 1000,
    });
    assert.equal(blitCap.getMode(), 'blit');
    assert.equal(blitCap.getScaleDownBy(), 1);
    assert.deepEqual(drawCalls[0], [160, 0, 960, 720, 0, 0, 640, 480]);
    assert.equal(blitTrack.requestFrameCount, 1);
    blitCap.stop();
    assert.equal(rafCbs.size, 0, 'stop cancels pending rAF loop');
    assert.equal(blitTrack.stopped, true);

    const safariPlan = planCanvasCapture({
      search: '',
      stored: null,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      width: 640,
      height: 480,
    });
    assert.equal(safariPlan.safari, true);
    assert.equal(safariPlan.mode, 'blit');
  });

  it('handles invalid dimensions, edge aspects, replaceTrack failure/stop race, and bounded ended-track recovery', async () => {
    const invalidDims: ReadonlyArray<readonly [number, number]> = [
      [0, 480],
      [-640, 480],
      [Number.NaN, 480],
      [Number.POSITIVE_INFINITY, 480],
    ];
    for (const [w, h] of invalidDims) {
      assert.equal(directScaleDownBy(w, h), 1);
      assert.deepEqual(blitCrop(w, h), { sx: 0, sy: 0, sw: 640, sh: 480 });
    }
    const tall = blitCrop(100, 1000);
    assert.ok(tall.sw === 100 && tall.sh >= 1 && tall.sy >= 0 && tall.sy + tall.sh <= 1000);
    const subpixel = blitCrop(100, 0.2);
    assert.ok(subpixel.sw >= 1 && subpixel.sx >= 0);

    // Bounded recovery on externally ended video tracks (2 recoveries max, then clean stop + null sender).
    const tracks = [makeTrack('video'), makeTrack('video'), makeTrack('video'), makeTrack('video')];
    let idx = 0;
    const senderLog: Array<CaptureTrackLike | null> = [];
    const logs: string[] = [];
    let failSenderOnce = true;
    const cap = startHostStreamCapture({
      sourceCanvas: {
        width: 640,
        height: 480,
        captureStream: () => makeStream([tracks[idx++] ?? makeTrack('video')]),
      },
      userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
      maxEndedRecoveries: 2,
      onLog: (m) => logs.push(m),
    });
    cap.bindVideoSender({
      track: tracks[0] ?? null,
      replaceTrack: async (t) => {
        if (failSenderOnce) {
          failSenderOnce = false;
          throw new Error('transient sender error');
        }
        senderLog.push(t);
      },
    });

    tracks[0]?.endExternally();
    await new Promise((r) => setImmediate(r));
    assert.equal(cap.getVideoTrack(), tracks[1]);
    assert.ok(logs.some((m) => m.includes('transient sender error')));

    tracks[1]?.endExternally();
    await new Promise((r) => setImmediate(r));
    assert.equal(cap.getVideoTrack(), tracks[2]);
    assert.equal(senderLog[0], tracks[2]);

    tracks[2]?.endExternally();
    await new Promise((r) => setImmediate(r));
    assert.equal(cap.isActive(), false, 'recovery stops cleanly once budget exhausted');
    assert.equal(senderLog[senderLog.length - 1], null);
    assert.equal(idx, 3, 'never loops past maxEndedRecoveries');

    // Race replaceVideoSource with stop() while a prior sender.replaceTrack is pending.
    let releaseRace: () => void = () => {};
    const raceTrack = makeTrack('video');
    const raceReplaced: Array<CaptureTrackLike | null> = [];
    const raceCap = startHostStreamCapture({
      sourceCanvas: { width: 640, height: 480, captureStream: () => makeStream([makeTrack('video')]) },
      userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
    });
    raceCap.bindVideoSender({
      track: null,
      replaceTrack: async (t) => {
        if (t === raceTrack) {
          await new Promise<void>((resolve) => {
            releaseRace = resolve;
          });
        }
        raceReplaced.push(t);
      },
    });
    const pendingReplace = raceCap.replaceVideoSource({
      width: 640,
      height: 480,
      captureStream: () => makeStream([raceTrack]),
    });
    await new Promise((r) => setImmediate(r));
    raceCap.stop();
    releaseRace();
    assert.equal(await pendingReplace, null);
    await new Promise((r) => setImmediate(r));
    assert.equal(raceTrack.stopped, true);
    assert.equal(raceReplaced[raceReplaced.length - 1], null);
  });

  it('bounds hung sender.replaceTrack with deadline, cleans up on late settlement, and sanitizes maxEndedRecoveries', async () => {
    // 1. Hung replaceTrack times out within deadline; stop() + late resolution clear sender to null.
    let resolveHung: () => void = () => {};
    const hungTrack = makeTrack('video');
    const seen: Array<CaptureTrackLike | null> = [];
    const logs: string[] = [];
    const cap = startHostStreamCapture({
      sourceCanvas: { width: 640, height: 480, captureStream: () => makeStream([makeTrack('video')]) },
      userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
      replaceTrackDeadlineMs: 25,
      onLog: (m) => logs.push(m),
    });
    cap.bindVideoSender({
      track: null,
      replaceTrack: (t) => {
        seen.push(t);
        if (t === hungTrack) {
          return new Promise<void>((resolve) => {
            resolveHung = resolve;
          });
        }
        return Promise.resolve();
      },
    });
    await cap.replaceVideoSource({
      width: 640,
      height: 480,
      captureStream: () => makeStream([hungTrack]),
    });
    assert.ok(logs.some((m) => m.includes('timed out after 25ms')));
    cap.stop();
    await new Promise((r) => setImmediate(r));
    assert.equal(seen[seen.length - 1], null);
    resolveHung();
    await new Promise((r) => setImmediate(r));
    assert.equal(seen[seen.length - 1], null, 'late settlement after stop must clear sender back to null');

    // 2. Non-finite maxEndedRecoveries (NaN / Infinity) fall back to default 2; negative clamps to 0.
    for (const rawLimit of [Number.NaN, Number.POSITIVE_INFINITY, -3]) {
      const expected = rawLimit === -3 ? 0 : 2;
      let count = 0;
      const spawned: FakeTrack[] = [];
      const recCap = startHostStreamCapture({
        sourceCanvas: {
          width: 640,
          height: 480,
          captureStream: () => {
            const tr = makeTrack('video');
            spawned.push(tr);
            count += 1;
            return makeStream([tr]);
          },
        },
        userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
        maxEndedRecoveries: rawLimit,
      });
      for (let i = 0; i <= expected + 1; i += 1) spawned[i]?.endExternally();
      assert.equal(recCap.isActive(), false);
      assert.equal(count, expected + 1);
    }
  });

  it('cleans up late recovery B after A->B->stop() and keeps ~60fps blit cadence on 75Hz rAF', async () => {
    const [trackA, trackB] = [makeTrack('video'), makeTrack('video')];
    const vga = (t: CaptureTrackLike): CaptureCanvasLike => ({
      width: 640,
      height: 480,
      captureStream: () => makeStream([t]),
    });
    const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
    let attached: CaptureTrackLike | null = null;
    let resolveA: () => void = () => {};
    let resolveRecB: () => void = () => {};
    let bCalls = 0;
    const cap = startHostStreamCapture({
      sourceCanvas: vga(makeTrack('video')),
      replaceTrackDeadlineMs: 25,
      userAgent: 'Chrome/131',
    });
    cap.bindVideoSender({
      track: null,
      replaceTrack: async (t) => {
        if (t === trackA) await new Promise<void>((r) => void (resolveA = r));
        else if (t === trackB && ++bCalls === 2) await new Promise<void>((r) => void (resolveRecB = r));
        attached = t;
      },
    });
    await cap.replaceVideoSource(vga(trackA));
    await cap.replaceVideoSource(vga(trackB));
    assert.equal(attached, trackB);
    resolveA();
    await tick();
    assert.equal(bCalls, 2);
    cap.stop();
    await tick();
    assert.equal(attached, null);
    resolveRecB();
    await tick();
    assert.equal(attached, null, 'detached recovery B must reconcile back to null');

    let draws = 0;
    let rafCb: (ts: number) => void = () => {};
    const bCap = startHostStreamCapture({
      sourceCanvas: { width: 640, height: 480 },
      userAgent: 'Chrome/131',
      createBlitCanvas: () => ({
        width: 640,
        height: 480,
        getContext: () => ({ drawImage: () => void (draws += 1) }),
        captureStream: () => makeStream([makeTrack('video')]),
      }),
      requestAnimationFrame: (cb) => ((rafCb = cb), 1),
      cancelAnimationFrame: () => {},
      nowMs: () => 0,
    });
    for (let i = 1; i <= 15; i += 1) rafCb(i * (1000 / 75));
    assert.ok(draws >= 11, `expected >= 11 blit draws over 200ms at 75Hz, got ${draws}`);
    bCap.stop();
  });
});
