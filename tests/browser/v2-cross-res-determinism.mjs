/**
 * Real-ROM Cross-Resolution Determinism Gate (Desktop `1×` vs `2×` vs `4×` + K4 negative control).
 *
 * Strictly fail-closed per K4: fails red if `KN_ROM` / `KN_ROM_URL` or `core/dist/kn_core_webgl2.{mjs,wasm}`
 * is missing. Proves desktop render resolution (`NativeResFactor` + `43screensize`) leaves netplay
 * RDRAM + CPU state hashes bit-identical across `1×` (640x480), `2×`, and `4×` (1280x960), while an
 * injected 1-frame input delta at `4×` diverges immediately.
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

const TOTAL_FRAMES = Number(process.env.KN_CROSS_RES_FRAMES ?? '360');
const WATCHDOG_MS = Number(process.env.KN_WATCHDOG_MS ?? '120000');

const { bytes: romBytes, source: romSource } = await loadRomBytes();
const { mjs: coreMjs, wasm: coreWasm } = loadCoreDist();

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

self.onmessage = async (ev) => {
  const { canvas, totalFrames, resFactor, injectMutant } = ev.data;
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('OffscreenCanvas WebGL2 context unavailable');
    const glExt = gl.getExtension('WEBGL_lose_context');

    const mod = await createCore({ locateFile: (p) => '/core/' + p });
    const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
    mod.GL.makeContextCurrent(handle);

    const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('kn_host_bootstrap_init failed');
    if (typeof mod._kn_host_set_res_factor !== 'function') {
      throw new Error('Core WASM missing required _kn_host_set_res_factor export');
    }
    mod._kn_host_set_res_factor(resFactor);

    const romPtr = mod._malloc(romBuf.byteLength);
    mod.HEAPU8.set(romBuf, romPtr);
    const loadRc = mod._kn_host_load_rom(romPtr, romBuf.byteLength);
    mod._free(romPtr);
    if (loadRc !== 0) throw new Error('kn_host_load_rom failed: ' + loadRc);
    if (mod._kn_host_step_frame(0) !== 0) throw new Error('initial boot frame failed');

    if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('kn_host_rb_init failed');

    const rdramHashes = new Uint32Array(totalFrames);
    const cpuHashes = new Uint32Array(totalFrames);
    for (let f = 0; f < totalFrames; f += 1) {
      const p1Buttons = f === 240 ? 0x0008 : injectMutant && f === 260 ? 0x0001 : 0;
      const p1Lx = f >= 250 && f < 270 ? 45 : 0;
      mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
      const rc = mod._kn_host_rb_step(p1Buttons, p1Lx, 0, 0, 0);
      if (rc < 0) throw new Error('kn_host_rb_step failed at frame ' + f + ': ' + rc);
      rdramHashes[f] = mod._kn_host_rb_rdram_hash() >>> 0;
      cpuHashes[f] = mod._kn_host_rb_cpu_hash() >>> 0;
    }

    const [drawingWidth, drawingHeight] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
    mod._kn_host_rb_destroy();
    mod._kn_host_deinit();
    glExt?.loseContext();
    self.postMessage(
      { ok: true, resFactor, drawingWidth, drawingHeight, rdramHashes, cpuHashes },
      [rdramHashes.buffer, cpuHashes.buffer],
    );
  } catch (err) {
    self.postMessage({ ok: false, resFactor, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Cross-Resolution Determinism</title></head>
  <body>
    <canvas id="c-1x" width="640" height="480"></canvas>
    <canvas id="c-2x" width="640" height="480"></canvas>
    <canvas id="c-4x" width="1280" height="960"></canvas>
    <canvas id="c-4x-mut" width="1280" height="960"></canvas>
    <script type="module">
      globalThis.runCrossRes = async (totalFrames, watchdogMs) => {
        const runOne = (id, resFactor, injectMutant) => new Promise((resolve) => {
          let settled = false;
          const off = document.getElementById(id).transferControlToOffscreen();
          const w = new Worker('/worker.mjs', { type: 'module' });
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            w.terminate();
            resolve(val);
          };
          const timer = setTimeout(() => finish({ ok: false, resFactor, error: 'Watchdog timeout' }), watchdogMs);
          w.onmessage = (ev) => finish(ev.data);
          w.onerror = (ev) => finish({ ok: false, resFactor, error: ev.message });
          w.postMessage({ canvas: off, totalFrames, resFactor, injectMutant }, [off]);
        });
        const serialize = (r) => r.ok ? { ...r, rdramHashes: Array.from(r.rdramHashes), cpuHashes: Array.from(r.cpuHashes) } : r;
        const r1 = serialize(await runOne('c-1x', 1, false));
        const r2 = serialize(await runOne('c-2x', 2, false));
        const r4 = serialize(await runOne('c-4x', 4, false));
        const mut = serialize(await runOne('c-4x-mut', 4, true));
        return { r1, r2, r4, mut };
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
  const res = await page.evaluate(([f, wd]) => globalThis.runCrossRes(f, wd), [TOTAL_FRAMES, WATCHDOG_MS]);

  for (const [label, run] of Object.entries(res)) {
    assert.equal(run.ok, true, `${label} run failed: ${run.error ?? 'unknown'}`);
  }
  assert.equal(res.r1.drawingWidth, 640);
  assert.equal(res.r1.drawingHeight, 480);
  assert.equal(res.r4.drawingWidth, 1280);
  assert.equal(res.r4.drawingHeight, 960);

  let diff2 = 0;
  let diff4 = 0;
  let mutantDiff = 0;
  for (let f = 0; f < TOTAL_FRAMES; f += 1) {
    if (res.r1.rdramHashes[f] !== res.r2.rdramHashes[f] || res.r1.cpuHashes[f] !== res.r2.cpuHashes[f]) diff2 += 1;
    if (res.r1.rdramHashes[f] !== res.r4.rdramHashes[f] || res.r1.cpuHashes[f] !== res.r4.cpuHashes[f]) diff4 += 1;
    if (res.r1.rdramHashes[f] !== res.mut.rdramHashes[f] || res.r1.cpuHashes[f] !== res.mut.cpuHashes[f]) {
      mutantDiff += 1;
    }
  }
  assert.equal(diff2, 0, `2x diverged from 1x on ${diff2}/${TOTAL_FRAMES} frames`);
  assert.equal(diff4, 0, `4x diverged from 1x on ${diff4}/${TOTAL_FRAMES} frames`);
  assert.ok(mutantDiff > 0, 'K4 mutant failed: injected 1-frame input delta did not diverge');
  console.log(
    JSON.stringify({
      ok: true,
      romSource,
      frames: TOTAL_FRAMES,
      diff2,
      diff4,
      mutantDiff,
      canvas1x: `${res.r1.drawingWidth}x${res.r1.drawingHeight}`,
      canvas4x: `${res.r4.drawingWidth}x${res.r4.drawingHeight}`,
    }),
  );
} finally {
  await browser.close().catch(() => {});
  server.close();
}
