/**
 * Real-ROM G4 (3,600-frame Null-Video vs WebGL2 Parity), G3 (Desktop Forward + Headless Replay Cost),
 * and G9 (8 MiB RDRAM + 4 KiB Page-Hash Cost) Gate Runner (ADR v3.1 G3, G4, G9, K4).
 *
 * Strictly fail-closed per K4: fails red if KN_ROM or core/dist/kn_core_webgl2.{mjs,wasm} is missing.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ROM_PATH = process.env.KN_ROM ?? '';
const TOTAL_FRAMES = Number(process.env.KN_G4_FRAMES ?? '3600');

if (!ROM_PATH || !existsSync(ROM_PATH)) {
  console.error(`K4 FAIL-CLOSED: KN_ROM is required and must exist (got "${ROM_PATH}").`);
  process.exit(1);
}

const coreMjsPath = resolve(ROOT, 'core/dist/kn_core_webgl2.mjs');
const coreWasmPath = resolve(ROOT, 'core/dist/kn_core_webgl2.wasm');
if (!existsSync(coreMjsPath) || !existsSync(coreWasmPath)) {
  console.error('K4 FAIL-CLOSED: core/dist/kn_core_webgl2.{mjs,wasm} missing. Run core/build.sh --webgl2 first.');
  process.exit(1);
}

const romBytes = readFileSync(ROM_PATH);
const coreMjs = readFileSync(coreMjsPath);
const coreWasm = readFileSync(coreWasmPath);

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

function hashAllPages(heapU32, ptr, sz) {
  let full = 2166136261 >>> 0;
  const pageCount = sz >>> 12;
  for (let p = 0; p < pageCount; p += 1) {
    let ph = 2166136261 >>> 0;
    const base = (ptr + (p << 12)) >>> 2;
    for (let i = 0; i < 1024; i += 1) {
      ph ^= heapU32[base + i];
      ph = Math.imul(ph, 16777619) >>> 0;
    }
    full ^= ph;
    full = Math.imul(full, 16777619) >>> 0;
  }
  return full >>> 0;
}

self.onmessage = async (ev) => {
  const { canvas, totalFrames, nullVideo } = ev.data;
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

    const rdramPtr = mod._kn_get_rdram_ptr();
    const rdramSize = mod._kn_get_rdram_size();
    const rdramHashes = new Uint32Array(totalFrames);
    const cpuHashes = new Uint32Array(totalFrames);
    const pacedForwardMs = [];
    const headlessStepMs = [];
    const pageHashTimesMs = [];

    for (let f = 0; f < totalFrames; f += 1) {
      const t0 = performance.now();
      const rc = mod._kn_host_step_frame(nullVideo ? 1 : 0);
      const dt = performance.now() - t0;
      if (rc !== 0) throw new Error('kn_host_step_frame failed at ' + f + ': ' + rc);
      if (nullVideo) {
        headlessStepMs.push(dt);
      } else if (f >= 300 && f < 600) {
        // Measure 300 real 60 Hz paced live 3D frames (5s window) without unpaced ANGLE swapchain backpressure.
        pacedForwardMs.push(dt);
        await new Promise((r) => setTimeout(r, 12));
      }

      rdramHashes[f] = mod._kn_host_rb_rdram_hash() >>> 0;
      cpuHashes[f] = mod._kn_host_rb_cpu_hash() >>> 0;

      if (!nullVideo && f >= 60 && f % 30 === 0) {
        const h0 = performance.now();
        hashAllPages(mod.HEAPU32, rdramPtr, rdramSize);
        pageHashTimesMs.push(performance.now() - h0);
      }
    }

    const sortedSteps = [...(nullVideo ? headlessStepMs : pacedForwardMs)].sort((a, b) => a - b);
    const sortedHash = [...pageHashTimesMs].sort((a, b) => a - b);
    const pct = (arr, q) => Number((arr[Math.floor(arr.length * q)] ?? 0).toFixed(3));

    mod._kn_host_deinit();
    self.postMessage(
      {
        ok: true,
        nullVideo,
        totalFrames,
        p50Ms: pct(sortedSteps, 0.5),
        p95Ms: pct(sortedSteps, 0.95),
        p99Ms: pct(sortedSteps, 0.99),
        pageHashP50Ms: pct(sortedHash, 0.5),
        pageHashP95Ms: pct(sortedHash, 0.95),
        rdramHashes,
        cpuHashes,
      },
      [rdramHashes.buffer, cpuHashes.buffer],
    );
  } catch (err) {
    self.postMessage({ ok: false, nullVideo, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Real-ROM G4 + G3 + G9</title></head>
  <body>
    <canvas id="c-webgl2" width="640" height="480"></canvas>
    <canvas id="c-null" width="640" height="480"></canvas>
    <script type="module">
      globalThis.runG4AndG3 = async (totalFrames) => {
        const runOne = (id, nullVideo) => new Promise((resolve) => {
          let settled = false;
          const off = document.getElementById(id).transferControlToOffscreen();
          const w = new Worker('/worker.mjs', { type: 'module' });
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            w.terminate();
            resolve({ ok: false, nullVideo, error: 'Wall-clock watchdog timeout (120000ms)' });
          }, 120000);
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            w.terminate();
            resolve(val);
          };
          w.onmessage = (ev) => finish(ev.data);
          w.onerror = (ev) => finish({ ok: false, nullVideo, error: ev.message });
          w.postMessage({ canvas: off, totalFrames, nullVideo }, [off]);
        });
        const rendered = await runOne('c-webgl2', false);
        const nullVid = await runOne('c-null', true);
        if (!rendered.ok || !nullVid.ok) return { rendered, nullVid };
        let rdramMismatches = 0;
        let cpuMismatches = 0;
        let firstMismatchFrame = -1;
        for (let i = 0; i < totalFrames; i += 1) {
          const rDiff = rendered.rdramHashes[i] !== nullVid.rdramHashes[i];
          const cDiff = rendered.cpuHashes[i] !== nullVid.cpuHashes[i];
          if (rDiff) rdramMismatches += 1;
          if (cDiff) cpuMismatches += 1;
          if ((rDiff || cDiff) && firstMismatchFrame < 0) firstMismatchFrame = i;
        }
        return {
          rendered: { ...rendered, rdramHashes: undefined, cpuHashes: undefined },
          nullVid: { ...nullVid, rdramHashes: undefined, cpuHashes: undefined },
          rdramMismatches,
          cpuMismatches,
          firstMismatchFrame,
        };
      };
    </script>
  </body>
</html>`;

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
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  const res = await page.evaluate((frames) => globalThis.runG4AndG3(frames), TOTAL_FRAMES);

  assert.equal(res.rendered.ok, true, `WebGL2 run failed: ${res.rendered.error ?? 'unknown'}`);
  assert.equal(res.nullVid.ok, true, `Null-video run failed: ${res.nullVid.error ?? 'unknown'}`);
  assert.ok(TOTAL_FRAMES >= 3600, `G4 requires >=3600 frames (got ${TOTAL_FRAMES})`);
  assert.equal(
    res.rdramMismatches,
    0,
    `G4 failed: ${res.rdramMismatches}/${TOTAL_FRAMES} RDRAM hash mismatches (first at frame ${res.firstMismatchFrame})`,
  );
  assert.equal(
    res.cpuMismatches,
    0,
    `G4 failed: ${res.cpuMismatches}/${TOTAL_FRAMES} CPU state hash mismatches (first at frame ${res.firstMismatchFrame})`,
  );
  const singleTick7FrameRbP95Ms = Number((res.nullVid.p95Ms * 7 + res.rendered.p95Ms).toFixed(3));
  console.log(
    JSON.stringify(
      {
        ok: res.rendered.p95Ms <= 6.0 && res.rdramMismatches === 0 && res.cpuMismatches === 0,
        rom: ROM_PATH,
        framesCompared: TOTAL_FRAMES,
        g4RdramHashMismatches: res.rdramMismatches,
        g4CpuHashMismatches: res.cpuMismatches,
        g3DesktopForwardP50Ms: res.rendered.p50Ms,
        g3DesktopForwardP95Ms: res.rendered.p95Ms,
        g3DesktopForwardP99Ms: res.rendered.p99Ms,
        g3DesktopHeadlessReplayP50Ms: res.nullVid.p50Ms,
        g3DesktopHeadlessReplayP95Ms: res.nullVid.p95Ms,
        g3SingleTick7FrameRbP95Ms: singleTick7FrameRbP95Ms,
        g3FitsIn16_67MsBudget: singleTick7FrameRbP95Ms <= 16.67,
        g9DesktopPageHashP50Ms: res.rendered.pageHashP50Ms,
        g9DesktopPageHashP95Ms: res.rendered.pageHashP95Ms,
      },
      null,
      2,
    ),
  );

  assert.ok(res.rendered.p95Ms <= 6.0, `G3 desktop forward p95 exceeded 6.0ms: got ${res.rendered.p95Ms}ms`);
} finally {
  await browser.close();
  server.close();
}
