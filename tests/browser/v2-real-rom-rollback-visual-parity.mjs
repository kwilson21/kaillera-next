/**
 * Real-ROM Phase 1A WebGL2 OffscreenCanvas Gate Runner (ADR v3.1 G1, G3, G5, G11, K4).
 *
 * Strictly fail-closed per K4: fails red if neither KN_ROM (path) nor KN_ROM_URL is set (or it cannot be
 * read), or core/dist/kn_core_webgl2.{mjs,wasm} is missing — never skips green. Run locally on Mac ROM Runner after `core/build.sh --webgl2`:
 *
 *   KN_ROM=/path/to/ssb64-us.z64 node tests/browser/v2-real-rom-rollback-visual-parity.mjs   # or KN_ROM_URL=https://…
 */
import assert from 'node:assert/strict';
import {
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  loadCoreDist,
  loadRomBytes,
  startGateServer,
} from './lib-gate-common.mjs';

const TOTAL_FRAMES = Number(process.env.KN_FRAMES ?? '1600');
const ROLLBACK_LATENCY = Number(process.env.KN_RB_LATENCY ?? '3');
const MIN_DISTINCT_FRAMES = Number(process.env.KN_MIN_DISTINCT_FRAMES ?? '300');
const MIN_ROLLBACKS = Number(process.env.KN_MIN_ROLLBACKS ?? '1000');
const EARLY_VIDEO = process.env.KN_EARLY_VIDEO === '1' || process.env.KN_EARLY_VIDEO === 'true';

// Fail-closed (K4): a missing ROM or core/dist exits 1 inside these helpers.
const { bytes: romBytes, source: ROM_PATH } = await loadRomBytes();
const { mjs: coreMjs, wasm: coreWasm } = loadCoreDist();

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

function scriptedInput(slot, frame) {
  if (slot === 0) {
    return { buttons: 0, lx: ((frame * 13) % 121) - 60, ly: ((frame * 7) % 101) - 50, cx: 0, cy: 0 };
  }
  return { buttons: 0, lx: (((frame * 23) + 19) % 141) - 70, ly: (((frame * 11) + 7) % 121) - 60, cx: 0, cy: 0 };
}

self.onmessage = async (ev) => {
  const { canvas, totalFrames, mode, rollbackLatency, earlyVideo } = ev.data;
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('OffscreenCanvas WebGL2 context unavailable');

    const mod = await createCore({ locateFile: (p) => '/core/' + p });
    const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
    mod.GL.makeContextCurrent(handle);

    const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('kn_host_bootstrap_init failed');
    if (earlyVideo && typeof mod._kn_host_set_early_video === 'function') {
      mod._kn_host_set_early_video(1);
    }

    const romPtr = mod._malloc(romBuf.byteLength);
    mod.HEAPU8.set(romBuf, romPtr);
    const loadRc = mod._kn_host_load_rom(romPtr, romBuf.byteLength);
    mod._free(romPtr);
    if (loadRc !== 0) throw new Error('kn_host_load_rom failed: ' + loadRc);
    if (mod._kn_host_step_frame(0) !== 0) throw new Error('initial boot frame failed');
    if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('kn_host_rb_init failed');

    const rgba = new Uint8Array(canvas.width * canvas.height * 4);
    const stepTimesMs = [];
    const checkpoints = [];
    const distinctPixelHashes = new Set();
    let nonBlackFrames = 0;
    let yieldedCaptureFrames = 0;

    for (let f = 0; f < totalFrames; f += 1) {
      const p0 = scriptedInput(0, f);
      if (mode === 'straight') {
        for (let k = 0; k <= 2; k += 1) {
          const p1 = scriptedInput(1, f + k);
          mod._kn_host_rb_feed(1, f + k, p1.buttons, p1.lx, p1.ly, p1.cx, p1.cy);
        }
      } else if (f >= rollbackLatency) {
        const p1 = scriptedInput(1, f - rollbackLatency);
        mod._kn_host_rb_feed(1, f - rollbackLatency, p1.buttons, p1.lx, p1.ly, p1.cx, p1.cy);
      }

      if (mode === 'rollback' && f >= 60 && f % 10 === 0) {
        for (let k = Math.max(0, f - rollbackLatency); k <= f; k += 1) {
          const p1 = scriptedInput(1, k);
          mod._kn_host_rb_feed(1, k, p1.buttons, p1.lx, p1.ly, p1.cx, p1.cy);
        }
      }

      const t0 = performance.now();
      const rc = mod._kn_host_rb_step(p0.buttons, p0.lx, p0.ly, p0.cx, p0.cy);
      stepTimesMs.push(performance.now() - t0);
      if (rc < 0) throw new Error('kn_host_rb_step failed at frame ' + f + ': ' + rc);

      gl.finish();
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      const nb = countNonBlack(rgba);
      const pxHash = fnv1aRgba(rgba);
      if (nb > 100) {
        const isNewDistinct = !distinctPixelHashes.has(pxHash);
        nonBlackFrames += 1;
        distinctPixelHashes.add(pxHash);
        if (mode === 'straight' && isNewDistinct && yieldedCaptureFrames < 60) {
          yieldedCaptureFrames += 1;
          await new Promise((r) => setTimeout(r, 16));
        }
      }
      if (f >= 60 && f % 10 === 0) {
        checkpoints.push({
          frame: f,
          rdramHash: mod._kn_host_rb_rdram_hash() >>> 0,
          cpuHash: mod._kn_host_rb_cpu_hash() >>> 0,
          pxHash,
          nonBlack: nb,
        });
      }
    }

    const rollbacks = mod._kn_host_rb_get_rollbacks();
    const replayFrames = mod._kn_host_rb_get_replay_frames();
    const earlyVideoFrames =
      typeof mod._kn_host_get_early_video_frames === 'function' ? mod._kn_host_get_early_video_frames() >>> 0 : 0;
    const sorted = [...stepTimesMs].sort((a, b) => a - b);
    const p50Ms = Number((sorted[Math.floor(sorted.length * 0.5)] ?? 0).toFixed(3));
    const p95Ms = Number((sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(3));

    mod._kn_host_rb_destroy();
    mod._kn_host_deinit();
    self.postMessage({
      ok: true, mode, totalFrames, rollbacks, replayFrames, earlyVideoFrames,
      nonBlackFrames, distinctNonBlackFrames: distinctPixelHashes.size, p50Ms, p95Ms, checkpoints,
    });
  } catch (err) {
    self.postMessage({ ok: false, mode, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Real-ROM WebGL2 Gates</title></head>
  <body>
    <canvas id="c-straight" width="640" height="480"></canvas>
    <canvas id="c-rollback" width="640" height="480"></canvas>
    <video id="v-capture" muted autoplay playsinline width="320" height="240"></video>
    <script type="module">
      globalThis.runV2RealRomGates = async (totalFrames, rollbackLatency, earlyVideo) => {
        const cStraight = document.getElementById('c-straight');
        const cRollback = document.getElementById('c-rollback');
        const video = document.getElementById('v-capture');
        const distinctVideoHashes = new Set();
        const probeCanvas = document.createElement('canvas');
        probeCanvas.width = 64; probeCanvas.height = 48;
        const pctx = probeCanvas.getContext('2d', { willReadFrequently: true });
        let captureStreamError = null;
        let stream = null;
        let captureActive = true;

        const hashVideoFrame = () => {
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
          if (nb > 10) distinctVideoHashes.add(h >>> 0);
        };

        const runWorker = (canvas, mode, capture) => new Promise((resolve) => {
          let settled = false;
          const off = canvas.transferControlToOffscreen();
          if (capture) {
            try {
              stream = canvas.captureStream(60);
              video.srcObject = stream;
              if (typeof video.requestVideoFrameCallback === 'function') {
                const tick = () => {
                  hashVideoFrame();
                  if (captureActive) video.requestVideoFrameCallback(tick);
                };
                video.requestVideoFrameCallback(tick);
              }
              void video.play().catch(() => {});
            } catch (e) {
              captureStreamError = String(e);
            }
          }
          const w = new Worker('/worker.mjs', { type: 'module' });
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            w.terminate();
            resolve({ ok: false, mode, error: 'Wall-clock watchdog timeout (120000ms)' });
          }, 120000);
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            w.terminate();
            resolve(val);
          };
          w.onmessage = (ev) => finish(ev.data);
          w.onerror = (ev) => finish({ ok: false, mode, error: ev.message });
          w.postMessage({ canvas: off, totalFrames, mode, rollbackLatency, earlyVideo }, [off]);
        });

        const straight = await runWorker(cStraight, 'straight', true);
        captureActive = false;
        const rollback = await runWorker(cRollback, 'rollback', false);
        if (stream) {
          for (const t of stream.getTracks()) t.stop();
        }
        return { straight, rollback, g11: { captureStreamError, capturedVideoFrames: distinctVideoHashes.size } };
      };
    </script>
  </body>
</html>`;

const server = await startGateServer({
  '/': { type: HTML_TYPE, body: INDEX_HTML },
  '/worker.mjs': { type: JS_TYPE, body: WORKER_JS },
  '/core/kn_core_webgl2.mjs': { type: JS_TYPE, body: coreMjs },
  '/core/kn_core_webgl2.wasm': { type: 'application/wasm', body: coreWasm },
  '/rom.z64': { type: 'application/octet-stream', body: romBytes },
});

const browser = await launchGateChromium();
try {
  const page = await browser.newPage();
  await page.goto(`${server.baseUrl}/`, { waitUntil: 'load' });
  const res = await page.evaluate(
    ([frames, lat, ev]) => globalThis.runV2RealRomGates(frames, lat, ev),
    [TOTAL_FRAMES, ROLLBACK_LATENCY, EARLY_VIDEO],
  );

  assert.equal(res.straight.ok, true, `Straight run failed: ${res.straight.error ?? 'unknown'}`);
  assert.equal(res.rollback.ok, true, `Rollback run failed: ${res.rollback.error ?? 'unknown'}`);
  assert.ok(
    res.straight.distinctNonBlackFrames >= MIN_DISTINCT_FRAMES,
    `G1/G5 failed: expected >=${MIN_DISTINCT_FRAMES} distinct frames, got ${res.straight.distinctNonBlackFrames}`,
  );
  assert.ok(
    res.rollback.rollbacks >= MIN_ROLLBACKS,
    `G5 failed: expected >=${MIN_ROLLBACKS} forced rollbacks, got ${res.rollback.rollbacks}`,
  );

  let rdramMismatches = 0;
  let cpuMismatches = 0;
  let pixelMismatches = 0;
  const count = Math.min(res.straight.checkpoints.length, res.rollback.checkpoints.length);
  for (let i = 0; i < count; i += 1) {
    if (res.straight.checkpoints[i].rdramHash !== res.rollback.checkpoints[i].rdramHash) {
      rdramMismatches += 1;
    }
    if (res.straight.checkpoints[i].cpuHash !== res.rollback.checkpoints[i].cpuHash) {
      cpuMismatches += 1;
    }
    if (res.straight.checkpoints[i].pxHash !== res.rollback.checkpoints[i].pxHash) {
      pixelMismatches += 1;
    }
  }
  assert.equal(rdramMismatches, 0, `G5 failed: ${rdramMismatches}/${count} 8 MiB RDRAM checkpoints differed`);
  assert.equal(cpuMismatches, 0, `G5 failed: ${cpuMismatches}/${count} CPU state checkpoints differed`);
  assert.equal(pixelMismatches, 0, `G5 failed: ${pixelMismatches}/${count} framebuffer checkpoints differed`);
  assert.equal(res.g11.captureStreamError, null, `G11 captureStream error: ${res.g11.captureStreamError}`);
  assert.ok(
    res.g11.capturedVideoFrames >= 30,
    `G11 failed: expected >=30 distinct decoded video frames, got ${res.g11.capturedVideoFrames}`,
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        rom: ROM_PATH,
        earlyVideo: EARLY_VIDEO,
        straightEarlyVideoFrames: res.straight.earlyVideoFrames,
        rollbackEarlyVideoFrames: res.rollback.earlyVideoFrames,
        distinctFrames: res.straight.distinctNonBlackFrames,
        forcedRollbacks: res.rollback.rollbacks,
        replayFrames: res.rollback.replayFrames,
        checkpointsCompared: count,
        rdramMismatches,
        cpuMismatches,
        pixelMismatches,
        straightP50Ms: res.straight.p50Ms,
        straightP95Ms: res.straight.p95Ms,
        rollbackP50Ms: res.rollback.p50Ms,
        rollbackP95Ms: res.rollback.p95Ms,
        g11DistinctDecodedFrames: res.g11.capturedVideoFrames,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  server.close();
}
