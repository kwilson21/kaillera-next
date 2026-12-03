/**
 * Real-ROM G4 (3,600-frame Independent Null-Video WASM vs WebGL2 Rendered Parity),
 * G3 (Desktop 60 Hz Paced Forward + Headless Replay Cost), and G9 (Production WASM
 * `kn_rb_sample_confirmed_hash` / `kn_page_hash_sample` Checkpoint Cost) Runner.
 *
 * Strictly fail-closed per K4: fails red if KN_ROM, kn_core_webgl2.{mjs,wasm},
 * or independently linked kn_core_null_video_real.{mjs,wasm} is missing.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ROM_PATH = process.env.KN_ROM ?? '';
const TOTAL_FRAMES = Number(process.env.KN_G4_FRAMES ?? '3600');
const WORKER_WATCHDOG_MS = Number(process.env.KN_WATCHDOG_MS ?? '120000');

if (!ROM_PATH || !existsSync(ROM_PATH)) {
  console.error(`K4 FAIL-CLOSED: KN_ROM is required and must exist (got "${ROM_PATH}").`);
  process.exit(1);
}

const coreMjsPath = resolve(ROOT, 'core/dist/kn_core_webgl2.mjs');
const coreWasmPath = resolve(ROOT, 'core/dist/kn_core_webgl2.wasm');
const nullVideoMjsPath = resolve(ROOT, 'core/dist/kn_core_null_video_real.mjs');
const nullVideoWasmPath = resolve(ROOT, 'core/dist/kn_core_null_video_real.wasm');

if (!existsSync(coreMjsPath) || !existsSync(coreWasmPath)) {
  console.error('K4 FAIL-CLOSED: core/dist/kn_core_webgl2.{mjs,wasm} missing. Run core/build.sh --webgl2 first.');
  process.exit(1);
}
if (!existsSync(nullVideoMjsPath) || !existsSync(nullVideoWasmPath)) {
  console.error(
    'K4 FAIL-CLOSED: core/dist/kn_core_null_video_real.{mjs,wasm} missing. Run core/build.sh --webgl2 first.',
  );
  process.exit(1);
}

const romBytes = readFileSync(ROM_PATH);
const coreMjs = readFileSync(coreMjsPath);
const coreWasm = readFileSync(coreWasmPath);

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

self.onmessage = async (ev) => {
  const { canvas, totalFrames, mode } = ev.data;
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('OffscreenCanvas WebGL2 context unavailable');

    const mod = await createCore({ locateFile: (p) => '/core/' + p });
    const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
    mod.GL.makeContextCurrent(handle);

    const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('kn_host_bootstrap_init failed');

    const romPtr = mod._malloc(romBuf.byteLength);
    mod.HEAPU8.set(romBuf, romPtr);
    const loadRc = mod._kn_host_load_rom(romPtr, romBuf.byteLength);
    mod._free(romPtr);
    if (loadRc !== 0) throw new Error('kn_host_load_rom failed: ' + loadRc);

    // Boot 1 frame so g_dev & RDRAM are initialized.
    if (mod._kn_host_step_frame(0) !== 0) throw new Error('initial boot frame failed');

    if (mode === 'g9-prod-hash') {
      // Benchmark the EXACT production WASM checkpoint sampler (kn_rb_sample_confirmed_hash -> kn_page_hash_sample).
      if (mod._kn_host_rb_init(1, 0, 1, 0) !== 0) throw new Error('kn_host_rb_init failed');
      const prodHashTimesMs = [];
      for (let f = 0; f < 360; f += 1) {
        const stepRc = mod._kn_host_rb_step(0, 0, 0, 0, 0);
        if (stepRc < 0) throw new Error('kn_host_rb_step failed at ' + f + ': ' + stepRc);
        if (f >= 60 && f % 10 === 0) {
          const h0 = performance.now();
          const h = mod._kn_host_rb_sample_confirmed_hash(f + 1);
          prodHashTimesMs.push(performance.now() - h0);
          if (h === 0) throw new Error('kn_host_rb_sample_confirmed_hash returned 0 at frame ' + (f + 1));
        }
      }
      mod._kn_host_rb_destroy();
      mod._kn_host_deinit();
      const sorted = [...prodHashTimesMs].sort((a, b) => a - b);
      const pct = (q) => Number((sorted[Math.floor(sorted.length * q)] ?? 0).toFixed(3));
      self.postMessage({ ok: true, mode, p50Ms: pct(0.5), p95Ms: pct(0.95), samples: sorted.length });
      return;
    }

    const rdramHashes = new Uint32Array(totalFrames);
    const cpuHashes = new Uint32Array(totalFrames);
    const pacedForwardMs = [];
    const headlessStepMs = [];

    for (let f = 0; f < totalFrames; f += 1) {
      const t0 = performance.now();
      const rc = mod._kn_host_step_frame(mode === 'headless' ? 1 : 0);
      const dt = performance.now() - t0;
      if (rc !== 0) throw new Error('kn_host_step_frame failed at ' + f + ': ' + rc);
      if (mode === 'headless') {
        headlessStepMs.push(dt);
      } else if (f >= 300 && f < 600) {
        pacedForwardMs.push(dt);
        await new Promise((r) => setTimeout(r, 12));
      }
      rdramHashes[f] = mod._kn_host_rb_rdram_hash() >>> 0;
      cpuHashes[f] = mod._kn_host_rb_cpu_hash() >>> 0;
    }

    const sortedSteps = [...(mode === 'headless' ? headlessStepMs : pacedForwardMs)].sort((a, b) => a - b);
    const pct = (q) => Number((sortedSteps[Math.floor(sortedSteps.length * q)] ?? 0).toFixed(3));

    mod._kn_host_deinit();
    self.postMessage(
      {
        ok: true,
        mode,
        totalFrames,
        p50Ms: pct(0.5),
        p95Ms: pct(0.95),
        p99Ms: pct(0.99),
        rdramHashes,
        cpuHashes,
      },
      [rdramHashes.buffer, cpuHashes.buffer],
    );
  } catch (err) {
    self.postMessage({ ok: false, mode, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Real-ROM G4 + G3 + G9</title></head>
  <body>
    <canvas id="c-webgl2" width="640" height="480"></canvas>
    <canvas id="c-headless" width="640" height="480"></canvas>
    <canvas id="c-g9" width="640" height="480"></canvas>
    <script type="module">
      globalThis.runWebGL2Bench = async (totalFrames, watchdogMs) => {
        const runOne = (id, mode) => new Promise((resolve) => {
          let settled = false;
          const off = document.getElementById(id).transferControlToOffscreen();
          const w = new Worker('/worker.mjs', { type: 'module' });
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            w.terminate();
            resolve({ ok: false, mode, error: 'Wall-clock watchdog timeout (' + watchdogMs + 'ms)' });
          }, watchdogMs);
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            w.terminate();
            resolve(val);
          };
          w.onmessage = (ev) => finish(ev.data);
          w.onerror = (ev) => finish({ ok: false, mode, error: ev.message });
          w.postMessage({ canvas: off, totalFrames, mode }, [off]);
        });
        const rendered = await runOne('c-webgl2', 'rendered');
        const headless = await runOne('c-headless', 'headless');
        const g9 = await runOne('c-g9', 'g9-prod-hash');
        return {
          rendered: rendered.ok
            ? {
                ...rendered,
                rdramHashes: Array.from(rendered.rdramHashes),
                cpuHashes: Array.from(rendered.cpuHashes),
              }
            : rendered,
          headless: headless.ok
            ? { ...headless, rdramHashes: undefined, cpuHashes: undefined }
            : headless,
          g9,
        };
      };
    </script>
  </body>
</html>`;

async function runIndependentNullVideoNode(totalFrames) {
  const { default: createNullVideoCore } = await import(pathToFileURL(nullVideoMjsPath).href);
  const mod = await createNullVideoCore({ locateFile: (p) => resolve(ROOT, 'core/dist', p) });
  if (mod._kn_host_bootstrap_init() !== 0) throw new Error('null-video bootstrap_init failed');
  const romPtr = mod._malloc(romBytes.byteLength);
  mod.HEAPU8.set(romBytes, romPtr);
  const loadRc = mod._kn_host_load_rom(romPtr, romBytes.byteLength);
  mod._free(romPtr);
  if (loadRc !== 0) throw new Error(`null-video load_rom failed: ${loadRc}`);
  if (mod._kn_host_step_frame(0) !== 0) throw new Error('null-video initial boot frame failed');

  const rdramHashes = new Uint32Array(totalFrames);
  const cpuHashes = new Uint32Array(totalFrames);
  const stepMs = [];
  for (let f = 0; f < totalFrames; f += 1) {
    const t0 = performance.now();
    const rc = mod._kn_host_step_frame(0);
    stepMs.push(performance.now() - t0);
    if (rc !== 0) throw new Error(`null-video step failed at ${f}: ${rc}`);
    rdramHashes[f] = mod._kn_host_rb_rdram_hash() >>> 0;
    cpuHashes[f] = mod._kn_host_rb_cpu_hash() >>> 0;
  }
  mod._kn_host_deinit();
  const sorted = [...stepMs].sort((a, b) => a - b);
  const pct = (q) => Number((sorted[Math.floor(sorted.length * q)] ?? 0).toFixed(3));
  return { ok: true, p50Ms: pct(0.5), p95Ms: pct(0.95), rdramHashes, cpuHashes };
}

const server = createServer((req, res) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INDEX_HTML);
  } else if (req.url === '/worker.mjs') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(WORKER_JS);
  } else if (req.url === '/core/kn_core_webgl2.mjs') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(coreMjs);
  } else if (req.url === '/core/kn_core_webgl2.wasm') {
    res.writeHead(200, { 'Content-Type': 'application/wasm' });
    res.end(coreWasm);
  } else if (req.url === '/rom.z64') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(romBytes);
  } else {
    res.writeHead(404);
    res.end('not found');
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const addr = server.address();
const port = typeof addr === 'object' && addr ? addr.port : 0;

const launchOpts = {
  headless: true,
  args: ['--use-gl=angle', '--use-angle=metal', '--enable-webgl'],
};
if (process.env.KN_CHROME_CHANNEL) {
  launchOpts.channel = process.env.KN_CHROME_CHANNEL;
} else if (process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app')) {
  launchOpts.channel = 'chrome';
}

const browser = await chromium.launch(launchOpts);
try {
  // 1. Independently linked null-video WASM target running in pure Node.js (zero WebGL2, zero browser).
  const nullVideo = await runIndependentNullVideoNode(TOTAL_FRAMES);

  // 2. Full WebGL2 GLideN64 browser Worker target + headless replay + production G9 checkpoint sampler.
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  const res = await page.evaluate(
    ([frames, wd]) => globalThis.runWebGL2Bench(frames, wd),
    [TOTAL_FRAMES, WORKER_WATCHDOG_MS],
  );

  assert.equal(res.rendered.ok, true, `WebGL2 run failed: ${res.rendered.error ?? 'unknown'}`);
  assert.equal(res.headless.ok, true, `Headless replay run failed: ${res.headless.error ?? 'unknown'}`);
  assert.equal(res.g9.ok, true, `G9 production checkpoint hash benchmark failed: ${res.g9.error ?? 'unknown'}`);
  assert.ok(TOTAL_FRAMES >= 3600, `G4 requires >=3600 frames (got ${TOTAL_FRAMES})`);

  let rdramMismatches = 0;
  let cpuMismatches = 0;
  let firstMismatchFrame = -1;
  for (let i = 0; i < TOTAL_FRAMES; i += 1) {
    const rDiff = res.rendered.rdramHashes[i] >>> 0 !== nullVideo.rdramHashes[i] >>> 0;
    const cDiff = res.rendered.cpuHashes[i] >>> 0 !== nullVideo.cpuHashes[i] >>> 0;
    if (rDiff) rdramMismatches += 1;
    if (cDiff) cpuMismatches += 1;
    if ((rDiff || cDiff) && firstMismatchFrame < 0) firstMismatchFrame = i;
  }

  const singleTick7FrameRbP95Ms = Number((res.headless.p95Ms * 7 + res.rendered.p95Ms).toFixed(3));
  const g3FitsIn16_67MsBudget = singleTick7FrameRbP95Ms <= 16.67;
  console.log(
    JSON.stringify(
      {
        ok: res.rendered.p95Ms <= 6.0 && g3FitsIn16_67MsBudget && rdramMismatches === 0 && cpuMismatches === 0,
        rom: ROM_PATH,
        framesCompared: TOTAL_FRAMES,
        g4NullVideoBinary: 'core/dist/kn_core_null_video_real.wasm (Node.js, zero WebGL2)',
        g4WebGL2Binary: 'core/dist/kn_core_webgl2.wasm (Chrome Metal OffscreenCanvas Worker)',
        g4RdramHashMismatches: rdramMismatches,
        g4CpuHashMismatches: cpuMismatches,
        g4FirstMismatchFrame: firstMismatchFrame,
        g4NullVideoNodeP50Ms: nullVideo.p50Ms,
        g4NullVideoNodeP95Ms: nullVideo.p95Ms,
        g3DesktopForwardP50Ms: res.rendered.p50Ms,
        g3DesktopForwardP95Ms: res.rendered.p95Ms,
        g3DesktopForwardP99Ms: res.rendered.p99Ms,
        g3DesktopHeadlessReplayP50Ms: res.headless.p50Ms,
        g3DesktopHeadlessReplayP95Ms: res.headless.p95Ms,
        g3SingleTick7FrameRbP95Ms: singleTick7FrameRbP95Ms,
        g3FitsIn16_67MsBudget,
        g9ProdCheckpointHashP50Ms: res.g9.p50Ms,
        g9ProdCheckpointHashP95Ms: res.g9.p95Ms,
        g9ProdCheckpointHashSamples: res.g9.samples,
      },
      null,
      2,
    ),
  );

  assert.equal(
    rdramMismatches,
    0,
    `G4 failed: ${rdramMismatches}/${TOTAL_FRAMES} RDRAM hash mismatches vs independent null-video WASM (first at frame ${firstMismatchFrame})`,
  );
  assert.equal(
    cpuMismatches,
    0,
    `G4 failed: ${cpuMismatches}/${TOTAL_FRAMES} CPU state hash mismatches vs independent null-video WASM (first at frame ${firstMismatchFrame})`,
  );
  assert.ok(res.rendered.p95Ms <= 6.0, `G3 desktop forward p95 exceeded 6.0ms: got ${res.rendered.p95Ms}ms`);
  assert.ok(
    g3FitsIn16_67MsBudget,
    `G3 single-tick 7-frame rollback p95 exceeded 16.67ms frame budget: got ${singleTick7FrameRbP95Ms}ms (forward=${res.rendered.p95Ms}ms + 7*headless=${res.headless.p95Ms}ms); return replayModel choice (single-tick vs amortized) to owner`,
  );
} finally {
  await browser.close();
  server.close();
}
