import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { SSB64_ONLINE_CHEATS, VANILLA_SSB64_SHA256 } from '../../shared/roms/known-roms.ts';
import { makeRdramWordReader, readNativePause, type NativePause } from '../../shared/roms/native-pause.ts';
import type { AudioCoreView } from './core-audio-drain.ts';
import type { CoreBridge } from './engine-driver.ts';

interface WasmGlRegisterAttrs {
  readonly majorVersion: number;
  readonly minorVersion: number;
  readonly enableExtensionsByDefault: boolean;
}

/** Typed view of the `kn_core_webgl2.mjs` (`core/build.sh --webgl2`). */
export interface WasmCoreModule extends AudioCoreView {
  readonly HEAPU8: Uint8Array;
  readonly HEAP32?: Int32Array;
  readonly GL: {
    registerContext(ctx: WebGL2RenderingContext, attrs: WasmGlRegisterAttrs): number;
    makeContextCurrent(handle: number): boolean;
  };
  _malloc(size: number): number;
  _free(ptr: number): void;
  _kn_host_bootstrap_init(): number;
  _kn_host_load_rom(ptr: number, size: number): number;
  _kn_host_step_frame(headless: number): number;
  _kn_host_rb_init(attemptId: number, localSlot: number, numPlayers: number, delayFrames: number): number;
  _kn_host_rb_init_streaming?(attemptId: number, localSlot: number, numPlayers: number): number;
  _kn_host_rb_feed(
    slot: number,
    frame: number,
    buttons: number,
    lx: number,
    ly: number,
    cx: number,
    cy: number,
  ): number;
  _kn_host_rb_seal(slot: number, sealFrame: number): number;
  _kn_host_rb_set_neural_enabled?(enabled: number): number;
  _kn_neural_predictor_buffer?(): number;
  _kn_configure_neural_predictor?(words: number): number;
  _kn_host_rb_get_highest_contiguous(slot: number): number;
  _kn_host_rb_step(buttons: number, lx: number, ly: number, cx: number, cy: number): number;
  _kn_host_rb_get_rollbacks(): number;
  _kn_host_rb_get_replay_frames?(): number;
  _kn_host_rb_get_frame(): number;
  _kn_host_rb_sample_confirmed_hash(frame: number): number;
  _kn_host_rb_export_snapshot(targetFrame: number, outBuf: number, maxSize: number): number;
  _kn_host_rb_admission_install?(buf: number, size: number): number;
  _kn_host_rb_install_resync_snapshot(buf: number, size: number): number;
  _kn_host_set_early_video?(enabled: number): void;
  _kn_host_get_early_video_frames?(): number;
  _kn_host_set_res_factor?: (factor: number) => void;
  _kn_set_controller_present_mask?: (mask: number) => void;
  _kn_host_cheat_reset?: () => number;
  _kn_host_cheat_set?: (index: number, enabled: number, codePtr: number) => number;
  _kn_get_rdram_ptr?: () => number;
  _kn_get_rdram_size?: () => number;
  _kn_host_read_session_save?: (buf: number, maxSize: number) => number;
  _kn_host_rb_destroy(): void;
  _kn_host_deinit(): void;
}

const NEURAL_WEIGHT_WORDS = 692;
const NEURAL_WEIGHT_BYTES = NEURAL_WEIGHT_WORDS * Int32Array.BYTES_PER_ELEMENT;
const NEURAL_MODEL_B64_LEN = 4 * Math.ceil(NEURAL_WEIGHT_BYTES / 3);

type CreateWasmCoreFn = (opts: { locateFile: (path: string) => string }) => Promise<WasmCoreModule>;

export interface LoadedCore {
  readonly mod: WasmCoreModule;
  /** `WEBGL_lose_context`, when the browser exposes it. */
  readonly glExt: WEBGL_lose_context | null;
  /** Initializes the rollback engine for one attempt; throws on a non-zero C return code. */
  rbInit(attemptId: number, localSlot: number, numPlayers: number, delayFrames: number, streamingHost?: boolean): void;
  setNeuralEnabled?(enabled: boolean): void;
  loadNeuralWeights?(modelB64: string): boolean;
  setEarlyVideo?(enabled: boolean): void;
  getEarlyVideoFrames(): number;
  setControllerPresentMask?(mask: number): void;
  applySsb64OnlineCheats?(romSha256: string | null): boolean;
  readNativePause?(romSha256: string | null): NativePause | null;
  exportSnapshot(targetFrame: number): Uint8Array | null;
  installAdmissionSnapshot?(bytes: Uint8Array): boolean;
  installResyncSnapshot(bytes: Uint8Array): boolean;
  readSessionSave?(): Uint8Array | null;
  readonly bridge: CoreBridge;
  /** Idempotent and non-throwing: rb_destroy, deinit, then `loseContext()` so the GPU memory is released. */
  dispose(): { contextLost: boolean };
}

/** Teardown must never throw: a failing step must not stop the later ones (esp. `loseContext`). */
function bestEffort(fn: () => void): void {
  try {
    fn();
  } catch {
    // Intentionally ignored: this runs on failure/teardown paths where the next step still has to run.
  }
}

/** Holds the module as soon as it exists so a half-failed boot can still deinit it. */
interface ModuleHolder {
  mod: WasmCoreModule | null;
}

async function bootCore(
  gl: WebGL2RenderingContext,
  romBuffer: ArrayBuffer,
  holder: ModuleHolder,
  resFactor: number,
  earlyVideo: boolean,
): Promise<WasmCoreModule> {
  const coreUrl = new URL('/core/kn_core_webgl2.mjs', globalThis.location.href).href;
  // SAFETY: `/core/kn_core_webgl2.mjs` is the same-origin Emscripten ES6 factory built by `core/build.sh --webgl2`.
  const imported = (await import(/* @vite-ignore */ coreUrl)) as { default: CreateWasmCoreFn };
  const core = await imported.default({ locateFile: (path: string) => `/core/${path}` });
  holder.mod = core;
  const handle = core.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
  core.GL.makeContextCurrent(handle);

  if (core._kn_host_bootstrap_init() !== 0) {
    throw new Error('Core bootstrap initialization failed.');
  }
  const factor = Number.isFinite(resFactor) ? Math.max(1, Math.min(4, Math.trunc(resFactor))) : 1;
  core._kn_host_set_res_factor?.(factor);
  core._kn_host_set_early_video?.(earlyVideo ? 1 : 0);

  const romBytes = new Uint8Array(romBuffer);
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
  return core;
}

function buildBridge(core: WasmCoreModule): CoreBridge {
  const bridge: CoreBridge = {
    step: (i: N64Input) => core._kn_host_rb_step(i.buttons, i.lx, i.ly, i.cx, i.cy),
    feed: (slot: number, frame: number, i: N64Input) =>
      core._kn_host_rb_feed(slot, frame, i.buttons, i.lx, i.ly, i.cx, i.cy),
    sealSlot: (slot: number, sealFrame: number) => core._kn_host_rb_seal(slot, sealFrame),
    getHighestContiguous: (slot: number) => core._kn_host_rb_get_highest_contiguous(slot),
    rollbacks: () => core._kn_host_rb_get_rollbacks() >>> 0,
    sampleConfirmedHash: (frame: number) => core._kn_host_rb_sample_confirmed_hash(frame),
  };
  if (typeof core._kn_host_rb_get_replay_frames === 'function') {
    bridge.replayFrames = () => core._kn_host_rb_get_replay_frames!() >>> 0;
  }
  return bridge;
}

export function uploadNeuralWeights(core: WasmCoreModule, modelB64: string): boolean {
  if (
    modelB64.length !== NEURAL_MODEL_B64_LEN ||
    !core.HEAP32 ||
    !core._kn_neural_predictor_buffer ||
    !core._kn_configure_neural_predictor
  ) {
    return false;
  }
  try {
    const raw = atob(modelB64);
    if (raw.length !== NEURAL_WEIGHT_BYTES) return false;
    const bytes = new Uint8Array(NEURAL_WEIGHT_BYTES);
    for (let i = 0; i < NEURAL_WEIGHT_BYTES; i += 1) bytes[i] = raw.charCodeAt(i);
    const ptr = core._kn_neural_predictor_buffer();
    const start = ptr / Int32Array.BYTES_PER_ELEMENT;
    if (!Number.isInteger(start) || start <= 0 || start + NEURAL_WEIGHT_WORDS > core.HEAP32.length) return false;
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < NEURAL_WEIGHT_WORDS; i += 1) {
      core.HEAP32[start + i] = view.getInt32(i * Int32Array.BYTES_PER_ELEMENT, true);
    }
    return core._kn_configure_neural_predictor(NEURAL_WEIGHT_WORDS) === 1;
  } catch {
    return false;
  }
}

export function computeActiveSlotMask(activeSlots: readonly number[]): number {
  let m = 0;
  for (const s of activeSlots) {
    if (Number.isInteger(s) && s >= 0 && s < 4) m |= 1 << s;
  }
  return m & 0x0f;
}

export function applySsb64OnlineCheatsToModule(core: WasmCoreModule, romSha256: string | null): boolean {
  if (typeof core._kn_host_cheat_reset !== 'function') return false;
  if (romSha256?.toLowerCase() !== VANILLA_SSB64_SHA256) {
    core._kn_host_cheat_reset();
    return false;
  }
  if (typeof core._kn_host_cheat_set !== 'function') return false;
  if (core._kn_host_cheat_reset() !== 0) return false;
  const encoder = new TextEncoder();
  for (let i = 0; i < SSB64_ONLINE_CHEATS.length; i += 1) {
    const cheat = SSB64_ONLINE_CHEATS[i];
    if (!cheat) continue;
    const bytes = encoder.encode(cheat.code);
    const ptr = core._malloc(bytes.byteLength + 1);
    if (ptr === 0) return false;
    let rc: number;
    try {
      core.HEAPU8.set(bytes, ptr);
      core.HEAPU8[ptr + bytes.byteLength] = 0;
      rc = core._kn_host_cheat_set(i, 1, ptr);
    } finally {
      core._free(ptr);
    }
    if (rc !== 0) return false;
  }
  return true;
}

const withBuf = <T>(c: WasmCoreModule, n: number, fb: T, fn: (ptr: number) => T): T => {
  const ptr = n > 0 ? c._malloc(n) : 0;
  if (ptr === 0) return fb;
  try {
    return fn(ptr);
  } finally {
    c._free(ptr);
  }
};

/** Creates the WebGL2 context on `canvas`, instantiates the core, loads the ROM and runs one boot frame. */
export async function loadCore(
  canvas: OffscreenCanvas,
  romBuffer: ArrayBuffer,
  resFactor = 1,
  earlyVideo = false,
): Promise<LoadedCore> {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    depth: true,
    stencil: true,
    antialias: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) {
    throw new Error('WebGL2 OffscreenCanvas is unavailable in this browser.');
  }
  const glExt = gl.getExtension('WEBGL_lose_context');
  const holder: ModuleHolder = { mod: null };
  let core: WasmCoreModule;
  try {
    core = await bootCore(gl, romBuffer, holder, resFactor, earlyVideo);
  } catch (err) {
    // Do not leak a GL context / heap when boot fails half-way.
    bestEffort(() => holder.mod?._kn_host_deinit());
    bestEffort(() => glExt?.loseContext());
    throw err;
  }

  let disposed = false;
  let contextLost = false;
  return {
    mod: core,
    glExt,
    rbInit(attemptId, localSlot, numPlayers, delayFrames, streamingHost) {
      let rc: number;
      if (streamingHost === true) {
        if (typeof core._kn_host_rb_init_streaming !== 'function') {
          throw new Error('Core build omits _kn_host_rb_init_streaming.');
        }
        rc = core._kn_host_rb_init_streaming(attemptId, localSlot, numPlayers);
      } else {
        rc = core._kn_host_rb_init(attemptId, localSlot, numPlayers, delayFrames);
      }
      if (rc !== 0) throw new Error(`Rollback engine initialization failed (code ${rc}).`);
      // The boot frame produced PCM that must not leak into the first drained frame.
      core._kn_host_audio_clear?.();
    },
    setNeuralEnabled(enabled) {
      core._kn_host_rb_set_neural_enabled?.(enabled ? 1 : 0);
    },
    loadNeuralWeights(modelB64) {
      return uploadNeuralWeights(core, modelB64);
    },
    setEarlyVideo(enabled) {
      core._kn_host_set_early_video?.(enabled ? 1 : 0);
    },
    getEarlyVideoFrames() {
      return typeof core._kn_host_get_early_video_frames === 'function'
        ? core._kn_host_get_early_video_frames() >>> 0
        : 0;
    },
    setControllerPresentMask(mask) {
      core._kn_set_controller_present_mask?.(mask & 0x0f);
    },
    applySsb64OnlineCheats(romSha256) {
      return applySsb64OnlineCheatsToModule(core, romSha256);
    },
    readNativePause(romSha256) {
      if (disposed || typeof core._kn_get_rdram_ptr !== 'function' || typeof core._kn_get_rdram_size !== 'function') {
        return null;
      }
      const ptr = core._kn_get_rdram_ptr() >>> 0;
      const size = core._kn_get_rdram_size() >>> 0;
      if (ptr === 0 || size < 4) return null;
      return readNativePause(romSha256, makeRdramWordReader(core.HEAPU8, ptr, size));
    },
    exportSnapshot(targetFrame) {
      const n = core._kn_host_rb_export_snapshot(targetFrame, 0, 0) >>> 0;
      return withBuf(core, n, null, (p) =>
        core._kn_host_rb_export_snapshot(targetFrame, p, n) >>> 0 === n ? core.HEAPU8.slice(p, p + n) : null,
      );
    },
    installAdmissionSnapshot(bytes) {
      return withBuf(core, bytes.byteLength, false, (p) => {
        core.HEAPU8.set(bytes, p);
        const fn = core._kn_host_rb_admission_install ?? core._kn_host_rb_install_resync_snapshot;
        return fn(p, bytes.byteLength) === 0;
      });
    },
    installResyncSnapshot(bytes) {
      return withBuf(core, bytes.byteLength, false, (p) => {
        core.HEAPU8.set(bytes, p);
        return core._kn_host_rb_install_resync_snapshot(p, bytes.byteLength) === 0;
      });
    },
    readSessionSave() {
      if (disposed || typeof core._kn_host_read_session_save !== 'function') return null;
      const n = core._kn_host_read_session_save(0, 0) >>> 0;
      if (n === 0 || n > 1024 * 1024) return null;
      return withBuf(core, n, null, (p) => {
        const written = core._kn_host_read_session_save!(p, n) >>> 0;
        return written > 0 && written <= n ? core.HEAPU8.slice(p, p + written) : null;
      });
    },
    bridge: buildBridge(core),
    dispose() {
      if (disposed) return { contextLost };
      disposed = true;
      bestEffort(() => core._kn_host_rb_destroy());
      bestEffort(() => core._kn_host_deinit());
      bestEffort(() => {
        if (glExt) {
          glExt.loseContext();
          contextLost = gl.isContextLost();
        }
      });
      return { contextLost };
    },
  };
}
