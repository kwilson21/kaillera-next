export const TARGET_WIDTH = 640;
export const TARGET_HEIGHT = 480;
export const STREAM_CAPTURE_FPS = 60;
const TARGET_ASPECT = TARGET_WIDTH / TARGET_HEIGHT;
const ASPECT_SLACK = 0.01;
const BLIT_FRAME_MIN_MS = 1000 / STREAM_CAPTURE_FPS - 0.5;
const DEFAULT_MAX_ENDED_RECOVERIES = 2;

export type CaptureMode = 'direct' | 'blit';

export interface CaptureCrop {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

export interface CapturePlanInput {
  readonly search: string;
  readonly stored: string | null;
  readonly userAgent: string;
  readonly width: number;
  readonly height: number;
}

export interface CapturePlan {
  readonly preference: CaptureMode;
  readonly safari: boolean;
  readonly mode: CaptureMode;
  readonly scale: number;
}

export interface CaptureTrackLike {
  readonly id?: string;
  readonly kind: string;
  readonly readyState: string;
  enabled: boolean;
  contentHint?: string;
  requestFrame?(): void;
  applyConstraints?(constraints: MediaTrackConstraints): Promise<void>;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
  stop(): void;
}

export interface CaptureStreamLike {
  getTracks(): readonly CaptureTrackLike[];
  getVideoTracks(): readonly CaptureTrackLike[];
  getAudioTracks(): readonly CaptureTrackLike[];
  addTrack?(track: CaptureTrackLike): void;
  removeTrack?(track: CaptureTrackLike): void;
}

export interface CaptureCanvasLike {
  readonly width: number;
  readonly height: number;
  captureStream?(frameRate?: number): CaptureStreamLike;
}

export interface BlitCanvas2dContextLike {
  drawImage(
    image: CaptureCanvasLike,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

export interface BlitCanvasLike extends CaptureCanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): BlitCanvas2dContextLike | null;
}

export interface MediaSenderLike {
  readonly track: CaptureTrackLike | null;
  replaceTrack(withTrack: CaptureTrackLike | null): Promise<void>;
}

export interface HostStreamCaptureOptions {
  readonly sourceCanvas: CaptureCanvasLike;
  readonly audioTrack?: CaptureTrackLike | null;
  readonly search?: string;
  readonly storedPreference?: string | null;
  readonly userAgent?: string;
  readonly createBlitCanvas?: () => BlitCanvasLike;
  readonly createCompositeStream?: (tracks: readonly CaptureTrackLike[]) => CaptureStreamLike;
  readonly requestAnimationFrame?: (cb: (nowMs: number) => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
  readonly nowMs?: () => number;
  readonly maxEndedRecoveries?: number;
  readonly onLog?: (message: string) => void;
}

export interface HostStreamCaptureHandle {
  readonly getMode: () => CaptureMode;
  readonly getScaleDownBy: () => number;
  readonly getStream: () => CaptureStreamLike | null;
  readonly getVideoTrack: () => CaptureTrackLike | null;
  readonly getAudioTrack: () => CaptureTrackLike | null;
  readonly isActive: () => boolean;
  setAudioTrack(track: CaptureTrackLike | null): Promise<void>;
  bindVideoSender(sender: MediaSenderLike): void;
  bindAudioSender(sender: MediaSenderLike): void;
  unbindSender(sender: MediaSenderLike): void;
  replaceVideoSource(nextCanvas: CaptureCanvasLike): Promise<CaptureTrackLike | null>;
  stop(): void;
}

export function capturePreference(search: string, stored: string | null): CaptureMode {
  const params = new URLSearchParams(search);
  const raw = params.get('streamCapture') ?? params.get('captureMode') ?? stored;
  return String(raw ?? '').toLowerCase() === 'blit' ? 'blit' : 'direct';
}

export function isSafariUserAgent(userAgent: string): boolean {
  return /^((?!chrome|android).)*safari/i.test(userAgent);
}

export function directScaleDownBy(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 1;
  const aspect = width / height;
  if (aspect > TARGET_ASPECT + ASPECT_SLACK) return Math.max(1, height / TARGET_HEIGHT);
  if (aspect < TARGET_ASPECT - ASPECT_SLACK) return Math.max(1, width / TARGET_WIDTH);
  return Math.max(1, width / TARGET_WIDTH, height / TARGET_HEIGHT);
}

export function blitCrop(width: number, height: number): CaptureCrop {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { sx: 0, sy: 0, sw: TARGET_WIDTH, sh: TARGET_HEIGHT };
  }
  const aspect = width / height;
  if (aspect > TARGET_ASPECT + ASPECT_SLACK) {
    const sw = Math.max(1, Math.min(width, Math.round(height * TARGET_ASPECT)));
    return { sx: Math.max(0, Math.floor((width - sw) / 2)), sy: 0, sw, sh: height };
  }
  if (aspect < TARGET_ASPECT - ASPECT_SLACK) {
    const sh = Math.max(1, Math.min(height, Math.round(width / TARGET_ASPECT)));
    return { sx: 0, sy: Math.max(0, Math.floor((height - sh) / 2)), sw: width, sh };
  }
  return { sx: 0, sy: 0, sw: width, sh: height };
}

export function planCanvasCapture(page: CapturePlanInput): CapturePlan {
  const preference = capturePreference(page.search, page.stored);
  const safari = isSafariUserAgent(page.userAgent);
  const mode: CaptureMode = preference === 'direct' && !safari ? 'direct' : 'blit';
  return { preference, safari, mode, scale: mode === 'direct' ? directScaleDownBy(page.width, page.height) : 1 };
}

function defaultCreateBlitCanvas(): BlitCanvasLike {
  if (typeof document === 'undefined') throw new Error('Cannot create 2D blit canvas without document');
  const canvas = document.createElement('canvas');
  canvas.width = TARGET_WIDTH;
  canvas.height = TARGET_HEIGHT;
  return {
    width: TARGET_WIDTH,
    height: TARGET_HEIGHT,
    getContext: (contextId: '2d'): BlitCanvas2dContextLike | null => {
      const ctx = canvas.getContext(contextId);
      if (!ctx) return null;
      return {
        drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh): void {
          if (
            image instanceof HTMLCanvasElement ||
            (typeof OffscreenCanvas === 'function' && image instanceof OffscreenCanvas)
          ) {
            ctx.drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh);
          }
        },
      };
    },
    captureStream: (frameRate?: number): CaptureStreamLike => canvas.captureStream(frameRate),
  };
}

function defaultCreateCompositeStream(tracks: readonly CaptureTrackLike[]): CaptureStreamLike {
  if (typeof MediaStream === 'function' && typeof MediaStreamTrack === 'function') {
    const real = tracks.filter((t): t is MediaStreamTrack => t instanceof MediaStreamTrack);
    if (real.length === tracks.length) {
      const ms = new MediaStream(real);
      return {
        getTracks: () => ms.getTracks(),
        getVideoTracks: () => ms.getVideoTracks(),
        getAudioTracks: () => ms.getAudioTracks(),
        addTrack: (t) => void (t instanceof MediaStreamTrack && ms.addTrack(t)),
        removeTrack: (t) => void (t instanceof MediaStreamTrack && ms.removeTrack(t)),
      };
    }
  }
  const list = [...tracks];
  return {
    getTracks: () => [...list],
    getVideoTracks: () => list.filter((t) => t.kind === 'video'),
    getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
    addTrack: (t) => void (!list.includes(t) && list.push(t)),
    removeTrack: (t) => {
      const i = list.indexOf(t);
      if (i >= 0) list.splice(i, 1);
    },
  };
}

const isLiveTrack = (track: CaptureTrackLike | undefined | null): track is CaptureTrackLike =>
  Boolean(track && track.readyState !== 'ended');

function stopTrackSafe(track: CaptureTrackLike | null | undefined): void {
  try {
    track?.stop();
  } catch {
    // Ignore already-stopped track errors.
  }
}

function stopStreamTracks(stream: CaptureStreamLike | null): void {
  if (stream) for (const t of stream.getTracks()) stopTrackSafe(t);
}

function takeLiveVideoTrack(captured: CaptureStreamLike, label: string): CaptureTrackLike {
  const track = captured.getVideoTracks()[0];
  if (!isLiveTrack(track)) {
    stopStreamTracks(captured);
    throw new Error(`${label} capture produced no live video track`);
  }
  if ('contentHint' in track) track.contentHint = 'motion';
  return track;
}

export function startHostStreamCapture(opts: HostStreamCaptureOptions): HostStreamCaptureHandle {
  const requestRaf = opts.requestAnimationFrame ?? ((cb) => globalThis.requestAnimationFrame(cb));
  const cancelRaf = opts.cancelAnimationFrame ?? ((id) => globalThis.cancelAnimationFrame(id));
  const maxEndedRecoveries = Math.max(0, opts.maxEndedRecoveries ?? DEFAULT_MAX_ENDED_RECOVERIES);
  const log = opts.onLog ?? (() => {});
  const videoSenders = new Set<MediaSenderLike>();
  const audioSenders = new Set<MediaSenderLike>();
  let stopped = false;
  let currentSourceCanvas = opts.sourceCanvas;
  let currentMode: CaptureMode = 'direct';
  let currentScaleDownBy = 1;
  let rawVideoStream: CaptureStreamLike | null = null;
  let videoTrack: CaptureTrackLike | null = null;
  let audioTrack: CaptureTrackLike | null = opts.audioTrack ?? null;
  let compositeStream: CaptureStreamLike | null = null;
  let blitRafId = 0;
  let captureSeq = 0;
  let endedRecoveries = 0;
  let trackEndCleanup: (() => void) | null = null;

  const makeSenderQueue = (senders: Set<MediaSenderLike>) => {
    let seq = 0;
    let inFlight = false;
    let chain: Promise<void> = Promise.resolve();
    const clearSenders = (list: readonly MediaSenderLike[]): Promise<void> =>
      Promise.all(list.map((s) => s.replaceTrack(null).catch(() => {}))).then(() => undefined);
    return {
      stopAndClear: (): void => {
        seq += 1;
        const snapshot = [...senders];
        senders.clear();
        if (snapshot.length === 0) return;
        if (!inFlight) void clearSenders(snapshot);
        else chain = chain.then(() => clearSenders(snapshot));
      },
      replace: async (nextTrack: CaptureTrackLike | null): Promise<void> => {
        const current = ++seq;
        const run = chain.then(async () => {
          if (stopped || current !== seq) return;
          inFlight = true;
          try {
            await Promise.all(
              Array.from(senders, (sender) =>
                sender.replaceTrack(nextTrack).catch((err) => {
                  log(`sender.replaceTrack failed: ${err instanceof Error ? err.message : String(err)}`);
                }),
              ),
            );
          } finally {
            inFlight = false;
          }
        });
        chain = run.catch(() => {});
        await run;
      },
    };
  };
  const videoQueue = makeSenderQueue(videoSenders);
  const audioQueue = makeSenderQueue(audioSenders);

  const stopVideoCaptureOnly = (): void => {
    captureSeq += 1;
    trackEndCleanup?.();
    trackEndCleanup = null;
    if (blitRafId !== 0) {
      cancelRaf(blitRafId);
      blitRafId = 0;
    }
    if (videoTrack) {
      stopTrackSafe(videoTrack);
      compositeStream?.removeTrack?.(videoTrack);
      videoTrack = null;
    }
    stopStreamTracks(rawVideoStream);
    rawVideoStream = null;
  };

  const tryDirectCapture = (srcCanvas: CaptureCanvasLike, scaleDownBy: number): CaptureTrackLike => {
    const captured = srcCanvas.captureStream?.(STREAM_CAPTURE_FPS);
    if (!captured) throw new Error('captureStream is not available on source canvas');
    const track = takeLiveVideoTrack(captured, 'direct');
    void track
      .applyConstraints?.({ frameRate: { ideal: STREAM_CAPTURE_FPS, max: STREAM_CAPTURE_FPS } })
      .catch((err) => {
        log(`direct capture constraints ignored: ${err instanceof Error ? err.message : String(err)}`);
      });
    rawVideoStream = captured;
    videoTrack = track;
    currentMode = 'direct';
    currentScaleDownBy = scaleDownBy;
    log(`direct canvas capture started (${srcCanvas.width}x${srcCanvas.height}@${STREAM_CAPTURE_FPS})`);
    return track;
  };

  const startBlitCapture = (
    srcCanvas: CaptureCanvasLike,
    safari: boolean,
    onEnded: (t: CaptureTrackLike) => void,
  ): CaptureTrackLike => {
    const blitCanvas = (opts.createBlitCanvas ?? defaultCreateBlitCanvas)();
    if (blitCanvas.width !== TARGET_WIDTH) blitCanvas.width = TARGET_WIDTH;
    if (blitCanvas.height !== TARGET_HEIGHT) blitCanvas.height = TARGET_HEIGHT;
    const ctx = blitCanvas.getContext('2d');
    if (!ctx) throw new Error('2D blit context unavailable');
    const captured = blitCanvas.captureStream?.(safari ? STREAM_CAPTURE_FPS : 0);
    if (!captured) throw new Error('captureStream is not available on 2D blit canvas');
    const track = takeLiveVideoTrack(captured, 'blit');
    rawVideoStream = captured;
    videoTrack = track;
    currentMode = 'blit';
    currentScaleDownBy = 1;
    const seq = ++captureSeq;
    let lastSrcW = srcCanvas.width;
    let lastSrcH = srcCanvas.height;
    let crop = blitCrop(lastSrcW, lastSrcH);
    let lastDrawAt = -Infinity;
    const drawOnce = (ts: number): void => {
      blitRafId = 0;
      if (stopped || seq !== captureSeq) return;
      if (!isLiveTrack(track)) return onEnded(track);
      blitRafId = requestRaf(drawOnce);
      if (ts - lastDrawAt < BLIT_FRAME_MIN_MS) return;
      lastDrawAt = ts;
      if (srcCanvas.width !== lastSrcW || srcCanvas.height !== lastSrcH) {
        lastSrcW = srcCanvas.width;
        lastSrcH = srcCanvas.height;
        crop = blitCrop(lastSrcW, lastSrcH);
      }
      try {
        ctx.drawImage(srcCanvas, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, TARGET_WIDTH, TARGET_HEIGHT);
        track.requestFrame?.();
      } catch (err) {
        log(`blit frame draw failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    drawOnce((opts.nowMs ?? (() => performance.now()))());
    log(`blit capture stream started (${TARGET_WIDTH}x${TARGET_HEIGHT} ${safari ? 'auto' : 'manual'})`);
    return track;
  };

  const failVideoCapture = (msg: string): void => {
    log(msg);
    stopVideoCaptureOnly();
    void videoQueue.replace(null).catch(() => {});
  };

  const recoverEndedTrack = (deadTrack: CaptureTrackLike): void => {
    if (stopped || videoTrack !== deadTrack) return;
    trackEndCleanup?.();
    trackEndCleanup = null;
    if (endedRecoveries >= maxEndedRecoveries) {
      failVideoCapture('capture video track ended — recovery limit reached');
      return;
    }
    endedRecoveries += 1;
    log(`capture video track ended — recovering (${endedRecoveries}/${maxEndedRecoveries})`);
    stopVideoCaptureOnly();
    try {
      const nextTrack = activateVideoSource(currentSourceCanvas);
      if (nextTrack) void videoQueue.replace(nextTrack).catch(() => {});
    } catch (err) {
      failVideoCapture(`capture recovery failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const watchVideoTrack = (track: CaptureTrackLike): void => {
    trackEndCleanup?.();
    const onEnded = (): void => recoverEndedTrack(track);
    if (track.addEventListener) {
      track.addEventListener('ended', onEnded);
      trackEndCleanup = () => track.removeEventListener?.('ended', onEnded);
    }
    if (!isLiveTrack(track)) onEnded();
  };

  const startVideoFromSource = (srcCanvas: CaptureCanvasLike): CaptureTrackLike => {
    const plan = planCanvasCapture({
      search: opts.search ?? globalThis.location?.search ?? '',
      stored: opts.storedPreference ?? null,
      userAgent: opts.userAgent ?? globalThis.navigator?.userAgent ?? '',
      width: srcCanvas.width,
      height: srcCanvas.height,
    });
    if (plan.mode === 'direct') {
      try {
        return tryDirectCapture(srcCanvas, plan.scale);
      } catch (err) {
        log(`direct canvas capture failed, falling back to blit: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (plan.preference === 'direct' && plan.safari) {
      log('direct canvas capture disabled on Safari — using blit capture');
    }
    return startBlitCapture(srcCanvas, plan.safari, recoverEndedTrack);
  };

  const activateVideoSource = (srcCanvas: CaptureCanvasLike): CaptureTrackLike | null => {
    const nextTrack = startVideoFromSource(srcCanvas);
    if (stopped) {
      stopVideoCaptureOnly();
      return null;
    }
    compositeStream?.addTrack?.(nextTrack);
    watchVideoTrack(nextTrack);
    return nextTrack;
  };

  const initialVideo = startVideoFromSource(opts.sourceCanvas);
  compositeStream = (opts.createCompositeStream ?? defaultCreateCompositeStream)(
    audioTrack ? [initialVideo, audioTrack] : [initialVideo],
  );
  watchVideoTrack(initialVideo);

  return {
    getMode: () => currentMode,
    getScaleDownBy: () => currentScaleDownBy,
    getStream: () => (stopped ? null : compositeStream),
    getVideoTrack: () => (stopped ? null : videoTrack),
    getAudioTrack: () => (stopped ? null : audioTrack),
    isActive: () => !stopped && isLiveTrack(videoTrack),

    async setAudioTrack(track: CaptureTrackLike | null): Promise<void> {
      if (stopped) return;
      if (audioTrack && audioTrack !== track) compositeStream?.removeTrack?.(audioTrack);
      audioTrack = track;
      if (track && compositeStream && !compositeStream.getAudioTracks().includes(track))
        compositeStream.addTrack?.(track);
      await audioQueue.replace(track);
    },

    bindVideoSender: (sender) => {
      if (!stopped) videoSenders.add(sender);
    },
    bindAudioSender: (sender) => {
      if (!stopped) audioSenders.add(sender);
    },
    unbindSender: (sender) => {
      videoSenders.delete(sender);
      audioSenders.delete(sender);
    },

    async replaceVideoSource(nextCanvas: CaptureCanvasLike): Promise<CaptureTrackLike | null> {
      if (stopped) return null;
      currentSourceCanvas = nextCanvas;
      endedRecoveries = 0;
      stopVideoCaptureOnly();
      const nextTrack = activateVideoSource(nextCanvas);
      if (!nextTrack) return null;
      await videoQueue.replace(nextTrack);
      return stopped ? null : nextTrack;
    },

    stop(): void {
      if (stopped) return;
      stopped = true;
      stopVideoCaptureOnly();
      if (audioTrack) {
        compositeStream?.removeTrack?.(audioTrack);
        audioTrack = null;
      }
      videoQueue.stopAndClear();
      audioQueue.stopAndClear();
      compositeStream = null;
    },
  };
}
