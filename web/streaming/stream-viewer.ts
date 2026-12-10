import { PLAY_IDS } from '../play/play-ids.ts';

export const STREAM_OVERLAY_CLASS = 'kn-stream-overlay';

export type ViewerRole = 'watcher' | 'streaming-guest';

export interface ViewerPermissions {
  readonly canSendInputs: boolean;
  readonly canPublishMedia: boolean;
}

export function resolveViewerPermissions(role: ViewerRole): ViewerPermissions {
  if (role === 'streaming-guest') {
    return { canSendInputs: true, canPublishMedia: false };
  }
  return { canSendInputs: false, canPublishMedia: false };
}

export interface StreamTrackLike {
  readonly kind: string;
  readonly readyState: string;
  enabled: boolean;
  stop(): void;
}

export interface RemoteMediaStreamLike {
  getTracks(): readonly StreamTrackLike[];
  getVideoTracks(): readonly StreamTrackLike[];
  getAudioTracks(): readonly StreamTrackLike[];
}

export interface ViewerElementLike {
  id: string;
  hidden: boolean | string;
  classList?: {
    add(...tokens: string[]): void;
    remove(...tokens: string[]): void;
    toggle(token: string, force?: boolean): boolean;
  };
  parentNode: ViewerElementLike | null;
  appendChild?(node: ViewerElementLike): ViewerElementLike;
  removeChild?(node: ViewerElementLike): ViewerElementLike;
  remove?(): void;
  setAttribute?(name: string, value: string): void;
  addEventListener(type: string, listener: (ev: Event) => void, options?: AddEventListenerOptions | boolean): void;
  removeEventListener(type: string, listener: (ev: Event) => void, options?: EventListenerOptions | boolean): void;
}

export interface ViewerMediaElementLike extends ViewerElementLike {
  autoplay: boolean;
  muted: boolean;
  paused: boolean;
  srcObject: RemoteMediaStreamLike | null;
  playsInline?: boolean;
  disableRemotePlayback?: boolean;
  play?(): Promise<void>;
  pause?(): void;
}

export interface ViewerDocumentLike {
  getElementById(id: string): ViewerElementLike | null;
  createElement(tag: string): ViewerElementLike;
  addEventListener(type: string, listener: (ev: Event) => void, options?: AddEventListenerOptions | boolean): void;
  removeEventListener(type: string, listener: (ev: Event) => void, options?: EventListenerOptions | boolean): void;
}

export interface StreamViewerOptions {
  readonly doc: ViewerDocumentLike;
  readonly stage?: ViewerElementLike | null;
  readonly role?: ViewerRole;
  readonly stopTracksOnDispose?: boolean;
  readonly onWatchInstead?: () => void;
  readonly onStatus?: (message: string) => void;
  readonly onAutoplayBlocked?: () => void;
}

export interface StreamViewerHandle {
  readonly getRole: () => ViewerRole;
  readonly setRole: (role: ViewerRole) => void;
  readonly canSendInputs: () => boolean;
  readonly canPublishMedia: () => boolean;
  readonly isAttached: () => boolean;
  readonly isWatchInsteadActive: () => boolean;
  readonly needsAudioGesture: () => boolean;
  readonly getVideoElement: () => ViewerMediaElementLike | null;
  readonly getAudioElement: () => ViewerMediaElementLike | null;
  showUnsupportedWatch(canWatch: boolean): void;
  attachStream(stream: RemoteMediaStreamLike): void;
  attachAudioStream(stream: RemoteMediaStreamLike): void;
  triggerAudioUnmuteGesture(): void;
  detach(): void;
  dispose(): void;
}

function setElementShown(el: ViewerElementLike | null | undefined, shown: boolean): void {
  if (!el) return;
  el.hidden = !shown;
  el.classList?.toggle('hidden', !shown);
}

function isMediaElement(el: ViewerElementLike): el is ViewerMediaElementLike {
  return 'muted' in el && 'srcObject' in el;
}

function detachMediaElement(el: ViewerMediaElementLike | null, stopTracks: boolean): void {
  if (!el) return;
  try {
    el.pause?.();
  } catch {
    // Ignore pause errors on torn-down media elements.
  }
  const stream = el.srcObject;
  if (stopTracks && stream) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped tracks.
      }
    }
  }
  el.srcObject = null;
  if (typeof el.remove === 'function') {
    el.remove();
  } else if (el.parentNode && typeof el.parentNode.removeChild === 'function') {
    el.parentNode.removeChild(el);
  }
}

export function createStreamViewer(opts: StreamViewerOptions): StreamViewerHandle {
  const { doc } = opts;
  const stopTracks = opts.stopTracksOnDispose ?? true;
  const logStatus = opts.onStatus ?? (() => {});

  let role: ViewerRole = opts.role ?? 'watcher';
  let disposed = false;
  let watchInsteadActive = false;
  let audioGesturePending = false;
  let overlayEl: ViewerElementLike | null = null;
  let videoEl: ViewerMediaElementLike | null = null;
  let audioEl: ViewerMediaElementLike | null = null;
  let attachedStream: RemoteMediaStreamLike | null = null;
  let attachedAudioStream: RemoteMediaStreamLike | null = null;
  let unmuteAbort: AbortController | null = null;
  let mediaAbort: AbortController | null = null;
  let watchAbort: AbortController | null = null;

  const getStage = (): ViewerElementLike | null =>
    opts.stage ?? doc.getElementById(PLAY_IDS.stage) ?? doc.getElementById(PLAY_IDS.game);

  const getUnmuteBanner = (): ViewerElementLike | null => doc.getElementById(PLAY_IDS.unmuteBanner);

  const disarmUnmuteBanner = (): void => {
    unmuteAbort?.abort();
    unmuteAbort = null;
    audioGesturePending = false;
    setElementShown(getUnmuteBanner(), false);
  };

  const applyUnmute = (): void => {
    disarmUnmuteBanner();
    if (disposed) return;
    if (videoEl) {
      videoEl.muted = false;
      if (videoEl.paused) {
        void videoEl.play?.()?.catch(() => {});
      }
    }
    if (audioEl) {
      audioEl.muted = false;
      if (audioEl.paused) {
        void audioEl.play?.()?.catch(() => {});
      }
    }
  };

  const armUnmuteBanner = (): void => {
    if (disposed) return;
    const banner = getUnmuteBanner();
    audioGesturePending = true;
    setElementShown(banner, true);
    unmuteAbort?.abort();
    const ac = new AbortController();
    unmuteAbort = ac;
    const onGesture = (): void => {
      applyUnmute();
    };
    banner?.addEventListener('click', onGesture, { signal: ac.signal });
    doc.addEventListener('pointerdown', onGesture, { capture: true, signal: ac.signal });
    doc.addEventListener('keydown', onGesture, { capture: true, signal: ac.signal });
    doc.addEventListener('touchstart', onGesture, { capture: true, signal: ac.signal });
  };

  const attemptPlay = (media: ViewerMediaElementLike, needsAudioRecovery: boolean): void => {
    if (typeof media.play !== 'function') {
      if (needsAudioRecovery) armUnmuteBanner();
      return;
    }
    void media
      .play()
      .then(() => {
        if (!disposed && needsAudioRecovery && media.muted) {
          armUnmuteBanner();
        }
      })
      .catch(() => {
        if (disposed) return;
        opts.onAutoplayBlocked?.();
        armUnmuteBanner();
      });
  };

  const ensureOverlay = (): ViewerElementLike | null => {
    const stage = getStage();
    if (!stage) return null;
    setElementShown(doc.getElementById(PLAY_IDS.game), true);
    setElementShown(doc.getElementById(PLAY_IDS.playCanvas), false);
    if (!overlayEl) {
      const existing = doc.getElementById('stream-overlay');
      if (existing) {
        overlayEl = existing;
      } else {
        const created = doc.createElement('div');
        created.id = 'stream-overlay';
        created.classList?.add(STREAM_OVERLAY_CLASS);
        stage.appendChild?.(created);
        overlayEl = created;
      }
    }
    setElementShown(overlayEl, true);
    return overlayEl;
  };

  const ensureVideoElement = (): ViewerMediaElementLike | null => {
    const overlay = ensureOverlay();
    if (!overlay) return null;
    if (videoEl) return videoEl;
    const raw = doc.createElement('video');
    if (!isMediaElement(raw)) return null;
    raw.id = 'guest-video';
    raw.autoplay = true;
    raw.playsInline = true;
    raw.muted = true;
    raw.disableRemotePlayback = true;
    raw.setAttribute?.('playsinline', '');
    mediaAbort?.abort();
    const ac = new AbortController();
    mediaAbort = ac;
    raw.addEventListener(
      'playing',
      () => {
        if (!disposed && raw.muted) armUnmuteBanner();
      },
      { once: true, signal: ac.signal },
    );
    overlay.appendChild?.(raw);
    videoEl = raw;
    return raw;
  };

  const ensureAudioElement = (): ViewerMediaElementLike | null => {
    const overlay = ensureOverlay();
    if (!overlay) return null;
    if (audioEl) return audioEl;
    const raw = doc.createElement('audio');
    if (!isMediaElement(raw)) return null;
    raw.id = 'guest-audio';
    raw.autoplay = true;
    raw.muted = true;
    overlay.appendChild?.(raw);
    audioEl = raw;
    return raw;
  };

  const bindUnsupportedWatch = (): void => {
    watchAbort?.abort();
    const watchBtn = doc.getElementById(PLAY_IDS.unsupportedWatch);
    if (!watchBtn) return;
    const ac = new AbortController();
    watchAbort = ac;
    watchBtn.addEventListener(
      'click',
      () => {
        if (disposed) return;
        watchInsteadActive = true;
        role = 'watcher';
        setElementShown(doc.getElementById(PLAY_IDS.unsupportedBrowser), false);
        setElementShown(watchBtn, false);
        logStatus('Watching stream...');
        opts.onWatchInstead?.();
      },
      { signal: ac.signal },
    );
  };

  bindUnsupportedWatch();

  const detach = (): void => {
    disarmUnmuteBanner();
    mediaAbort?.abort();
    mediaAbort = null;
    detachMediaElement(videoEl, stopTracks);
    videoEl = null;
    detachMediaElement(audioEl, stopTracks);
    audioEl = null;
    if (stopTracks && attachedStream) {
      for (const t of attachedStream.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore already-stopped tracks.
        }
      }
    }
    if (stopTracks && attachedAudioStream) {
      for (const t of attachedAudioStream.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore already-stopped tracks.
        }
      }
    }
    attachedStream = null;
    attachedAudioStream = null;
    if (overlayEl) {
      if (typeof overlayEl.remove === 'function') {
        overlayEl.remove();
      } else if (overlayEl.parentNode && typeof overlayEl.parentNode.removeChild === 'function') {
        overlayEl.parentNode.removeChild(overlayEl);
      }
      overlayEl = null;
    }
    setElementShown(doc.getElementById(PLAY_IDS.playCanvas), true);
  };

  return {
    getRole: () => role,
    setRole: (next: ViewerRole): void => {
      role = next;
    },
    canSendInputs: () => !disposed && resolveViewerPermissions(role).canSendInputs,
    canPublishMedia: () => false,
    isAttached: () => !disposed && (attachedStream !== null || attachedAudioStream !== null),
    isWatchInsteadActive: () => watchInsteadActive,
    needsAudioGesture: () => audioGesturePending,
    getVideoElement: () => videoEl,
    getAudioElement: () => audioEl,

    showUnsupportedWatch(canWatch: boolean): void {
      if (disposed) return;
      const watchBtn = doc.getElementById(PLAY_IDS.unsupportedWatch);
      setElementShown(watchBtn, canWatch);
      if (canWatch && !watchAbort) bindUnsupportedWatch();
    },

    attachStream(stream: RemoteMediaStreamLike): void {
      if (disposed) return;
      attachedStream = stream;
      const hasVideo = stream.getVideoTracks().length > 0;
      const hasAudio = stream.getAudioTracks().length > 0;
      if (hasVideo) {
        const video = ensureVideoElement();
        if (!video) return;
        video.muted = true;
        if (video.srcObject !== stream) video.srcObject = stream;
        attemptPlay(video, hasAudio);
        return;
      }
      if (hasAudio) {
        const audio = ensureAudioElement();
        if (!audio) return;
        audio.muted = true;
        if (audio.srcObject !== stream) audio.srcObject = stream;
        attemptPlay(audio, true);
      }
    },

    attachAudioStream(stream: RemoteMediaStreamLike): void {
      if (disposed) return;
      attachedAudioStream = stream;
      const audio = ensureAudioElement();
      if (!audio) return;
      audio.muted = true;
      if (audio.srcObject !== stream) audio.srcObject = stream;
      attemptPlay(audio, stream.getAudioTracks().length > 0);
    },

    triggerAudioUnmuteGesture(): void {
      if (disposed) return;
      applyUnmute();
    },

    detach,

    dispose(): void {
      if (disposed) return;
      disposed = true;
      watchAbort?.abort();
      watchAbort = null;
      detach();
    },
  };
}
