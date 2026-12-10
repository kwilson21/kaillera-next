export const TARGET_WIDTH = 640;
export const TARGET_HEIGHT = 480;
export const STREAM_CAPTURE_FPS = 60;
const TARGET_ASPECT = TARGET_WIDTH / TARGET_HEIGHT;
const ASPECT_SLACK = 0.01;
const BLIT_FRAME_MIN_MS = 1000 / STREAM_CAPTURE_FPS - 0.5;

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
  const sw = width || 0;
  const sh = height || 0;
  if (!sw || !sh) return 1;
  const aspect = sw / sh;
  if (aspect > TARGET_ASPECT + ASPECT_SLACK) return Math.max(1, sh / TARGET_HEIGHT);
  if (aspect < TARGET_ASPECT - ASPECT_SLACK) return Math.max(1, sw / TARGET_WIDTH);
  return Math.max(1, sw / TARGET_WIDTH, sh / TARGET_HEIGHT);
}

export function blitCrop(width: number, height: number): CaptureCrop {
  if (width <= 0 || height <= 0) {
    return { sx: 0, sy: 0, sw: TARGET_WIDTH, sh: TARGET_HEIGHT };
  }
  const aspect = width / height;
  if (aspect > TARGET_ASPECT + ASPECT_SLACK) {
    const cropW = Math.round(height * TARGET_ASPECT);
    return { sx: Math.round((width - cropW) / 2), sy: 0, sw: cropW, sh: height };
  }
  if (aspect < TARGET_ASPECT - ASPECT_SLACK) {
    const cropH = Math.round(width / TARGET_ASPECT);
    return { sx: 0, sy: Math.round((height - cropH) / 2), sw: width, sh: cropH };
  }
  return { sx: 0, sy: 0, sw: width, sh: height };
}

export function planCanvasCapture(page: CapturePlanInput): CapturePlan {
  const preference = capturePreference(page.search, page.stored);
  const safari = isSafariUserAgent(page.userAgent);
  const mode: CaptureMode = preference === 'direct' && !safari ? 'direct' : 'blit';
  return {
    preference,
    safari,
    mode,
    scale: mode === 'direct' ? directScaleDownBy(page.width, page.height) : 1,
  };
}

function defaultCreateBlitCanvas(): BlitCanvasLike {
  if (typeof document === 'undefined') {
    throw new Error('Cannot create 2D blit canvas without document');
  }
  const canvas = document.createElement('canvas');
  canvas.width = TARGET_WIDTH;
  canvas.height = TARGET_HEIGHT;
  return {
    get width(): number {
      return canvas.width;
    },
    set width(value: number) {
      canvas.width = value;
    },
    get height(): number {
      return canvas.height;
    },
    set height(value: number) {
      canvas.height = value;
    },
    getContext(contextId: '2d'): BlitCanvas2dContextLike | null {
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
    captureStream(frameRate?: number): CaptureStreamLike {
      return canvas.captureStream(frameRate);
    },
  };
}

function defaultCreateCompositeStream(tracks: readonly CaptureTrackLike[]): CaptureStreamLike {
  if (typeof MediaStream === 'function' && typeof MediaStreamTrack === 'function') {
    const realTracks: MediaStreamTrack[] = [];
    for (const t of tracks) {
      if (t instanceof MediaStreamTrack) realTracks.push(t);
    }
    if (realTracks.length === tracks.length) {
      const ms = new MediaStream(realTracks);
      return {
        getTracks: () => ms.getTracks(),
        getVideoTracks: () => ms.getVideoTracks(),
        getAudioTracks: () => ms.getAudioTracks(),
        addTrack(track: CaptureTrackLike): void {
          if (track instanceof MediaStreamTrack) ms.addTrack(track);
        },
        removeTrack(track: CaptureTrackLike): void {
          if (track instanceof MediaStreamTrack) ms.removeTrack(track);
        },
      };
    }
  }
  const list = [...tracks];
  return {
    getTracks: () => [...list],
    getVideoTracks: () => list.filter((t) => t.kind === 'video'),
    getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
    addTrack(track: CaptureTrackLike): void {
      if (!list.includes(track)) list.push(track);
    },
    removeTrack(track: CaptureTrackLike): void {
      const idx = list.indexOf(track);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
}

function isLiveTrack(track: CaptureTrackLike | undefined | null): track is CaptureTrackLike {
  return Boolean(track && track.readyState !== 'ended');
}

function stopStreamTracks(stream: CaptureStreamLike | null): void {
  if (!stream) return;
  for (const t of stream.getTracks()) {
    try {
      t.stop();
    } catch {
      // Ignore already-stopped track errors.
    }
  }
}

export function startHostStreamCapture(opts: HostStreamCaptureOptions): HostStreamCaptureHandle {
  const search = opts.search ?? globalThis.location?.search ?? '';
  const storedPreference = opts.storedPreference ?? null;
  const userAgent = opts.userAgent ?? globalThis.navigator?.userAgent ?? '';
  const createBlitCanvas = opts.createBlitCanvas ?? defaultCreateBlitCanvas;
  const createCompositeStream = opts.createCompositeStream ?? defaultCreateCompositeStream;
  const requestRaf = opts.requestAnimationFrame ?? ((cb) => globalThis.requestAnimationFrame(cb));
  const cancelRaf = opts.cancelAnimationFrame ?? ((id) => globalThis.cancelAnimationFrame(id));
  const nowMs = opts.nowMs ?? (() => performance.now());
  const log = opts.onLog ?? (() => {});

  const videoSenders = new Set<MediaSenderLike>();
  const audioSenders = new Set<MediaSenderLike>();

  let stopped = false;
  let currentMode: CaptureMode = 'direct';
  let currentScaleDownBy = 1;
  let rawVideoStream: CaptureStreamLike | null = null;
  let videoTrack: CaptureTrackLike | null = null;
  let audioTrack: CaptureTrackLike | null = opts.audioTrack ?? null;
  let compositeStream: CaptureStreamLike | null = null;
  let blitRafId = 0;
  let captureSeq = 0;

  const makeSenderQueue = (senders: Set<MediaSenderLike>) => {
    let seq = 0;
    let chain: Promise<void> = Promise.resolve();
    return {
      invalidate: (): void => {
        seq += 1;
      },
      replace: async (nextTrack: CaptureTrackLike | null): Promise<void> => {
        const current = ++seq;
        const run = chain.then(async () => {
          if (stopped || current !== seq) return;
          const tasks: Promise<void>[] = [];
          for (const sender of senders) {
            tasks.push(
              sender.replaceTrack(nextTrack).catch((err) => {
                log(`sender.replaceTrack failed: ${err instanceof Error ? err.message : String(err)}`);
              }),
            );
          }
          await Promise.all(tasks);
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
    if (blitRafId !== 0) {
      cancelRaf(blitRafId);
      blitRafId = 0;
    }
    if (videoTrack) {
      try {
        videoTrack.stop();
      } catch {
        // Ignore already-stopped video track errors.
      }
      compositeStream?.removeTrack?.(videoTrack);
      videoTrack = null;
    }
    stopStreamTracks(rawVideoStream);
    rawVideoStream = null;
  };

  const tryDirectCapture = (srcCanvas: CaptureCanvasLike, scaleDownBy: number): boolean => {
    if (typeof srcCanvas.captureStream !== 'function') {
      throw new Error('captureStream is not available on source canvas');
    }
    const captured = srcCanvas.captureStream(STREAM_CAPTURE_FPS);
    const track = captured.getVideoTracks()[0];
    if (!isLiveTrack(track)) {
      stopStreamTracks(captured);
      throw new Error('direct capture produced no live video track');
    }
    if ('contentHint' in track) track.contentHint = 'motion';
    if (typeof track.applyConstraints === 'function') {
      void track
        .applyConstraints({ frameRate: { ideal: STREAM_CAPTURE_FPS, max: STREAM_CAPTURE_FPS } })
        .catch((err) => {
          log(`direct capture constraints ignored: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    rawVideoStream = captured;
    videoTrack = track;
    currentMode = 'direct';
    currentScaleDownBy = scaleDownBy;
    log(`direct canvas capture started (${srcCanvas.width}x${srcCanvas.height}@${STREAM_CAPTURE_FPS})`);
    return true;
  };

  const startBlitCapture = (srcCanvas: CaptureCanvasLike, safari: boolean): void => {
    const blitCanvas = createBlitCanvas();
    blitCanvas.width = TARGET_WIDTH;
    blitCanvas.height = TARGET_HEIGHT;
    const ctx = blitCanvas.getContext('2d');
    if (!ctx) throw new Error('2D blit context unavailable');
    if (typeof blitCanvas.captureStream !== 'function') {
      throw new Error('captureStream is not available on 2D blit canvas');
    }
    const captured = blitCanvas.captureStream(safari ? STREAM_CAPTURE_FPS : 0);
    const track = captured.getVideoTracks()[0];
    if (!isLiveTrack(track)) {
      stopStreamTracks(captured);
      throw new Error('blit capture produced no live video track');
    }
    if ('contentHint' in track) track.contentHint = 'motion';

    rawVideoStream = captured;
    videoTrack = track;
    currentMode = 'blit';
    currentScaleDownBy = 1;

    const seq = ++captureSeq;
    let lastSrcW = srcCanvas.width;
    let lastSrcH = srcCanvas.height;
    let crop = blitCrop(lastSrcW, lastSrcH);
    let lastDrawAt = 0;

    const drawOnce = (ts: number): void => {
      blitRafId = 0;
      if (stopped || seq !== captureSeq) return;
      blitRafId = requestRaf(drawOnce);
      if (lastDrawAt !== 0 && ts - lastDrawAt < BLIT_FRAME_MIN_MS) return;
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
    drawOnce(nowMs());
    log(`blit capture stream started (${TARGET_WIDTH}x${TARGET_HEIGHT} ${safari ? 'auto' : 'manual'})`);
  };

  const startVideoFromSource = (srcCanvas: CaptureCanvasLike): CaptureTrackLike => {
    const plan = planCanvasCapture({
      search,
      stored: storedPreference,
      userAgent,
      width: srcCanvas.width,
      height: srcCanvas.height,
    });
    if (plan.mode === 'direct') {
      try {
        tryDirectCapture(srcCanvas, plan.scale);
        if (videoTrack) return videoTrack;
      } catch (err) {
        log(`direct canvas capture failed, falling back to blit: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (plan.preference === 'direct' && plan.safari) {
      log('direct canvas capture disabled on Safari — using blit capture');
    }
    startBlitCapture(srcCanvas, plan.safari);
    if (!videoTrack) throw new Error('Failed to start canvas capture');
    return videoTrack;
  };

  const initialVideo = startVideoFromSource(opts.sourceCanvas);
  const initialTracks: CaptureTrackLike[] = [initialVideo];
  if (audioTrack) initialTracks.push(audioTrack);
  compositeStream = createCompositeStream(initialTracks);

  return {
    getMode: () => currentMode,
    getScaleDownBy: () => currentScaleDownBy,
    getStream: () => (stopped ? null : compositeStream),
    getVideoTrack: () => (stopped ? null : videoTrack),
    getAudioTrack: () => (stopped ? null : audioTrack),
    isActive: () => !stopped && isLiveTrack(videoTrack),

    async setAudioTrack(track: CaptureTrackLike | null): Promise<void> {
      if (stopped) return;
      if (audioTrack && audioTrack !== track) {
        compositeStream?.removeTrack?.(audioTrack);
      }
      audioTrack = track;
      if (track && compositeStream && !compositeStream.getAudioTracks().includes(track)) {
        compositeStream.addTrack?.(track);
      }
      await audioQueue.replace(track);
    },

    bindVideoSender(sender: MediaSenderLike): void {
      if (!stopped) videoSenders.add(sender);
    },

    bindAudioSender(sender: MediaSenderLike): void {
      if (!stopped) audioSenders.add(sender);
    },

    unbindSender(sender: MediaSenderLike): void {
      videoSenders.delete(sender);
      audioSenders.delete(sender);
    },

    async replaceVideoSource(nextCanvas: CaptureCanvasLike): Promise<CaptureTrackLike | null> {
      if (stopped) return null;
      stopVideoCaptureOnly();
      const nextTrack = startVideoFromSource(nextCanvas);
      if (stopped) {
        stopVideoCaptureOnly();
        return null;
      }
      compositeStream?.addTrack?.(nextTrack);
      await videoQueue.replace(nextTrack);
      return stopped ? null : nextTrack;
    },

    stop(): void {
      if (stopped) return;
      stopped = true;
      videoQueue.invalidate();
      audioQueue.invalidate();
      stopVideoCaptureOnly();
      if (audioTrack) {
        compositeStream?.removeTrack?.(audioTrack);
        audioTrack = null;
      }
      for (const sender of videoSenders) {
        void sender.replaceTrack(null).catch(() => {});
      }
      for (const sender of audioSenders) {
        void sender.replaceTrack(null).catch(() => {});
      }
      videoSenders.clear();
      audioSenders.clear();
      compositeStream = null;
    },
  };
}
