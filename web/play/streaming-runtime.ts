import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { InputSabReader } from '../input/input-sab.ts';
import type { StreamTransportState } from '../streaming/stream-session.ts';
import {
  createStreamViewer,
  type RemoteMediaStreamLike,
  type StreamViewerHandle,
  type ViewerDocumentLike,
  type ViewerElementLike,
  type ViewerMediaElementLike,
} from '../streaming/stream-viewer.ts';
import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';
import {
  createStreamBinder,
  type StreamBinderHandle,
  type StreamBinderSnapshot,
  type StreamSfuPort,
} from './stream-binder.ts';

export interface StreamingRuntimeOptions {
  readonly doc: ViewerDocumentLike;
  readonly stage: ViewerElementLike;
  readonly inputSab: SharedArrayBuffer | null;
  readonly sfu: StreamSfuPort;
  readonly getLocalSlot: () => number | null;
  readonly getSourceCanvas: () => HTMLCanvasElement | null;
  readonly getAudioTrack: () => MediaStreamTrack | null;
  readonly onStatus: (message: string) => void;
  readonly onStreamReady?: (() => void) | undefined;
  readonly onUnmuteBannerChange?: ((open: boolean) => void) | undefined;
  readonly requestAnimationFrame?: ((cb: () => void) => number) | undefined;
  readonly cancelAnimationFrame?: ((id: number) => void) | undefined;
  readonly scheduleRetry?: ((onReady: () => void, delayMs: number) => () => void) | undefined;
  readonly now?: (() => number) | undefined;
}

export interface StreamingRuntimeHandle {
  syncRoomView(view: RoomView): void;
  handleTransportState(state: StreamTransportState): void;
  onHostCanvasReplaced(canvas: HTMLCanvasElement): void;
  onCoreReady(): void;
  onStreamingGuest(attemptId: number, localSlot: number, hostSlot: number): void;
  setMediaMuted(muted: boolean): void;
  setMediaVolume(volume: number): void;
  getSnapshot(): StreamBinderSnapshot;
  dispose(): void;
}

export interface BrowserViewerTarget {
  readonly doc: ViewerDocumentLike;
  readonly stage: ViewerElementLike;
}

export function createBrowserViewerTarget(doc: Document, stage: HTMLElement): BrowserViewerTarget {
  const realMap = new WeakMap<ViewerElementLike, HTMLElement>();
  const wrap = (el: HTMLElement): ViewerElementLike => {
    let curStream: RemoteMediaStreamLike | null = null;
    const node: ViewerElementLike = {
      id: el.id,
      hidden: el.hidden,
      classList: el.classList,
      get parentNode() {
        return el.parentElement ? wrap(el.parentElement) : null;
      },
      appendChild: (c) => (realMap.has(c) && el.appendChild(realMap.get(c)!), c),
      removeChild: (c) => (realMap.get(c)?.parentNode === el && el.removeChild(realMap.get(c)!), c),
      remove: () => el.remove?.(),
      setAttribute: (k, v) => el.setAttribute?.(k, v),
      addEventListener: (t, l, o) => el.addEventListener?.(t, l, o),
      removeEventListener: (t, l, o) => el.removeEventListener?.(t, l, o),
    };
    const prop = <T, K extends keyof T>(t: T, k: K): PropertyDescriptor => ({
      get: () => t[k],
      set: (v: T[K]) => void (t[k] = v),
    });
    Object.defineProperties(node, {
      id: prop(el, 'id'),
      hidden: { get: () => el.hidden, set: (v: boolean | string) => setShown(el, !v) },
    });
    if (typeof HTMLMediaElement !== 'undefined' && el instanceof HTMLMediaElement) {
      Object.defineProperties(node, {
        autoplay: prop(el, 'autoplay'),
        muted: prop(el, 'muted'),
        volume: prop(el, 'volume'),
        paused: { get: () => el.paused },
        srcObject: {
          get: () => curStream,
          set: (s: RemoteMediaStreamLike | null) => {
            curStream = s;
            if (s === null) el.srcObject = null;
            else if (typeof MediaStream !== 'undefined' && s instanceof MediaStream) el.srcObject = s;
          },
        },
        play: { value: () => el.play() },
        pause: { value: () => el.pause() },
      });
    }
    if (typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement) {
      Object.defineProperties(node, {
        playsInline: prop(el, 'playsInline'),
        disableRemotePlayback: prop(el, 'disableRemotePlayback'),
      });
    }
    realMap.set(node, el);
    return node;
  };
  return {
    doc: {
      getElementById: (id) => {
        const el = doc.getElementById(id);
        return el ? wrap(el) : null;
      },
      createElement: (tag) => wrap(doc.createElement(tag)),
      addEventListener: (t, l, o) => doc.addEventListener?.(t, l, o),
      removeEventListener: (t, l, o) => doc.removeEventListener?.(t, l, o),
    },
    stage: wrap(stage),
  };
}
export function mountStreamingRuntime(opts: StreamingRuntimeOptions): StreamingRuntimeHandle {
  const { doc, stage } = opts;
  const [romOverlay, gameScreen, toolbar] = [
    doc.getElementById(PLAY_IDS.overlay),
    doc.getElementById(PLAY_IDS.game),
    doc.getElementById(PLAY_IDS.toolbar),
  ];
  const raf =
    opts.requestAnimationFrame ??
    (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : null);
  const cancelRaf =
    opts.cancelAnimationFrame ??
    (typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : null);

  let disposed = false;
  let rafId: number | null = null;
  let viewerStageActive = false;
  let mediaMuted = false;
  let mediaVolume: number | null = null;

  const showViewerStage = (): void => {
    if (viewerStageActive) return;
    viewerStageActive = true;
    setShown(romOverlay, false);
    setShown(gameScreen, true);
    setShown(toolbar, true);
  };

  const rawViewer = createStreamViewer({
    doc,
    stage,
    onStatus: opts.onStatus,
    onWatchInstead: () => binder.watchInstead(),
    onUnmuteBannerChange: opts.onUnmuteBannerChange,
    isMutedByUser: () => mediaMuted,
  });
  const applyMediaAudio = (): void => {
    const targets: ReadonlyArray<(ViewerMediaElementLike & { volume?: number }) | null> = [
      rawViewer.getVideoElement(),
      rawViewer.getAudioElement(),
    ];
    for (const el of targets) {
      if (!el) continue;
      if (mediaMuted) el.muted = true;
      if (mediaVolume !== null) el.volume = mediaVolume;
    }
  };
  const viewer: StreamViewerHandle = {
    ...rawViewer,
    attachStream: (stream) => {
      if (stream.getTracks().length > 0) {
        showViewerStage();
        opts.onStreamReady?.();
        if (rawViewer.needsAudioGesture()) opts.onUnmuteBannerChange?.(true);
      }
      rawViewer.attachStream(stream);
      applyMediaAudio();
    },
    attachAudioStream: (stream) => {
      rawViewer.attachAudioStream(stream);
      applyMediaAudio();
    },
    detach: () => {
      rawViewer.detach();
      viewerStageActive = false;
    },
  };

  const inputReader = new InputSabReader(opts.inputSab);
  const binder: StreamBinderHandle = createStreamBinder({
    sfu: opts.sfu,
    viewer,
    getLocalSlot: opts.getLocalSlot,
    getSourceCanvas: opts.getSourceCanvas,
    getAudioTrack: opts.getAudioTrack,
    readGuestInput: () => inputReader.consumeForward(),
    onLog: (msg) => opts.onStatus(msg),
    onPublicationError: (msg) => opts.onStatus(`Stream publish failed: ${msg}`),
    scheduleRetry: opts.scheduleRetry,
    now: opts.now,
  });

  const syncLoop = (): void => {
    if (disposed) {
      if (rafId !== null && cancelRaf) cancelRaf(rafId);
      rafId = null;
      return;
    }
    const role = binder.getSnapshot().session.role;
    const needsTick =
      role === 'stream-guest' || role === 'watcher' || (role === 'host' && !binder.getSnapshot().capturing);
    if (!needsTick || !raf) {
      if (rafId !== null && cancelRaf) cancelRaf(rafId);
      rafId = null;
      return;
    }
    if (rafId === null) rafId = raf(() => ((rafId = null), !disposed && (binder.tick(), syncLoop())));
  };

  let fastSendPending = false;
  const onGuestInputEvent = (): void => {
    if (disposed || fastSendPending || binder.getSnapshot().session.role !== 'stream-guest') return;
    fastSendPending = true;
    queueMicrotask(() => {
      fastSendPending = false;
      if (!disposed && binder.getSnapshot().session.role === 'stream-guest') binder.tick();
    });
  };
  const onGesture = (): void => {
    if (!mediaMuted) rawViewer.triggerAudioUnmuteGesture();
  };
  for (const ev of ['pointerdown', 'keydown']) doc.addEventListener?.(ev, onGesture);
  for (const ev of [
    'keydown',
    'keyup',
    'pointerdown',
    'pointerup',
    'pointercancel',
    'touchstart',
    'touchmove',
    'touchend',
    'touchcancel',
  ]) {
    doc.addEventListener?.(ev, onGuestInputEvent, { passive: true });
  }

  return {
    syncRoomView(view: RoomView): void {
      if (disposed) return;
      binder.syncRoomView(view);
      if (view.state !== 'playing') viewerStageActive = false;
      syncLoop();
    },
    handleTransportState(state: StreamTransportState): void {
      if (disposed) return;
      binder.handleTransportState(state);
      syncLoop();
    },
    onHostCanvasReplaced: (canvas) => void (!disposed && void binder.setHostCanvas(canvas)),
    onCoreReady: () => void (!disposed && void binder.refreshHostAudioTrack()),
    onStreamingGuest(attemptId: number, localSlot: number, hostSlot: number): void {
      if (disposed) return;
      showViewerStage();
      opts.onStreamReady?.();
      opts.onStatus(`Streaming P${hostSlot + 1} · Playing P${localSlot + 1} (#${attemptId})`);
      syncLoop();
    },
    setMediaMuted(muted: boolean): void {
      if (disposed) return;
      mediaMuted = muted;
      if (muted) rawViewer.dismissUnmuteBanner?.();
      else rawViewer.triggerAudioUnmuteGesture();
      applyMediaAudio();
    },
    setMediaVolume(volume: number): void {
      if (disposed || !Number.isFinite(volume)) return;
      mediaVolume = Math.max(0, Math.min(1, volume));
      applyMediaAudio();
    },
    getSnapshot: () => binder.getSnapshot(),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (rafId !== null && cancelRaf) cancelRaf(rafId);
      rafId = null;
      for (const ev of ['pointerdown', 'keydown']) doc.removeEventListener?.(ev, onGesture);
      for (const ev of [
        'keydown',
        'keyup',
        'pointerdown',
        'pointerup',
        'pointercancel',
        'touchstart',
        'touchmove',
        'touchend',
        'touchcancel',
      ]) {
        doc.removeEventListener?.(ev, onGuestInputEvent);
      }
      binder.dispose();
    },
  };
}
