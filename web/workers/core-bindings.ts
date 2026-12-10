import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { AudioCoreView } from './core-audio-drain.ts';
import type { CoreBridge } from './engine-driver.ts';

interface WasmGlRegisterAttrs {
  readonly majorVersion: number;
  readonly minorVersion: number;
  readonly enableExtensionsByDefault: boolean;
}

/** Typed view of the Emscripten module exported by `/core/kn_core_webgl2.mjs` (`core/build.sh --webgl2`). */
export interface WasmCoreModule extends AudioCoreView {
  readonly HEAPU8: Uint8Array;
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
  _kn_host_rb_get_highest_contiguous(slot: number): number;
  _kn_host_rb_step(buttons: number, lx: number, ly: number, cx: number, cy: number): number;
  _kn_host_rb_get_rollbacks(): number;
  _kn_host_rb_get_frame(): number;
  _kn_host_rb_sample_confirmed_hash(frame: number): number;
  _kn_host_rb_destroy(): void;
  _kn_host_deinit(): void;
}

type CreateWasmCoreFn = (opts: { locateFile: (path: string) => string }) => Promise<WasmCoreModule>;

export interface LoadedCore {
  readonly mod: WasmCoreModule;
  /** `WEBGL_lose_context`, when the browser exposes it. */
  readonly glExt: WEBGL_lose_context | null;
  /** Initializes the rollback engine for one attempt; throws on a non-zero C return code. */
  rbInit(attemptId: number, localSlot: number, numPlayers: number, delayFrames: number): void;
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
  return {
    step: (i: N64Input) => core._kn_host_rb_step(i.buttons, i.lx, i.ly, i.cx, i.cy),
    feed: (slot: number, frame: number, i: N64Input) =>
      core._kn_host_rb_feed(slot, frame, i.buttons, i.lx, i.ly, i.cx, i.cy),
    sealSlot: (slot: number, sealFrame: number) => core._kn_host_rb_seal(slot, sealFrame),
    getHighestContiguous: (slot: number) => core._kn_host_rb_get_highest_contiguous(slot),
    rollbacks: () => core._kn_host_rb_get_rollbacks() >>> 0,
    sampleConfirmedHash: (frame: number) => core._kn_host_rb_sample_confirmed_hash(frame),
  };
}

/** Creates the WebGL2 context on `canvas`, instantiates the core, loads the ROM and runs one boot frame. */
export async function loadCore(canvas: OffscreenCanvas, romBuffer: ArrayBuffer): Promise<LoadedCore> {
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
    core = await bootCore(gl, romBuffer, holder);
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
    rbInit(attemptId, localSlot, numPlayers, delayFrames) {
      const rc = core._kn_host_rb_init(attemptId, localSlot, numPlayers, delayFrames);
      if (rc !== 0) throw new Error(`Rollback engine initialization failed (code ${rc}).`);
      // The boot frame produced PCM that must not leak into the first drained frame.
      core._kn_host_audio_clear?.();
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
