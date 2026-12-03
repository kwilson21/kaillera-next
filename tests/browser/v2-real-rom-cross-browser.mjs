/**
 * Cross-Browser Real-ROM Floor Gate Runner (ADR v3.1 G1, G7, G11, K4).
 *
 * Runs on Chrome/Chromium (>=140), Firefox (>=145), and WebKit/Safari (>=18.4):
 *  - G1: OffscreenCanvas WebGL2 Worker rendering >= 60 distinct non-black 3D frames
 *  - G7: Hidden-tab Worker pacing cadence (>= 30 Hz, max gap <= 250 ms)
 *  - G11: canvas.captureStream(60) on transferred OffscreenCanvas (and ImageBitmap->2D fallback if direct unsupported)
 *
 * Strictly fail-closed per K4: fails red if KN_ROM or core/dist/kn_core_webgl2.{mjs,wasm} is missing.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ROM_PATH = process.env.KN_ROM ?? '';
const BROWSERS = (process.env.KN_BROWSERS ?? 'chromium,firefox,webkit')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MAX_FRAMES = Number(process.env.KN_G1_MAX_FRAMES ?? '900');
const TARGET_DISTINCT = Number(process.env.KN_G1_MIN_DISTINCT ?? '60');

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

function fnv1aRgba(bytes) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i += 4) {
    h ^= bytes[i]; h = Math.imul(h, 16777619) >>> 0;
    h ^= bytes[i + 1]; h = Math.imul(h, 16777619) >>> 0;
    h ^= bytes[i + 2]; h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function countNonBlack(rgba) {
  let n = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] > 4 || rgba[i + 1] > 4 || rgba[i + 2] > 4) n += 1;
  }
  return n;
}

self.onmessage = async (ev) => {
  const { canvas, maxFrames, targetDistinct, blitFallback } = ev.data;
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('OffscreenCanvas WebGL2 context returned null');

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

    const rgba = new Uint8Array(canvas.width * canvas.height * 4);
    const distinctHashes = new Set();
    let nonBlackFrames = 0;
    let blackAfterFirstRender = 0;
    let yielded = 0;

    for (let f = 0; f < maxFrames; f += 1) {
      const rc = mod._kn_host_step_frame(0);
      if (rc !== 0) throw new Error('kn_host_step_frame failed at ' + f + ': ' + rc);
      gl.finish();
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      const nb = countNonBlack(rgba);
      if (nb > 100) {
        nonBlackFrames += 1;
        distinctHashes.add(fnv1aRgba(rgba));
        if (blitFallback && typeof canvas.transferToImageBitmap === 'function' && yielded < 50) {
          const bmp = canvas.transferToImageBitmap();
          self.postMessage({ type: 'blit', bitmap: bmp }, [bmp]);
        }
        if (yielded < 50) {
          yielded += 1;
          await new Promise((r) => setTimeout(r, 16));
        }
      } else if (nonBlackFrames > 0) {
        blackAfterFirstRender += 1;
      }
      if (distinctHashes.size >= targetDistinct && yielded >= 50) break;
    }

    mod._kn_host_deinit();
    self.postMessage({
      type: 'done',
      ok: true,
      nonBlackFrames,
      distinctNonBlackFrames: distinctHashes.size,
      blackAfterFirstRender,
    });
  } catch (err) {
    self.postMessage({ type: 'done', ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const G7_WORKER_JS = `
self.onmessage = (ev) => {
  const durationMs = ev.data.durationMs || 2500;
  const stamps = [];
  const start = performance.now();
  function tick() {
    const now = performance.now();
    stamps.push(now);
    if (now - start >= durationMs) {
      let maxGapMs = 0;
      for (let i = 1; i < stamps.length; i += 1) {
        const g = stamps[i] - stamps[i - 1];
        if (g > maxGapMs) maxGapMs = g;
      }
      const elapsedSec = (stamps[stamps.length - 1] - stamps[0]) / 1000;
      const hz = elapsedSec > 0 ? (stamps.length - 1) / elapsedSec : 0;
      self.postMessage({ ticks: stamps.length, hz: Number(hz.toFixed(2)), maxGapMs: Number(maxGapMs.toFixed(2)) });
      return;
    }
    setTimeout(tick, 16);
  }
  setTimeout(tick, 16);
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Cross-Browser G1/G7/G11</title></head>
  <body>
    <canvas id="c-direct" width="320" height="240"></canvas>
    <canvas id="c-blit" width="320" height="240"></canvas>
    <video id="v-cap" muted autoplay playsinline width="320" height="240"></video>
    <script type="module">
      async function measureVideoFrames(stream, runPromise) {
        const video = document.getElementById('v-cap');
        let frames = 0;
        let rafStops = false;
        video.srcObject = stream;
        if (typeof video.requestVideoFrameCallback === 'function') {
          const onFrame = () => {
            frames += 1;
            if (!rafStops) video.requestVideoFrameCallback(onFrame);
          };
          video.requestVideoFrameCallback(onFrame);
        } else {
          // Fallback for browsers without requestVideoFrameCallback: count distinct 2D readbacks from <video>
          const probeCanvas = document.createElement('canvas');
          probeCanvas.width = 64; probeCanvas.height = 48;
          const pctx = probeCanvas.getContext('2d', { willReadFrequently: true });
          let prevSig = '';
          const poll = () => {
            if (video.readyState >= 2 && pctx) {
              pctx.drawImage(video, 0, 0, 64, 48);
              const d = pctx.getImageData(0, 0, 64, 48).data;
              let sig = 0;
              for (let i = 0; i < d.length; i += 64) sig = ((sig * 31) ^ d[i] ^ d[i + 1] ^ d[i + 2]) >>> 0;
              if (sig !== 0 && String(sig) !== prevSig) {
                prevSig = String(sig);
                frames += 1;
              }
            }
            if (!rafStops) setTimeout(poll, 16);
          };
          setTimeout(poll, 16);
        }
        try { await video.play(); } catch {}
        const result = await runPromise;
        await new Promise((r) => setTimeout(r, 120));
        rafStops = true;
        for (const t of stream.getTracks()) t.stop();
        video.srcObject = null;
        return { result, capturedVideoFrames: frames };
      }

      globalThis.runG1AndG11Direct = async (maxFrames, targetDistinct) => {
        const canvas = document.getElementById('c-direct');
        const off = canvas.transferControlToOffscreen();
        let stream = null;
        let captureError = null;
        try {
          if (typeof canvas.captureStream !== 'function') throw new Error('captureStream unavailable');
          stream = canvas.captureStream(60);
        } catch (e) {
          captureError = String(e);
        }
        const workerPromise = new Promise((resolve) => {
          const w = new Worker('/worker.mjs', { type: 'module' });
          w.onmessage = (ev) => { if (ev.data.type === 'done') { w.terminate(); resolve(ev.data); } };
          w.onerror = (ev) => { w.terminate(); resolve({ ok: false, error: ev.message }); };
          w.postMessage({ canvas: off, maxFrames, targetDistinct, blitFallback: false }, [off]);
        });
        if (stream) {
          const { result, capturedVideoFrames } = await measureVideoFrames(stream, workerPromise);
          return { g1: result, g11DirectError: captureError, g11DirectFrames: capturedVideoFrames };
        }
        const result = await workerPromise;
        return { g1: result, g11DirectError: captureError, g11DirectFrames: 0 };
      };

      globalThis.runG11BlitFallback = async (maxFrames, targetDistinct) => {
        const visible = document.getElementById('c-blit');
        const ctx2d = visible.getContext('2d');
        const off = new OffscreenCanvas(320, 240);
        let stream = null;
        let captureError = null;
        try {
          if (typeof visible.captureStream !== 'function') throw new Error('captureStream unavailable');
          stream = visible.captureStream(60);
        } catch (e) {
          captureError = String(e);
        }
        let blitted = 0;
        const workerPromise = new Promise((resolve) => {
          const w = new Worker('/worker.mjs', { type: 'module' });
          w.onmessage = (ev) => {
            if (ev.data.type === 'blit' && ctx2d) {
              ctx2d.drawImage(ev.data.bitmap, 0, 0);
              ev.data.bitmap.close();
              blitted += 1;
            } else if (ev.data.type === 'done') {
              w.terminate();
              resolve(ev.data);
            }
          };
          w.onerror = (ev) => { w.terminate(); resolve({ ok: false, error: ev.message }); };
          w.postMessage({ canvas: off, maxFrames, targetDistinct, blitFallback: true }, [off]);
        });
        if (stream) {
          const { result, capturedVideoFrames } = await measureVideoFrames(stream, workerPromise);
          return { ok: result.ok, blitted, captureError, capturedVideoFrames };
        }
        const result = await workerPromise;
        return { ok: result.ok, blitted, captureError, capturedVideoFrames: 0 };
      };

      globalThis.startG7Worker = (durationMs) => new Promise((resolve) => {
        const w = new Worker('/g7-worker.mjs');
        w.onmessage = (ev) => { w.terminate(); resolve(ev.data); };
        w.postMessage({ durationMs });
      });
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
  } else if (req.url === '/g7-worker.mjs') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(G7_WORKER_JS);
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

async function launchBrowser(name) {
  if (name === 'chromium') {
    const opts = { headless: true, args: ['--use-gl=angle', '--use-angle=metal', '--enable-webgl'] };
    if (process.env.KN_CHROME_CHANNEL) {
      opts.channel = process.env.KN_CHROME_CHANNEL;
    } else if (process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app')) {
      opts.channel = 'chrome';
    }
    return chromium.launch(opts);
  }
  if (name === 'firefox') {
    return firefox.launch({ headless: true });
  }
  if (name === 'webkit') {
    return webkit.launch({ headless: true });
  }
  throw new Error(`Unsupported browser: ${name}`);
}

const report = { rom: ROM_PATH, browsers: {} };
let allPassed = true;

try {
  for (const name of BROWSERS) {
    const browser = await launchBrowser(name);
    const version = browser.version();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });

      // 1. G1 + G11 direct captureStream
      const direct = await page.evaluate(
        ([mf, td]) => globalThis.runG1AndG11Direct(mf, td),
        [MAX_FRAMES, TARGET_DISTINCT],
      );

      // 2. G11 fallback blit if direct captureStream failed or yielded < 30 frames
      let fallback = null;
      if (direct.g11DirectError !== null || direct.g11DirectFrames < 30) {
        fallback = await page.evaluate(
          ([mf, td]) => globalThis.runG11BlitFallback(mf, td),
          [MAX_FRAMES, TARGET_DISTINCT],
        );
      }

      // 3. G7 hidden-tab Worker pacing (open foreground tab to hide main page)
      const g7Promise = page.evaluate(() => globalThis.startG7Worker(2500));
      const coverPage = await context.newPage();
      await coverPage.setContent('<h1>Foreground Cover Tab</h1>');
      await coverPage.bringToFront();
      const g7 = await g7Promise;
      await coverPage.close();

      const g1Pass =
        direct.g1.ok === true &&
        direct.g1.distinctNonBlackFrames >= TARGET_DISTINCT &&
        direct.g1.nonBlackFrames >= TARGET_DISTINCT;
      const g7Pass = g7.hz >= 30 && g7.maxGapMs <= 250;
      const g11Mode =
        direct.g11DirectError === null && direct.g11DirectFrames >= 30
          ? 'direct'
          : fallback && fallback.captureError === null && fallback.capturedVideoFrames >= 30
            ? 'fallback-blit'
            : 'fail';
      const g11Pass = g11Mode !== 'fail';

      if (!g1Pass || !g7Pass || !g11Pass) allPassed = false;
      report.browsers[name] = {
        version,
        g1Pass,
        g1: direct.g1,
        g7Pass,
        g7,
        g11Pass,
        g11Mode,
        g11DirectFrames: direct.g11DirectFrames,
        g11DirectError: direct.g11DirectError,
        g11Fallback: fallback,
      };
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
}

console.log(JSON.stringify(report, null, 2));
assert.equal(allPassed, true, 'One or more cross-browser floor gates (G1/G7/G11) failed — see JSON output above');
