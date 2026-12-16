/**
 * Real-ROM Gate G8 / Contract C-AUDIO-SPSC-SAB Soak Runner (ADR v3.1 D12, G8).
 *
 * Runs real N64 ROM emulation (`KN_ROM` / `KN_ROM_URL`) inside `kn_core_webgl2.wasm` on a dedicated Web Worker
 * with a transferred OffscreenCanvas WebGL2, stepping production `_kn_host_rb_step` at real 60 Hz for
 * `KN_G8_DURATION_SEC` (default 600 s = 36,000 frames) with periodic forced rollbacks (depths 1..7 every
 * 30 frames) while:
 *   - the worker drains the REAL Mupen64Plus PCM (`_kn_host_audio_get_ptr/_get_frames/_clear` -> HEAP16) into the
 *     production `SabAudioRing` using the production `createAudioDrain` (web/workers/core-audio-drain.ts).
 *     There is NO synthetic signal anywhere in this runner.
 *   - Chromium's real `AudioWorkletProcessor` drains 128-frame quanta from the same SharedArrayBuffer via the
 *     production `SabAudioConsumer` on the browser audio thread and measures the RMS it actually rendered.
 *   - The runner asserts: non-silent real PCM (core-side, ring-side and worklet-side RMS), PCM conservation
 *     (frames written to the ring == frames the core produced, resampled), real replay suppression measured
 *     from the C core's own counters, 0 underruns, 0 overruns, >= 1 forced rollback per 30 frames, and clean
 *     attempt-change flush semantics.
 *
 * Strictly fail-closed per K4: red if KN_ROM/KN_ROM_URL or kn_core_webgl2.{mjs,wasm} is missing.
 *
 * Env: KN_ROM (path) | KN_ROM_URL, KN_G8_DURATION_SEC (default 600), KN_G8_ADAPTIVE=0 (disable adaptive rate control), KN_CHROME_PATH / KN_CHROME_CHANNEL.
 * Dev-host knobs that never loosen an assertion: KN_G8_CANVAS_W/H (default 640x480), KN_G8_WARMUP_FRAMES (default 320),
 * KN_G8_CORE_VARIANT=null_video (GL-less build of the same core for GPU-less hosts; the PASS line is labelled
 * "NOT GATE EVIDENCE").
 *
 * Seeded K4 negative controls (`KN_G8_MUTANT`), each a real logic bug in the measured drain path:
 *   silent-drain      drain reads a stale all-zero HEAP16 view (the classic "view replaced on memory growth" bug)
 *   drop-pcm          drain is skipped (PCM discarded) on every 8th forward step
 *   duplicate-replay  on rollback steps the producer re-writes the previous forward chunks: a ring-side duplicate write
 *                     caught by the ring-vs-core conservation oracle (the core's own counters never see it)
 *   leak-replay       the CORE stops suppressing replay audio: on rollback steps it reports (1 + replayed frames) x
 *                     the PCM of a forward step, and the drain duplicates it. Everything downstream stays
 *                     self-consistent (conservation holds), so ONLY the core-side replay oracle
 *                     (`replayStepsOverForwardMax`) can catch it
 */
import assert from 'node:assert/strict';
import {
  bundleTsModule,
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  loadCoreDist,
  loadRomBytes,
  readChoiceEnv,
  readMutantEnv,
  readNumberEnv,
  startGateServer,
  withWatchdog,
} from './lib-gate-common.mjs';

const DURATION_SEC = readNumberEnv('KN_G8_DURATION_SEC', 600, 1);
const ADAPTIVE_RATE = process.env.KN_G8_ADAPTIVE !== '0';
const MUTANT = readMutantEnv('KN_G8_MUTANT', ['silent-drain', 'drop-pcm', 'duplicate-replay', 'leak-replay']);
// Render target. 640x480 is the gate default; a smaller value exists ONLY so software-GL (SwiftShader) dev
// containers can keep 60 Hz. The value used is echoed in the result.
const CANVAS_W = readNumberEnv('KN_G8_CANVAS_W', 640, 64);
const CANVAS_H = readNumberEnv('KN_G8_CANVAS_H', 480, 64);
// Frames stepped (paced as fast as the machine allows, audio discarded) before the soak is measured. 320 covers boot,
// the Start press and the first shader compile; slow software-GL dev containers can raise it to push compile stalls
// out of the measured span. The value used is echoed in the result.
const WARMUP_FRAMES = readNumberEnv('KN_G8_WARMUP_FRAMES', 320, 320);
const RING_CAPACITY_FRAMES = 8192;
const TARGET_PREBUFFER_FRAMES = 3072; // 64 ms at 48 kHz (centered headroom inside 8192-frame ring)
const TARGET_RATE = 48000;

// Non-silence floors on full-scale-1.0 float PCM (-60 dBFS RMS, -40 dBFS peak): real game audio is far above.
const MIN_PCM_RMS = 0.001;
const MIN_PCM_PEAK = 0.01;
// Ring-side RMS must track the core's own int16 RMS (linear resample + float conversion preserve it within a few %).
const RMS_TRACK_MIN = 0.85;
const RMS_TRACK_MAX = 1.15;
// Frames written to the ring vs. frames the core produced (resampled): the drain must neither drop nor duplicate.
const MAX_CONSERVATION_ERROR = 0.005;

// DEV-ONLY: `null_video` swaps in the GL-less build of the same core so the audio path can be exercised on
// machines without a GPU. It is NOT gate evidence (the gate is defined on the shipping WebGL2 core).
const CORE_VARIANT = readChoiceEnv('KN_G8_CORE_VARIANT', ['webgl2', 'null_video'], 'webgl2');
const rom = await loadRomBytes();
const core = loadCoreDist(CORE_VARIANT);
const sabRingJs = await bundleTsModule('web/audio/sab-audio-ring.ts');
const sabWorkletLibJs = await bundleTsModule('web/audio/sab-audio-worklet.ts');
const audioDrainJs = await bundleTsModule('web/workers/core-audio-drain.ts');

const AUDIO_WORKLET_PROCESSOR_JS = `
import { SabAudioConsumer } from '/audio/sab-audio-worklet.js';

class KnG8AudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { sab, targetFillFrames, adaptiveEnabled } = options.processorOptions;
    this.consumer = new SabAudioConsumer(sab, { targetFillFrames, adaptiveEnabled });
    this.quantaRendered = 0;
    this.active = false;
    this.sumSq = 0;
    this.samples = 0;
    this.peak = 0;
    this.nonSilentQuanta = 0;
    this.port.onmessage = (ev) => {
      if (ev.data?.type === 'start') {
        this.active = true;
      } else if (ev.data?.type === 'stop') {
        this.active = false;
        this.port.postMessage({
          type: 'stopped',
          quantaRendered: this.quantaRendered,
          renderedSamples: this.samples,
          renderedSumSq: this.sumSq,
          renderedPeak: this.peak,
          nonSilentQuanta: this.nonSilentQuanta,
        });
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
    let quantumPeak = 0;
    for (let i = 0; i < left.length; i += 1) {
      const l = left[i];
      const r = right[i];
      this.sumSq += l * l + r * r;
      const a = Math.max(Math.abs(l), Math.abs(r));
      if (a > quantumPeak) quantumPeak = a;
    }
    this.samples += left.length * 2;
    if (quantumPeak > this.peak) this.peak = quantumPeak;
    if (quantumPeak > 0.0005) this.nonSilentQuanta += 1;
    return true;
  }
}

registerProcessor('kn-g8-audio-processor', KnG8AudioProcessor);
`;

const WORKER_JS = `
import createCore from '/core/${core.baseName}.mjs';
import { SabAudioRing } from '/audio/sab-audio-ring.js';
import { createAudioDrain } from '/workers/core-audio-drain.js';

const STEREO_INT16_MAX = 48000 * 2;

self.onmessage = async (ev) => {
  const { canvas, sab, durationSec, targetPrebufferFrames, targetRate, mutant, warmupFrames, coreVariant } = ev.data;
  try {
    const mod = await createCore({ locateFile: (p) => '/core/' + p });
    if (coreVariant === 'webgl2') {
      const gl = canvas.getContext('webgl2', {
        alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: false,
      });
      if (!gl) throw new Error('OffscreenCanvas WebGL2 context unavailable');
      const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
      mod.GL.makeContextCurrent(handle);
    }

    const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
    if (mod._kn_host_bootstrap_init() !== 0) throw new Error('kn_host_bootstrap_init failed');

    const romPtr = mod._malloc(romBuf.byteLength);
    mod.HEAPU8.set(romBuf, romPtr);
    const loadRc = mod._kn_host_load_rom(romPtr, romBuf.byteLength);
    mod._free(romPtr);
    if (loadRc !== 0) throw new Error('kn_host_load_rom failed: ' + loadRc);

    if (mod._kn_host_step_frame(0) !== 0) throw new Error('initial boot frame failed');
    if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('kn_host_rb_init failed');
    mod._kn_host_audio_clear(); // the boot frame's PCM must not leak into the soak (same as production rbInit)

    const ring = new SabAudioRing(sab);
    const totalFrames = Math.round(durationSec * 60);

    // Tap on the exact PCM the production drain hands to the ring (real core audio, post resample).
    const ringTap = { writes: 0, frames: 0, sumSq: 0, peak: 0 };
    const chunkLog = [];
    let rewriting = false;
    const sink = {
      writeInterleaved(samples, inReplay) {
        let sq = 0;
        let pk = 0;
        for (let i = 0; i < samples.length; i += 1) {
          const v = samples[i];
          sq += v * v;
          const a = Math.abs(v);
          if (a > pk) pk = a;
        }
        ringTap.writes += 1;
        ringTap.frames += samples.length >> 1;
        ringTap.sumSq += sq;
        if (pk > ringTap.peak) ringTap.peak = pk;
        if (mutant === 'duplicate-replay' && !rewriting) {
          chunkLog.push(samples.slice());
          if (chunkLog.length > 8) chunkLog.shift();
        }
        return ring.writeInterleaved(samples, inReplay);
      },
    };

    // Seeded bug 'silent-drain': the drain's HEAP16 view is a stale all-zero buffer instead of the live heap.
    let coreView = mod;
    if (mutant === 'silent-drain') {
      let zeroHeap = null;
      coreView = {
        get HEAP16() {
          const need = (mod._kn_host_audio_get_ptr() >>> 1) + STEREO_INT16_MAX + 16;
          if (zeroHeap === null || zeroHeap.length < need) zeroHeap = new Int16Array(need);
          return zeroHeap;
        },
        _kn_host_audio_get_ptr: () => mod._kn_host_audio_get_ptr(),
        _kn_host_audio_get_frames: () => mod._kn_host_audio_get_frames(),
        _kn_host_audio_clear: () => mod._kn_host_audio_clear(),
        _kn_host_audio_get_rate: () => mod._kn_host_audio_get_rate(),
      };
    }
    // Seeded bug 'leak-replay': a core whose replay-audio suppression regressed hands the host (1 + replayed) x the
    // PCM of a forward step on rollback steps. Both the oracle's measurement and the drain see the leaking core.
    let leakFactor = 1;
    const coreAudioFrames = () => mod._kn_host_audio_get_frames() * leakFactor;
    if (mutant === 'leak-replay') {
      coreView = {
        get HEAP16() {
          return mod.HEAP16;
        },
        _kn_host_audio_get_ptr: () => mod._kn_host_audio_get_ptr(),
        _kn_host_audio_get_frames: coreAudioFrames,
        _kn_host_audio_clear: () => mod._kn_host_audio_clear(),
        _kn_host_audio_get_rate: () => mod._kn_host_audio_get_rate(),
      };
    }
    const drain = createAudioDrain(coreView, sink, targetRate);

    // Warmup (pressing Start at 260..265) past boot & initial GLideN64 shader compile.
    for (let f = 0; f < warmupFrames; f += 1) {
      const btn = f >= 260 && f < 266 ? 1 << 3 : 0;
      mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
      if (mod._kn_host_rb_step(btn, 0, 0, 0, 0) < 0) throw new Error('warmup rb_step failed at ' + f);
    }
    mod._kn_host_audio_clear();
    const audioFramesBefore = mod._kn_host_get_audio_frame_count();
    const rollbacksBefore = mod._kn_host_rb_get_rollbacks();
    const coreRate = mod._kn_host_audio_get_rate();

    // Pre-buffer target latency (silence) before AudioWorklet begins draining, then start the soak.
    ring.writeInterleaved(new Float32Array(targetPrebufferFrames * 2), false);
    ringTap.writes = 0;
    ringTap.frames = 0;
    self.postMessage({ type: 'ready' });

    let simFrame = warmupFrames;
    let minFill = Infinity;
    let maxFill = 0;
    let maxStepMs = 0;
    let maxStepAtFrame = -1;
    const stepMsAll = [];
    let pendingMispredictFrame = -1;
    let pendingDepth = 0;
    let forwardSteps = 0;
    let droppedSteps = 0;
    let coreFramesProduced = 0; // frames the core handed to the host (kn_host_audio_get_frames), pre-drain
    let corePcmSumSq = 0; // independent read of the core's int16 buffer (does not go through the drain)
    let corePcmPeak = 0;
    const fwdFrames = []; // per non-replay step core frames
    const replayStepFrames = []; // per replay step core frames
    let replayStepsObserved = 0;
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
        pendingDepth = (Math.floor(i / 30) % 7) + 1;
        pendingMispredictFrame = simFrame;
      }

      // Withhold remote input for pendingDepth frames, then feed mispredicted inputs through simFrame (inclusive).
      const triggerRollbackNow = pendingMispredictFrame >= 0 && simFrame === pendingMispredictFrame + pendingDepth;
      if (triggerRollbackNow) {
        const lx = Math.floor(i / 30) % 2 === 0 ? 45 : -45;
        for (let d = 0; d <= pendingDepth; d += 1) {
          mod._kn_host_rb_feed(1, pendingMispredictFrame + d, 0, lx, 0, 0, 0);
        }
        pendingMispredictFrame = -1;
      } else if (pendingMispredictFrame < 0) {
        mod._kn_host_rb_feed(1, simFrame, 0, 0, 0, 0, 0);
      }

      // Active local stick input keeps the menu/game session active during the soak.
      const localLx = (i >> 4) & 1 ? 40 : -40;
      const replayBefore = mod._kn_host_rb_get_replay_frames();
      const rc = mod._kn_host_rb_step(0, localLx, 0, 0, 0);
      if (rc < 0) throw new Error('kn_host_rb_step failed at frame ' + simFrame + ': ' + rc);
      simFrame += 1;
      const replayedThisStep = (mod._kn_host_rb_get_replay_frames() - replayBefore) >>> 0;

      // What the core actually handed to the host this step, read independently of the drain.
      leakFactor = mutant === 'leak-replay' && replayedThisStep > 0 ? 1 + replayedThisStep : 1;
      const srcFrames = coreAudioFrames();
      const realFrames = mod._kn_host_audio_get_frames(); // the PCM actually in the buffer (== srcFrames unless leaking)
      coreFramesProduced += srcFrames;
      if (realFrames > 0) {
        const base = mod._kn_host_audio_get_ptr() >>> 1;
        const heap16 = mod.HEAP16;
        let sq = 0;
        let pk = 0;
        for (let k = 0; k < realFrames * 2; k += 1) {
          const v = heap16[base + k] / 32768;
          sq += v * v;
          const a = Math.abs(v);
          if (a > pk) pk = a;
        }
        corePcmSumSq += sq;
        if (pk > corePcmPeak) corePcmPeak = pk;
      }
      if (replayedThisStep > 0) {
        replayStepsObserved += 1;
        replayStepFrames.push(srcFrames);
      } else {
        fwdFrames.push(srcFrames);
      }

      // Production drain (core PCM -> float -> resample -> SabAudioRing). Seeded bug 'drop-pcm' discards PCM.
      forwardSteps += 1;
      if (mutant === 'drop-pcm' && replayedThisStep === 0 && forwardSteps % 8 === 0) {
        mod._kn_host_audio_clear();
        droppedSteps += 1;
      } else {
        drain();
      }
      // Seeded bug 'duplicate-replay': re-write previous forward chunks on rollback steps (leaked replay audio).
      if (mutant === 'duplicate-replay' && replayedThisStep > 0) {
        rewriting = true;
        for (const chunk of chunkLog.slice(-replayedThisStep)) sink.writeInterleaved(chunk, false);
        rewriting = false;
      }

      const stepElapsed = performance.now() - stepT0;
      if (stepElapsed > maxStepMs) {
        maxStepMs = stepElapsed;
        maxStepAtFrame = simFrame;
      }
      stepMsAll.push(stepElapsed);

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
    const rollbacks = (mod._kn_host_rb_get_rollbacks() - rollbacksBefore) >>> 0;
    const replayFrames = mod._kn_host_rb_get_replay_frames();

    // Replay suppression, measured from the core: a leaked replayed frame would double a step's PCM.
    const sortedFwd = [...fwdFrames].sort((a, b) => a - b);
    const fwdP99 = sortedFwd[Math.min(sortedFwd.length - 1, Math.floor(sortedFwd.length * 0.99))] ?? 0;
    const replayStepsOverForwardMax = replayStepFrames.filter((n) => n > fwdP99 * 1.05).length;

    const stepSorted = [...stepMsAll].sort((a, b) => a - b);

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
      replayStepsObserved,
      replayStepsOverForwardMax,
      fwdStepFramesP99: fwdP99,
      droppedSteps,
      coreRate,
      audioFramesProduced,
      coreFramesProduced,
      corePcmRms: Number(Math.sqrt(corePcmSumSq / Math.max(1, coreFramesProduced * 2)).toFixed(6)),
      corePcmPeak: Number(corePcmPeak.toFixed(6)),
      ringFramesWritten: ringTap.frames,
      ringPcmRms: Number(Math.sqrt(ringTap.sumSq / Math.max(1, ringTap.frames * 2)).toFixed(6)),
      ringPcmPeak: Number(ringTap.peak.toFixed(6)),
      underruns: finalStats.underruns,
      overruns: finalStats.overruns,
      finalBufferedFrames: finalStats.bufferedFrames,
      minFill,
      maxFill,
      maxStepMs: Number(maxStepMs.toFixed(3)),
      maxStepAtFrame,
      stepP50Ms: Number(stepSorted[Math.floor(stepSorted.length * 0.5)].toFixed(3)),
      stepP95Ms: Number(stepSorted[Math.floor(stepSorted.length * 0.95)].toFixed(3)),
      stepsOverFrameBudget: stepMsAll.filter((ms) => ms > 1000 / 60).length,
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
<canvas id="c" width="${CANVAS_W}" height="${CANVAS_H}"></canvas>
<script type="module">
import { createAudioRingSab } from '/audio/sab-audio-ring.js';

globalThis.__runG8Soak = async ({ durationSec, adaptiveEnabled, capacityFrames, targetPrebufferFrames, targetRate, mutant, warmupFrames, coreVariant }) => {
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer !== 'function') {
    throw new Error('COOP/COEP SharedArrayBuffer isolation required for G8');
  }
  const sab = createAudioRingSab(capacityFrames);
  const ctx = new AudioContext({ sampleRate: targetRate, latencyHint: 'interactive' });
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

    worker.postMessage(
      { canvas: offscreen, sab, durationSec, targetPrebufferFrames, targetRate, mutant, warmupFrames, coreVariant },
      [offscreen],
    );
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
    nonSilentQuanta: stopped.nonSilentQuanta,
    workletPcmRms: Number(Math.sqrt(stopped.renderedSumSq / Math.max(1, stopped.renderedSamples)).toFixed(6)),
    workletPcmPeak: Number(stopped.renderedPeak.toFixed(6)),
    postFlushMaxAbs: flushChecked.maxAbs,
    ...workerResult,
  };
};
</script>
</body>
</html>`;

const server = await startGateServer({
  '/': { type: HTML_TYPE, body: HTML_PAGE },
  '/worker.js': { type: JS_TYPE, body: WORKER_JS },
  '/audio/sab-audio-ring.js': { type: JS_TYPE, body: sabRingJs },
  '/audio/sab-audio-worklet.js': { type: JS_TYPE, body: sabWorkletLibJs },
  '/audio/worklet-processor.js': { type: JS_TYPE, body: AUDIO_WORKLET_PROCESSOR_JS },
  '/workers/core-audio-drain.js': { type: JS_TYPE, body: audioDrainJs },
  [`/core/${core.baseName}.mjs`]: { type: JS_TYPE, body: core.mjs },
  [`/core/${core.baseName}.wasm`]: { type: 'application/wasm', body: core.wasm },
  '/rom.z64': { type: 'application/octet-stream', body: rom.bytes },
});

let browser;
let failure = null;
try {
  browser = await launchGateChromium(['--autoplay-policy=no-user-gesture-required']);
  const page = await browser.newPage();
  page.on('console', (m) => {
    if (m.text().startsWith('[G8 progress]')) console.log(m.text());
  });
  page.on('pageerror', (e) => console.error('[G8 pageerror]', e.message));
  await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
  const result = await withWatchdog(
    page.evaluate((opts) => globalThis.__runG8Soak(opts), {
      durationSec: DURATION_SEC,
      adaptiveEnabled: ADAPTIVE_RATE,
      capacityFrames: RING_CAPACITY_FRAMES,
      targetPrebufferFrames: TARGET_PREBUFFER_FRAMES,
      targetRate: TARGET_RATE,
      mutant: MUTANT,
      warmupFrames: WARMUP_FRAMES,
      coreVariant: CORE_VARIANT,
    }),
    Math.max(120_000, DURATION_SEC * 1000 + 180_000),
    'G8',
  );

  console.log('\n[G8 REAL-ROM SAB AUDIOWORKLET SOAK RESULT]');
  console.log(
    JSON.stringify(
      {
        rom: rom.source,
        mutant: MUTANT || null,
        adaptiveRate: ADAPTIVE_RATE,
        coreVariant: CORE_VARIANT,
        canvas: `${CANVAS_W}x${CANVAS_H}`,
        warmupFrames: WARMUP_FRAMES,
        ...result,
      },
      null,
      2,
    ),
  );

  assert.equal(result.ok, true, `G8 soak worker failed: ${result.error ?? 'unknown'}`);
  assert.equal(result.sampleRate, TARGET_RATE, `Expected ${TARGET_RATE} Hz AudioContext, got ${result.sampleRate}`);
  const expectedMinQuanta = Math.floor(DURATION_SEC * 350); // 48000/128 = 375 quanta/sec
  assert.ok(
    result.quantaRendered >= expectedMinQuanta,
    `AudioWorklet did not drain in real time: ${result.quantaRendered} < ${expectedMinQuanta}`,
  );

  // --- Real PCM: produced by Mupen64Plus, carried through the production drain, rendered by the worklet. ---
  assert.ok(
    result.audioFramesProduced > 0,
    `Expected real Mupen64Plus audio frames > 0, got ${result.audioFramesProduced}`,
  );
  assert.ok(
    result.coreFramesProduced > 0,
    `Core handed the host no PCM (coreFramesProduced=${result.coreFramesProduced})`,
  );
  assert.ok(
    result.corePcmRms >= MIN_PCM_RMS && result.corePcmPeak >= MIN_PCM_PEAK,
    `G8 FAILED: core PCM is silent (rms=${result.corePcmRms} < ${MIN_PCM_RMS} or peak=${result.corePcmPeak} < ${MIN_PCM_PEAK})`,
  );
  assert.ok(
    result.ringPcmRms >= MIN_PCM_RMS && result.ringPcmPeak >= MIN_PCM_PEAK,
    `G8 FAILED: PCM written to the SAB ring is silent (rms=${result.ringPcmRms}, peak=${result.ringPcmPeak}); drain lost the real core audio`,
  );
  const rmsTrack = result.ringPcmRms / result.corePcmRms;
  assert.ok(
    rmsTrack >= RMS_TRACK_MIN && rmsTrack <= RMS_TRACK_MAX,
    `G8 FAILED: ring RMS/core RMS=${rmsTrack.toFixed(3)} outside [${RMS_TRACK_MIN}, ${RMS_TRACK_MAX}]`,
  );
  assert.ok(
    result.workletPcmRms >= MIN_PCM_RMS && result.workletPcmPeak >= MIN_PCM_PEAK && result.nonSilentQuanta > 0,
    `G8 FAILED: AudioWorklet rendered silence (rms=${result.workletPcmRms}, peak=${result.workletPcmPeak}, nonSilentQuanta=${result.nonSilentQuanta})`,
  );
  const expectedRingFrames = (result.coreFramesProduced * TARGET_RATE) / result.coreRate;
  const conservationError = Math.abs(result.ringFramesWritten - expectedRingFrames) / expectedRingFrames;
  assert.ok(
    conservationError <= MAX_CONSERVATION_ERROR,
    `G8 FAILED: ring received ${result.ringFramesWritten} frames but core produced ${expectedRingFrames.toFixed(0)} (resampled): error=${(conservationError * 100).toFixed(2)}% > ${MAX_CONSERVATION_ERROR * 100}% (dropped or duplicated PCM)`,
  );

  // --- Rollbacks and real replay suppression (measured from the C core's own counters). ---
  const expectedMinRollbacks = Math.max(1, Math.floor((DURATION_SEC * 60) / 30) - 5);
  assert.ok(
    result.rollbacks >= expectedMinRollbacks,
    `Expected >= ${expectedMinRollbacks} real rollbacks, got ${result.rollbacks}`,
  );
  assert.ok(result.replayStepsObserved > 0, 'No replayed step observed; replay suppression was not exercised');
  assert.equal(
    result.replayStepsOverForwardMax,
    0,
    `G8 FAILED: ${result.replayStepsOverForwardMax} rollback steps carried more PCM than a forward step (p99=${result.fwdStepFramesP99} frames): replay audio leaked`,
  );

  assert.equal(result.underruns, 0, `G8 FAILED: audio underruns=${result.underruns} (required: 0)`);
  assert.equal(result.overruns, 0, `G8 FAILED: audio overruns=${result.overruns} (required: 0)`);
  assert.equal(result.postFlushBufferedFrames, 0, 'Expected 0 buffered frames after flush()');
  assert.equal(result.postFlushEpoch, 1, 'Expected flushEpoch=1 after attempt-change flush');
  assert.equal(result.postFlushMaxAbs, 0, 'Expected exact silence after attempt-change flush');

  const devOnly = CORE_VARIANT === 'webgl2' ? '' : ` (DEV-ONLY ${CORE_VARIANT} core: NOT GATE EVIDENCE)`;
  console.log(
    `PASS [G8 Real-ROM Soak${devOnly}]: ${result.totalFrames} frames (${result.elapsedSec}s), ${result.rollbacks} rollbacks (${result.replayFrames} replays, ${result.replayStepsObserved} replay steps, 0 leaked), real PCM rms core=${result.corePcmRms} ring=${result.ringPcmRms} worklet=${result.workletPcmRms}, ${result.quantaRendered} AudioWorklet quanta, underruns=0, overruns=0, fill=[${result.minFill}..${result.maxFill}]/${RING_CAPACITY_FRAMES}.`,
  );
} catch (err) {
  failure = err;
  console.error(
    `G8 FAILED${MUTANT ? ` (seeded mutant "${MUTANT}")` : ''}: ${err instanceof Error ? err.message : String(err)}`,
  );
} finally {
  if (browser) await browser.close();
  server.close();
}
process.exit(failure ? 1 : 0);
