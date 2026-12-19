import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { nativePauseEqual, type NativePause } from '../../shared/roms/native-pause.ts';
import { SabAudioRing } from '../audio/sab-audio-ring.ts';
import { InputSabReader } from '../input/input-sab.ts';
import { loadCore, type LoadedCore } from './core-bindings.ts';
import { createAudioDrain } from './core-audio-drain.ts';
import { handleReadSessionSave } from './core-save-bridge.ts';
import { EngineDriver, normalizeAttempt } from './engine-driver.ts';
import {
  applyRemoteAckAndWake,
  applyRemoteBatchAndWake,
  applyRemoteInputAndWake,
  applySealAndPostTail,
  createDriverHost,
  createMeteredCoreBridge,
  MAX_EARLY_REMOTE_INPUTS,
  MAX_EARLY_SEALS,
  sampleCanvasRenderHash,
  type EarlyRemoteEntry,
  type EarlySeal,
} from './worker-driver-host.ts';
import type { WasmWorkerBootMessage, WasmWorkerInMessage, WasmWorkerOutMessage } from './worker-protocol.ts';

/**
 * Thin glue between the main thread and the pure `EngineDriver`: boots the core, adapts the SABs to
 * `DriverHost`, owns the `setTimeout` scheduler and the stop/dispose sequence. All logic worth testing
 * lives in `engine-driver.ts` / `core-audio-drain.ts`. One Worker serves exactly one boot.
 */
interface DedicatedWorkerHost {
  addEventListener?(type: 'message', listener: (ev: MessageEvent<WasmWorkerInMessage>) => void): void;
  postMessage(msg: WasmWorkerOutMessage, transfer?: Transferable[]): void;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

// SAFETY: This module is bundled strictly as a Dedicated Web Worker entrypoint (`v2-core-worker.js`).
const scope = globalThis satisfies object as DedicatedWorkerHost;
const post = (msg: WasmWorkerOutMessage): void => scope.postMessage(msg);

/** Remote inputs that arrive while the (async, multi-second) WASM boot is still running wait here. */
export const OG_CAPTURE_MAX_BYTES = 50 * 1024;
type PendingFrameCapture = {
  readonly generation: number;
  readonly requestId: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
};

let generation = 0;
let stopRequested = false;
let pendingBoot: Promise<void> | null = null;
let core: LoadedCore | null = null;
let activeCanvas: OffscreenCanvas | null = null;
let driver: EngineDriver | null = null;
let gqiMeter: ReturnType<typeof createMeteredCoreBridge>['meter'] | null = null;
let gqiCoreStalls: (() => number) | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let earlyRemote: EarlyRemoteEntry[] = [];
let earlyRemoteFrames = 0;
let earlyStreaming = new Map<number, N64Input>();
let earlySeals: EarlySeal[] = [];
let earlyDisconnectedMask = 0;
let earlyNeuralEnabled: boolean | null = null;
let earlyNeuralModelB64: string | null = null;
let earlyVideoOverride: boolean | null = null;
let loadedRomSha256: string | null = null;
let lastNativePause: NativePause | null = null;
let pendingFrameCapture: PendingFrameCapture | null = null;
let captureCanvas: OffscreenCanvas | null = null;
let captureCtx: OffscreenCanvasRenderingContext2D | null = null;
let captureEncoding = false;

function cancelTimer(): void {
  if (timer !== null) scope.clearTimeout(timer);
  timer = null;
}

function schedule(ms: number): void {
  cancelTimer();
  timer = scope.setTimeout(pump, ms);
}

function pump(): void {
  timer = null;
  const d = driver;
  if (!d) return;
  try {
    const beforeCoreStalls = gqiCoreStalls?.() ?? 0;
    const wakeMs = d.tick();
    if (!d.isStopped() && !d.isPaused() && d.isStalled() && (gqiCoreStalls?.() ?? 0) === beforeCoreStalls) {
      gqiMeter?.record({ path: 'stall' }, performance.now());
    }
    if (!d.isStopped()) schedule(wakeMs);
  } catch (err) {
    d.stop(); // e.g. a WASM trap inside the step: report it instead of silently dying
    const message = err instanceof Error ? err.message : String(err);
    post({ kind: 'error', generation, code: 'step-failed', message });
  }
}

function reportNativePause(gen: number, next: NativePause | null): void {
  if (nativePauseEqual(lastNativePause, next)) return;
  lastNativePause = next;
  post({ kind: 'native-pause', generation: gen, pause: next });
}

const clamp = (v: number, lo: number, hi: number, fb: number): number =>
  Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : fb));

function crop4x3(w: number, h: number) {
  if (w <= 0 || h <= 0) return { sx: 0, sy: 0, sw: 0, sh: 0 };
  const [r, src] = [4 / 3, w / h];
  if (src > r) return { sx: Math.round((w - Math.round(h * r)) / 2), sy: 0, sw: Math.round(h * r), sh: h };
  if (src < r) return { sx: 0, sy: Math.round((h - Math.round(w / r)) / 2), sw: w, sh: Math.round(w / r) };
  return { sx: 0, sy: 0, sw: w, sh: h };
}

function postCaptured(gen: number, requestId: number, frame: number, jpegBytes: ArrayBuffer | null = null): void {
  if (jpegBytes)
    scope.postMessage({ kind: 'captured-frame', generation: gen, requestId, frame, jpegBytes }, [jpegBytes]);
  else post({ kind: 'captured-frame', generation: gen, requestId, frame, jpegBytes: null });
}

function clearPendingCapture(): void {
  if (!pendingFrameCapture) return;
  const stale = pendingFrameCapture;
  pendingFrameCapture = null;
  postCaptured(stale.generation, stale.requestId, -1);
}

function resetCapture(): void {
  clearPendingCapture();
  [captureCanvas, captureCtx, captureEncoding] = [null, null, false];
}

function downscaleOffscreenCanvas(src: OffscreenCanvas, width: number, height: number): OffscreenCanvas | null {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const small = new OffscreenCanvas(width, height);
  const ctx = small.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(src, 0, 0, width, height);
  return small;
}

type EncodeCanvas = {
  readonly width: number;
  readonly height: number;
  convertToBlob(opts?: { type?: string; quality?: number }): Promise<Blob>;
};

export async function encodeBoundedJpeg<C extends EncodeCanvas>(
  canvas: C,
  initialQuality: number,
  downscale?: (src: C, width: number, height: number) => C | null,
  maxBytes = OG_CAPTURE_MAX_BYTES,
): Promise<ArrayBuffer | null> {
  const q0 = clamp(initialQuality, 0.1, 0.95, 0.6);
  for (const quality of [q0, ...(0.45 < q0 ? [0.45] : []), ...(0.3 < q0 ? [0.3] : [])]) {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    if (blob.size > 0 && blob.size <= maxBytes) return blob.arrayBuffer();
  }
  if (canvas.width > 320 && downscale) {
    const dw = Math.min(320, Math.max(1, Math.floor(canvas.width / 2)));
    const dh = Math.min(240, Math.max(1, Math.floor(canvas.height / 2)));
    const small = downscale(canvas, dw, dh);
    if (small) {
      for (const quality of [0.55, 0.4, 0.25]) {
        const blob = await small.convertToBlob({ type: 'image/jpeg', quality });
        if (blob.size > 0 && blob.size <= maxBytes) return blob.arrayBuffer();
      }
    }
  }
  return null;
}

function capturePostStepFrame(gen: number, simFrame: number): void {
  const req = pendingFrameCapture;
  if (!req || req.generation !== gen || stopRequested || !activeCanvas?.width || !activeCanvas.height) return;
  pendingFrameCapture = null;
  const { sx, sy, sw, sh } = crop4x3(activeCanvas.width, activeCanvas.height);
  const [outW, outH] = [Math.min(req.maxWidth, sw), Math.min(req.maxHeight, sh)];
  if (outW <= 0 || outH <= 0 || typeof OffscreenCanvas === 'undefined') {
    return postCaptured(req.generation, req.requestId, simFrame);
  }
  const reuse = !captureEncoding && captureCanvas && captureCanvas.width === outW && captureCanvas.height === outH;
  const target = reuse && captureCanvas ? captureCanvas : new OffscreenCanvas(outW, outH);
  const ctx = reuse && captureCanvas ? captureCtx : target.getContext('2d');
  if (!reuse && !captureEncoding) [captureCanvas, captureCtx] = [target, ctx];
  if (!ctx) return postCaptured(req.generation, req.requestId, simFrame);
  try {
    ctx.drawImage(activeCanvas, sx, sy, sw, sh, 0, 0, outW, outH);
  } catch {
    return postCaptured(req.generation, req.requestId, simFrame);
  }
  captureEncoding = true;
  void encodeBoundedJpeg(target, req.quality, downscaleOffscreenCanvas)
    .then(
      (buf) => {
        const ok =
          !stopRequested && gen === generation && buf && buf.byteLength > 0 && buf.byteLength <= OG_CAPTURE_MAX_BYTES;
        postCaptured(req.generation, req.requestId, simFrame, ok ? buf : null);
      },
      () => postCaptured(req.generation, req.requestId, simFrame),
    )
    .finally(() => {
      if (target === captureCanvas) captureEncoding = false;
    });
}

function pauseForSnapshot(): void {
  driver?.pause();
  cancelTimer();
  clearPendingCapture();
}

function resetWorkerQueues(): void {
  resetCapture();
  activeCanvas = null;
  earlyRemote = [];
  earlyRemoteFrames = 0;
  earlyStreaming.clear();
  earlySeals = [];
  earlyDisconnectedMask = 0;
  earlyNeuralEnabled = null;
  earlyNeuralModelB64 = null;
  earlyVideoOverride = null;
  loadedRomSha256 = null;
  lastNativePause = null;
  gqiMeter = null;
  gqiCoreStalls = null;
}

async function bootEngine(msg: WasmWorkerBootMessage): Promise<void> {
  const gen = msg.generation;
  lastNativePause = null;
  activeCanvas = msg.canvas;
  try {
    const loaded = await loadCore(
      msg.canvas,
      msg.romBuffer,
      msg.resFactor,
      Boolean(earlyVideoOverride ?? msg.earlyVideo),
    );
    core = loaded; // kept even if a stop raced the boot, so `stop` can dispose it
    if (stopRequested) return;
    const earlyVideo = earlyVideoOverride ?? msg.earlyVideo;
    if (earlyVideo !== undefined) loaded.setEarlyVideo?.(earlyVideo);
    earlyVideoOverride = null;
    loadedRomSha256 = msg.romSha256 ?? null;
    loaded.setControllerPresentMask?.(msg.activeSlotMask & 0x0f);
    loaded.applySsb64OnlineCheats?.(loadedRomSha256);
    const isStreamingHost = msg.streamingHost === true;
    const attempt = normalizeAttempt(msg.activeSlotMask, msg.localSlot, msg.delayFrames, isStreamingHost);
    loaded.rbInit(msg.attemptId, attempt.localSlot, attempt.numPlayers, attempt.delayFrames, isStreamingHost);
    const modelB64 = earlyNeuralModelB64 ?? msg.neuralModelB64 ?? null;
    if (modelB64) loaded.loadNeuralWeights?.(modelB64);
    const neuralEnabled = earlyNeuralEnabled ?? msg.neuralEnabled;
    if (neuralEnabled !== undefined) loaded.setNeuralEnabled?.(neuralEnabled);
    earlyNeuralModelB64 = null;
    earlyNeuralEnabled = null;
    const ring = new SabAudioRing(msg.audioSab);
    const drain = createAudioDrain(loaded.mod, ring, msg.audioSampleRate > 0 ? msg.audioSampleRate : 48000);
    const metered = createMeteredCoreBridge(loaded.bridge, () => performance.now());
    gqiMeter = metered.meter;
    gqiCoreStalls = metered.getCoreStallTicks;
    const host = createDriverHost({
      generation: gen,
      input: new InputSabReader(msg.inputSab),
      drain,
      onSteppedPostDrain: (stepGen, simFrame) => {
        capturePostStepFrame(stepGen, simFrame);
        if ((simFrame & 1) === 0) reportNativePause(stepGen, core?.readNativePause?.(loadedRomSha256) ?? null);
      },
      post,
      cancelTimer,
      getGameplayQuality: () => gqiMeter?.summary(performance.now(), null),
    });
    const { attemptId, localSlot, activeSlotMask, delayFrames, mode, streamingHost } = msg;
    const d = new EngineDriver(
      metered.bridge,
      host,
      streamingHost !== undefined
        ? { attemptId, localSlot, activeSlotMask, delayFrames, mode, streamingHost }
        : { attemptId, localSlot, activeSlotMask, delayFrames, mode },
    );
    driver = d;
    for (const q of earlyRemote) d.feedRemoteBatch(q.slot, q.startFrame, q.frames, q.ackFrame, q.nackMask);
    earlyRemote = [];
    earlyRemoteFrames = 0;
    for (const [slot, inp] of earlyStreaming) d.feedStreamingInput(slot, inp);
    earlyStreaming.clear();
    for (const s of earlySeals) applySealAndPostTail(d, gen, s.departedSlot, s.sealFrame, post);
    earlySeals = [];
    if (earlyDisconnectedMask !== 0) d.setDisconnectedSlots(earlyDisconnectedMask);
    earlyDisconnectedMask = 0;
    ring.flush(); // drop stale PCM BEFORE the first step
    post({ kind: 'ready', generation: gen, frame: d.getSimFrame(), numPlayers: attempt.numPlayers, activeSlotMask });
    schedule(0);
  } catch (err) {
    resetWorkerQueues();
    const message = err instanceof Error ? err.message : String(err);
    post({ kind: 'error', generation: gen, code: 'boot-failed', message });
  }
}

async function handleStop(gen: number): Promise<void> {
  if (stopRequested) return;
  stopRequested = true;
  resetWorkerQueues();
  cancelTimer();
  driver?.stop();
  driver = null;
  gqiMeter = null;
  gqiCoreStalls = null;
  if (pendingBoot) await pendingBoot; // an in-flight boot sees `stopRequested` and leaves its core for us to dispose
  const result = core ? core.dispose() : { contextLost: false };
  core = null;
  post({ kind: 'stopped', generation: gen, contextLost: result.contextLost });
}

scope.addEventListener?.('message', (ev: MessageEvent<WasmWorkerInMessage>) => {
  const msg = ev.data;
  if (msg.kind === 'boot') {
    if (pendingBoot) {
      const message = 'Core worker is single-use: it was already booted.';
      post({ kind: 'error', generation: msg.generation, code: 'boot-failed', message });
      return;
    }
    generation = msg.generation;
    pendingBoot = bootEngine(msg);
    return;
  }
  if (msg.generation !== generation) return;
  if (msg.kind === 'remote-input-batch') {
    if (driver) {
      applyRemoteBatchAndWake(
        driver,
        msg.slot,
        msg.startFrame,
        msg.frames,
        msg.ackFrame,
        schedule,
        undefined,
        msg.nackMask,
      );
    } else if (pendingBoot && !stopRequested && earlyRemoteFrames < MAX_EARLY_REMOTE_INPUTS) {
      earlyRemote.push({
        slot: msg.slot,
        startFrame: msg.startFrame,
        frames: msg.frames,
        ackFrame: msg.ackFrame,
        nackMask: msg.nackMask,
      });
      earlyRemoteFrames += msg.frames.length;
    }
  } else if (msg.kind === 'remote-input') {
    if (driver) applyRemoteInputAndWake(driver, msg.slot, msg.frame, msg.input, schedule);
    else if (pendingBoot && !stopRequested && earlyRemoteFrames < MAX_EARLY_REMOTE_INPUTS) {
      earlyRemote.push({ slot: msg.slot, startFrame: msg.frame, frames: [msg.input] });
      earlyRemoteFrames += 1;
    }
  } else if (msg.kind === 'streaming-input') {
    if (driver) driver.feedStreamingInput(msg.slot, msg.input);
    else if (pendingBoot && !stopRequested) earlyStreaming.set(msg.slot, msg.input);
  } else if (msg.kind === 'remote-ack') {
    if (driver) applyRemoteAckAndWake(driver, msg.slot, msg.ackFrame, schedule); // acks that precede the driver carry no news: dropped
  } else if (msg.kind === 'gap-ask') {
    driver?.handleGapAsk(msg.fromSlot, msg.targetSlot, msg.fromFrame, msg.toFrame);
  } else if (msg.kind === 'set-early-video') {
    if (core) core.setEarlyVideo?.(msg.enabled);
    else if (pendingBoot && !stopRequested) earlyVideoOverride = msg.enabled;
  } else if (msg.kind === 'set-neural-enabled') {
    if (core) core.setNeuralEnabled?.(msg.enabled);
    else if (pendingBoot && !stopRequested) earlyNeuralEnabled = msg.enabled;
  } else if (msg.kind === 'load-neural-weights') {
    if (core) core.loadNeuralWeights?.(msg.modelB64);
    else if (pendingBoot && !stopRequested) earlyNeuralModelB64 = msg.modelB64;
  } else if (msg.kind === 'query-frontier') {
    post({
      kind: 'frontier',
      generation: msg.generation,
      requestId: msg.requestId,
      departedSlot: msg.departedSlot,
      highestContiguousFrame: driver ? driver.getHighestContiguous(msg.departedSlot) : -1,
    });
  } else if (msg.kind === 'seal-slot') {
    if (driver) applySealAndPostTail(driver, msg.generation, msg.departedSlot, msg.sealFrame, post, schedule);
    else if (pendingBoot && !stopRequested && earlySeals.length < MAX_EARLY_SEALS) {
      earlySeals.push({ departedSlot: msg.departedSlot, sealFrame: msg.sealFrame });
    }
  } else if (msg.kind === 'set-disconnected-slots') {
    if (driver) driver.setDisconnectedSlots(msg.mask);
    else if (pendingBoot && !stopRequested) earlyDisconnectedMask = msg.mask;
  } else if (msg.kind === 'pause') {
    pauseForSnapshot();
  } else if (msg.kind === 'resume') {
    if (driver && !driver.isStopped()) {
      const wasPaused = driver.isPaused();
      lastNativePause = null;
      if (wasPaused) gqiMeter?.reset(performance.now());
      driver.resume();
      schedule(0);
    }
  } else if (msg.kind === 'export-checkpoint-snapshot') {
    const { generation: gen, requestId } = msg;
    const [d, c] = [driver, core];
    const failCp = () =>
      post({ kind: 'checkpoint-snapshot-exported', generation: gen, requestId, frame: -1, snapshotBytes: null });
    if (stopRequested || !c || !d || d.isStopped() || d.isPaused()) return failCp();
    let snap: Uint8Array | null = null;
    try {
      snap = c.exportSnapshot(-1);
    } catch {
      snap = null;
    }
    if (!snap || snap.byteLength < 12) return failCp();
    const copy = snap.slice();
    const frame = new DataView(copy.buffer, copy.byteOffset, copy.byteLength).getInt32(8, true);
    scope.postMessage(
      { kind: 'checkpoint-snapshot-exported', generation: gen, requestId, frame, snapshotBytes: copy },
      [copy.buffer],
    );
  } else if (msg.kind === 'export-resync-snapshot') {
    pauseForSnapshot();
    const { generation, requestId } = msg;
    const [d, c] = [driver, core];
    const target = d && msg.targetFrame >= 0 ? msg.targetFrame : (d?.getConfirmedFrame() ?? -1);
    const bytes = c && d ? ((target >= 0 ? c.exportSnapshot(target) : null) ?? c.exportSnapshot(-1)) : null;
    if (!bytes || bytes.byteLength < 12)
      return post({ kind: 'resync-snapshot-exported', generation, requestId, frame: -1, snapshotBytes: null });
    const ab = bytes.slice().buffer;
    const frame = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(8, true);
    scope.postMessage({ kind: 'resync-snapshot-exported', generation, requestId, frame, snapshotBytes: ab }, [ab]);
  } else if (msg.kind === 'install-resync-snapshot') {
    pauseForSnapshot();
    const { generation, requestId, snapshotBytes } = msg;
    const frame = snapshotBytes.byteLength >= 12 ? new DataView(snapshotBytes).getInt32(8, true) : msg.targetFrame;
    const ok = Boolean(core && driver && core.installResyncSnapshot(new Uint8Array(snapshotBytes)));
    if (ok) {
      core?.applySsb64OnlineCheats?.(loadedRomSha256);
      gqiMeter?.reset(performance.now());
      driver?.resetResyncBaseline(frame);
      reportNativePause(generation, null);
    }
    post({ kind: 'resync-snapshot-installed', generation, requestId, frame, ok });
  } else if (msg.kind === 'capture-frame') {
    clearPendingCapture();
    const okCap =
      driver &&
      !driver.isStopped() &&
      !driver.isPaused() &&
      activeCanvas?.width &&
      activeCanvas.height &&
      typeof OffscreenCanvas !== 'undefined';
    if (!okCap) return postCaptured(msg.generation, msg.requestId, driver ? driver.getSimFrame() : -1);
    pendingFrameCapture = {
      generation: msg.generation,
      requestId: msg.requestId,
      maxWidth: Math.trunc(clamp(msg.maxWidth, 1, 640, 640)),
      maxHeight: Math.trunc(clamp(msg.maxHeight, 1, 480, 480)),
      quality: clamp(msg.quality, 0.1, 0.95, 0.6),
    };
  } else if (msg.kind === 'sample-render-hash') {
    post({
      kind: 'render-hash',
      generation: msg.generation,
      requestId: msg.requestId,
      hash: sampleCanvasRenderHash(activeCanvas),
    });
  } else if (msg.kind === 'read-session-save') {
    handleReadSessionSave(core, stopRequested, msg.generation, msg.requestId, (m, t) => scope.postMessage(m, t));
  } else {
    void handleStop(msg.generation);
  }
});
