import { buildG3G9PhoneReport, type G3G9PhoneReport, type RawBenchSamples } from './bench-metrics.ts';

export interface BenchWasmModule {
  readonly HEAPU8: Uint8Array;
  readonly GL?: {
    registerContext(
      ctx: WebGL2RenderingContext,
      attrs: { majorVersion: number; minorVersion: number; enableExtensionsByDefault: boolean },
    ): number;
    makeContextCurrent(handle: number): boolean;
  };
  _malloc(size: number): number;
  _free(ptr: number): void;
  _kn_host_bootstrap_init(): number;
  _kn_host_set_res_factor?(factor: number): void;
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
  _kn_host_rb_step(buttons: number, lx: number, ly: number, cx: number, cy: number): number;
  _kn_host_rb_get_rollbacks(): number;
  _kn_host_rb_get_replay_frames(): number;
  _kn_host_rb_sample_confirmed_hash(frame: number): number;
  _kn_host_rb_destroy(): void;
  _kn_host_deinit(): void;
}

export interface BenchRunConfig {
  readonly warmupFrames?: number | undefined;
  readonly forwardFrames?: number | undefined;
  readonly headlessFrames?: number | undefined;
  readonly rollbackBursts?: number | undefined;
  readonly amortizedBursts?: number | undefined;
  readonly paceMs?: number | undefined;
  readonly resFactor?: number | undefined;
  readonly mutantSkipRollbackCheck?: boolean | undefined;
}

export interface BenchWorkerRunRequest {
  readonly kind: 'run-g3-g9';
  readonly canvas: OffscreenCanvas;
  readonly romBuffer: ArrayBuffer;
  readonly romName: string;
  readonly resFactor: number;
  readonly userAgent: string;
  readonly deviceMemoryGiB: number | null;
  readonly hardwareConcurrency: number | null;
  readonly crossOriginIsolated: boolean;
  readonly hasSharedArrayBuffer: boolean;
}

export type BenchWorkerOutMessage =
  | { readonly kind: 'progress'; readonly phase: string; readonly pct: number }
  | { readonly kind: 'done'; readonly report: G3G9PhoneReport }
  | { readonly kind: 'error'; readonly message: string };

interface WorkerHostLike {
  addEventListener?(type: 'message', listener: (ev: MessageEvent<BenchWorkerRunRequest>) => void): void;
  postMessage(msg: BenchWorkerOutMessage): void;
}

const DEFAULT_CFG = {
  warmupFrames: 180,
  forwardFrames: 240,
  headlessFrames: 45,
  rollbackBursts: 20,
  amortizedBursts: 12,
  paceMs: 12,
  resFactor: 1,
};

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function runRollbackBursts(
  mod: BenchWasmModule,
  startFrame: number,
  depth: number,
  bursts: number,
  skipCheck: boolean,
  paceMs: number,
): Promise<{ readonly samples: number[]; readonly nextFrame: number }> {
  return (async () => {
    const samples: number[] = [];
    let cur = startFrame;
    for (let burst = 0; burst < bursts; burst += 1) {
      const mispredictFrame = cur;
      for (let j = 0; j < depth; j += 1) {
        const rc = mod._kn_host_rb_step(0, 0, 0, 0, 0);
        if (rc < 0) throw new Error(`Speculative step failed at frame ${cur + j} (rc=${rc})`);
      }
      cur += depth;
      const lx = burst % 2 === 0 ? 50 : -50;
      for (let j = 0; j < depth; j += 1) {
        mod._kn_host_rb_feed(1, mispredictFrame + j, 0, lx, 0, 0, 0);
      }
      mod._kn_host_rb_feed(1, cur, 0, lx, 0, 0, 0);
      const rbBefore = mod._kn_host_rb_get_rollbacks() >>> 0;
      const rfBefore = mod._kn_host_rb_get_replay_frames() >>> 0;
      const t0 = performance.now();
      const rc = mod._kn_host_rb_step(0, 0, 0, 0, 0);
      samples.push(performance.now() - t0);
      if (rc < 0) throw new Error(`Depth-${depth} rollback step failed at frame ${cur} (rc=${rc})`);
      const rbDelta = (mod._kn_host_rb_get_rollbacks() >>> 0) - rbBefore;
      const rfDelta = (mod._kn_host_rb_get_replay_frames() >>> 0) - rfBefore;
      if (!skipCheck && (rbDelta !== 1 || rfDelta !== depth)) {
        throw new Error(`Expected depth-${depth} rollback (rbDelta=${rbDelta}, rfDelta=${rfDelta})`);
      }
      cur += 1;
      await sleepMs(paceMs);
    }
    return { samples, nextFrame: cur };
  })();
}

/** Runs the full real-WASM G3/G9 benchmark sequence and always destroys rollback + core state. */
export async function runG3G9BenchOnWasm(
  mod: BenchWasmModule,
  romBytes: Uint8Array,
  env: {
    readonly romName: string;
    readonly userAgent: string;
    readonly deviceMemoryGiB: number | null;
    readonly hardwareConcurrency: number | null;
    readonly crossOriginIsolated: boolean;
    readonly hasSharedArrayBuffer: boolean;
  },
  config: BenchRunConfig = {},
  onProgress?: (phase: string, pct: number) => void,
): Promise<RawBenchSamples> {
  const warmupFrames = config.warmupFrames ?? DEFAULT_CFG.warmupFrames;
  const forwardFrames = config.forwardFrames ?? DEFAULT_CFG.forwardFrames;
  const headlessFrames = config.headlessFrames ?? DEFAULT_CFG.headlessFrames;
  const rollbackBursts = config.rollbackBursts ?? DEFAULT_CFG.rollbackBursts;
  const amortizedBursts = config.amortizedBursts ?? DEFAULT_CFG.amortizedBursts;
  const paceMs = config.paceMs ?? DEFAULT_CFG.paceMs;
  const resFactor = config.resFactor ?? DEFAULT_CFG.resFactor;
  const skipCheck = config.mutantSkipRollbackCheck === true;

  const startedAt = performance.now();
  let rbActive = false;
  let hostInit = false;

  try {
    onProgress?.('Booting WASM core…', 2);
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('kn_host_bootstrap_init failed');
    hostInit = true;
    mod._kn_host_set_res_factor?.(resFactor);

    const romPtr = mod._malloc(romBytes.byteLength);
    if (romPtr === 0) throw new Error('Unable to allocate WASM memory for ROM');
    mod.HEAPU8.set(romBytes, romPtr);
    const loadRc = mod._kn_host_load_rom(romPtr, romBytes.byteLength);
    mod._free(romPtr);
    if (loadRc !== 0) throw new Error(`kn_host_load_rom failed (code ${loadRc})`);

    if (mod._kn_host_step_frame(0) !== 0) throw new Error('Initial boot frame failed');
    if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('kn_host_rb_init failed');
    rbActive = true;

    onProgress?.(`Warming up (${warmupFrames}f)…`, 10);
    let cur = 0;
    for (let i = 0; i < warmupFrames; i += 1) {
      mod._kn_host_rb_feed(1, cur, 0, 0, 0, 0, 0);
      if (mod._kn_host_rb_step(0, 0, 0, 0, 0) < 0) throw new Error(`Warmup step failed at ${cur}`);
      cur += 1;
    }

    onProgress?.(`60 Hz forward + G9 hash (${forwardFrames}f)…`, 30);
    const forwardMs: number[] = [];
    const hash15Ms: number[] = [];
    const hash30Ms: number[] = [];
    const hash60Ms: number[] = [];

    for (let i = 0; i < forwardFrames; i += 1) {
      mod._kn_host_rb_feed(1, cur, 0, 0, 0, 0, 0);
      const t0 = performance.now();
      const rc = mod._kn_host_rb_step(0, 0, 0, 0, 0);
      forwardMs.push(performance.now() - t0);
      if (rc < 0) throw new Error(`Forward step failed at ${cur} (rc=${rc})`);
      if (i % 15 === 0) {
        const h0 = performance.now();
        const h = mod._kn_host_rb_sample_confirmed_hash(cur + 1);
        const hMs = performance.now() - h0;
        if (h === 0) throw new Error(`sample_confirmed_hash returned 0 at frame ${cur + 1}`);
        hash15Ms.push(hMs);
        if (i % 30 === 0) hash30Ms.push(hMs);
        if (i % 60 === 0) hash60Ms.push(hMs);
      }
      cur += 1;
      await sleepMs(paceMs);
    }

    onProgress?.(`7-frame single-tick rollbacks (${rollbackBursts}x)…`, 58);
    const rb7 = await runRollbackBursts(mod, cur, 7, rollbackBursts, skipCheck, paceMs);
    cur = rb7.nextFrame;

    onProgress?.(`Amortized 2-frame & 3-frame steps (${amortizedBursts}x)…`, 76);
    const rb2 = await runRollbackBursts(mod, cur, 2, amortizedBursts, skipCheck, paceMs);
    cur = rb2.nextFrame;
    const rb3 = await runRollbackBursts(mod, cur, 3, amortizedBursts, skipCheck, paceMs);

    onProgress?.(`Headless replay step baseline (${headlessFrames}f)…`, 90);
    const headlessStepMs: number[] = [];
    for (let i = 0; i < headlessFrames; i += 1) {
      const t0 = performance.now();
      const rc = mod._kn_host_step_frame(1);
      headlessStepMs.push(performance.now() - t0);
      if (rc !== 0) throw new Error(`Headless baseline step failed at ${i} (rc=${rc})`);
    }

    onProgress?.('Complete', 100);
    return {
      romName: env.romName,
      romBytes: romBytes.byteLength,
      resFactor,
      userAgent: env.userAgent,
      deviceMemoryGiB: env.deviceMemoryGiB,
      hardwareConcurrency: env.hardwareConcurrency,
      crossOriginIsolated: env.crossOriginIsolated,
      hasSharedArrayBuffer: env.hasSharedArrayBuffer,
      forwardMs,
      headlessStepMs,
      singleTick7fMs: rb7.samples,
      amortized2fMs: rb2.samples,
      amortized3fMs: rb3.samples,
      hash15Ms,
      hash30Ms,
      hash60Ms,
      elapsedMs: performance.now() - startedAt,
    };
  } finally {
    if (rbActive) {
      try {
        mod._kn_host_rb_destroy();
      } catch {
        // Best-effort cleanup
      }
    }
    if (hostInit) {
      try {
        mod._kn_host_deinit();
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

type CoreFactory = (opts: { locateFile: (path: string) => string }) => Promise<BenchWasmModule>;

async function handleWorkerRequest(
  req: BenchWorkerRunRequest,
  post: (msg: BenchWorkerOutMessage) => void,
): Promise<void> {
  const gl = req.canvas.getContext('webgl2', {
    alpha: false,
    depth: true,
    stencil: true,
    antialias: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) {
    post({ kind: 'error', message: 'OffscreenCanvas WebGL2 context unavailable in this browser.' });
    return;
  }
  const glExt = gl.getExtension('WEBGL_lose_context');
  try {
    const coreUrl = new URL('/core/kn_core_webgl2.mjs', globalThis.location.href).href;
    // SAFETY: `/core/kn_core_webgl2.mjs` is the same-origin Emscripten module factory.
    const imported = (await import(/* @vite-ignore */ coreUrl)) as { default: CoreFactory };
    const mod = await imported.default({ locateFile: (p: string) => `/core/${p}` });
    if (!mod.GL) throw new Error('WASM module GL bindings missing');
    const handle = mod.GL.registerContext(gl, {
      majorVersion: 2,
      minorVersion: 0,
      enableExtensionsByDefault: true,
    });
    mod.GL.makeContextCurrent(handle);

    const raw = await runG3G9BenchOnWasm(
      mod,
      new Uint8Array(req.romBuffer),
      {
        romName: req.romName,
        userAgent: req.userAgent,
        deviceMemoryGiB: req.deviceMemoryGiB,
        hardwareConcurrency: req.hardwareConcurrency,
        crossOriginIsolated: req.crossOriginIsolated,
        hasSharedArrayBuffer: req.hasSharedArrayBuffer,
      },
      { resFactor: req.resFactor },
      (phase, pct) => post({ kind: 'progress', phase, pct }),
    );
    post({ kind: 'done', report: buildG3G9PhoneReport(raw) });
  } catch (err) {
    post({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
  } finally {
    try {
      glExt?.loseContext();
    } catch {
      // Best-effort GPU release
    }
  }
}

const g = globalThis;
if (typeof g.document === 'undefined' && typeof g.postMessage === 'function') {
  // SAFETY: DedicatedWorkerGlobalScope exposes `postMessage` + `addEventListener`, whereas DOM Window exposes `document`.
  const scope = g as WorkerHostLike;
  scope.addEventListener?.('message', (ev: MessageEvent<BenchWorkerRunRequest>) => {
    if (ev.data.kind === 'run-g3-g9') {
      void handleWorkerRequest(ev.data, (msg) => scope.postMessage(msg));
    }
  });
}
