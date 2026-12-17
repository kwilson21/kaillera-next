import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { nativePauseEqual, type NativePause } from '../../shared/roms/native-pause.ts';
import { SabAudioRing } from '../audio/sab-audio-ring.ts';
import { InputSabReader } from '../input/input-sab.ts';
import { loadCore, type LoadedCore } from './core-bindings.ts';
import { createAudioDrain } from './core-audio-drain.ts';
import { handleReadSessionSave } from './core-save-bridge.ts';
import { EngineDriver, normalizeAttempt, type DriverHost } from './engine-driver.ts';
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
const MAX_EARLY_REMOTE_INPUTS = 8192;
const MAX_EARLY_SEALS = 16;
const SEAL_TAIL_CHUNK_MAX = 512;
export const OG_CAPTURE_MAX_BYTES = 50 * 1024;
type EarlyRemoteInput = { readonly slot: number; readonly frame: number; readonly input: N64Input };
type EarlySeal = { readonly departedSlot: number; readonly sealFrame: number };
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
let timer: ReturnType<typeof setTimeout> | null = null;
let earlyRemote: EarlyRemoteInput[] = [];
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
    const wakeMs = d.tick();
    if (!d.isStopped()) schedule(wakeMs);
  } catch (err) {
    d.stop(); // e.g. a WASM trap inside the step: report it instead of silently dying
    const message = err instanceof Error ? err.message : String(err);
    post({ kind: 'error', generation, code: 'step-failed', message });
  }
}

function makeHost(gen: number, input: InputSabReader, drain: () => void): DriverHost {
  return {
    nowMs: () => performance.now(),
    readLocalInput: () => input.consumeForward(),
    sendLocalInput: (p) =>
      post(
        p.targetSlot !== undefined
          ? { kind: 'local-input', generation: gen, ...p }
          : {
              kind: 'local-input',
              generation: gen,
              attemptId: p.attemptId,
              slot: p.slot,
              startFrame: p.startFrame,
              ackFrame: p.ackFrame,
              frames: p.frames,
            },
      ),
    emitLocalInputRecord: (p) =>
      post({
        kind: 'local-input',
        generation: gen,
        attemptId: p.attemptId,
        slot: p.slot,
        startFrame: p.frame,
        ackFrame: 0,
        frames: [p.input],
        localOnly: true,
      }),
    onStepped: (simFrame) => {
      drain();
      capturePostStepFrame(gen, simFrame);
      if ((simFrame & 1) === 0) reportNativePause(gen, core?.readNativePause?.(loadedRomSha256) ?? null);
    },
    emitStats: (s) => post({ kind: 'stats', generation: gen, ...s }),
    emitConfirmedHash: (attemptId, frame, hash) =>
      post({ kind: 'confirmed-hash', generation: gen, attemptId, frame, hash }),
    emitGapAsk: (p) => post({ kind: 'gap-ask', generation: gen, ...p }),
    emitStalled: (waitingSlots, elapsedMs) => post({ kind: 'stalled', generation: gen, waitingSlots, elapsedMs }),
    emitStallCleared: () => post({ kind: 'stall-cleared', generation: gen }),
    fail: (code, message) => {
      cancelTimer();
      post({ kind: 'error', generation: gen, code, message });
    },
  };
}

function reportNativePause(gen: number, next: NativePause | null): void {
  if (nativePauseEqual(lastNativePause, next)) return;
  lastNativePause = next;
  post({ kind: 'native-pause', generation: gen, pause: next });
}

function applySealAndPostTail(d: EngineDriver, gen: number, departedSlot: number, sealFrame: number): void {
  const tail = d.applySealFrame(departedSlot, sealFrame);
  for (let i = 0; i < tail.length; i += SEAL_TAIL_CHUNK_MAX) {
    post({
      kind: 'seal-tail',
      generation: gen,
      attemptId: d.getAttemptId(),
      departedSlot,
      sealFrame,
      inputs: tail.slice(i, i + SEAL_TAIL_CHUNK_MAX),
    });
  }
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

function sampleCanvasRenderHash(canvas: OffscreenCanvas | null): number {
  if (!canvas || !canvas.width || !canvas.height) return 0;
  try {
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
    if (!gl || gl.isContextLost() || gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)) return 0;
    const [w, h] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
    if (!w || !h) return 0;
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    let hash = 2166136261;
    const step = Math.max(4, Math.floor(pixels.length / 4096) & ~3);
    for (let i = 0; i < pixels.length; i += step) {
      hash = Math.imul(hash ^ (pixels[i] ?? 0), 16777619) >>> 0;
    }
    return hash;
  } catch {
    return 0;
  }
}

function resetEarlyState(): void {
  resetCapture();
  earlyStreaming.clear();
  [activeCanvas, earlyRemote, earlySeals, earlyDisconnectedMask] = [null, [], [], 0];
  [earlyNeuralEnabled, earlyNeuralModelB64, earlyVideoOverride] = [null, null, null];
  [loadedRomSha256, lastNativePause] = [null, null];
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
    const host = makeHost(gen, new InputSabReader(msg.inputSab), drain);
    const { attemptId, localSlot, activeSlotMask, delayFrames, mode, streamingHost } = msg;
    const d = new EngineDriver(
      loaded.bridge,
      host,
      streamingHost !== undefined
        ? { attemptId, localSlot, activeSlotMask, delayFrames, mode, streamingHost }
        : { attemptId, localSlot, activeSlotMask, delayFrames, mode },
    );
    driver = d;
    for (const q of earlyRemote) d.feedRemote(q.slot, q.frame, q.input);
    earlyRemote = [];
    for (const [slot, inp] of earlyStreaming) d.feedStreamingInput(slot, inp);
    earlyStreaming.clear();
    for (const s of earlySeals) applySealAndPostTail(d, gen, s.departedSlot, s.sealFrame);
    earlySeals = [];
    if (earlyDisconnectedMask !== 0) d.setDisconnectedSlots(earlyDisconnectedMask);
    earlyDisconnectedMask = 0;
    ring.flush(); // drop stale PCM BEFORE the first step
    post({ kind: 'ready', generation: gen, frame: d.getSimFrame(), numPlayers: attempt.numPlayers, activeSlotMask });
    schedule(0);
  } catch (err) {
    resetEarlyState();
    const message = err instanceof Error ? err.message : String(err);
    post({ kind: 'error', generation: gen, code: 'boot-failed', message });
  }
}

async function handleStop(gen: number): Promise<void> {
  if (stopRequested) return;
  stopRequested = true;
  resetEarlyState();
  cancelTimer();
  driver?.stop();
  driver = null;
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
  if (msg.kind === 'remote-input') {
    if (driver) driver.feedRemote(msg.slot, msg.frame, msg.input);
    else if (pendingBoot && !stopRequested && earlyRemote.length < MAX_EARLY_REMOTE_INPUTS) {
      earlyRemote.push({ slot: msg.slot, frame: msg.frame, input: msg.input });
    }
  } else if (msg.kind === 'streaming-input') {
    if (driver) driver.feedStreamingInput(msg.slot, msg.input);
    else if (pendingBoot && !stopRequested) earlyStreaming.set(msg.slot, msg.input);
  } else if (msg.kind === 'remote-ack') {
    driver?.noteRemoteAck(msg.slot, msg.ackFrame); // acks that precede the driver carry no news: dropped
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
    if (driver) applySealAndPostTail(driver, msg.generation, msg.departedSlot, msg.sealFrame);
    else if (pendingBoot && !stopRequested && earlySeals.length < MAX_EARLY_SEALS) {
      earlySeals.push({ departedSlot: msg.departedSlot, sealFrame: msg.sealFrame });
    }
  } else if (msg.kind === 'set-disconnected-slots') {
    if (driver) driver.setDisconnectedSlots(msg.mask);
    else if (pendingBoot && !stopRequested) earlyDisconnectedMask = msg.mask;
  } else if (msg.kind === 'pause') {
    driver?.pause();
    cancelTimer();
    clearPendingCapture();
  } else if (msg.kind === 'resume') {
    if (driver && !driver.isStopped()) {
      lastNativePause = null;
      driver.resume();
      schedule(0);
    }
  } else if (msg.kind === 'export-checkpoint-snapshot') {
    const { generation: gen, requestId } = msg;
    const d = driver;
    const c = core;
    if (stopRequested || !c || !d || d.isStopped() || d.isPaused()) {
      post({ kind: 'checkpoint-snapshot-exported', generation: gen, requestId, frame: -1, snapshotBytes: null });
      return;
    }
    let snap: Uint8Array | null = null;
    try {
      snap = c.exportSnapshot(-1);
    } catch {
      snap = null;
    }
    if (!snap || snap.byteLength < 12) {
      post({ kind: 'checkpoint-snapshot-exported', generation: gen, requestId, frame: -1, snapshotBytes: null });
      return;
    }
    const copy = snap.slice();
    const frame = new DataView(copy.buffer, copy.byteOffset, copy.byteLength).getInt32(8, true);
    scope.postMessage(
      { kind: 'checkpoint-snapshot-exported', generation: gen, requestId, frame, snapshotBytes: copy },
      [copy.buffer],
    );
  } else if (msg.kind === 'export-resync-snapshot') {
    driver?.pause();
    cancelTimer();
    clearPendingCapture();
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
    driver?.pause();
    cancelTimer();
    clearPendingCapture();
    const { generation, requestId, snapshotBytes } = msg;
    const frame = snapshotBytes.byteLength >= 12 ? new DataView(snapshotBytes).getInt32(8, true) : msg.targetFrame;
    const ok = Boolean(core && driver && core.installResyncSnapshot(new Uint8Array(snapshotBytes)));
    if (ok) {
      core?.applySsb64OnlineCheats?.(loadedRomSha256);
      driver?.resetResyncBaseline(frame);
      reportNativePause(generation, null);
    }
    post({ kind: 'resync-snapshot-installed', generation, requestId, frame, ok });
  } else if (msg.kind === 'capture-frame') {
    clearPendingCapture();
    if (
      !driver ||
      driver.isStopped() ||
      driver.isPaused() ||
      !activeCanvas?.width ||
      !activeCanvas.height ||
      typeof OffscreenCanvas === 'undefined'
    ) {
      return postCaptured(msg.generation, msg.requestId, driver ? driver.getSimFrame() : -1);
    }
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
