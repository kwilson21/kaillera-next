/**
 * G12 host worker (served as a module worker by tests/browser/v2-real-rom-streaming-capture-bench.mjs).
 *
 * Runs the REAL ROM in `kn_core_webgl2.wasm` on a transferred OffscreenCanvas and times production `_kn_host_rb_step`
 * under 60 Hz pacing. The two seeded K4 host-side bugs live here, in the measured path:
 *   mode 'burst'  (mutant "frozen")   the whole window runs inside ONE task without ever yielding to the event loop,
 *                                     so the OffscreenCanvas is never given a chance to present a frame: the captured
 *                                     stream freezes at its first frame.
 *   burnMs > 0    (mutant "overhead") a per-frame "capture callback" that really burns CPU inside the timed step
 *                                     (a synchronous busy loop), the way a blocking readback in the capture path would.
 */
import createCore from '/core/kn_core_webgl2.mjs';

let mod = null;
let simFrame = 0;

function burnCpu(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Intentionally spinning: this is the seeded CPU burn.
  }
}

self.onmessage = async (ev) => {
  const { cmd } = ev.data;
  try {
    if (cmd === 'init') {
      const { canvas, warmupFrames } = ev.data;
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        depth: true,
        stencil: true,
        antialias: false,
        preserveDrawingBuffer: false,
      });
      if (!gl) throw new Error('OffscreenCanvas WebGL2 unavailable');
      mod = await createCore({ locateFile: (p) => `/core/${p}` });
      const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
      mod.GL.makeContextCurrent(handle);
      const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
      if (mod._kn_host_bootstrap_init() !== 0) throw new Error('bootstrap_init failed');
      const ptr = mod._malloc(romBuf.byteLength);
      mod.HEAPU8.set(romBuf, ptr);
      const rc = mod._kn_host_load_rom(ptr, romBuf.byteLength);
      mod._free(ptr);
      if (rc !== 0) throw new Error(`load_rom failed: ${rc}`);
      if (mod._kn_host_step_frame(0) !== 0) throw new Error('boot step failed');
      if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('rb_init failed');
      // Warmup (press Start at 260..265) past boot & initial shader compilation.
      for (let f = 0; f < warmupFrames; f += 1) {
        const btn = f >= 260 && f < 266 ? 0x1000 : 0;
        mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
        if (mod._kn_host_rb_step(btn, 0, 0, 0, 0) < 0) throw new Error(`warmup failed at ${f}`);
      }
      simFrame = warmupFrames;
      self.postMessage({ cmd: 'init-done', ok: true });
    } else if (cmd === 'run-window') {
      const { frames, mode, burnMs } = ev.data;
      const stepMs = [];
      const startWall = performance.now();
      for (let i = 0; i < frames; i += 1) {
        if (mode !== 'burst') {
          const wait = startWall + (i + 1) * (1000 / 60) - performance.now();
          if (wait > 1) await new Promise((r) => setTimeout(r, Math.floor(wait)));
        }
        mod._kn_host_rb_feed(1, simFrame, 0, 0, 0, 0, 0);
        // Vary stick slightly on title/menu so presented video frames keep animating smoothly.
        const lx = (simFrame >> 3) & 1 ? 30 : -30;
        const t0 = performance.now();
        const rc = mod._kn_host_rb_step(0, lx, 0, 0, 0);
        if (burnMs > 0) burnCpu(burnMs);
        stepMs.push(performance.now() - t0);
        if (rc < 0) throw new Error(`rb_step failed at ${simFrame}: ${rc}`);
        simFrame += 1;
      }
      self.postMessage({ cmd: 'window-done', ok: true, stepMs });
    } else if (cmd === 'destroy') {
      if (mod) {
        mod._kn_host_rb_destroy();
        mod._kn_host_deinit();
      }
      self.postMessage({ cmd: 'destroy-done', ok: true });
    }
  } catch (err) {
    self.postMessage({ cmd: 'error', ok: false, error: String(err?.stack ?? err) });
  }
};
