/**
 * R3 Gate-0 / Regression Benchmark: End-to-End Input-to-Frame Latency (Solo vs 2P LAN / Typical / Degraded).
 *
 * Strictly fail-closed per K4 (unless explicitly passed `--tier1-only` for driver-only smoke):
 * fails red if KN_ROM/KN_ROM_URL or core/dist/kn_core_webgl2.{mjs,wasm} is missing.
 *
 * Tier 1: Node.js real-time `setTimeout` + `InputSabWriter` + `EngineDriver` trace (N >= 60 trials/profile).
 * Tier 2: Chromium WebGL2 `OffscreenCanvas` Worker + `kn_core_webgl2` + `ssb64-us.z64` (N >= 60 trials/profile).
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  bundleTsModule,
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  loadCoreDist,
  loadRomBytes,
  percentile,
  startGateServer,
  withWatchdog,
} from './lib-gate-common.mjs';
import { createInputSab, InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import { SeededRng } from '../../web/netcode/local-fake-transport.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import { computeAutoDelayFrames, DEFAULT_AUTO_DELAY_FRAMES } from '../../web/play/auto-delay.ts';
import { EngineDriver, normalizeAttempt } from '../../web/workers/engine-driver.ts';
import { applyRemoteBatchAndWake } from '../../web/workers/worker-driver-host.ts';

const TIER1_ONLY = process.argv.includes('--tier1-only');
const TRIALS = Number(process.env.KN_R3_TRIALS ?? '60');
const WATCHDOG_MS = Number(process.env.KN_WATCHDOG_MS ?? '180000');

const PROFILES = [
  { id: 'solo_0f', label: 'Solo (delay=0)', numPlayers: 1, delayFrames: 0, rttMs: 0, jitterMs: 0, lossRate: 0 },
  {
    id: 'lan_20ms_d2',
    label: '2P LAN (20ms, 2ms jitter, 0% loss, delay=2)',
    numPlayers: 2,
    delayFrames: 2,
    rttMs: 20,
    jitterMs: 2,
    lossRate: 0,
  },
  {
    id: 'typical_60ms_d2',
    label: '2P Typical (60ms, 10ms jitter, 1% loss, delay=2)',
    numPlayers: 2,
    delayFrames: 2,
    rttMs: 60,
    jitterMs: 10,
    lossRate: 0.01,
  },
  {
    id: 'degraded_120ms_d2',
    label: '2P Degraded (120ms, 25ms jitter, 5% loss, delay=2)',
    numPlayers: 2,
    delayFrames: 2,
    rttMs: 120,
    jitterMs: 25,
    lossRate: 0.05,
  },
  {
    id: 'lan_20ms_d1',
    label: '2P LAN (20ms, 2ms jitter, 0% loss, delay=1)',
    numPlayers: 2,
    delayFrames: 1,
    rttMs: 20,
    jitterMs: 2,
    lossRate: 0,
  },
  {
    id: 'typical_60ms_d1',
    label: '2P Typical (60ms, 10ms jitter, 1% loss, delay=1)',
    numPlayers: 2,
    delayFrames: 1,
    rttMs: 60,
    jitterMs: 10,
    lossRate: 0.01,
  },
  {
    id: 'degraded_120ms_d1',
    label: '2P Degraded (120ms, 25ms jitter, 5% loss, delay=1)',
    numPlayers: 2,
    delayFrames: 1,
    rttMs: 120,
    jitterMs: 25,
    lossRate: 0.05,
  },
];

class FastBridge {
  constructor(attempt) {
    this.numPlayers = attempt.numPlayers;
    this.localSlot = attempt.localSlot;
    this.delay = attempt.delayFrames;
    this.currentFrame = 0;
    this.rollbackCount = 0;
    this.highest = new Int32Array(4).fill(-1);
    this.tag = Array.from({ length: 4 }, () => new Int32Array(256).fill(-1));
    for (let f = 0; f < this.delay; f += 1) {
      for (let p = 0; p < this.numPlayers; p += 1) this.tag[p][f % 256] = f;
    }
    for (let p = 0; p < this.numPlayers; p += 1) this.advance(p);
  }
  getHighestContiguous(slot) {
    return this.highest[slot] ?? -1;
  }
  advance(slot) {
    for (;;) {
      const next = this.highest[slot] + 1;
      if (this.tag[slot][next % 256] !== next) return;
      this.highest[slot] = next;
    }
  }
  confirmedFrame() {
    let c = Number.MAX_SAFE_INTEGER;
    for (let p = 0; p < this.numPlayers; p += 1) c = Math.min(c, this.highest[p]);
    return c;
  }
  feed(slot, frame, _input) {
    if (slot < 0 || slot >= this.numPlayers || frame < 0) return 0;
    const idx = frame % 256;
    if (this.tag[slot][idx] === frame) return 0;
    this.tag[slot][idx] = frame;
    this.advance(slot);
    return 0;
  }
  step(_input) {
    const inputFrame = this.currentFrame + this.delay;
    const idx = inputFrame % 256;
    if (this.tag[this.localSlot][idx] !== inputFrame) {
      this.tag[this.localSlot][idx] = inputFrame;
      this.advance(this.localSlot);
    }
    if (this.numPlayers > 1 && this.currentFrame - this.confirmedFrame() > 7) return -5;
    this.currentFrame += 1;
    return this.currentFrame;
  }
  rollbacks() {
    return this.rollbackCount;
  }
  sampleConfirmedHash(frame) {
    return (frame + 1) | 0;
  }
}

async function runTier1Profile(profile, trials) {
  const mask = profile.numPlayers === 1 ? 0b01 : 0b11;
  const rng = new SeededRng(0x31337 ^ profile.id.length ^ profile.delayFrames);
  const sab0 = createInputSab();
  const writer0 = new InputSabWriter(sab0);
  const reader0 = new InputSabReader(sab0);
  const oneWayMs = profile.rttMs / 2;

  const bridges =
    profile.numPlayers === 1
      ? [new FastBridge(normalizeAttempt(mask, 0, 0, false))]
      : [
          new FastBridge(normalizeAttempt(mask, 0, profile.delayFrames, false)),
          new FastBridge(normalizeAttempt(mask, 1, profile.delayFrames, false)),
        ];

  const drivers = [];
  const timers = [null, null];
  const pumps = [null, null];
  const pendingNet = new Set();
  const trialInjectMs = new Map();
  const trialConsumeMs = new Map();
  const targetFrameToTrial = new Map();
  const t0ToT1 = [];
  const t0ToT2 = [];
  let stopped = false;

  const scheduleWake = (slot, ms) => {
    if (stopped || !pumps[slot]) return;
    if (timers[slot] !== null) clearTimeout(timers[slot]);
    timers[slot] = setTimeout(pumps[slot], ms);
  };

  const deliverInputs = (toSlot, pkt) => {
    if (stopped) return;
    if (profile.lossRate > 0 && rng.nextFloat() < profile.lossRate) return;
    const jitter = profile.jitterMs > 0 ? rng.nextInt(profile.jitterMs + 1) : 0;
    const delayMs = oneWayMs + jitter;
    const copy = pkt.frames.map((f) => ({ ...f }));
    const send = () => {
      if (stopped) return;
      const d = drivers[toSlot];
      if (!d) return;
      applyRemoteBatchAndWake(
        d,
        pkt.slot,
        pkt.startFrame,
        copy,
        pkt.ackFrame,
        (ms) => scheduleWake(toSlot, ms),
        undefined,
        pkt.nackMask,
      );
    };
    if (delayMs <= 0) send();
    else {
      const t = setTimeout(() => {
        pendingNet.delete(t);
        send();
      }, delayMs);
      pendingNet.add(t);
    }
  };

  for (let slot = 0; slot < profile.numPlayers; slot += 1) {
    const other = slot === 0 ? 1 : 0;
    const d = new EngineDriver(
      bridges[slot],
      {
        nowMs: () => performance.now(),
        readLocalInput: () => {
          if (slot !== 0) return NEUTRAL_INPUT;
          const inp = reader0.consumeForward();
          if (inp.buttons > 0 && !trialConsumeMs.has(inp.buttons)) {
            const now = performance.now();
            trialConsumeMs.set(inp.buttons, now);
            const targetFrame = drivers[0].getSimFrame() + profile.delayFrames;
            targetFrameToTrial.set(targetFrame, inp.buttons);
          }
          return inp;
        },
        sendLocalInput: (pkt) => {
          if (profile.numPlayers > 1) deliverInputs(pkt.targetSlot ?? other, pkt);
        },
        onStepped: (simFrame) => {
          if (slot !== 0) return;
          const steppedFrame = simFrame - 1;
          const trialId = targetFrameToTrial.get(steppedFrame);
          if (trialId !== undefined) {
            const doneMs = performance.now();
            const t0 = trialInjectMs.get(trialId);
            const t1 = trialConsumeMs.get(trialId);
            if (t0 !== undefined && t1 !== undefined) {
              t0ToT1.push(t1 - t0);
              t0ToT2.push(doneMs - t0);
            }
          }
        },
        emitStats: () => {},
        emitGapAsk: (ask) => {
          if (stopped || profile.numPlayers === 1) return;
          const t = setTimeout(
            () => {
              pendingNet.delete(t);
              if (!stopped) drivers[ask.targetSlot]?.handleGapAsk(slot, ask.targetSlot, ask.fromFrame, ask.toFrame);
            },
            Math.max(1, oneWayMs),
          );
          pendingNet.add(t);
        },
        emitStalled: () => {},
        emitStallCleared: () => {},
        fail: (code, msg) => {
          throw new Error(`Tier1 ${profile.id} slot=${slot} failed: ${code}: ${msg}`);
        },
      },
      {
        attemptId: 1,
        localSlot: slot,
        activeSlotMask: mask,
        delayFrames: profile.delayFrames,
        mode: 'rollback',
        stallTimeoutMs: 10_000,
      },
    );
    drivers.push(d);
  }

  const startPump = (slot) => {
    const pump = () => {
      if (stopped) return;
      timers[slot] = null;
      const wake = drivers[slot].tick();
      if (!drivers[slot].isStopped() && !stopped) {
        scheduleWake(slot, wake);
      }
    };
    pumps[slot] = pump;
    scheduleWake(slot, 0);
  };
  for (let slot = 0; slot < profile.numPlayers; slot += 1) startPump(slot);

  // Warmup 250ms, then inject `trials` distinct button-tagged pulses cleanly.
  await new Promise((r) => setTimeout(r, 250));
  for (let k = 1; k <= trials; k += 1) {
    const trialTag = ((k % 0xfeff) + 1) & 0xffff;
    trialInjectMs.set(trialTag, performance.now());
    writer0.publish({ buttons: trialTag, lx: 0, ly: 0, cx: 0, cy: 0 });
    const deadline = performance.now() + 500;
    while (!trialConsumeMs.has(trialTag) && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2));
    }
    writer0.publish(NEUTRAL_INPUT);
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 250));

  stopped = true;
  for (const t of timers) if (t !== null) clearTimeout(t);
  for (const t of pendingNet) clearTimeout(t);
  for (const d of drivers) d.stop();

  assert.ok(t0ToT2.length >= Math.floor(trials * 0.9), `${profile.id}: captured ${t0ToT2.length}/${trials} trials`);
  return {
    id: profile.id,
    label: profile.label,
    delayFrames: profile.delayFrames,
    trialsCaptured: t0ToT2.length,
    captureToConsumeP50Ms: percentile(t0ToT1, 0.5),
    inputToFrameP50Ms: percentile(t0ToT2, 0.5),
    inputToFrameP95Ms: percentile(t0ToT2, 0.95),
    inputToFrameP99Ms: percentile(t0ToT2, 0.99),
  };
}

// Execute Tier 1 first
const tier1Results = [];
for (const profile of PROFILES) {
  tier1Results.push(await runTier1Profile(profile, TRIALS));
}
const soloT1 = tier1Results.find((r) => r.id === 'solo_0f');
const tier1Summary = tier1Results.map((r) => ({
  ...r,
  deltaVsSoloP50Ms: Number((r.inputToFrameP50Ms - soloT1.inputToFrameP50Ms).toFixed(3)),
  deltaVsSoloP95Ms: Number((r.inputToFrameP95Ms - soloT1.inputToFrameP95Ms).toFixed(3)),
  deltaVsSoloP99Ms: Number((r.inputToFrameP99Ms - soloT1.inputToFrameP99Ms).toFixed(3)),
}));

if (TIER1_ONLY) {
  console.log(
    JSON.stringify(
      { benchmark: 'r3_input_latency_tier1_only', trialsPerCondition: TRIALS, tier1: tier1Summary },
      null,
      2,
    ),
  );
  process.exit(0);
}

// Tier 2 (Real-ROM Chromium + kn_core_webgl2 + EngineDriver + InputSabWriter): fail-closed (K4)
const { bytes: romBytes, source: ROM_PATH } = await loadRomBytes();
const { mjs: coreMjs, wasm: coreWasm } = loadCoreDist('webgl2');
const engineDriverBundle = await bundleTsModule('web/workers/engine-driver.ts');
const workerDriverHostBundle = await bundleTsModule('web/workers/worker-driver-host.ts');
const inputSabBundle = await bundleTsModule('web/input/input-sab.ts');

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';
import { EngineDriver, normalizeAttempt } from '/bundles/engine-driver.mjs';
import { applyRemoteBatchAndWake } from '/bundles/worker-driver-host.mjs';
import { InputSabReader } from '/bundles/input-sab.mjs';

const NEUTRAL = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };

class SeededRng {
  constructor(seed) { this.state = (seed >>> 0) || 0x9e3779b9; }
  nextUint32() {
    let x = this.state;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    this.state = x >>> 0;
    return this.state;
  }
  nextFloat() { return this.nextUint32() / 0x100000000; }
  nextInt(m) { return m <= 1 ? 0 : this.nextUint32() % m; }
}

class PeerFastBridge {
  constructor(attempt) {
    this.numPlayers = attempt.numPlayers;
    this.localSlot = attempt.localSlot;
    this.delay = attempt.delayFrames;
    this.currentFrame = 0;
    this.highest = new Int32Array(4).fill(-1);
    this.tag = Array.from({ length: 4 }, () => new Int32Array(256).fill(-1));
    for (let f = 0; f < this.delay; f += 1) {
      for (let p = 0; p < this.numPlayers; p += 1) this.tag[p][f % 256] = f;
    }
    for (let p = 0; p < this.numPlayers; p += 1) this.advance(p);
  }
  getHighestContiguous(slot) { return this.highest[slot] ?? -1; }
  advance(slot) {
    for (;;) {
      const next = this.highest[slot] + 1;
      if (this.tag[slot][next % 256] !== next) return;
      this.highest[slot] = next;
    }
  }
  confirmedFrame() {
    let c = Number.MAX_SAFE_INTEGER;
    for (let p = 0; p < this.numPlayers; p += 1) c = Math.min(c, this.highest[p]);
    return c;
  }
  feed(slot, frame) {
    if (slot < 0 || slot >= this.numPlayers || frame < 0) return 0;
    const idx = frame % 256;
    if (this.tag[slot][idx] === frame) return 0;
    this.tag[slot][idx] = frame;
    this.advance(slot);
    return 0;
  }
  step() {
    const inputFrame = this.currentFrame + this.delay;
    const idx = inputFrame % 256;
    if (this.tag[this.localSlot][idx] !== inputFrame) {
      this.tag[this.localSlot][idx] = inputFrame;
      this.advance(this.localSlot);
    }
    if (this.numPlayers > 1 && this.currentFrame - this.confirmedFrame() > 7) return -5;
    this.currentFrame += 1;
    return this.currentFrame;
  }
  rollbacks() { return 0; }
  sampleConfirmedHash(frame) { return (frame + 1) | 0; }
}

function fnv1aRgba(bytes) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i += 32) {
    h ^= bytes[i]; h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

let activeDrivers = [];
let timers = [];
let pendingNet = new Set();
let stopped = false;

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.kind !== 'run') return;

  const { canvas, inputSab, profile, trials } = msg;
  stopped = false;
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

    const mask = profile.numPlayers === 1 ? 0b01 : 0b11;
    const attempt0 = normalizeAttempt(mask, 0, profile.delayFrames, false);
    if (mod._kn_host_rb_init(1, 0, attempt0.numPlayers, attempt0.delayFrames) !== 0) {
      throw new Error('kn_host_rb_init failed');
    }

    // Warmup 180 frames past N64 logo before starting timed trials.
    for (let f = 0; f < 180; f += 1) {
      if (profile.numPlayers > 1) {
        mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
      }
      const btn = (f === 140 || f === 141) ? 0x0008 : 0;
      if (mod._kn_host_rb_step(btn, 0, 0, 0, 0) < 0) throw new Error('warmup step failed at ' + f);
    }

    // Re-init rollback engine cleanly at frame 0 for timed session.
    mod._kn_host_rb_destroy();
    if (mod._kn_host_rb_init(1, 0, attempt0.numPlayers, attempt0.delayFrames) !== 0) {
      throw new Error('kn_host_rb_init post-warmup failed');
    }

    const sabReader = new InputSabReader(inputSab);
    const rng = new SeededRng(0x8811 ^ profile.delayFrames ^ profile.rttMs);
    const oneWayMs = profile.rttMs / 2;
    const rgba = new Uint8Array(canvas.width * canvas.height * 4);
    const trialConsumeEpochMs = new Map();
    const targetFrameToTrial = new Map();
    const trialTimings = [];

    const coreBridge0 = {
      step: (i) => mod._kn_host_rb_step(i.buttons, i.lx, i.ly, i.cx, i.cy),
      feed: (slot, frame, i) => mod._kn_host_rb_feed(slot, frame, i.buttons, i.lx, i.ly, i.cx, i.cy),
      getHighestContiguous: (slot) => mod._kn_host_rb_get_highest_contiguous(slot),
      rollbacks: () => mod._kn_host_rb_get_rollbacks() >>> 0,
      sampleConfirmedHash: (f) => mod._kn_host_rb_sample_confirmed_hash(f),
    };

    const pumps = [null, null];
    const scheduleWake = (slot, ms) => {
      if (stopped || !pumps[slot]) return;
      if (timers[slot] !== null) clearTimeout(timers[slot]);
      timers[slot] = setTimeout(pumps[slot], ms);
    };

    const deliver = (toSlot, pkt) => {
      if (stopped) return;
      if (profile.lossRate > 0 && rng.nextFloat() < profile.lossRate) return;
      const jitter = profile.jitterMs > 0 ? rng.nextInt(profile.jitterMs + 1) : 0;
      const delayMs = oneWayMs + jitter;
      const copy = pkt.frames.map((f) => ({ ...f }));
      const run = () => {
        if (stopped) return;
        const d = activeDrivers[toSlot];
        if (!d) return;
        applyRemoteBatchAndWake(d, pkt.slot, pkt.startFrame, copy, pkt.ackFrame, (ms) => scheduleWake(toSlot, ms), undefined, pkt.nackMask);
      };
      if (delayMs <= 0) run();
      else {
        const t = setTimeout(() => { pendingNet.delete(t); run(); }, delayMs);
        pendingNet.add(t);
      }
    };

    const d0 = new EngineDriver(
      coreBridge0,
      {
        nowMs: () => performance.now(),
        readLocalInput: () => {
          const inp = sabReader.consumeForward();
          if (inp.lx > 0 && !trialConsumeEpochMs.has(inp.lx)) {
            trialConsumeEpochMs.set(inp.lx, performance.timeOrigin + performance.now());
            targetFrameToTrial.set(d0.getSimFrame() + profile.delayFrames, inp.lx);
            self.postMessage({ kind: 'consumed', trialTag: inp.lx });
          }
          return inp;
        },
        sendLocalInput: (pkt) => {
          if (profile.numPlayers > 1) deliver(pkt.targetSlot ?? 1, pkt);
        },
        onStepped: (simFrame) => {
          const steppedFrame = simFrame - 1;
          const trialTag = targetFrameToTrial.get(steppedFrame);
          if (trialTag !== undefined) {
            const stepEndEpochMs = performance.timeOrigin + performance.now();
            gl.finish();
            gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
            fnv1aRgba(rgba);
            const canvasEpochMs = performance.timeOrigin + performance.now();
            const consumeEpochMs = trialConsumeEpochMs.get(trialTag);
            if (consumeEpochMs !== undefined) {
              trialTimings.push({ trialTag, consumeEpochMs, stepEndEpochMs, canvasEpochMs });
            }
          }
        },
        emitStats: () => {},
        emitGapAsk: (ask) => {
          if (stopped || profile.numPlayers === 1) return;
          const t = setTimeout(() => {
            pendingNet.delete(t);
            if (!stopped) activeDrivers[ask.targetSlot]?.handleGapAsk(0, ask.targetSlot, ask.fromFrame, ask.toFrame);
          }, Math.max(1, oneWayMs));
          pendingNet.add(t);
        },
        emitStalled: () => {},
        emitStallCleared: () => {},
        fail: (code, m) => { throw new Error('Tier2 d0 failed: ' + code + ': ' + m); },
      },
      { attemptId: 1, localSlot: 0, activeSlotMask: mask, delayFrames: profile.delayFrames, mode: 'rollback', stallTimeoutMs: 10000 },
    );
    activeDrivers = [d0];

    if (profile.numPlayers > 1) {
      const d1 = new EngineDriver(
        new PeerFastBridge(normalizeAttempt(mask, 1, profile.delayFrames, false)),
        {
          nowMs: () => performance.now(),
          readLocalInput: () => NEUTRAL,
          sendLocalInput: (pkt) => deliver(pkt.targetSlot ?? 0, pkt),
          onStepped: () => {},
          emitStats: () => {},
          emitGapAsk: (ask) => {
            if (stopped) return;
            const t = setTimeout(() => {
              pendingNet.delete(t);
              if (!stopped) activeDrivers[ask.targetSlot]?.handleGapAsk(1, ask.targetSlot, ask.fromFrame, ask.toFrame);
            }, Math.max(1, oneWayMs));
            pendingNet.add(t);
          },
          emitStalled: () => {},
          emitStallCleared: () => {},
          fail: (code, m) => { throw new Error('Tier2 d1 failed: ' + code + ': ' + m); },
        },
        { attemptId: 1, localSlot: 1, activeSlotMask: mask, delayFrames: profile.delayFrames, mode: 'rollback', stallTimeoutMs: 10000 },
      );
      activeDrivers.push(d1);
    }

    const startPump = (slot) => {
      const pump = () => {
        if (stopped) return;
        timers[slot] = null;
        const wake = activeDrivers[slot].tick();
        if (!activeDrivers[slot].isStopped() && !stopped) {
          scheduleWake(slot, wake);
        }
      };
      pumps[slot] = pump;
      scheduleWake(slot, 0);
    };
    for (let s = 0; s < activeDrivers.length; s += 1) startPump(s);

    self.postMessage({ kind: 'ready' });

    await new Promise((resolve) => {
      const prev = self.onmessage;
      self.onmessage = (e2) => {
        if (e2.data && e2.data.kind === 'finish') {
          self.onmessage = prev;
          resolve();
        }
      };
    });

    stopped = true;
    for (const t of timers) if (t !== null) clearTimeout(t);
    for (const t of pendingNet) clearTimeout(t);
    for (const d of activeDrivers) d.stop();
    mod._kn_host_rb_destroy();
    mod._kn_host_deinit();

    self.postMessage({
      kind: 'done',
      ok: true,
      trialTimings,
    });
  } catch (err) {
    stopped = true;
    self.postMessage({ kind: 'done', ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 R3 Input Latency Benchmark</title></head>
  <body>
    <div id="stage"></div>
    <script type="module">
      import { createInputSab, InputSabWriter } from '/bundles/input-sab.mjs';
      let runIdx = 0;
      globalThis.runTier2Profile = async (profile, trials, watchdogMs) => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 480;
        canvas.id = 'c-' + (++runIdx);
        document.getElementById('stage').replaceChildren(canvas);
        const off = canvas.transferControlToOffscreen();
        const sab = createInputSab();
        const writer = new InputSabWriter(sab);
        const w = new Worker('/worker.mjs', { type: 'module' });

        let resolveReady;
        let resolveDone;
        const consumedWaiters = new Map();
        const sentMsByTag = new Map();
        const readyPromise = new Promise((r) => { resolveReady = r; });
        const donePromise = new Promise((r) => { resolveDone = r; });
        const timer = setTimeout(() => {
          w.terminate();
          resolveDone({ ok: false, error: 'Watchdog timeout after ' + watchdogMs + 'ms' });
        }, watchdogMs);

        w.onmessage = (ev) => {
          const d = ev.data;
          if (d?.kind === 'ready') resolveReady();
          else if (d?.kind === 'consumed') {
            const fn = consumedWaiters.get(d.trialTag);
            if (fn) { consumedWaiters.delete(d.trialTag); fn(); }
          } else if (d?.kind === 'done') {
            clearTimeout(timer);
            w.terminate();
            resolveDone(d);
          }
        };
        w.onerror = (ev) => {
          clearTimeout(timer);
          w.terminate();
          resolveDone({ ok: false, error: ev.message });
        };

        w.postMessage({ kind: 'run', canvas: off, inputSab: sab, profile, trials }, [off]);
        await readyPromise;
        await new Promise((r) => setTimeout(r, 150));

        for (let k = 1; k <= trials; k += 1) {
          const trialTag = ((k - 1) % 120) + 1;
          const consumedP = new Promise((r) => consumedWaiters.set(trialTag, r));
          const sentEpochMs = performance.timeOrigin + performance.now();
          sentMsByTag.set(trialTag, sentEpochMs);
          writer.publish({ buttons: 0x0001, lx: trialTag, ly: 0, cx: 0, cy: 0 });
          await Promise.race([consumedP, new Promise((r) => setTimeout(r, 500))]);
          writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
          await new Promise((r) => setTimeout(r, 25));
        }
        await new Promise((r) => setTimeout(r, 250));
        w.postMessage({ kind: 'finish' });
        const res = await donePromise;
        if (!res.ok) return res;
        const t0ToT1 = [];
        const t0ToT2 = [];
        const t0ToT3 = [];
        for (const item of res.trialTimings) {
          const t0 = sentMsByTag.get(item.trialTag);
          if (t0 !== undefined) {
            t0ToT1.push(item.consumeEpochMs - t0);
            t0ToT2.push(item.stepEndEpochMs - t0);
            t0ToT3.push(item.canvasEpochMs - t0);
          }
        }
        return { ok: true, trialsCaptured: t0ToT3.length, t0ToT1, t0ToT2, t0ToT3 };
      };
    </script>
  </body>
</html>`;

const server = await startGateServer({
  '/': { type: HTML_TYPE, body: INDEX_HTML },
  '/worker.mjs': { type: JS_TYPE, body: WORKER_JS },
  '/bundles/engine-driver.mjs': { type: JS_TYPE, body: engineDriverBundle },
  '/bundles/worker-driver-host.mjs': { type: JS_TYPE, body: workerDriverHostBundle },
  '/bundles/input-sab.mjs': { type: JS_TYPE, body: inputSabBundle },
  '/core/kn_core_webgl2.mjs': { type: JS_TYPE, body: coreMjs },
  '/core/kn_core_webgl2.wasm': { type: 'application/wasm', body: coreWasm },
  '/rom.z64': { type: 'application/octet-stream', body: romBytes },
});

const browser = await launchGateChromium();
try {
  const page = await browser.newPage();
  await page.goto(`${server.baseUrl}/`, { waitUntil: 'load' });

  const tier2Results = [];
  for (const profile of PROFILES) {
    const res = await withWatchdog(
      page.evaluate(([p, t, wd]) => globalThis.runTier2Profile(p, t, wd), [profile, TRIALS, WATCHDOG_MS]),
      WATCHDOG_MS + 5000,
      `tier2-${profile.id}`,
    );
    assert.equal(res.ok, true, `Tier2 ${profile.id} failed: ${res.error ?? 'unknown'}`);
    assert.ok(
      res.trialsCaptured >= Math.floor(TRIALS * 0.9),
      `Tier2 ${profile.id}: captured ${res.trialsCaptured}/${TRIALS} trials`,
    );
    tier2Results.push({
      id: profile.id,
      label: profile.label,
      delayFrames: profile.delayFrames,
      trialsCaptured: res.trialsCaptured,
      captureToConsumeP50Ms: percentile(res.t0ToT1, 0.5),
      inputToStepP50Ms: percentile(res.t0ToT2, 0.5),
      inputToCanvasP50Ms: percentile(res.t0ToT3, 0.5),
      inputToCanvasP95Ms: percentile(res.t0ToT3, 0.95),
      inputToCanvasP99Ms: percentile(res.t0ToT3, 0.99),
    });
  }

  const soloT2 = tier2Results.find((r) => r.id === 'solo_0f');
  const tier2Summary = tier2Results.map((r) => ({
    ...r,
    deltaVsSoloP50Ms: Number((r.inputToCanvasP50Ms - soloT2.inputToCanvasP50Ms).toFixed(3)),
    deltaVsSoloP95Ms: Number((r.inputToCanvasP95Ms - soloT2.inputToCanvasP95Ms).toFixed(3)),
    deltaVsSoloP99Ms: Number((r.inputToCanvasP99Ms - soloT2.inputToCanvasP99Ms).toFixed(3)),
  }));

  const autoDelayProbe = {
    defaultUnmeasured: DEFAULT_AUTO_DELAY_FRAMES,
    lan20ms: computeAutoDelayFrames(
      {
        roomId: 'R3',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: false,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p0',
        matchHostSlot: 0,
        attemptId: 1,
        delay: 1,
        gameId: 'ssb64',
        romSha256: null,
        sessionSaveHash: null,
        seats: [
          {
            slot: 0,
            pid: 'p0',
            name: 'P1',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            romReady: true,
            sealedAtFrame: null,
          },
          {
            slot: 1,
            pid: 'p1',
            name: 'P2',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            romReady: true,
            sealedAtFrame: null,
          },
        ],
        spectatorCount: 0,
        state: 'lobby',
      },
      0,
      () => 20,
    ),
    typical60ms: computeAutoDelayFrames(
      {
        roomId: 'R3',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: false,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p0',
        matchHostSlot: 0,
        attemptId: 1,
        delay: 1,
        gameId: 'ssb64',
        romSha256: null,
        sessionSaveHash: null,
        seats: [
          {
            slot: 0,
            pid: 'p0',
            name: 'P1',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            romReady: true,
            sealedAtFrame: null,
          },
          {
            slot: 1,
            pid: 'p1',
            name: 'P2',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            romReady: true,
            sealedAtFrame: null,
          },
        ],
        spectatorCount: 0,
        state: 'lobby',
      },
      0,
      () => 60,
    ),
    degraded120ms: computeAutoDelayFrames(
      {
        roomId: 'R3',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: false,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p0',
        matchHostSlot: 0,
        attemptId: 1,
        delay: 1,
        gameId: 'ssb64',
        romSha256: null,
        sessionSaveHash: null,
        seats: [
          {
            slot: 0,
            pid: 'p0',
            name: 'P1',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            romReady: true,
            sealedAtFrame: null,
          },
          {
            slot: 1,
            pid: 'p1',
            name: 'P2',
            seatGeneration: 1,
            connected: true,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            romReady: true,
            sealedAtFrame: null,
          },
        ],
        spectatorCount: 0,
        state: 'lobby',
      },
      0,
      () => 120,
    ),
  };

  console.log(
    JSON.stringify(
      {
        benchmark: 'r3_input_latency',
        rom: ROM_PATH,
        trialsPerCondition: TRIALS,
        autoDelayPolicy: autoDelayProbe,
        tier1: tier1Summary,
        tier2: tier2Summary,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  server.close();
}
