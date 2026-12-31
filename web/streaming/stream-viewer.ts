import { PLAY_IDS } from '../site/dom-tokens.ts';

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
  readonly onUnmuteBannerChange?: ((open: boolean) => void) | undefined;
  readonly isMutedByUser?: (() => boolean) | undefined;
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
  dismissUnmuteBanner?(): void;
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

function removeNode(el: ViewerElementLike | null | undefined): void {
  if (!el) return;
  if (typeof el.remove === 'function') {
    el.remove();
  } else if (el.parentNode && typeof el.parentNode.removeChild === 'function') {
    el.parentNode.removeChild(el);
  }
}

function detachMediaElement(el: ViewerMediaElementLike | null): void {
  if (!el) return;
  try {
    el.pause?.();
  } catch {
    // Ignore pause errors on torn-down media elements.
  }
  el.srcObject = null;
  removeNode(el);
}

function stopUnusedTracks(
  prevStreams: ReadonlyArray<RemoteMediaStreamLike | null | undefined>,
  keepStreams: ReadonlyArray<RemoteMediaStreamLike | null | undefined>,
  stopTracks: boolean,
): void {
  if (!stopTracks) return;
  const keep = new Set<StreamTrackLike>();
  for (const s of keepStreams) {
    if (s) for (const t of s.getTracks()) keep.add(t);
  }
  for (const prev of prevStreams) {
    if (!prev) continue;
    for (const t of prev.getTracks()) {
      if (keep.has(t)) continue;
      keep.add(t);
      try {
        t.stop();
      } catch {
        // Ignore already-stopped tracks.
      }
    }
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
  let audioUnmuted = false;
  let overlayEl: ViewerElementLike | null = null;
  let videoEl: ViewerMediaElementLike | null = null;
  let audioEl: ViewerMediaElementLike | null = null;
  let attachedStream: RemoteMediaStreamLike | null = null;
  let attachedAudioStream: RemoteMediaStreamLike | null = null;
  let videoPlayToken = 0;
  let audioPlayToken = 0;
  let unmuteAbort: AbortController | null = null;
  let mediaAbort: AbortController | null = null;
  let watchAbort: AbortController | null = null;

  const getStage = (): ViewerElementLike | null =>
    opts.stage ?? doc.getElementById(PLAY_IDS.stage) ?? doc.getElementById(PLAY_IDS.game);

  const getUnmuteBanner = (): ViewerElementLike | null => doc.getElementById(PLAY_IDS.unmuteBanner);

  const setUnmuteBannerShown = (open: boolean): void => {
    if (opts.onUnmuteBannerChange) opts.onUnmuteBannerChange(open);
    else setElementShown(getUnmuteBanner(), open);
  };

  const disarmUnmuteBanner = (): void => {
    unmuteAbort?.abort();
    unmuteAbort = null;
    audioGesturePending = false;
    setUnmuteBannerShown(false);
  };

  const applyUnmute = (): void => {
    disarmUnmuteBanner();
    if (disposed || opts.isMutedByUser?.()) return;
    audioUnmuted = true;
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
    if (disposed || opts.isMutedByUser?.()) return;
    const banner = getUnmuteBanner();
    audioGesturePending = true;
    setUnmuteBannerShown(true);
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

  const attemptPlay = (
    media: ViewerMediaElementLike,
    kind: 'video' | 'audio',
    stream: RemoteMediaStreamLike,
    needsAudioRecovery: boolean,
  ): void => {
    const token = kind === 'video' ? ++videoPlayToken : ++audioPlayToken;
    const isCurrentAttempt = (): boolean =>
      !disposed &&
      (kind === 'video' ? token === videoPlayToken : token === audioPlayToken) &&
      media.srcObject === stream;

    if (typeof media.play !== 'function') {
      if (needsAudioRecovery && isCurrentAttempt()) armUnmuteBanner();
      return;
    }
    void media
      .play()
      .then(() => {
        if (isCurrentAttempt() && needsAudioRecovery && media.muted) {
          armUnmuteBanner();
        }
      })
      .catch(() => {
        if (!isCurrentAttempt()) return;
        media.muted = true;
        audioUnmuted = false;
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
    raw.muted = !audioUnmuted;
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
    raw.muted = !audioUnmuted;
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
    videoPlayToken += 1;
    audioPlayToken += 1;
    audioUnmuted = false;
    disarmUnmuteBanner();
    mediaAbort?.abort();
    mediaAbort = null;
    const prevVideoSrc = videoEl?.srcObject ?? null;
    const prevAudioSrc = audioEl?.srcObject ?? null;
    detachMediaElement(videoEl);
    videoEl = null;
    detachMediaElement(audioEl);
    audioEl = null;
    stopUnusedTracks([prevVideoSrc, prevAudioSrc, attachedStream, attachedAudioStream], [], stopTracks);
    attachedStream = null;
    attachedAudioStream = null;
    removeNode(overlayEl);
    overlayEl = null;
    setElementShown(doc.getElementById(PLAY_IDS.playCanvas), true);
  };

  const bindMedia = (
    el: ViewerMediaElementLike | null,
    kind: 'video' | 'audio',
    stream: RemoteMediaStreamLike,
    keepUnmuted: boolean,
    needsAudio: boolean,
  ): void => {
    if (!el) return;
    el.muted = !keepUnmuted;
    if (el.srcObject !== stream) el.srcObject = stream;
    attemptPlay(el, kind, stream, needsAudio);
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
      const prevStream = attachedStream;
      attachedStream = stream;
      const hasVideo = stream.getVideoTracks().length > 0;
      const hasAudio = stream.getAudioTracks().length > 0;
      if (hasVideo) {
        if (!attachedAudioStream && audioEl) {
          audioPlayToken += 1;
          detachMediaElement(audioEl);
          audioEl = null;
        }
        const video = ensureVideoElement();
        bindMedia(video, 'video', stream, audioUnmuted || (video ? !video.muted : false), hasAudio);
      } else {
        const wasVideoUnmuted = videoEl ? !videoEl.muted : false;
        if (videoEl) {
          videoPlayToken += 1;
          mediaAbort?.abort();
          mediaAbort = null;
          detachMediaElement(videoEl);
          videoEl = null;
        }
        if (hasAudio) {
          const audio = ensureAudioElement();
          bindMedia(audio, 'audio', stream, audioUnmuted || wasVideoUnmuted || (audio ? !audio.muted : false), true);
        }
      }
      stopUnusedTracks([prevStream], [attachedStream, attachedAudioStream], stopTracks);
    },

    attachAudioStream(stream: RemoteMediaStreamLike): void {
      if (disposed) return;
      const prevAudioStream = attachedAudioStream;
      attachedAudioStream = stream;
      const audio = ensureAudioElement();
      const keep = audioUnmuted || (videoEl ? !videoEl.muted : false) || (audio ? !audio.muted : false);
      bindMedia(audio, 'audio', stream, keep, stream.getAudioTracks().length > 0);
      stopUnusedTracks([prevAudioStream], [attachedAudioStream, attachedStream], stopTracks);
    },

    triggerAudioUnmuteGesture(): void {
      if (disposed) return;
      applyUnmute();
    },
    dismissUnmuteBanner: disarmUnmuteBanner,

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
