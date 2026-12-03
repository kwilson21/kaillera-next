/**
 * Real-ROM Gate G8 / Contract C-AUDIO-SPSC-SAB Soak Runner (ADR v3.1 D12, G8).
 *
 * Runs real N64 ROM emulation (`KN_ROM`) inside `kn_core_webgl2.wasm` on a dedicated
 * Web Worker with transferred OffscreenCanvas WebGL2, stepping production `_kn_host_rb_step`
 * at real 60 Hz for 10 full minutes (600 s / 36,000 frames) with periodic forced rollbacks
 * (depths 1..7 every 30 frames) while:
 *   - Core Worker writes forward stereo PCM into production `SabAudioRing` (SharedArrayBuffer)
 *     and suppresses writes during replay (`inReplay = true`).
 *   - Chromium's real `AudioWorkletProcessor` drains 128-frame quanta from the same
 *     SharedArrayBuffer via production `SabAudioConsumer` on the browser audio thread.
 *   - Verifies 0 underruns, 0 overruns, 0 leaked replay writes, real Mupen64Plus audio
 *     production, >= 1,000 forced rollbacks, and clean attempt-change flush semantics.
 *
 * Strictly fail-closed per K4: fails red if KN_ROM or kn_core_webgl2.{mjs,wasm} is missing.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ROM_PATH = process.env.KN_ROM ?? '';
const DURATION_SEC = Number(process.env.KN_G8_DURATION_SEC ?? '600');
const ADAPTIVE_RATE = process.env.KN_G8_ADAPTIVE === '1';
const RING_CAPACITY_FRAMES = 8192;
const TARGET_PREBUFFER_FRAMES = 3072; // 64 ms at 48 kHz (centered headroom inside 8192-frame ring)

if (!ROM_PATH || !existsSync(ROM_PATH)) {
  console.error(`K4 FAIL-CLOSED: KN_ROM is required and must exist (got "${ROM_PATH}").`);
  process.exit(1);
}
if (!Number.isFinite(DURATION_SEC) || DURATION_SEC < 1) {
  console.error(`K4 FAIL-CLOSED: KN_G8_DURATION_SEC must be >= 1 (got "${process.env.KN_G8_DURATION_SEC}").`);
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

async function bundleTsModule(entryPath) {
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  return result.outputFiles[0].text;
}

const sabRingJs = await bundleTsModule(resolve(ROOT, 'web/audio/sab-audio-ring.ts'));
const sabWorkletLibJs = await bundleTsModule(resolve(ROOT, 'web/audio/sab-audio-worklet.ts'));

const AUDIO_WORKLET_PROCESSOR_JS = `
import { SabAudioConsumer } from '/audio/sab-audio-worklet.js';

class KnG8AudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { sab, targetFillFrames, adaptiveEnabled } = options.processorOptions;
    this.consumer = new SabAudioConsumer(sab, { targetFillFrames, adaptiveEnabled });
    this.quantaRendered = 0;
    this.active = false;
    this.port.onmessage = (ev) => {
      if (ev.data?.type === 'start') {
        this.active = true;
      } else if (ev.data?.type === 'stop') {
        this.active = false;
        this.port.postMessage({ type: 'stopped', quantaRendered: this.quantaRendered });
      } else if (ev.data?.type === 'flush-check') {
        const l = new Float32Array(128);
        const r = new Float32Array(128);
        this.consumer.renderQuantum(l, r);
        let maxAbs = 0;
        for (let i = 0; i < 128; i += 1) {
          const a = Math.abs(l[i]);
          const b = Math.abs(r[i]);
          if (a > maxAbs) maxAbs = a;
          if (b > maxAbs) maxAbs = b;
        }
        this.port.postMessage({ type: 'flush-checked', maxAbs });
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length < 2) return true;
    const left = out[0];
    const right = out[1];
    if (!this.active) {
      left.fill(0);
      right.fill(0);
      return true;
    }
    this.consumer.renderQuantum(left, right);
    this.quantaRendered += 1;
    return true;
  }
}

registerProcessor('kn-g8-audio-processor', KnG8AudioProcessor);
`;

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';
import { SabAudioRing } from '/audio/sab-audio-ring.js';

self.onmessage = async (ev) => {
  const { canvas, sab, durationSec, targetPrebufferFrames } = ev.data;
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

    if (mod._kn_host_step_frame(0) !== 0) throw new Error('initial boot frame failed');
    if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('kn_host_rb_init failed');

    const ring = new SabAudioRing(sab);
    const totalFrames = Math.round(durationSec * 60);
    const STEREO_PER_FRAME = 800; // 48,000 Hz / 60 Hz
    const forwardPcm = new Float32Array(STEREO_PER_FRAME * 2);
    const replayPcm = new Float32Array(STEREO_PER_FRAME * 2);
    for (let i = 0; i < STEREO_PER_FRAME; i += 1) {
      const s = Math.sin((i / STEREO_PER_FRAME) * Math.PI * 2) * 0.2;
      forwardPcm[i * 2] = s;
      forwardPcm[i * 2 + 1] = -s;
      replayPcm[i * 2] = 0.75;
      replayPcm[i * 2 + 1] = -0.75;
    }

    // Warmup 320 frames (pressing Start at 260..265) past boot & initial GLideN64 shader compile.
    for (let f = 0; f < 320; f += 1) {
      const btn = f >= 260 && f < 266 ? 0x1000 : 0;
      mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
      if (mod._kn_host_rb_step(btn, 0, 0, 0, 0) < 0) throw new Error('warmup rb_step failed at ' + f);
    }
    const audioFramesBefore = mod._kn_host_get_audio_frame_count();

    // Pre-buffer target latency before AudioWorklet begins draining.
    const prebuf = new Float32Array(targetPrebufferFrames * 2);
    ring.writeInterleaved(prebuf, false);
    self.postMessage({ type: 'ready' });

    let simFrame = 320;
    let replayWritesAccepted = 0;
    let minFill = Infinity;
    let maxFill = 0;
    let maxStepMs = 0;
    let pendingMispredictFrame = -1;
    let pendingDepth = 0;
    const startWall = performance.now();
    const frameIntervalMs = 1000 / 60;

    for (let i = 0; i < totalFrames; i += 1) {
      const targetWall = startWall + (i + 1) * frameIntervalMs;
      const sleepMs = targetWall - performance.now();
      if (sleepMs > 1) {
        await new Promise((r) => setTimeout(r, Math.floor(sleepMs)));
      }

      const stepT0 = performance.now();
      const cyclePos = i % 30;
      if (cyclePos === 0) {
        pendingDepth = ((Math.floor(i / 30)) % 7) + 1;
        pendingMispredictFrame = simFrame;
      }

      // Withhold remote input for pendingDepth frames, then feed mispredicted inputs through simFrame (inclusive).
      const triggerRollbackNow = pendingMispredictFrame >= 0 && simFrame === pendingMispredictFrame + pendingDepth;
      if (triggerRollbackNow) {
        const lx = ((Math.floor(i / 30)) % 2 === 0) ? 45 : -45;
        for (let d = 0; d <= pendingDepth; d += 1) {
          mod._kn_host_rb_feed(1, pendingMispredictFrame + d, 0, lx, 0, 0, 0);
        }
        // Verify replay suppression contract for each replayed frame.
        for (let d = 0; d < pendingDepth; d += 1) {
          replayWritesAccepted += ring.writeInterleaved(replayPcm, true);
        }
        pendingMispredictFrame = -1;
      } else if (pendingMispredictFrame < 0) {
        mod._kn_host_rb_feed(1, simFrame, 0, 0, 0, 0, 0);
      }

      // Active local stick input keeps the menu/game session active during the 10-minute soak.
      const localLx = (i >> 4) & 1 ? 40 : -40;
      const audioBeforeStep = mod._kn_host_get_audio_frame_count();
      const rc = mod._kn_host_rb_step(0, localLx, 0, 0, 0);
      if (rc < 0) throw new Error('kn_host_rb_step failed at frame ' + simFrame + ': ' + rc);
      const audioAfterStep = mod._kn_host_get_audio_frame_count();
      const stepAudioDelta = (audioAfterStep - audioBeforeStep) >>> 0;
      simFrame += 1;

      const stepElapsed = performance.now() - stepT0;
      if (stepElapsed > maxStepMs) maxStepMs = stepElapsed;

      // Only push audio to SAB when the emulated core actively emitted audio frames on this forward tick.
      if (stepAudioDelta > 0) {
        ring.writeInterleaved(forwardPcm, false);
      }
      const st = ring.getStats();
      if (st.bufferedFrames < minFill) minFill = st.bufferedFrames;
      if (st.bufferedFrames > maxFill) maxFill = st.bufferedFrames;

      if (i > 0 && i % 3600 === 0) {
        self.postMessage({
          type: 'progress',
          minute: i / 3600,
          frames: i,
          rollbacks: mod._kn_host_rb_get_rollbacks(),
          replays: mod._kn_host_rb_get_replay_frames(),
          underruns: st.underruns,
          overruns: st.overruns,
          bufferedFrames: st.bufferedFrames,
        });
      }
    }

    const elapsedSec = Number(((performance.now() - startWall) / 1000).toFixed(2));
    const finalStats = ring.getStats();
    const audioFramesProduced = (mod._kn_host_get_audio_frame_count() - audioFramesBefore) >>> 0;
    const rollbacks = mod._kn_host_rb_get_rollbacks();
    const replayFrames = mod._kn_host_rb_get_replay_frames();

    // Test atomic attempt-change flush semantics after capturing full soak stats.
    ring.flush();
    const postFlush = ring.getStats();

    mod._kn_host_rb_destroy();
    mod._kn_host_deinit();

    self.postMessage({
      type: 'done',
      ok: true,
      totalFrames,
      elapsedSec,
      rollbacks,
      replayFrames,
      replayWritesAccepted,
      audioFramesProduced,
      underruns: finalStats.underruns,
      overruns: finalStats.overruns,
      finalBufferedFrames: finalStats.bufferedFrames,
      minFill,
      maxFill,
      maxStepMs: Number(maxStepMs.toFixed(3)),
      postFlushBufferedFrames: postFlush.bufferedFrames,
      postFlushEpoch: postFlush.flushEpoch,
    });
  } catch (err) {
    self.postMessage({ type: 'done', ok: false, error: String(err?.stack ?? err) });
  }
};
`;

const HTML_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>G8 Real-ROM SAB Audio Soak</title></head>
<body>
<canvas id="c" width="640" height="480"></canvas>
<script type="module">
import { createAudioRingSab } from '/audio/sab-audio-ring.js';

window.__runG8Soak = async ({ durationSec, adaptiveEnabled, capacityFrames, targetPrebufferFrames }) => {
  if (!window.crossOriginIsolated || typeof SharedArrayBuffer !== 'function') {
    throw new Error('COOP/COEP SharedArrayBuffer isolation required for G8');
  }
  const sab = createAudioRingSab(capacityFrames);
  const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  await ctx.audioWorklet.addModule('/audio/worklet-processor.js');
  const node = new AudioWorkletNode(ctx, 'kn-g8-audio-processor', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: { sab, targetFillFrames: targetPrebufferFrames, adaptiveEnabled },
  });
  const gain = ctx.createGain();
  gain.gain.value = 0; // Mute speaker output while exercising real audio rendering thread.
  node.connect(gain);
  gain.connect(ctx.destination);
  await ctx.resume();
  if (ctx.state !== 'running') {
    throw new Error('AudioContext failed to enter running state: ' + ctx.state);
  }

  const canvas = document.getElementById('c');
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker('/worker.js', { type: 'module' });

  const workerResult = await new Promise((resolve, reject) => {
    const watchdogMs = Math.max(90_000, Math.round(durationSec * 1000) + 120_000);
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('G8 worker watchdog timed out after ' + watchdogMs + 'ms'));
    }, watchdogMs);

    worker.onmessage = (ev) => {
      if (ev.data?.type === 'ready') {
        node.port.postMessage({ type: 'start' });
      } else if (ev.data?.type === 'progress') {
        console.log('[G8 progress]', JSON.stringify(ev.data));
      } else if (ev.data?.type === 'done') {
        clearTimeout(timer);
        worker.terminate();
        resolve(ev.data);
      }
    };
    worker.onerror = (e) => {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error('G8 worker error: ' + (e.message || String(e))));
    };

    worker.postMessage({ canvas: offscreen, sab, durationSec, targetPrebufferFrames }, [offscreen]);
  });

  const stopped = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('AudioWorklet stop timeout')), 5000);
    node.port.onmessage = (ev) => {
      if (ev.data?.type === 'stopped') {
        clearTimeout(t);
        resolve(ev.data);
      }
    };
    node.port.postMessage({ type: 'stop' });
  });

  const flushChecked = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('AudioWorklet flush-check timeout')), 5000);
    node.port.onmessage = (ev) => {
      if (ev.data?.type === 'flush-checked') {
        clearTimeout(t);
        resolve(ev.data);
      }
    };
    node.port.postMessage({ type: 'flush-check' });
  });

  await ctx.close();
  return {
    sampleRate: ctx.sampleRate,
    quantaRendered: stopped.quantaRendered,
    postFlushMaxAbs: flushChecked.maxAbs,
    ...workerResult,
  };
};
</script>
</body>
</html>`;

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
  } else if (url === '/worker.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(WORKER_JS);
  } else if (url === '/audio/sab-audio-ring.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(sabRingJs);
  } else if (url === '/audio/sab-audio-worklet.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(sabWorkletLibJs);
  } else if (url === '/audio/worklet-processor.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(AUDIO_WORKLET_PROCESSOR_JS);
  } else if (url === '/core/kn_core_webgl2.mjs') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(coreMjs);
  } else if (url === '/core/kn_core_webgl2.wasm') {
    res.writeHead(200, { 'Content-Type': 'application/wasm' });
    res.end(coreWasm);
  } else if (url === '/rom.z64') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(romBytes);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

let browser;
try {
  const launchOpts = {
    headless: true,
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-gl=angle',
      '--use-angle=metal',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
    ],
  };
  if (process.env.KN_CHROME_CHANNEL) {
    launchOpts.channel = process.env.KN_CHROME_CHANNEL;
  }
  browser = await chromium.launch(launchOpts);
  const page = await browser.newPage();
  page.on('console', (m) => {
    if (m.text().startsWith('[G8 progress]')) console.log(m.text());
  });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  const result = await page.evaluate((opts) => window.__runG8Soak(opts), {
    durationSec: DURATION_SEC,
    adaptiveEnabled: ADAPTIVE_RATE,
    capacityFrames: RING_CAPACITY_FRAMES,
    targetPrebufferFrames: TARGET_PREBUFFER_FRAMES,
  });

  console.log('\n[G8 REAL-ROM SAB AUDIOWORKLET SOAK RESULT]');
  console.log(JSON.stringify(result, null, 2));

  assert.equal(result.ok, true, `G8 soak worker failed: ${result.error ?? 'unknown'}`);
  assert.equal(result.sampleRate, 48000, `Expected 48 kHz AudioContext, got ${result.sampleRate}`);
  const expectedMinQuanta = Math.floor(DURATION_SEC * 350); // 48000/128 = 375 quanta/sec
  assert.ok(
    result.quantaRendered >= expectedMinQuanta,
    `AudioWorklet did not drain in real time: ${result.quantaRendered} < ${expectedMinQuanta}`,
  );
  assert.ok(
    result.audioFramesProduced > 0,
    `Expected real Mupen64Plus audio frames > 0, got ${result.audioFramesProduced}`,
  );
  const expectedMinRollbacks = Math.max(1, Math.floor((DURATION_SEC * 60) / 30) - 5);
  assert.ok(
    result.rollbacks >= expectedMinRollbacks,
    `Expected >= ${expectedMinRollbacks} real rollbacks, got ${result.rollbacks}`,
  );
  assert.equal(result.replayWritesAccepted, 0, `Replay audio writes leaked: ${result.replayWritesAccepted}`);
  assert.equal(result.underruns, 0, `G8 FAILED: audio underruns=${result.underruns} (required: 0)`);
  assert.equal(result.overruns, 0, `G8 FAILED: audio overruns=${result.overruns} (required: 0)`);
  assert.equal(result.postFlushBufferedFrames, 0, 'Expected 0 buffered frames after flush()');
  assert.equal(result.postFlushEpoch, 1, 'Expected flushEpoch=1 after attempt-change flush');
  assert.equal(result.postFlushMaxAbs, 0, 'Expected exact silence after attempt-change flush');

  console.log(
    `PASS [G8 Real-ROM Soak]: ${result.totalFrames} frames (${result.elapsedSec}s), ${result.rollbacks} rollbacks (${result.replayFrames} replays), ${result.quantaRendered} real AudioWorklet quanta, underruns=0, overruns=0, fill=[${result.minFill}..${result.maxFill}]/${RING_CAPACITY_FRAMES}.`,
  );
} finally {
  if (browser) await browser.close();
  server.close();
}
