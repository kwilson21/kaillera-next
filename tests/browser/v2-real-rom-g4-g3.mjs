/**
 * Real-ROM G4 (3,600-frame Independent Null-Video WASM vs WebGL2 Rendered Parity),
 * G3 (Desktop 60 Hz Paced Forward + Forced 7-Frame Rollback via production `kn_rb_step`),
 * and G9 (Production WASM `kn_rb_sample_confirmed_hash` / `kn_page_hash_sample` Cost) Runner.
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

    const pct = (arr, q) => {
      const s = [...arr].sort((a, b) => a - b);
      return Number((s[Math.floor(s.length * q)] ?? 0).toFixed(3));
    };

    if (mode === 'g3-g9-rb-bench') {
      // Measure G3 forward frames, forced 7-frame single-tick rollbacks, and G9 checkpoint hashing
      // ALL through the full production kn_rb_step path (including save_ring_slot, restore_ring_slot,
      // telemetry sampling, and kn_rb_sample_confirmed_hash -> kn_page_hash_sample).
      if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('kn_host_rb_init failed');
      const forwardRbMs = [];
      const sevenFrameRbMs = [];
      const prodHashMs = [];

      // Phase A: 240-frame warmup past N64 boot logo with confirmed inputs (0 rollbacks).
      for (let f = 0; f < 240; f += 1) {
        mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
        if (mod._kn_host_rb_step(0, 0, 0, 0, 0) < 0) throw new Error('G3 warmup rb_step failed at ' + f);
      }

      // Phase B: 240 real 60 Hz paced live forward frames through kn_rb_step + G9 checkpoint sampling.
      for (let f = 240; f < 480; f += 1) {
        mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
        const t0 = performance.now();
        const rc = mod._kn_host_rb_step(0, 0, 0, 0, 0);
        forwardRbMs.push(performance.now() - t0);
        if (rc < 0) throw new Error('G3 forward rb_step failed at ' + f + ': ' + rc);
        if (f % 10 === 0) {
          const h0 = performance.now();
          const h = mod._kn_host_rb_sample_confirmed_hash(f + 1);
          prodHashMs.push(performance.now() - h0);
          if (h === 0) throw new Error('G9 sample_confirmed_hash returned 0 at frame ' + (f + 1));
        }
        await new Promise((r) => setTimeout(r, 12));
      }

      // Phase C: 40 forced 7-frame single-tick rollback bursts through production kn_rb_step
      // (restore slot f-7 + 7 headless replays with 7 ring saves + 1 live frame with 1 ring save).
      let cur = 480;
      for (let burst = 0; burst < 40; burst += 1) {
        const mispredictFrame = cur;
        for (let j = 0; j < 7; j += 1) {
          const rc = mod._kn_host_rb_step(0, 0, 0, 0, 0);
          if (rc < 0) throw new Error('G3 spec step failed at ' + (cur + j) + ': ' + rc);
        }
        cur += 7;
        const lx = ((burst % 2) === 0 ? 50 : -50);
        for (let j = 0; j < 7; j += 1) {
          mod._kn_host_rb_feed(1, mispredictFrame + j, 0, lx, 0, 0, 0);
        }
        mod._kn_host_rb_feed(1, cur, 0, lx, 0, 0, 0);
        const rbBefore = mod._kn_host_rb_get_rollbacks();
        const rfBefore = mod._kn_host_rb_get_replay_frames();
        const t0 = performance.now();
        const rc = mod._kn_host_rb_step(0, 0, 0, 0, 0);
        sevenFrameRbMs.push(performance.now() - t0);
        if (rc < 0) throw new Error('G3 7-frame rollback rb_step failed at ' + cur + ': ' + rc);
        if (mod._kn_host_rb_get_rollbacks() !== rbBefore + 1 || mod._kn_host_rb_get_replay_frames() - rfBefore !== 7) {
          throw new Error(
            'G3 expected exact depth-7 rollback at burst ' +
              burst +
              ' (got rbDelta=' +
              (mod._kn_host_rb_get_rollbacks() - rbBefore) +
              ', rfDelta=' +
              (mod._kn_host_rb_get_replay_frames() - rfBefore) +
              ')',
          );
        }
        cur += 1;
        await new Promise((r) => setTimeout(r, 12));
      }

      mod._kn_host_rb_destroy();
      mod._kn_host_deinit();
      self.postMessage({
        ok: true,
        mode,
        forwardP50Ms: pct(forwardRbMs, 0.5),
        forwardP95Ms: pct(forwardRbMs, 0.95),
        forwardP99Ms: pct(forwardRbMs, 0.99),
        sevenFrameRbP50Ms: pct(sevenFrameRbMs, 0.5),
        sevenFrameRbP95Ms: pct(sevenFrameRbMs, 0.95),
        sevenFrameRbSamples: sevenFrameRbMs.length,
        prodHashP50Ms: pct(prodHashMs, 0.5),
        prodHashP95Ms: pct(prodHashMs, 0.95),
        prodHashSamples: prodHashMs.length,
      });
      return;
    }

    // Mode 'g4-rendered': run full 3,600 frames via WebGL2 GLideN64 and capture RDRAM + CPU hashes.
    const rdramHashes = new Uint32Array(totalFrames);
    const cpuHashes = new Uint32Array(totalFrames);
    for (let f = 0; f < totalFrames; f += 1) {
      const rc = mod._kn_host_step_frame(0);
      if (rc !== 0) throw new Error('kn_host_step_frame failed at ' + f + ': ' + rc);
      rdramHashes[f] = mod._kn_host_rb_rdram_hash() >>> 0;
      cpuHashes[f] = mod._kn_host_rb_cpu_hash() >>> 0;
    }
    mod._kn_host_deinit();
    self.postMessage(
      { ok: true, mode, totalFrames, rdramHashes, cpuHashes },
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
    <canvas id="c-g4" width="640" height="480"></canvas>
    <canvas id="c-g3" width="640" height="480"></canvas>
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
        const g4 = await runOne('c-g4', 'g4-rendered');
        const g3g9 = await runOne('c-g3', 'g3-g9-rb-bench');
        return {
          g4: g4.ok
            ? { ...g4, rdramHashes: Array.from(g4.rdramHashes), cpuHashes: Array.from(g4.cpuHashes) }
            : g4,
          g3g9,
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

  // 2. Full WebGL2 GLideN64 browser Worker target + production kn_rb_step G3/G9 benchmark.
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  const res = await page.evaluate(
    ([frames, wd]) => globalThis.runWebGL2Bench(frames, wd),
    [TOTAL_FRAMES, WORKER_WATCHDOG_MS],
  );

  assert.equal(res.g4.ok, true, `G4 WebGL2 run failed: ${res.g4.error ?? 'unknown'}`);
  assert.equal(res.g3g9.ok, true, `G3/G9 kn_rb_step benchmark failed: ${res.g3g9.error ?? 'unknown'}`);
  assert.ok(TOTAL_FRAMES >= 3600, `G4 requires >=3600 frames (got ${TOTAL_FRAMES})`);

  let rdramMismatches = 0;
  let cpuMismatches = 0;
  let firstMismatchFrame = -1;
  for (let i = 0; i < TOTAL_FRAMES; i += 1) {
    const rDiff = res.g4.rdramHashes[i] >>> 0 !== nullVideo.rdramHashes[i] >>> 0;
    const cDiff = res.g4.cpuHashes[i] >>> 0 !== nullVideo.cpuHashes[i] >>> 0;
    if (rDiff) rdramMismatches += 1;
    if (cDiff) cpuMismatches += 1;
    if ((rDiff || cDiff) && firstMismatchFrame < 0) firstMismatchFrame = i;
  }

  const g3ForwardPass = res.g3g9.forwardP95Ms <= 6.0;
  const g3FitsIn16_67MsBudget = res.g3g9.sevenFrameRbP95Ms <= 16.67;
  console.log(
    JSON.stringify(
      {
        ok: g3ForwardPass && g3FitsIn16_67MsBudget && rdramMismatches === 0 && cpuMismatches === 0,
        rom: ROM_PATH,
        framesCompared: TOTAL_FRAMES,
        g4NullVideoBinary: 'core/dist/kn_core_null_video_real.wasm (Node.js, zero WebGL2)',
        g4WebGL2Binary: 'core/dist/kn_core_webgl2.wasm (Chrome Metal OffscreenCanvas Worker)',
        g4RdramHashMismatches: rdramMismatches,
        g4CpuHashMismatches: cpuMismatches,
        g4FirstMismatchFrame: firstMismatchFrame,
        g4NullVideoNodeP50Ms: nullVideo.p50Ms,
        g4NullVideoNodeP95Ms: nullVideo.p95Ms,
        g3RbForwardP50Ms: res.g3g9.forwardP50Ms,
        g3RbForwardP95Ms: res.g3g9.forwardP95Ms,
        g3RbForwardP99Ms: res.g3g9.forwardP99Ms,
        g3Rb7FrameSingleTickP50Ms: res.g3g9.sevenFrameRbP50Ms,
        g3Rb7FrameSingleTickP95Ms: res.g3g9.sevenFrameRbP95Ms,
        g3Rb7FrameSamples: res.g3g9.sevenFrameRbSamples,
        g3FitsIn16_67MsBudget,
        g9ProdCheckpointHashP50Ms: res.g3g9.prodHashP50Ms,
        g9ProdCheckpointHashP95Ms: res.g3g9.prodHashP95Ms,
        g9ProdCheckpointHashSamples: res.g3g9.prodHashSamples,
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
  assert.ok(g3ForwardPass, `G3 desktop forward kn_rb_step p95 exceeded 6.0ms: got ${res.g3g9.forwardP95Ms}ms`);
  assert.ok(
    g3FitsIn16_67MsBudget,
    `G3 single-tick 7-frame kn_rb_step rollback p95 exceeded 16.67ms frame budget: got ${res.g3g9.sevenFrameRbP95Ms}ms; return replayModel choice (single-tick vs amortized) to owner`,
  );
} finally {
  await browser.close();
  server.close();
}
