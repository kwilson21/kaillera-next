import { REDUNDANCY_K } from '../../shared/constants.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { SabAudioRing } from '../audio/sab-audio-ring.ts';
import { InputSabReader } from '../input/input-sab.ts';

interface WasmGlRegisterAttrs {
  readonly majorVersion: number;
  readonly minorVersion: number;
  readonly enableExtensionsByDefault: boolean;
}

interface WasmCoreModule {
  readonly HEAPU8: Uint8Array;
  readonly HEAP16: Int16Array;
  readonly GL: {
    registerContext(ctx: WebGL2RenderingContext, attrs: WasmGlRegisterAttrs): number;
    makeContextCurrent(handle: number): boolean;
  };
  _malloc(size: number): number;
  _free(ptr: number): void;
  _kn_host_bootstrap_init(): number;
  _kn_host_load_rom(ptr: number, size: number): number;
  _kn_host_step_frame(headless: number): number;
  _kn_host_audio_get_ptr?: () => number;
  _kn_host_audio_get_frames?: () => number;
  _kn_host_audio_clear?: () => void;
  _kn_host_audio_get_rate?: () => number;
  _kn_host_rb_init(attemptId: number, localSlot: number, numPlayers: number, delayFrames: number): number;
  _kn_host_rb_feed(
    slot: number,
    frame: number,
    buttons: number,
    lx: number,
    ly: number,
    cx: number,
    cy: number,
  ): number;
  _kn_host_rb_step(buttons: number, lx: number, ly: number, cx: number, cy: number): number;
  _kn_host_rb_get_rollbacks(): number;
  _kn_host_rb_get_frame(): number;
  _kn_host_rb_sample_confirmed_hash(frame: number): number;
  _kn_host_rb_destroy(): void;
  _kn_host_deinit(): void;
}

type CreateWasmCoreFn = (opts: { locateFile: (path: string) => string }) => Promise<WasmCoreModule>;

export type WasmWorkerInMessage =
  | {
      readonly kind: 'boot';
      readonly canvas: OffscreenCanvas;
      readonly inputSab: SharedArrayBuffer;
      readonly audioSab: SharedArrayBuffer;
      readonly audioSampleRate: number;
      readonly romBuffer: ArrayBuffer;
      readonly attemptId: number;
      readonly localSlot: number;
      readonly numPlayers: number;
      readonly delayFrames: number;
    }
  | {
      readonly kind: 'remote-input';
      readonly slot: number;
      readonly frame: number;
      readonly input: N64Input;
    }
  | {
      readonly kind: 'reconfigure';
      readonly attemptId: number;
      readonly localSlot: number;
      readonly numPlayers: number;
      readonly delayFrames: number;
    }
  | { readonly kind: 'pause' }
  | { readonly kind: 'resume' }
  | { readonly kind: 'stop' };

export type WasmWorkerOutMessage =
  | { readonly kind: 'ready'; readonly frame: number }
  | {
      readonly kind: 'local-input';
      readonly attemptId: number;
      readonly slot: number;
      readonly startFrame: number;
      readonly ackFrame: number;
      readonly frames: readonly N64Input[];
    }
  | {
      readonly kind: 'stats';
      readonly frame: number;
      readonly rollbacks: number;
      readonly fps: number;
      readonly confirmedHash: number;
    }
  | { readonly kind: 'error'; readonly message: string };

interface DedicatedWorkerHost {
  addEventListener(type: 'message', listener: (ev: MessageEvent<WasmWorkerInMessage>) => void): void;
  postMessage(msg: WasmWorkerOutMessage): void;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

// SAFETY: This module is bundled strictly as a Dedicated Web Worker entrypoint (`v2-core-worker.js`).
const workerScope = globalThis satisfies object as DedicatedWorkerHost;

const KN_RB_STALLED_EDGE = -5;
const KN_RB_STALLED_TIMEOUT = -6;

let mod: WasmCoreModule | null = null;
let inputReader: InputSabReader | null = null;
let audioRing: SabAudioRing | null = null;
let targetAudioRate = 48000;
let pcmScratch = new Float32Array(4096);
let running = false;
let timerId: ReturnType<typeof setTimeout> | null = null;
let attemptId = 1;
let localSlot = 0;
let numPlayers = 1;
let delayFrames = 0;
let simFrame = 0;
let nextTickMs = 0;
let fpsWindowStart = 0;
let fpsWindowFrames = 0;
let lastFps = 60;
let stalledInput: N64Input | null = null;
const recentLocalInputs: N64Input[] = [];
const remoteMaxFrame = [0, 0, 0, 0];

function computeAckFrame(): number {
  if (numPlayers <= 1) return simFrame;
  let minRemote = Number.MAX_SAFE_INTEGER;
  for (let s = 0; s < numPlayers; s += 1) {
    if (s === localSlot) continue;
    minRemote = Math.min(minRemote, remoteMaxFrame[s] ?? 0);
  }
  return minRemote === Number.MAX_SAFE_INTEGER ? simFrame : minRemote;
}

function drainCoreAudioToSab(): void {
  if (!mod || !audioRing) return;
  if (!mod._kn_host_audio_get_ptr || !mod._kn_host_audio_get_frames || !mod._kn_host_audio_clear) return;
  const srcFrames = mod._kn_host_audio_get_frames();
  if (srcFrames <= 0) return;

  const srcRate = mod._kn_host_audio_get_rate ? mod._kn_host_audio_get_rate() : 44100;
  const ptr = mod._kn_host_audio_get_ptr();
  const baseIdx = ptr >> 1;
  const heap16 = mod.HEAP16;
  const inv16 = 1 / 32768;

  const ratio = srcRate > 0 && targetAudioRate > 0 ? srcRate / targetAudioRate : 1;
  const dstFrames = Math.max(1, Math.round(srcFrames / ratio));
  if (pcmScratch.length < dstFrames * 2) {
    pcmScratch = new Float32Array(dstFrames * 2);
  }
  const out = pcmScratch.subarray(0, dstFrames * 2);
  if (Math.abs(ratio - 1) < 0.0005) {
    for (let i = 0; i < srcFrames; i += 1) {
      out[i * 2] = (heap16[baseIdx + i * 2] ?? 0) * inv16;
      out[i * 2 + 1] = (heap16[baseIdx + i * 2 + 1] ?? 0) * inv16;
    }
  } else {
    const lastSrc = srcFrames - 1;
    for (let i = 0; i < dstFrames; i += 1) {
      const pos = i * ratio;
      const idx0 = Math.min(lastSrc, Math.floor(pos));
      const idx1 = Math.min(lastSrc, idx0 + 1);
      const frac = pos - idx0;
      const l0 = (heap16[baseIdx + idx0 * 2] ?? 0) * inv16;
      const r0 = (heap16[baseIdx + idx0 * 2 + 1] ?? 0) * inv16;
      const l1 = (heap16[baseIdx + idx1 * 2] ?? 0) * inv16;
      const r1 = (heap16[baseIdx + idx1 * 2 + 1] ?? 0) * inv16;
      out[i * 2] = l0 + (l1 - l0) * frac;
      out[i * 2 + 1] = r0 + (r1 - r0) * frac;
    }
  }
  audioRing.writeInterleaved(out, false);
  mod._kn_host_audio_clear();
}

function stopLoop(): void {
  running = false;
  if (timerId !== null) {
    workerScope.clearTimeout(timerId);
    timerId = null;
  }
}

function stepLoop(): void {
  if (!running || !mod || !inputReader) return;
  const now = performance.now();
  const frameInterval = 1000 / 60;

  // Bounded catch-up (max 2 frames per wake) prevents spiral-of-death after tab backgrounding.
  let steps = 0;
  while (now >= nextTickMs && steps < 2) {
    const isRetry = stalledInput !== null;
    const input = stalledInput ?? inputReader.consumeForward();
    const targetFrame = simFrame + delayFrames;

    if (!isRetry) {
      recentLocalInputs.unshift(input);
      if (recentLocalInputs.length > REDUNDANCY_K) {
        recentLocalInputs.length = REDUNDANCY_K;
      }
    }

    if (numPlayers > 1) {
      workerScope.postMessage({
        kind: 'local-input',
        attemptId,
        slot: localSlot,
        startFrame: targetFrame,
        ackFrame: computeAckFrame(),
        frames: [...recentLocalInputs],
      });
    }

    const rc = mod._kn_host_rb_step(input.buttons, input.lx, input.ly, input.cx, input.cy);
    if (rc === KN_RB_STALLED_EDGE) {
      // Preserve sampled input & redundancy history until missing remote input arrives.
      stalledInput = input;
      nextTickMs = now + 4;
      break;
    }
    if (rc === KN_RB_STALLED_TIMEOUT || rc < 0) {
      stalledInput = null;
      stopLoop();
      workerScope.postMessage({
        kind: 'error',
        message:
          rc === KN_RB_STALLED_TIMEOUT
            ? 'Match paused: timed out waiting for remote peer inputs.'
            : `Rollback step failed (code ${rc}).`,
      });
      return;
    }

    stalledInput = null;
    drainCoreAudioToSab();
    simFrame += 1;
    fpsWindowFrames += 1;
    steps += 1;
    nextTickMs += frameInterval;

    if (simFrame % 30 === 0) {
      const elapsed = now - fpsWindowStart;
      if (elapsed >= 250) {
        lastFps = Math.round((fpsWindowFrames * 1000) / elapsed);
        fpsWindowStart = now;
        fpsWindowFrames = 0;
      }
      const confirmedFrame = Math.max(0, Math.min(simFrame, computeAckFrame()));
      const confirmedHash = mod._kn_host_rb_sample_confirmed_hash(confirmedFrame) >>> 0;
      workerScope.postMessage({
        kind: 'stats',
        frame: simFrame,
        rollbacks: mod._kn_host_rb_get_rollbacks() >>> 0,
        fps: lastFps,
        confirmedHash,
      });
    }
  }

  if (now - nextTickMs > 250) {
    nextTickMs = now + frameInterval;
  }

  const delay = Math.max(1, Math.floor(nextTickMs - performance.now()));
  timerId = workerScope.setTimeout(stepLoop, delay);
}

async function handleBoot(msg: Extract<WasmWorkerInMessage, { readonly kind: 'boot' }>): Promise<void> {
  stopLoop();
  const gl = msg.canvas.getContext('webgl2', {
    alpha: false,
    depth: true,
    stencil: true,
    antialias: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) {
    throw new Error('WebGL2 OffscreenCanvas is unavailable in this browser.');
  }

  const coreUrl = new URL('/core/kn_core_webgl2.mjs', globalThis.location.href).href;
  // SAFETY: `/core/kn_core_webgl2.mjs` is the same-origin Emscripten ES6 factory built by `core/build.sh --webgl2`.
  const imported = (await import(/* @vite-ignore */ coreUrl)) as { default: CreateWasmCoreFn };
  const core = await imported.default({ locateFile: (path: string) => `/core/${path}` });
  const handle = core.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
  core.GL.makeContextCurrent(handle);

  if (core._kn_host_bootstrap_init() !== 0) {
    throw new Error('Core bootstrap initialization failed.');
  }

  const romBytes = new Uint8Array(msg.romBuffer);
  const romPtr = core._malloc(romBytes.byteLength);
  if (romPtr === 0) {
    throw new Error('Unable to allocate WASM memory for ROM.');
  }
  core.HEAPU8.set(romBytes, romPtr);
  const loadRc = core._kn_host_load_rom(romPtr, romBytes.byteLength);
  core._free(romPtr);
  if (loadRc !== 0) {
    throw new Error(`ROM failed to load (code ${loadRc}). Verify this is a valid N64 .z64/.n64/.v64 ROM.`);
  }

  if (core._kn_host_step_frame(0) !== 0) {
    throw new Error('Initial emulator boot frame failed.');
  }

  attemptId = msg.attemptId;
  localSlot = msg.localSlot;
  numPlayers = Math.max(1, Math.min(4, msg.numPlayers));
  delayFrames = numPlayers === 1 ? 0 : Math.max(1, Math.min(12, msg.delayFrames));
  if (core._kn_host_rb_init(attemptId, localSlot, numPlayers, delayFrames) !== 0) {
    throw new Error('Rollback engine initialization failed.');
  }

  mod = core;
  inputReader = new InputSabReader(msg.inputSab);
  audioRing = new SabAudioRing(msg.audioSab);
  targetAudioRate = msg.audioSampleRate > 0 ? msg.audioSampleRate : 48000;
  core._kn_host_audio_clear?.();
  simFrame = 0;
  stalledInput = null;
  recentLocalInputs.length = 0;
  remoteMaxFrame.fill(0);
  fpsWindowStart = performance.now();
  fpsWindowFrames = 0;
  nextTickMs = performance.now();
  running = true;

  workerScope.postMessage({ kind: 'ready', frame: 0 });
  stepLoop();
}

workerScope.addEventListener('message', (ev: MessageEvent<WasmWorkerInMessage>) => {
  const msg = ev.data;
  if (msg.kind === 'boot') {
    void handleBoot(msg).catch((err) => {
      workerScope.postMessage({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }
  if (msg.kind === 'remote-input' && mod) {
    mod._kn_host_rb_feed(
      msg.slot,
      msg.frame,
      msg.input.buttons,
      msg.input.lx,
      msg.input.ly,
      msg.input.cx,
      msg.input.cy,
    );
    if (msg.frame > (remoteMaxFrame[msg.slot] ?? 0)) {
      remoteMaxFrame[msg.slot] = msg.frame;
    }
    return;
  }
  if (msg.kind === 'reconfigure' && mod) {
    attemptId = msg.attemptId;
    localSlot = msg.localSlot;
    numPlayers = Math.max(1, Math.min(4, msg.numPlayers));
    delayFrames = numPlayers === 1 ? 0 : Math.max(1, Math.min(12, msg.delayFrames));
    stalledInput = null;
    recentLocalInputs.length = 0;
    remoteMaxFrame.fill(0);
    simFrame = 0;
    mod._kn_host_rb_init(attemptId, localSlot, numPlayers, delayFrames);
    if (!running) {
      running = true;
      nextTickMs = performance.now();
      stepLoop();
    }
    return;
  }
  if (msg.kind === 'pause') {
    stopLoop();
    return;
  }
  if (msg.kind === 'resume' && mod && !running) {
    running = true;
    nextTickMs = performance.now();
    stepLoop();
    return;
  }
  if (msg.kind === 'stop') {
    stopLoop();
    if (mod) {
      mod._kn_host_rb_destroy();
      mod._kn_host_deinit();
      mod = null;
    }
  }
});
