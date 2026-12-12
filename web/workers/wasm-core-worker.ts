import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { SabAudioRing } from '../audio/sab-audio-ring.ts';
import { InputSabReader } from '../input/input-sab.ts';
import { loadCore, type LoadedCore } from './core-bindings.ts';
import { createAudioDrain } from './core-audio-drain.ts';
import { EngineDriver, normalizeAttempt, type DriverHost } from './engine-driver.ts';
import type { WasmWorkerBootMessage, WasmWorkerInMessage, WasmWorkerOutMessage } from './worker-protocol.ts';

/**
 * Thin glue between the main thread and the pure `EngineDriver`: boots the core, adapts the SABs to
 * `DriverHost`, owns the `setTimeout` scheduler and the stop/dispose sequence. All logic worth testing
 * lives in `engine-driver.ts` / `core-audio-drain.ts`. One Worker serves exactly one boot.
 */
interface DedicatedWorkerHost {
  addEventListener(type: 'message', listener: (ev: MessageEvent<WasmWorkerInMessage>) => void): void;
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
type EarlyRemoteInput = { readonly slot: number; readonly frame: number; readonly input: N64Input };
type EarlySeal = { readonly departedSlot: number; readonly sealFrame: number };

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
let earlyControllerMask: number | null = null;
let loadedRomSha256: string | null = null;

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
    onStepped: drain,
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

async function bootEngine(msg: WasmWorkerBootMessage): Promise<void> {
  const gen = msg.generation;
  activeCanvas = msg.canvas;
  try {
    const loaded = await loadCore(msg.canvas, msg.romBuffer);
    core = loaded; // kept even if a stop raced the boot, so `stop` can dispose it
    if (stopRequested) return;
    loadedRomSha256 = msg.romSha256 ?? null;
    const initialMask = earlyControllerMask ?? msg.activeSlotMask & 0x0f;
    earlyControllerMask = null;
    loaded.setControllerPresentMask?.(initialMask);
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
    activeCanvas = null;
    earlyRemote = [];
    earlyStreaming.clear();
    earlySeals = [];
    earlyDisconnectedMask = 0;
    earlyNeuralEnabled = null;
    earlyNeuralModelB64 = null;
    earlyControllerMask = null;
    loadedRomSha256 = null;
    const message = err instanceof Error ? err.message : String(err);
    post({ kind: 'error', generation: gen, code: 'boot-failed', message });
  }
}

async function handleStop(gen: number): Promise<void> {
  if (stopRequested) return;
  stopRequested = true;
  activeCanvas = null;
  cancelTimer();
  driver?.stop();
  driver = null;
  earlyRemote = [];
  earlyStreaming.clear();
  earlySeals = [];
  earlyDisconnectedMask = 0;
  earlyNeuralEnabled = null;
  earlyNeuralModelB64 = null;
  earlyControllerMask = null;
  loadedRomSha256 = null;
  if (pendingBoot) await pendingBoot; // an in-flight boot sees `stopRequested` and leaves its core for us to dispose
  const result = core ? core.dispose() : { contextLost: false };
  core = null;
  post({ kind: 'stopped', generation: gen, contextLost: result.contextLost });
}

scope.addEventListener('message', (ev: MessageEvent<WasmWorkerInMessage>) => {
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
  } else if (msg.kind === 'set-controller-mask') {
    const mask = msg.mask & 0x0f;
    if (core) core.setControllerPresentMask?.(mask);
    else if (pendingBoot && !stopRequested) earlyControllerMask = mask;
  } else if (msg.kind === 'pause') {
    driver?.pause();
    cancelTimer();
  } else if (msg.kind === 'resume') {
    if (driver && !driver.isStopped()) {
      driver.resume();
      schedule(0);
    }
  } else if (msg.kind === 'export-resync-snapshot') {
    driver?.pause();
    cancelTimer();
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
    const { generation, requestId, snapshotBytes } = msg;
    const frame = snapshotBytes.byteLength >= 12 ? new DataView(snapshotBytes).getInt32(8, true) : msg.targetFrame;
    const ok = Boolean(core && driver && core.installResyncSnapshot(new Uint8Array(snapshotBytes)));
    if (ok) {
      core?.applySsb64OnlineCheats?.(loadedRomSha256);
      driver?.resetResyncBaseline(frame);
    }
    post({ kind: 'resync-snapshot-installed', generation, requestId, frame, ok });
  } else if (msg.kind === 'sample-render-hash') {
    post({
      kind: 'render-hash',
      generation: msg.generation,
      requestId: msg.requestId,
      hash: sampleCanvasRenderHash(activeCanvas),
    });
  } else {
    void handleStop(msg.generation);
  }
});
