/**
 * R2 Gate-0 / Regression Benchmark: EarlyVideoPresentation (earlyVideo = OFF vs ON).
 *
 * Strictly fail-closed per K4: fails red if KN_ROM/KN_ROM_URL or core/dist/kn_core_webgl2.{mjs,wasm} is missing.
 * Runs N >= 3 deterministic 600-frame runs per toggle (OFF vs ON) in fresh WebGL2 OffscreenCanvas Workers
 * so kn_host_deinit() state cannot leak between toggles.
 *
 * Measures:
 *   - _kn_host_get_early_video_frames() count
 *   - Input-to-canvas presentation latency (ms & frames) against a no-trigger reference pass at 60 Hz
 *   - CPU step() wall time (p50/p95/p99 ms & >16.67 ms count)
 *   - 100% RDRAM hash parity every 30 frames (OFF vs ON)
 *   - Non-black / distinct frame integrity (zero black/corrupt frame regressions)
 */
import assert from 'node:assert/strict';
import {
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  loadCoreDist,
  loadRomBytes,
  percentile,
  startGateServer,
  withWatchdog,
} from './lib-gate-common.mjs';

const RUNS_PER_TOGGLE = Number(process.env.KN_R2_RUNS ?? '3');
const TOTAL_FRAMES = Number(process.env.KN_R2_FRAMES ?? '600');
const WATCHDOG_MS = Number(process.env.KN_WATCHDOG_MS ?? '180000');

const { bytes: romBytes, source: ROM_PATH } = await loadRomBytes();
const { mjs: coreMjs, wasm: coreWasm } = loadCoreDist('webgl2');

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

function fnv1aRgba(bytes) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i += 8) {
    h ^= bytes[i]; h = Math.imul(h, 16777619) >>> 0;
    h ^= bytes[i + 1]; h = Math.imul(h, 16777619) >>> 0;
    h ^= bytes[i + 2]; h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function countNonBlack(rgba) {
  let n = 0;
  for (let i = 0; i < rgba.length; i += 16) {
    if (rgba[i] > 4 || rgba[i + 1] > 4 || rgba[i + 2] > 4) n += 1;
  }
  return n;
}

const TRIGGER_FRAMES = [240, 280, 320, 360, 400, 440, 480, 520];

function scriptedInput(frame, activeTriggerCount) {
  // Deterministic navigation past N64/HAL logo into SSB64 Title/Menu/CSS.
  if (frame === 140 || frame === 141 || frame === 190 || frame === 191) {
    return { buttons: 0x0008, lx: 0, ly: 0, cx: 0, cy: 0 }; // START
  }
  const limit = Math.min(activeTriggerCount, TRIGGER_FRAMES.length);
  for (let i = 0; i < limit; i += 1) {
    const tf = TRIGGER_FRAMES[i];
    if (frame >= tf && frame < tf + 4) {
      // Alternate Start / A / D-pad / Stick pulses to force visible menu/UI transitions.
      if (i % 4 === 0) return { buttons: 0x0008, lx: 0, ly: 0, cx: 0, cy: 0 };
      if (i % 4 === 1) return { buttons: 0x0001, lx: 0, ly: 0, cx: 0, cy: 0 };
      if (i % 4 === 2) return { buttons: 0x0020, lx: 0, ly: -80, cx: 0, cy: 0 };
      return { buttons: 0x0080, lx: -80, ly: 40, cx: 0, cy: 0 };
    }
  }
  return { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
}

self.onmessage = async (ev) => {
  const { canvas, totalFrames, earlyVideo, activeTriggerCount, paced } = ev.data;
  try {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      depth: true,
      stencil: true,
      antialias: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('OffscreenCanvas WebGL2 context unavailable');

    const mod = await createCore({ locateFile: (p) => '/core/' + p });
    const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
    mod.GL.makeContextCurrent(handle);

    const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('kn_host_bootstrap_init failed');

    if (typeof mod._kn_host_set_early_video !== 'function') {
      throw new Error('_kn_host_set_early_video export missing');
    }
    mod._kn_host_set_early_video(earlyVideo ? 1 : 0);

    const romPtr = mod._malloc(romBuf.byteLength);
    mod.HEAPU8.set(romBuf, romPtr);
    const loadRc = mod._kn_host_load_rom(romPtr, romBuf.byteLength);
    mod._free(romPtr);
    if (loadRc !== 0) throw new Error('kn_host_load_rom failed: ' + loadRc);

    if (mod._kn_host_step_frame(0) !== 0) throw new Error('initial boot frame failed');
    if (mod._kn_host_rb_init(1, 0, 1, 0) !== 0) throw new Error('kn_host_rb_init solo failed');

    const rgba = new Uint8Array(canvas.width * canvas.height * 4);
    const stepMs = [];
    const pxHashes = new Uint32Array(totalFrames);
    const frameDoneMs = new Float64Array(totalFrames);
    const triggerInjectMs = new Map();
    const nonBlackPerFrame = new Uint32Array(totalFrames);
    const rdramCheckpoints = [];
    const distinctHashes = new Set();
    let nonBlackFrames = 0;

    let nextFrameAt = performance.now();
    for (let f = 0; f < totalFrames; f += 1) {
      if (paced) {
        const wait = nextFrameAt - performance.now();
        if (wait > 1) await new Promise((r) => setTimeout(r, wait));
        nextFrameAt += 1000 / 60;
      }

      const inp = scriptedInput(f, activeTriggerCount);
      if (activeTriggerCount === TRIGGER_FRAMES.length && TRIGGER_FRAMES.includes(f)) {
        triggerInjectMs.set(f, performance.now());
      }

      const t0 = performance.now();
      const rc = mod._kn_host_rb_step(inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy);
      const dt = performance.now() - t0;
      stepMs.push(dt);
      if (rc < 0) throw new Error('kn_host_rb_step failed at frame ' + f + ': ' + rc);

      gl.finish();
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      const doneAt = performance.now();
      frameDoneMs[f] = doneAt;

      const pxHash = fnv1aRgba(rgba);
      pxHashes[f] = pxHash;
      const nb = countNonBlack(rgba);
      nonBlackPerFrame[f] = nb;
      if (nb > 25) {
        nonBlackFrames += 1;
        distinctHashes.add(pxHash);
      }

      if (f % 30 === 0) {
        rdramCheckpoints.push({
          frame: f,
          rdramHash: mod._kn_host_rb_rdram_hash() >>> 0,
        });
      }
    }

    const earlyVideoFrames =
      typeof mod._kn_host_get_early_video_frames === 'function' ? mod._kn_host_get_early_video_frames() >>> 0 : 0;

    const triggerTimes = TRIGGER_FRAMES.map((f) => [f, triggerInjectMs.get(f) ?? 0]);

    mod._kn_host_rb_destroy();
    mod._kn_host_deinit();
    self.postMessage(
      {
        ok: true,
        earlyVideo: Boolean(earlyVideo),
        totalFrames,
        earlyVideoFrames,
        stepMs,
        pxHashes,
        frameDoneMs,
        nonBlackPerFrame,
        triggerTimes,
        nonBlackFrames,
        distinctFrames: distinctHashes.size,
        rdramCheckpoints,
      },
      [pxHashes.buffer, frameDoneMs.buffer, nonBlackPerFrame.buffer],
    );
  } catch (err) {
    self.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 R2 Early Video Benchmark</title></head>
  <body>
    <div id="stage"></div>
    <script type="module">
      let runIdx = 0;
      globalThis.runEarlyVideoPass = (totalFrames, earlyVideo, activeTriggerCount, paced, watchdogMs) =>
        new Promise((resolve) => {
          const canvas = document.createElement('canvas');
          canvas.width = 640;
          canvas.height = 480;
          canvas.id = 'c-' + (++runIdx);
          document.getElementById('stage').replaceChildren(canvas);
          const off = canvas.transferControlToOffscreen();
          const w = new Worker('/worker.mjs', { type: 'module' });
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            w.terminate();
            resolve({ ok: false, error: 'Watchdog timeout after ' + watchdogMs + 'ms' });
          }, watchdogMs);
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            w.terminate();
            resolve(val);
          };
          w.onmessage = (ev) => {
            const d = ev.data;
            if (d && d.ok) {
              finish({
                ...d,
                pxHashes: Array.from(d.pxHashes),
                frameDoneMs: Array.from(d.frameDoneMs),
                nonBlackPerFrame: Array.from(d.nonBlackPerFrame),
              });
            } else {
              finish(d);
            }
          };
          w.onerror = (ev) => finish({ ok: false, error: ev.message });
          w.postMessage({ canvas: off, totalFrames, earlyVideo, activeTriggerCount, paced }, [off]);
        });
    </script>
  </body>
</html>`;

const TRIGGER_FRAMES = [240, 280, 320, 360, 400, 440, 480, 520];

function measurePresentationLatencies(refRuns, activeRun) {
  const latenciesMs = [];
  const frameDeltas = [];
  const perTrigger = [];
  const injectMap = new Map(activeRun.triggerTimes);
  for (let i = 0; i < TRIGGER_FRAMES.length; i += 1) {
    const tf = TRIGGER_FRAMES[i];
    const refRun = refRuns[i];
    assert.equal(
      activeRun.pxHashes[tf - 1],
      refRun.pxHashes[tf - 1],
      `Trigger ${i} (f=${tf}) pre-trigger frame ${tf - 1} must match counterfactual reference`,
    );
    const tIn = injectMap.get(tf) ?? 0;
    const nextTf = i + 1 < TRIGGER_FRAMES.length ? TRIGGER_FRAMES[i + 1] : activeRun.totalFrames;
    let detectedFrame = -1;
    for (let f = tf; f < nextTf; f += 1) {
      if (activeRun.pxHashes[f] !== refRun.pxHashes[f]) {
        const dt = Math.max(0, activeRun.frameDoneMs[f] - tIn);
        latenciesMs.push(dt);
        frameDeltas.push(f - tf);
        detectedFrame = f;
        perTrigger.push({
          triggerIndex: i,
          injectFrame: tf,
          detectedFrame: f,
          frameDelta: f - tf,
          latencyMs: Number(dt.toFixed(3)),
        });
        break;
      }
    }
    if (detectedFrame < 0) {
      perTrigger.push({ triggerIndex: i, injectFrame: tf, detectedFrame: -1, frameDelta: null, latencyMs: null });
    }
  }
  return { latenciesMs, frameDeltas, perTrigger };
}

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

  const runPass = async (frames, earlyVideo, activeTriggerCount, paced) => {
    const res = await withWatchdog(
      page.evaluate(
        ([f, ev, tc, p, wd]) => globalThis.runEarlyVideoPass(f, ev, tc, p, wd),
        [frames, earlyVideo, activeTriggerCount, paced, WATCHDOG_MS],
      ),
      WATCHDOG_MS + 5000,
      `earlyVideo=${earlyVideo} triggerCount=${activeTriggerCount}`,
    );
    assert.equal(res.ok, true, `Worker pass failed: ${res.error ?? 'unknown'}`);
    return res;
  };

  // Counterfactual reference run per trigger i: plays triggers 0..i-1 identically and omits trigger i.
  const refRunsOff = [];
  const refRunsOn = [];
  for (let i = 0; i < TRIGGER_FRAMES.length; i += 1) {
    const refFrames = i + 1 < TRIGGER_FRAMES.length ? TRIGGER_FRAMES[i + 1] : TOTAL_FRAMES;
    refRunsOff.push(await runPass(refFrames, false, i, false));
    refRunsOn.push(await runPass(refFrames, true, i, false));
  }

  const offRuns = [];
  const onRuns = [];
  for (let i = 0; i < RUNS_PER_TOGGLE; i += 1) {
    offRuns.push(await runPass(TOTAL_FRAMES, false, TRIGGER_FRAMES.length, true));
    onRuns.push(await runPass(TOTAL_FRAMES, true, TRIGGER_FRAMES.length, true));
  }

  const summarize = (runs, refRuns) => {
    const allStepMs = [];
    const allLatenciesMs = [];
    const allFrameDeltas = [];
    const earlyCounts = [];
    let samplePerTrigger = [];
    let over16_67Count = 0;
    let minNonBlack = Number.MAX_SAFE_INTEGER;
    let minDistinct = Number.MAX_SAFE_INTEGER;

    for (const r of runs) {
      earlyCounts.push(r.earlyVideoFrames);
      minNonBlack = Math.min(minNonBlack, r.nonBlackFrames);
      minDistinct = Math.min(minDistinct, r.distinctFrames);
      for (const dt of r.stepMs) {
        allStepMs.push(dt);
        if (dt > 16.67) over16_67Count += 1;
      }
      const { latenciesMs, frameDeltas, perTrigger } = measurePresentationLatencies(refRuns, r);
      allLatenciesMs.push(...latenciesMs);
      allFrameDeltas.push(...frameDeltas);
      if (samplePerTrigger.length === 0) samplePerTrigger = perTrigger;
    }

    return {
      runs: runs.length,
      framesPerRun: TOTAL_FRAMES,
      earlyVideoFramesMin: Math.min(...earlyCounts),
      earlyVideoFramesMax: Math.max(...earlyCounts),
      presentationTrials: allLatenciesMs.length,
      presentationLatencyMs: {
        p50: percentile(allLatenciesMs, 0.5),
        p95: percentile(allLatenciesMs, 0.95),
        p99: percentile(allLatenciesMs, 0.99),
      },
      presentationFrameDelta: {
        p50: percentile(allFrameDeltas, 0.5),
        p95: percentile(allFrameDeltas, 0.95),
      },
      stepMs: {
        p50: percentile(allStepMs, 0.5),
        p95: percentile(allStepMs, 0.95),
        p99: percentile(allStepMs, 0.99),
        over16_67Count,
      },
      minNonBlackFrames: minNonBlack,
      minDistinctFrames: minDistinct,
      sampleRunTriggers: samplePerTrigger,
    };
  };

  // Verify 100% RDRAM parity OFF vs ON at every 30-frame checkpoint, and inspect any black-frame differences.
  let rdramMismatches = 0;
  let blackFrameRegressions = 0;
  const blackRegressionFrames = [];
  let totalBlackOff = 0;
  let totalBlackOn = 0;
  for (let r = 0; r < RUNS_PER_TOGGLE; r += 1) {
    const offCp = offRuns[r].rdramCheckpoints;
    const onCp = onRuns[r].rdramCheckpoints;
    assert.equal(offCp.length, onCp.length);
    for (let i = 0; i < offCp.length; i += 1) {
      if (offCp[i].rdramHash !== onCp[i].rdramHash) rdramMismatches += 1;
    }
    for (let f = 150; f < TOTAL_FRAMES; f += 1) {
      const nbOff = offRuns[r].nonBlackPerFrame[f];
      const nbOn = onRuns[r].nonBlackPerFrame[f];
      if (nbOff === 0) totalBlackOff += 1;
      if (nbOn === 0) totalBlackOn += 1;
      if (nbOff > 25 && nbOn === 0) {
        blackRegressionFrames.push({
          run: r,
          frame: f,
          nbOff,
          nbOn,
          nbOffPrev: offRuns[r].nonBlackPerFrame[f - 1],
          nbOffNext: offRuns[r].nonBlackPerFrame[f + 1],
          nbOnPrev: onRuns[r].nonBlackPerFrame[f - 1],
          nbOnNext: onRuns[r].nonBlackPerFrame[f + 1],
        });
        // True regression only if OFF does not hit black within +/- 1 frame (isolated flicker / corrupt frame).
        if ((offRuns[r].nonBlackPerFrame[f + 1] ?? 1) > 0 && (offRuns[r].nonBlackPerFrame[f - 1] ?? 1) > 0) {
          blackFrameRegressions += 1;
        }
      }
    }
  }

  const offSummary = summarize(offRuns, refRunsOff);
  const onSummary = summarize(onRuns, refRunsOn);
  const latencyDeltaP50Ms = Number(
    (onSummary.presentationLatencyMs.p50 - offSummary.presentationLatencyMs.p50).toFixed(3),
  );
  const stepP99DeltaMs = Number((onSummary.stepMs.p99 - offSummary.stepMs.p99).toFixed(3));

  console.log(
    JSON.stringify(
      {
        benchmark: 'r2_early_video',
        rom: ROM_PATH,
        runsPerToggle: RUNS_PER_TOGGLE,
        framesPerRun: TOTAL_FRAMES,
        rdramMismatches,
        totalBlackOff,
        totalBlackOn,
        blackFrameRegressions,
        blackRegressionFrames,
        latencyDeltaP50Ms,
        stepP99DeltaMs,
        earlyVideoOff: offSummary,
        earlyVideoOn: onSummary,
      },
      null,
      2,
    ),
  );

  assert.equal(offSummary.earlyVideoFramesMax, 0, 'earlyVideo=OFF must report 0 early_video_frames');
  assert.ok(onSummary.earlyVideoFramesMin > 0, 'earlyVideo=ON must produce early_video_frames > 0');
  assert.equal(rdramMismatches, 0, `R2 failed: ${rdramMismatches} RDRAM hash mismatches OFF vs ON`);
  assert.equal(blackFrameRegressions, 0, `R2 failed: ${blackFrameRegressions} black-frame regressions`);
  assert.ok(
    offSummary.minDistinctFrames >= 10,
    `Expected >=10 distinct frames OFF, got ${offSummary.minDistinctFrames}`,
  );
  assert.ok(onSummary.minDistinctFrames >= 10, `Expected >=10 distinct frames ON, got ${onSummary.minDistinctFrames}`);
} finally {
  await browser.close();
  server.close();
}
