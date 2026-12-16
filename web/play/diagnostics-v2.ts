import { base64ToBytes, createCanvasHealthReader, decodeJpegCanvasHealth } from './canvas-health-decode.ts';
import { defaultWebStorage, type CapturePolicy, type CaptureStorageLike } from './diagnostics-capture.ts';
import {
  audioTransition,
  buildLogDumpText,
  diagnosticOptions,
  hashPixels,
  SCREENSHOT_HEIGHT,
  SCREENSHOT_INTERVAL_FRAMES,
  SCREENSHOT_WIDTH,
  screenshotCrop,
  type CanvasHealth,
  type DiagEvent,
  type DiagnosticOptions,
} from './diagnostics-model.ts';
import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';

export * from './diagnostics-model.ts';
export * from './diagnostics-capture.ts';

const MAX_EVENT_LOG = 500;
const MAX_LOG_LINES = 500;

function asCanvas(el: HTMLElement | null): HTMLCanvasElement | null {
  return typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement ? el : null;
}

export type ScreenshotReason = 'periodic' | 'freeze' | 'desync' | 'og';

export interface ScreenshotCapture {
  readonly reason: ScreenshotReason;
  readonly slot: number;
  readonly frame: number;
  readonly jpegBytes: Uint8Array;
  readonly base64: string;
}

export interface DiagInput {
  readonly buttons: number;
  readonly lx: number;
  readonly ly: number;
  readonly cx: number;
  readonly cy: number;
}

export interface DiagnosticsMonitorOptions {
  readonly doc: Document;
  readonly policy: CapturePolicy;
  readonly location?: { readonly hostname: string; readonly search: string } | undefined;
  readonly getCanvas?: (() => HTMLCanvasElement | null) | undefined;
  readonly getFrame?: (() => number) | undefined;
  readonly getSlot?: (() => number) | undefined;
  readonly getRoomId?: (() => string | null) | undefined;
  readonly getMatchId?: (() => string | null) | undefined;
  readonly getAudioState?: (() => string) | undefined;
  readonly sampleRenderHash?: (() => Promise<number> | number) | undefined;
  readonly sampleWorkerCanvasHealth?: (() => Promise<CanvasHealth | null> | CanvasHealth | null) | undefined;
  readonly captureWorkerFrame?:
    | (() => Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null>)
    | undefined;
  readonly isNativePaused?: (() => boolean) | undefined;
  readonly isPlaying?: (() => boolean) | undefined;
  readonly onLog?: ((line: string) => void) | undefined;
  readonly onScreenshot?: ((shot: ScreenshotCapture) => void) | undefined;
  readonly onDumpLogs?: ((dumpText: string) => void) | undefined;
  readonly localStorage?: CaptureStorageLike | null | undefined;
}

/**
 * Pure-ESM, strict-CSP v2 Diagnostics monitor:
 * - Freeze/render/input/audio stall checks + WebGL2 PBO-safe pixel readback
 * - Periodic/freeze/desync screenshot capture honoring `CapturePolicy` & revision checks
 * - Log dump (`#dump-logs-btn`, `#toolbar-logs`)
 */
export function createDiagnosticsMonitor(opts: DiagnosticsMonitorOptions) {
  const { doc, policy } = opts;
  const localStore = opts.localStorage === undefined ? defaultWebStorage('localStorage') : opts.localStorage;
  const options: DiagnosticOptions = diagnosticOptions(
    opts.location ?? {
      hostname: globalThis.location?.hostname ?? '',
      search: globalThis.location?.search ?? '',
    },
    (key) => localStore?.getItem(key) ?? null,
  );

  const eventLog: DiagEvent[] = [];
  const logLines: string[] = [];
  const detach: Array<() => void> = [];
  let disposed = false;

  let renderLastHash = 0;
  let renderLastChangeFrame = 0;
  let renderStallLogged = false;
  let inputLastNonZeroFrame = -1;
  let inputEverNonZero = false;
  let inputDeadLogged = false;
  let audioLastState = '';
  let lastScreenshotFrame = -1;
  let solidPaleLogged = false;
  let pendingHashSample = false;
  let pendingHealthCheck = false;
  let inFlightScreenshot = false;
  let inFlightWorkerCapture: Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null> | null = null;
  let captureGen = 0;
  let screenshotCanvas: HTMLCanvasElement | null = null;
  let screenshotCtx: CanvasRenderingContext2D | null = null;
  let glPixelBuf: Uint8Array | null = null;

  const resolveCanvas = (): HTMLCanvasElement | null =>
    opts.getCanvas?.() ?? asCanvas(doc.getElementById(PLAY_IDS.playCanvas));
  const healthReader = createCanvasHealthReader(doc, resolveCanvas);
  const getFrame = (): number => opts.getFrame?.() ?? 0;
  const getSlot = (): number => opts.getSlot?.() ?? -1;

  const log = (line: string): void => {
    if (disposed) return;
    if (logLines.length >= MAX_LOG_LINES) logLines.shift();
    logLines.push(line);
    opts.onLog?.(line);
  };

  const recordEvent = (type: DiagEvent['type'], detail: string): void => {
    if (disposed) return;
    if (eventLog.length >= MAX_EVENT_LOG) eventLog.shift();
    eventLog.push({ t: performance.now(), type, detail });
  };

  const dropCanvasCaches = (): void => {
    screenshotCanvas = null;
    screenshotCtx = null;
    healthReader.reset();
    glPixelBuf = null;
    renderLastHash = 0;
    renderLastChangeFrame = 0;
    renderStallLogged = false;
    solidPaleLogged = false;
    pendingHealthCheck = false;
    lastScreenshotFrame = -1;
    inFlightScreenshot = false;
    inFlightWorkerCapture = null;
    captureGen += 1;
  };
  const unsubPolicy = policy.onChange(dropCanvasCaches);

  const captureScreenshot = (reason: ScreenshotReason, forcedFrame?: number): ScreenshotCapture | null => {
    if (disposed || !policy.allowed()) return null;
    const startRevision = policy.revision;
    const frame = forcedFrame ?? getFrame();
    if (reason === 'periodic' && frame === lastScreenshotFrame) return null;
    const canvas = resolveCanvas();
    if (!canvas || !canvas.width || !canvas.height) return null;

    const { sx, sy, sw, sh } = screenshotCrop(canvas.width, canvas.height);
    if (!sw || !sh) return null;
    const outW = Math.min(SCREENSHOT_WIDTH, sw);
    const outH = Math.min(SCREENSHOT_HEIGHT, sh);
    try {
      if (!screenshotCanvas || screenshotCanvas.width !== outW || screenshotCanvas.height !== outH) {
        screenshotCanvas = doc.createElement('canvas');
        screenshotCanvas.width = outW;
        screenshotCanvas.height = outH;
        screenshotCtx = screenshotCanvas.getContext('2d');
      }
      if (!screenshotCtx) return null;
      screenshotCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, outW, outH);
      const dataUrl = screenshotCanvas.toDataURL('image/jpeg', 0.6);
      const base64 = dataUrl.split(',')[1] ?? '';
      if (disposed || !base64 || !policy.allowed() || policy.revision !== startRevision) return null;
      if (reason === 'periodic') lastScreenshotFrame = frame;
      const capture: ScreenshotCapture = {
        reason,
        slot: getSlot(),
        frame,
        jpegBytes: base64ToBytes(base64),
        base64,
      };
      opts.onScreenshot?.(capture);
      return capture;
    } catch {
      return null;
    }
  };

  const requestWorkerCapture = (): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null> => {
    if (!opts.captureWorkerFrame) return Promise.resolve(null);
    if (inFlightWorkerCapture) return inFlightWorkerCapture;
    const token = ++captureGen;
    let raw: Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null>;
    try {
      raw = Promise.resolve(opts.captureWorkerFrame());
    } catch {
      raw = Promise.resolve(null);
    }
    const pending = raw
      .catch(() => null)
      .finally(() => {
        if (captureGen === token) inFlightWorkerCapture = null;
      });
    inFlightWorkerCapture = pending;
    return pending;
  };

  const captureScreenshotAsync = async (
    reason: ScreenshotReason,
    forcedFrame?: number,
  ): Promise<ScreenshotCapture | null> => {
    if (disposed || !policy.allowed()) return null;
    if (!opts.captureWorkerFrame) return captureScreenshot(reason, forcedFrame);
    const frameHint = forcedFrame ?? getFrame();
    if ((reason === 'periodic' && frameHint === lastScreenshotFrame) || inFlightScreenshot) return null;
    const startRevision = policy.revision;
    inFlightScreenshot = true;
    let activeGen = captureGen;
    let cap: { readonly frame: number; readonly bytes: Uint8Array } | null = null;
    try {
      const work = requestWorkerCapture();
      activeGen = captureGen;
      cap = await work;
    } finally {
      if (captureGen === activeGen) inFlightScreenshot = false;
    }
    if (disposed || !policy.allowed() || policy.revision !== startRevision || !cap || cap.bytes.byteLength === 0) {
      return null;
    }
    const finalFrame = forcedFrame ?? cap.frame;
    if (reason === 'periodic' && finalFrame === lastScreenshotFrame) return null;
    if (reason === 'periodic') lastScreenshotFrame = finalFrame;
    const capture: ScreenshotCapture = {
      reason,
      slot: getSlot(),
      frame: finalFrame,
      jpegBytes: cap.bytes,
      base64: '',
    };
    if (reason !== 'og') opts.onScreenshot?.(capture);
    return capture;
  };

  const triggerScreenshot = (reason: ScreenshotReason, frameNum?: number): ScreenshotCapture | null => {
    if (opts.captureWorkerFrame) {
      void captureScreenshotAsync(reason, frameNum);
      return null;
    }
    return captureScreenshot(reason, frameNum);
  };

  const sampleCanvasHealth = (): CanvasHealth | null => (disposed ? null : healthReader.sample());

  const sampleCanvasHealthAsync = async (): Promise<CanvasHealth | null> => {
    if (disposed) return null;
    const direct = sampleCanvasHealth();
    if (direct) return direct;
    if (opts.sampleWorkerCanvasHealth) {
      try {
        return await opts.sampleWorkerCanvasHealth();
      } catch {
        return null;
      }
    }
    if (!opts.captureWorkerFrame) return null;
    const cap = await requestWorkerCapture();
    return cap && cap.bytes.byteLength > 0 ? await decodeJpegCanvasHealth(cap.bytes) : null;
  };

  const readCanvasHash = (invokeAsyncSampler: boolean): number | Promise<number> => {
    if (disposed || !policy.allowed()) return 0;
    const canvas = resolveCanvas();
    if (canvas && canvas.width > 0 && canvas.height > 0) {
      // Isolate WebGL2 readback so InvalidStateError on transferred OffscreenCanvas does not block fallback paths.
      try {
        const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
        if (gl && typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) {
          if (gl.isContextLost()) return 0;
          // Never mutate PIXEL_PACK_BUFFER binding while GLideN64 may hold one across yields.
          if (gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)) return 0;
          const w = gl.drawingBufferWidth;
          const h = gl.drawingBufferHeight;
          if (!w || !h || w < 0 || h < 0) return 0;
          const totalBytes = w * h * 4;
          if (!glPixelBuf || glPixelBuf.length !== totalBytes) glPixelBuf = new Uint8Array(totalBytes);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, glPixelBuf);
          return hashPixels(glPixelBuf);
        }
      } catch {
        // Transferred OffscreenCanvas or restricted WebGL2 context: continue to worker/2D fallback.
      }
    }
    if (opts.sampleRenderHash) {
      if (!invokeAsyncSampler) return 0;
      try {
        return opts.sampleRenderHash();
      } catch {
        return 0;
      }
    }
    if (!canvas || !canvas.width || !canvas.height) return 0;
    try {
      const ctx = healthReader.ensureCtx(canvas.width, canvas.height);
      if (!ctx) return 0;
      ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height);
      return hashPixels(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
    } catch {
      return 0;
    }
  };

  const captureCanvasHash = (): number => {
    const res = readCanvasHash(true);
    if (typeof res === 'number') return Number.isFinite(res) ? res : 0;
    void res.catch(() => {});
    return 0;
  };

  const applyRenderHash = (frameNum: number, hash: number): void => {
    if (!hash) return;
    if (hash !== renderLastHash) {
      renderLastHash = hash;
      renderLastChangeFrame = frameNum;
      renderStallLogged = false;
    } else if (frameNum - renderLastChangeFrame >= 180 && !renderStallLogged) {
      renderStallLogged = true;
      log(`RENDER-STALL start=${renderLastChangeFrame} cur=${frameNum} hash=0x${hash.toString(16)}`);
      triggerScreenshot('freeze', frameNum);
    }
  };

  const checkFreeze = (localInput: DiagInput): void => {
    if (disposed) return;
    const frameNum = getFrame();
    const isNonZero =
      localInput.buttons !== 0 ||
      localInput.lx !== 0 ||
      localInput.ly !== 0 ||
      localInput.cx !== 0 ||
      localInput.cy !== 0;

    if (isNonZero) {
      if (inputDeadLogged) log(`INPUT-RESUMED slot=${getSlot()} cur=${frameNum}`);
      inputLastNonZeroFrame = frameNum;
      inputEverNonZero = true;
      inputDeadLogged = false;
    } else if (
      inputEverNonZero &&
      inputLastNonZeroFrame >= 0 &&
      frameNum - inputLastNonZeroFrame >= 300 &&
      !inputDeadLogged
    ) {
      log(`INPUT-DEAD slot=${getSlot()} zeroSince=${inputLastNonZeroFrame} cur=${frameNum}`);
      inputDeadLogged = true;
    }

    const noteSolidPale = (health: CanvasHealth | null, frame: number): void => {
      if (health?.solidPale && !solidPaleLogged) {
        solidPaleLogged = true;
        log(`CANVAS-HEALTH solidPale=true f=${frame}`);
        triggerScreenshot('freeze', frame);
      }
    };

    if (policy.allowed() && frameNum > 0 && frameNum <= 300 && frameNum % 60 === 0 && !opts.isNativePaused?.()) {
      const health = sampleCanvasHealth();
      if (health) {
        noteSolidPale(health, frameNum);
      } else if ((opts.sampleWorkerCanvasHealth || opts.captureWorkerFrame) && !pendingHealthCheck) {
        const rev = policy.revision;
        pendingHealthCheck = true;
        void sampleCanvasHealthAsync()
          .then((workerHealth) => {
            if (!disposed && policy.allowed() && policy.revision === rev && !opts.isNativePaused?.()) {
              noteSolidPale(workerHealth, frameNum);
            }
          })
          .finally(() => {
            pendingHealthCheck = false;
          });
      }
    }

    if (frameNum > 0 && frameNum % SCREENSHOT_INTERVAL_FRAMES === 0 && policy.allowed() && !opts.isNativePaused?.()) {
      triggerScreenshot('periodic', frameNum);
    }

    if (frameNum % 60 === 0 && frameNum > 300) {
      if (opts.isNativePaused?.()) {
        renderLastHash = 0;
        renderLastChangeFrame = frameNum;
        renderStallLogged = false;
      } else if (policy.allowed()) {
        const sampled = readCanvasHash(!pendingHashSample);
        if (typeof sampled === 'number') {
          if (Number.isFinite(sampled)) applyRenderHash(frameNum, sampled);
        } else if (!pendingHashSample) {
          const startRevision = policy.revision;
          pendingHashSample = true;
          sampled
            .then(
              (asyncHash) => {
                if (
                  !disposed &&
                  policy.allowed() &&
                  policy.revision === startRevision &&
                  !opts.isNativePaused?.() &&
                  typeof asyncHash === 'number' &&
                  Number.isFinite(asyncHash)
                ) {
                  applyRenderHash(frameNum, asyncHash);
                }
              },
              () => {},
            )
            .finally(() => {
              pendingHashSample = false;
            });
        }
      }

      const audioState = opts.getAudioState?.() ?? 'none';
      if (audioState !== audioLastState) {
        const transition = audioTransition(audioLastState, audioState);
        if (transition === 'stall') log(`AUDIO-STALL state=${audioState} prev=${audioLastState} f=${frameNum}`);
        else if (transition === 'resume') log(`AUDIO-RESUME state=${audioState} prev=${audioLastState} f=${frameNum}`);
        audioLastState = audioState;
      }
    }
  };

  const dumpLogs = (): string => {
    if (disposed) return '';
    const text = buildLogDumpText(
      {
        roomId: opts.getRoomId?.() ?? null,
        matchId: opts.getMatchId?.() ?? null,
        frame: getFrame(),
        slot: getSlot(),
      },
      logLines,
      eventLog,
    );
    opts.onDumpLogs?.(text);
    return text;
  };

  const wireBtn = (id: string, fn: () => void): void => {
    const el = doc.getElementById(id);
    if (!el || typeof el.addEventListener !== 'function') return;
    const onClick = (): void => {
      if (!disposed) fn();
    };
    el.addEventListener('click', onClick);
    detach.push(() => el.removeEventListener('click', onClick));
  };

  const onVis = (): void => recordEvent('visibility', doc.visibilityState ?? 'unknown');
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVis);
    detach.push(() => doc.removeEventListener('visibilitychange', onVis));
  }
  setShown(doc.getElementById(PLAY_IDS.dumpLogsBtn), options.local);
  setShown(doc.getElementById(PLAY_IDS.toolbarLogs), options.local);
  wireBtn(PLAY_IDS.dumpLogsBtn, () => void dumpLogs());
  wireBtn(PLAY_IDS.toolbarLogs, () => void dumpLogs());

  return {
    options,
    eventLog,
    logLines,
    log,
    checkFreeze,
    sampleCanvasHealth,
    sampleCanvasHealthAsync,
    captureCanvasHash,
    captureScreenshot,
    captureScreenshotAsync,
    captureDesyncScreenshot: (frame?: number) => triggerScreenshot('desync', frame),
    dumpLogs,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubPolicy();
      for (const off of detach.splice(0)) off();
      dropCanvasCaches();
      eventLog.length = 0;
      logLines.length = 0;
    },
  };
}
