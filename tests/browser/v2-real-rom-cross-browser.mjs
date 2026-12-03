/**
 * Cross-Browser Real-ROM Floor Gate Runner (ADR v3.1 G1, G7, G11, K4).
 *
 * Runs on Chrome/Chromium (>=140), Firefox (>=145), and WebKit/Safari (>=18.4):
 *  - G1: OffscreenCanvas WebGL2 Worker rendering >= 60 distinct non-black 3D frames with 0% black frames
 *        over the measured active post-boot window
 *  - G7: Hidden-tab Core Worker running real WASM emulation + sending live binary input packets over
 *        WebSocket, measured at the receiver (>= 30 Hz, max inter-packet gap <= 250 ms)
 *  - G11: canvas.captureStream(60) on transferred OffscreenCanvas (and ImageBitmap->2D fallback if direct
 *         unsupported), counting >= 30 distinct non-black decoded <video> images via pixel hashing
 *
 * Strictly fail-closed per K4: fails red if KN_ROM or core/dist/kn_core_webgl2.{mjs,wasm} is missing.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const WORKER_WATCHDOG_MS = Number(process.env.KN_WATCHDOG_MS ?? '90000');

if (BROWSERS.length === 0) {
  console.error('K4 FAIL-CLOSED: KN_BROWSERS must specify at least one browser (chromium, firefox, webkit).');
  process.exit(1);
}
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
    // Track contiguous non-black window so any intermittent black flicker resets the window
    // and enforces G1 maxBlackFramePct === 0 over the active post-boot rendering window.
    let windowHashes = new Set();
    let windowFrames = 0;
    let bestContiguousDistinct = 0;
    let bestContiguousFrames = 0;
    let blackFramesInMeasuredWindow = 0;
    let windowLocked = false;
    let windowPostVerify = 0;
    let lastYieldedHash = -1;
    let yieldedDistinct = 0;

    for (let f = 0; f < maxFrames; f += 1) {
      const rc = mod._kn_host_step_frame(0);
      if (rc !== 0) throw new Error('kn_host_step_frame failed at ' + f + ': ' + rc);
      gl.finish();
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      const nb = countNonBlack(rgba);
      if (nb > 100) {
        const pxHash = fnv1aRgba(rgba);
        windowFrames += 1;
        windowHashes.add(pxHash);
        if (windowHashes.size > bestContiguousDistinct) {
          bestContiguousDistinct = windowHashes.size;
          bestContiguousFrames = windowFrames;
        }
        // Only pace/blit when frame content changes so static boot logos do not exhaust capture budget.
        if (pxHash !== lastYieldedHash && yieldedDistinct < 50) {
          lastYieldedHash = pxHash;
          yieldedDistinct += 1;
          if (blitFallback && typeof canvas.transferToImageBitmap === 'function') {
            const bmp = canvas.transferToImageBitmap();
            self.postMessage({ type: 'blit', bitmap: bmp }, [bmp]);
          }
          await new Promise((r) => setTimeout(r, 16));
        }
        if (windowLocked) {
          windowPostVerify += 1;
        } else if (windowHashes.size >= targetDistinct) {
          windowLocked = true;
        }
      } else if (windowLocked) {
        blackFramesInMeasuredWindow += 1;
      } else {
        // Boot/logo fade before active rendering window: reset contiguous window.
        windowHashes = new Set();
        windowFrames = 0;
      }
      if (windowLocked && windowPostVerify >= 10 && yieldedDistinct >= 50) break;
    }

    mod._kn_host_deinit();
    self.postMessage({
      type: 'done',
      ok: true,
      contiguousNonBlackFrames: bestContiguousFrames,
      distinctNonBlackFrames: bestContiguousDistinct,
      blackFramesInMeasuredWindow,
      blackFramePctInMeasuredWindow:
        bestContiguousFrames > 0
          ? Number(((blackFramesInMeasuredWindow / (bestContiguousFrames + blackFramesInMeasuredWindow)) * 100).toFixed(3))
          : 100,
    });
  } catch (err) {
    self.postMessage({ type: 'done', ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const G7_WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

self.onmessage = async (ev) => {
  const { canvas, wsUrl, durationMs } = ev.data;
  let ws = null;
  let mod = null;
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('G7 OffscreenCanvas WebGL2 unavailable');

    mod = await createCore({ locateFile: (p) => '/core/' + p });
    const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
    mod.GL.makeContextCurrent(handle);

    const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('G7 bootstrap_init failed');
    const romPtr = mod._malloc(romBuf.byteLength);
    mod.HEAPU8.set(romBuf, romPtr);
    const loadRc = mod._kn_host_load_rom(romPtr, romBuf.byteLength);
    mod._free(romPtr);
    if (loadRc !== 0) throw new Error('G7 load_rom failed: ' + loadRc);

    // Warm up 60 frames before hiding the tab so measurement reflects active gameplay load.
    for (let i = 0; i < 60; i += 1) {
      if (mod._kn_host_step_frame(0) !== 0) throw new Error('G7 warmup step failed');
    }

    ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('G7 WebSocket connect timeout')), 10000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('G7 WebSocket connect error')); };
    });

    // Notify main page so Playwright opens the foreground cover tab before measurement starts.
    self.postMessage({ type: 'ready' });
    await new Promise((resolve) => {
      const prev = self.onmessage;
      self.onmessage = (e) => {
        if (e.data && e.data.type === 'start') {
          self.onmessage = prev;
          resolve();
        }
      };
    });

    const start = performance.now();
    let seq = 0;
    const pkt = new Uint8Array(8);
    const view = new DataView(pkt.buffer);

    await new Promise((resolve, reject) => {
      function tick() {
        const now = performance.now();
        if (now - start >= durationMs) {
          resolve();
          return;
        }
        const rc = mod._kn_host_step_frame(0);
        if (rc !== 0) {
          reject(new Error('G7 step failed: ' + rc));
          return;
        }
        seq += 1;
        view.setUint32(0, seq, true);
        view.setUint32(4, Math.floor(now * 1000) >>> 0, true);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(pkt);
        }
        const elapsed = performance.now() - now;
        setTimeout(tick, Math.max(1, 16 - elapsed));
      }
      setTimeout(tick, 16);
    });

    if (ws.readyState === WebSocket.OPEN) ws.close();
    mod._kn_host_deinit();
    self.postMessage({ type: 'done', ok: true, framesStepped: seq });
  } catch (err) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    if (mod) {
      try { mod._kn_host_deinit(); } catch {}
    }
    self.postMessage({ type: 'done', ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Cross-Browser G1/G7/G11</title></head>
  <body>
    <canvas id="c-direct" width="320" height="240"></canvas>
    <canvas id="c-blit" width="320" height="240"></canvas>
    <canvas id="c-g7" width="320" height="240"></canvas>
    <video id="v-cap" muted autoplay playsinline width="320" height="240"></video>
    <script type="module">
      function hashVideoFrame(video, pctx, distinctHashes) {
        if (!pctx || video.readyState < 2) return;
        pctx.drawImage(video, 0, 0, 64, 48);
        const d = pctx.getImageData(0, 0, 64, 48).data;
        let nb = 0;
        let h = 2166136261 >>> 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i] > 4 || d[i + 1] > 4 || d[i + 2] > 4) nb += 1;
          h ^= d[i]; h = Math.imul(h, 16777619) >>> 0;
          h ^= d[i + 1]; h = Math.imul(h, 16777619) >>> 0;
          h ^= d[i + 2]; h = Math.imul(h, 16777619) >>> 0;
        }
        if (nb > 10) distinctHashes.add(h >>> 0);
      }

      async function measureVideoFrames(stream, runPromise) {
        const video = document.getElementById('v-cap');
        const probeCanvas = document.createElement('canvas');
        probeCanvas.width = 64; probeCanvas.height = 48;
        const pctx = probeCanvas.getContext('2d', { willReadFrequently: true });
        const distinctHashes = new Set();
        let stopped = false;

        video.srcObject = stream;
        if (typeof video.requestVideoFrameCallback === 'function') {
          const onFrame = () => {
            hashVideoFrame(video, pctx, distinctHashes);
            if (!stopped) video.requestVideoFrameCallback(onFrame);
          };
          video.requestVideoFrameCallback(onFrame);
        } else {
          const poll = () => {
            hashVideoFrame(video, pctx, distinctHashes);
            if (!stopped) setTimeout(poll, 16);
          };
          setTimeout(poll, 16);
        }
        try { await video.play(); } catch {}
        const result = await runPromise;
        await new Promise((r) => setTimeout(r, 120));
        stopped = true;
        for (const t of stream.getTracks()) t.stop();
        video.srcObject = null;
        return { result, distinctDecodedFrames: distinctHashes.size };
      }

      function withWatchdog(w, watchdogMs, run) {
        return new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            w.terminate();
            resolve({ ok: false, error: 'Wall-clock watchdog timeout (' + watchdogMs + 'ms)' });
          }, watchdogMs);
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            w.terminate();
            resolve(val);
          };
          run(finish);
        });
      }

      globalThis.runG1AndG11Direct = async (maxFrames, targetDistinct, watchdogMs) => {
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
        const w = new Worker('/worker.mjs', { type: 'module' });
        const workerPromise = withWatchdog(w, watchdogMs, (finish) => {
          w.onmessage = (ev) => { if (ev.data.type === 'done') finish(ev.data); };
          w.onerror = (ev) => finish({ ok: false, error: ev.message });
          w.postMessage({ canvas: off, maxFrames, targetDistinct, blitFallback: false }, [off]);
        });
        if (stream) {
          const { result, distinctDecodedFrames } = await measureVideoFrames(stream, workerPromise);
          return { g1: result, g11DirectError: captureError, g11DirectFrames: distinctDecodedFrames };
        }
        const result = await workerPromise;
        return { g1: result, g11DirectError: captureError, g11DirectFrames: 0 };
      };

      globalThis.runG11BlitFallback = async (maxFrames, targetDistinct, watchdogMs) => {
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
        const w = new Worker('/worker.mjs', { type: 'module' });
        const workerPromise = withWatchdog(w, watchdogMs, (finish) => {
          w.onmessage = (ev) => {
            if (ev.data.type === 'blit' && ctx2d) {
              ctx2d.drawImage(ev.data.bitmap, 0, 0);
              ev.data.bitmap.close();
              blitted += 1;
            } else if (ev.data.type === 'done') {
              finish(ev.data);
            }
          };
          w.onerror = (ev) => finish({ ok: false, error: ev.message });
          w.postMessage({ canvas: off, maxFrames, targetDistinct, blitFallback: true }, [off]);
        });
        if (stream) {
          const { result, distinctDecodedFrames } = await measureVideoFrames(stream, workerPromise);
          return { ok: result.ok, blitted, captureError, distinctDecodedFrames };
        }
        const result = await workerPromise;
        return { ok: result.ok, blitted, captureError, distinctDecodedFrames: 0 };
      };

      globalThis.__g7Worker = null;
      globalThis.__g7DonePromise = null;

      globalThis.prepareG7CoreWorker = (wsUrl, durationMs, watchdogMs) => new Promise((resolve) => {
        const off = document.getElementById('c-g7').transferControlToOffscreen();
        const w = new Worker('/g7-worker.mjs', { type: 'module' });
        globalThis.__g7Worker = w;
        let readySettled = false;
        const readyTimer = setTimeout(() => {
          if (readySettled) return;
          readySettled = true;
          w.terminate();
          resolve({ ok: false, error: 'G7 warmup watchdog timeout' });
        }, watchdogMs);
        globalThis.__g7DonePromise = withWatchdog(w, watchdogMs, (finish) => {
          w.onmessage = (ev) => {
            if (ev.data.type === 'ready' && !readySettled) {
              readySettled = true;
              clearTimeout(readyTimer);
              resolve({ ok: true });
            } else if (ev.data.type === 'done') {
              if (!readySettled) {
                readySettled = true;
                clearTimeout(readyTimer);
                resolve(ev.data);
              }
              finish(ev.data);
            }
          };
          w.onerror = (ev) => {
            const errObj = { ok: false, error: ev.message };
            if (!readySettled) {
              readySettled = true;
              clearTimeout(readyTimer);
              resolve(errObj);
            }
            finish(errObj);
          };
          w.postMessage({ canvas: off, wsUrl, durationMs }, [off]);
        });
      });

      globalThis.runPreparedG7CoreWorker = () => {
        if (!globalThis.__g7Worker || !globalThis.__g7DonePromise) {
          return Promise.resolve({ ok: false, error: 'G7 worker not prepared' });
        }
        globalThis.__g7Worker.postMessage({ type: 'start' });
        return globalThis.__g7DonePromise;
      };
    </script>
  </body>
</html>`;

// Receiver-side WebSocket arrival timestamps per active browser G7 measurement window.
let g7ArrivalTimestamps = [];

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

// Minimal RFC 6455 WebSocket receiver so G7 measures genuine end-to-end input packets leaving the hidden tab.
server.on('upgrade', (req, socket) => {
  if (req.url !== '/g7-ws') {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const total = off + (masked ? 4 : 0) + len;
      if (buf.length < total) return;
      buf = buf.subarray(total);
      if (opcode === 0x08) {
        socket.end();
        return;
      }
      if (opcode === 0x02 || opcode === 0x01) {
        g7ArrivalTimestamps.push(performance.now());
      }
    }
  });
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
  if (name === 'firefox') return firefox.launch({ headless: true });
  if (name === 'webkit') return webkit.launch({ headless: true });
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
        ([mf, td, wd]) => globalThis.runG1AndG11Direct(mf, td, wd),
        [MAX_FRAMES, TARGET_DISTINCT, WORKER_WATCHDOG_MS],
      );

      // 2. G11 fallback blit if direct captureStream failed or yielded < 30 distinct decoded images
      let fallback = null;
      if (direct.g11DirectError !== null || direct.g11DirectFrames < 30) {
        fallback = await page.evaluate(
          ([mf, td, wd]) => globalThis.runG11BlitFallback(mf, td, wd),
          [MAX_FRAMES, TARGET_DISTINCT, WORKER_WATCHDOG_MS],
        );
      }

      // 3. G7 hidden-tab Core Worker emulation + live WebSocket input transport measured at receiver
      g7ArrivalTimestamps = [];
      const prep = await page.evaluate(
        ([wsUrl, dur, wd]) => globalThis.prepareG7CoreWorker(wsUrl, dur, wd),
        [`ws://127.0.0.1:${port}/g7-ws`, 2500, WORKER_WATCHDOG_MS],
      );
      let g7WorkerResult = prep;
      let windowStartMs = 0;
      let windowEndMs = 0;
      if (prep.ok) {
        const coverPage = await context.newPage();
        await coverPage.setContent('<h1>Foreground Cover Tab</h1>');
        await coverPage.bringToFront();
        windowStartMs = performance.now();
        g7WorkerResult = await page.evaluate(() => globalThis.runPreparedG7CoreWorker());
        windowEndMs = performance.now();
        await coverPage.close();
      }
      let maxGapMs = Infinity;
      let hz = 0;
      const totalWindowSec = windowEndMs > windowStartMs ? (windowEndMs - windowStartMs) / 1000 : 0;
      if (g7ArrivalTimestamps.length >= 2 && totalWindowSec > 0) {
        const firstGap = Math.max(0, g7ArrivalTimestamps[0] - windowStartMs);
        const lastGap = Math.max(0, windowEndMs - g7ArrivalTimestamps[g7ArrivalTimestamps.length - 1]);
        maxGapMs = Math.max(firstGap, lastGap);
        for (let i = 1; i < g7ArrivalTimestamps.length; i += 1) {
          const g = g7ArrivalTimestamps[i] - g7ArrivalTimestamps[i - 1];
          if (g > maxGapMs) maxGapMs = g;
        }
        hz = g7ArrivalTimestamps.length / totalWindowSec;
      }
      const g7 = {
        ok: Boolean(g7WorkerResult.ok),
        framesStepped: g7WorkerResult.framesStepped ?? 0,
        receivedPackets: g7ArrivalTimestamps.length,
        hz: Number(hz.toFixed(2)),
        maxGapMs: Number.isFinite(maxGapMs) ? Number(maxGapMs.toFixed(2)) : -1,
        error: g7WorkerResult.error ?? null,
      };

      const g1Pass =
        direct.g1.ok === true &&
        direct.g1.distinctNonBlackFrames >= TARGET_DISTINCT &&
        direct.g1.blackFramesInMeasuredWindow === 0;
      const g7Pass = g7.ok && g7.receivedPackets >= 60 && g7.hz >= 30 && g7.maxGapMs >= 0 && g7.maxGapMs <= 250;
      const g11Mode =
        direct.g1.ok === true && direct.g11DirectError === null && direct.g11DirectFrames >= 30
          ? 'direct'
          : fallback && fallback.ok === true && fallback.captureError === null && fallback.distinctDecodedFrames >= 30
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
        g11DirectDistinctFrames: direct.g11DirectFrames,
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
