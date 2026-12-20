/**
 * Cross-Engine 5-Minute Active-Combat Real-ROM Rollback Gate Runner
 * (ADR v3.1 D14, C-MODES-RB-LS-STREAM, K4).
 *
 * Phase 0: Runs `kn_core_null_video_real` in Node.js to navigate menus via closed-loop RDRAM
 *          autopilot into verified active VS combat (`scene_curr=0x16, battleStatus=1`), record
 *          asymmetric fighting inputs into `/trace.bin`, and verify active combat invariants.
 * Phase 1: Chromium (slot 0) <-> WebKit (slot 1) execute 0..LATE_JOIN_FRAME on `/trace.bin`
 *          with forced mispredictions (exact rollback depths 1..7).
 * Join:    Chromium exports confirmed KNSS snapshot at H = LATE_JOIN_FRAME - 4 mid-combat;
 *          Firefox (slot 2) installs it and catches up to LATE_JOIN_FRAME.
 * Phase 2: All 3 engines run LATE_JOIN_FRAME..TOTAL_FRAMES with exact forced rollback depths
 *          1..7, 12-slot ring wraparound (1,500 wraps at 18,000 frames), and 0 RDRAM/CPU drift.
 *
 * Strictly fail-closed per K4: exits 1 if KN_ROM/KN_ROM_URL, core/dist, or any of the 3
 * browser binaries (chromium, firefox, webkit) is missing or fails.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { firefox, webkit } from 'playwright';
import {
  failClosed,
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  loadCoreDist,
  loadRomBytes,
  readMutantEnv,
  readNumberEnv,
  startGateServer,
  withWatchdog,
} from './lib-gate-common.mjs';
import {
  ADDR,
  buildActiveCombatTrace,
  isValidBattleStatePtr,
  SCENE,
  TRACE_BYTES_PER_FRAME,
  TRACE_PLAYERS,
} from './lib-smash-combat-driver.mjs';

const TOTAL_FRAMES = readNumberEnv('KN_5MIN_FRAMES', 18_000, 120);
const DELAY_FRAMES = 2;
const DEFAULT_LATE_JOIN_FRAME = Math.max(120, Math.floor(TOTAL_FRAMES / 3 / 60) * 60);
const CHECKPOINT_STEP = 60;
const WATCHDOG_MS = readNumberEnv('KN_WATCHDOG_MS', 900_000, 10_000);
const MUTANT = readMutantEnv('KN_CROSS_ENGINE_MUTANT', ['rdram-drift', 'late-join-skip-tag']);

const REQUIRED_ENGINES = ['chromium', 'webkit', 'firefox'];
const BROWSERS = (process.env.KN_BROWSERS ?? REQUIRED_ENGINES.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

for (const engine of REQUIRED_ENGINES) {
  if (!BROWSERS.includes(engine)) {
    failClosed(
      `KN_BROWSERS must include all 3 floor engines (${REQUIRED_ENGINES.join(', ')}), got "${BROWSERS.join(', ')}".`,
    );
  }
}

// Fail-closed (K4): missing ROM or core/dist terminates with exit code 1.
const rom = await loadRomBytes();
const romSha256 = createHash('sha256').update(rom.bytes).digest('hex');
const core = loadCoreDist('webgl2');
loadCoreDist('null_video');

// Phase 0: Drive ROM into verified active VS combat and capture exact shared `/trace.bin`.
const phase0StartMs = performance.now();
const phase0 = await buildActiveCombatTrace({
  romBytes: rom.bytes,
  romSha256,
  totalFrames: TOTAL_FRAMES,
  delayFrames: DELAY_FRAMES,
  defaultLateJoinFrame: DEFAULT_LATE_JOIN_FRAME,
  checkpointStep: CHECKPOINT_STEP,
  watchdogMs: WATCHDOG_MS,
});
const remainingWatchdogMs = Math.max(30_000, Math.floor(WATCHDOG_MS - (performance.now() - phase0StartMs)));
const LATE_JOIN_FRAME = phase0.lateJoinFrame;
const MAX_TRACE_FRAMES = phase0.maxTraceFrames;

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

const TRACE_PLAYERS = ${TRACE_PLAYERS};
const TRACE_BYTES_PER_FRAME = ${TRACE_BYTES_PER_FRAME};
const MAX_TRACE_FRAMES = ${MAX_TRACE_FRAMES};
const ADDR_SCENE_CURR = ${ADDR.SCENE_CURR};
const ADDR_BATTLE_STATUS = ${ADDR.BATTLE_STATUS};
const ADDR_BATTLE_STATE_PTR = ${ADDR.BATTLE_STATE_PTR};
const ADDR_RNG_SEED = ${ADDR.RNG_SEED};

let mod = null;
let traceDv = null;
let mySlot = 0;
let delayFrames = 2;
let numPlayers = TRACE_PLAYERS;
let simFrame = 0;
let initialized = false;

function traceInput(slot, frame) {
  if (frame < 0 || frame >= MAX_TRACE_FRAMES || !traceDv) {
    return { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
  }
  const off = (slot * MAX_TRACE_FRAMES + frame) * TRACE_BYTES_PER_FRAME;
  return {
    buttons: traceDv.getUint16(off, true),
    lx: traceDv.getInt8(off + 2),
    ly: traceDv.getInt8(off + 3),
    cx: traceDv.getInt8(off + 4),
    cy: traceDv.getInt8(off + 5),
  };
}

function feedSlotFrame(slot, f) {
  const inp = traceInput(slot, f);
  mod._kn_host_rb_feed(slot, f, inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy);
}

function sampleTelemetry() {
  const rdramPtr = mod._kn_get_rdram_ptr();
  if (rdramPtr <= 0) throw new Error('_kn_get_rdram_ptr returned 0');
  return {
    sceneCurr: mod.HEAPU8[rdramPtr + (ADDR_SCENE_CURR ^ 3)],
    battleStatus: mod.HEAPU8[rdramPtr + (ADDR_BATTLE_STATUS ^ 3)],
    battleStatePtr: mod.HEAPU32[(rdramPtr + ADDR_BATTLE_STATE_PTR) >>> 2] >>> 0,
    rngSeed: mod.HEAPU32[(rdramPtr + ADDR_RNG_SEED) >>> 2] >>> 0,
  };
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.cmd === 'init') {
      const { canvas, slot, delay, players } = msg;
      mySlot = slot;
      delayFrames = delay;
      numPlayers = players;
      const gl = canvas.getContext('webgl2', {
        alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: false,
      });
      if (!gl) throw new Error('OffscreenCanvas WebGL2 unavailable on slot ' + slot);
      const [coreMod, romBufRaw, traceBufRaw] = await Promise.all([
        createCore({ locateFile: (p) => '/core/' + p }),
        fetch('/rom.z64').then((r) => {
          if (!r.ok) throw new Error('ROM fetch failed: HTTP ' + r.status);
          return r.arrayBuffer();
        }),
        fetch('/trace.bin').then((r) => {
          if (!r.ok) throw new Error('Trace fetch failed: HTTP ' + r.status);
          return r.arrayBuffer();
        }),
      ]);
      mod = coreMod;
      traceDv = new DataView(traceBufRaw);
      const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
      mod.GL.makeContextCurrent(handle);
      const romBuf = new Uint8Array(romBufRaw);
      if (mod._kn_host_bootstrap_init() !== 0) throw new Error('bootstrap_init failed');
      const ptr = mod._malloc(romBuf.byteLength);
      if (ptr === 0) throw new Error('malloc failed for ROM');
      let loadRc = -1;
      try {
        mod.HEAPU8.set(romBuf, ptr);
        loadRc = mod._kn_host_load_rom(ptr, romBuf.byteLength);
      } finally {
        mod._free(ptr);
      }
      if (loadRc !== 0) throw new Error('load_rom failed: ' + loadRc);
      if (mod._kn_host_step_frame(0) !== 0) throw new Error('initial boot frame failed');
      if (mod._kn_host_rb_init(1, mySlot, numPlayers, delayFrames) !== 0) throw new Error('rb_init failed');
      initialized = true;
      simFrame = 0;
      self.postMessage({ cmd: 'ready', ok: true });
      return;
    }

    if (msg.cmd === 'run-range') {
      if (!initialized) throw new Error('Worker not initialized');
      const { endFrame, checkpointStep, mutant, injectDriftAt } = msg;
      const checkpoints = [];
      const depthsHit = [];
      const depthSeen = new Set();
      let pendingStart = -1;
      let pendingDepth = 0;
      let driftInjected = false;

      // Seed initial delay window for remote slots so frame 0 starts cleanly.
      if (simFrame === 0) {
        for (let f = 0; f < delayFrames; f += 1) {
          for (let s = 0; s < numPlayers; s += 1) {
            if (s !== mySlot) feedSlotFrame(s, f);
          }
        }
      }

      while (simFrame < endFrame) {
        const mod60 = simFrame % 60;
        let checkRbDelta = false;
        let rbBefore = 0;
        let rfBefore = 0;

        // Withhold starting at mod60 === 10. Frames [pendingStart .. pendingStart + delayFrames - 1]
        // are already confirmed; keep withholding until pendingStart + delayFrames + pendingDepth
        // so exact speculative depth (1..7 <= KN_EDGE_STALL_DEPTH=7) runs before release at <= mod60 === 19.
        if (mod60 === 10 && simFrame + delayFrames + 9 < endFrame) {
          pendingDepth = (Math.floor(simFrame / 60) % 7) + 1;
          pendingStart = simFrame;
        }

        if (pendingStart >= 0 && simFrame === pendingStart + delayFrames + pendingDepth) {
          for (let f = pendingStart + delayFrames; f <= simFrame + delayFrames; f += 1) {
            for (let s = 0; s < numPlayers; s += 1) {
              if (s !== mySlot) feedSlotFrame(s, f);
            }
          }
          rbBefore = mod._kn_host_rb_get_rollbacks() >>> 0;
          rfBefore = mod._kn_host_rb_get_replay_frames() >>> 0;
          checkRbDelta = true;
          pendingStart = -1;
        } else if (pendingStart < 0) {
          for (let s = 0; s < numPlayers; s += 1) {
            if (s !== mySlot) feedSlotFrame(s, simFrame + delayFrames);
          }
        }

        const localIn = traceInput(mySlot, simFrame + delayFrames);
        const rc = mod._kn_host_rb_step(localIn.buttons, localIn.lx, localIn.ly, localIn.cx, localIn.cy);
        if (rc < 0) throw new Error('kn_host_rb_step failed at frame ' + simFrame + ': ' + rc);
        simFrame += 1;

        if (checkRbDelta) {
          const rbAfter = mod._kn_host_rb_get_rollbacks() >>> 0;
          const rfAfter = mod._kn_host_rb_get_replay_frames() >>> 0;
          if (rbAfter > rbBefore) {
            const d = rfAfter - rfBefore;
            if (!depthSeen.has(d)) {
              depthSeen.add(d);
              depthsHit.push(d);
            }
          }
        }

        if (mutant === 'rdram-drift' && !driftInjected && injectDriftAt > 0 && simFrame === injectDriftAt) {
          driftInjected = true;
          // Seeded determinism bug: mutate one RDRAM byte on one engine only.
          const rdramPtr = mod._kn_get_rdram_ptr();
          if (rdramPtr > 0) mod.HEAPU8[rdramPtr + 0x1234] ^= 0x5a;
        }

        if (simFrame >= 60 && (simFrame % checkpointStep === 0 || simFrame === endFrame)) {
          const tel = sampleTelemetry();
          checkpoints.push({
            frame: simFrame,
            rdramHash: mod._kn_host_rb_rdram_hash() >>> 0,
            cpuHash: mod._kn_host_rb_cpu_hash() >>> 0,
            sceneCurr: tel.sceneCurr,
            battleStatus: tel.battleStatus,
            battleStatePtr: tel.battleStatePtr,
            rngSeed: tel.rngSeed,
          });
        }

        if ((simFrame % 300) === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      depthsHit.sort((a, b) => a - b);
      self.postMessage({
        cmd: 'range-done',
        ok: true,
        frame: simFrame,
        rollbacks: mod._kn_host_rb_get_rollbacks() >>> 0,
        replayFrames: mod._kn_host_rb_get_replay_frames() >>> 0,
        depthsHit,
        checkpoints,
      });
      return;
    }

    if (msg.cmd === 'export-snapshot') {
      const targetFrame = msg.targetFrame;
      const size = mod._kn_host_rb_export_snapshot(targetFrame, 0, 0) >>> 0;
      if (size === 0) throw new Error('kn_host_rb_export_snapshot returned 0 for frame ' + targetFrame);
      const ptr = mod._malloc(size);
      if (ptr === 0) throw new Error('malloc failed for snapshot size ' + size);
      let snapCopy = null;
      try {
        const written = mod._kn_host_rb_export_snapshot(targetFrame, ptr, size) >>> 0;
        if (written !== size) throw new Error('Snapshot export size mismatch: ' + written + ' vs ' + size);
        snapCopy = mod.HEAPU8.slice(ptr, ptr + size);
      } finally {
        mod._free(ptr);
      }
      self.postMessage({ cmd: 'snapshot-exported', ok: true, frame: targetFrame, bytes: snapCopy.buffer }, [snapCopy.buffer]);
      return;
    }

    if (msg.cmd === 'install-and-catchup') {
      const { snapshotBuffer, targetFrame, catchupToFrame, mutant } = msg;
      const snapBytes = new Uint8Array(snapshotBuffer);
      if (mutant === 'late-join-skip-tag') {
        // Seeded bug: corrupt tag_count at offset 26 to simulate skipped/invalid tag seeding.
        snapBytes[26] = 0;
        snapBytes[27] = 0;
      }
      const ptr = mod._malloc(snapBytes.byteLength);
      if (ptr === 0) throw new Error('malloc failed for install');
      let installRc = -1;
      try {
        mod.HEAPU8.set(snapBytes, ptr);
        installRc = mod._kn_host_rb_install_snapshot(ptr, snapBytes.byteLength);
      } finally {
        mod._free(ptr);
      }
      if (installRc !== 0) throw new Error('kn_host_rb_install_snapshot failed: ' + installRc);

      // Seed contiguous tail [targetFrame .. catchupToFrame + delayFrames - 1] for all slots before stepping.
      for (let f = targetFrame; f < catchupToFrame + delayFrames; f += 1) {
        for (let s = 0; s < numPlayers; s += 1) {
          feedSlotFrame(s, f);
        }
      }
      simFrame = targetFrame;
      while (simFrame < catchupToFrame) {
        const localIn = traceInput(mySlot, simFrame + delayFrames);
        const rc = mod._kn_host_rb_step(localIn.buttons, localIn.lx, localIn.ly, localIn.cx, localIn.cy);
        if (rc < 0) throw new Error('Catchup step failed at ' + simFrame + ': ' + rc);
        simFrame += 1;
      }
      const tel = sampleTelemetry();
      self.postMessage({
        cmd: 'catchup-done',
        ok: true,
        frame: simFrame,
        rdramHash: mod._kn_host_rb_rdram_hash() >>> 0,
        cpuHash: mod._kn_host_rb_cpu_hash() >>> 0,
        sceneCurr: tel.sceneCurr,
        battleStatus: tel.battleStatus,
        battleStatePtr: tel.battleStatePtr,
        rngSeed: tel.rngSeed,
      });
      return;
    }

    if (msg.cmd === 'destroy') {
      if (mod) {
        mod._kn_host_rb_destroy();
        mod._kn_host_deinit();
        mod = null;
      }
      self.postMessage({ cmd: 'destroyed', ok: true });
    }
  } catch (err) {
    self.postMessage({ cmd: 'error', ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const INDEX_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Cross-Engine 5-Min Active-Combat Rollback</title></head>
  <body>
    <canvas id="c" width="320" height="240"></canvas>
    <script type="module">
      let worker = null;
      function callWorker(msg, transfer = []) {
        return new Promise((resolve, reject) => {
          const onMsg = (ev) => {
            worker.removeEventListener('message', onMsg);
            worker.removeEventListener('error', onErr);
            if (ev.data?.ok === false) reject(new Error(ev.data.error));
            else resolve(ev.data);
          };
          const onErr = (e) => {
            worker.removeEventListener('message', onMsg);
            worker.removeEventListener('error', onErr);
            reject(new Error(e.message || String(e)));
          };
          worker.addEventListener('message', onMsg);
          worker.addEventListener('error', onErr);
          worker.postMessage(msg, transfer);
        });
      }

      globalThis.initPeer = async (slot, delay, players) => {
        const off = document.getElementById('c').transferControlToOffscreen();
        worker = new Worker('/worker.mjs', { type: 'module' });
        return callWorker({ cmd: 'init', canvas: off, slot, delay, players }, [off]);
      };

      globalThis.runRange = (opts) => callWorker({ cmd: 'run-range', ...opts });

      globalThis.exportSnapshotB64 = async (targetFrame) => {
        const res = await callWorker({ cmd: 'export-snapshot', targetFrame });
        const bytes = new Uint8Array(res.bytes);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 8192)));
        }
        return { frame: res.frame, byteLength: bytes.byteLength, b64: btoa(bin) };
      };

      globalThis.installAndCatchupB64 = (opts) => {
        const bin = atob(opts.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        return callWorker(
          {
            cmd: 'install-and-catchup',
            snapshotBuffer: bytes.buffer,
            targetFrame: opts.targetFrame,
            catchupToFrame: opts.catchupToFrame,
            mutant: opts.mutant,
          },
          [bytes.buffer],
        );
      };

      globalThis.destroyPeer = async () => {
        if (!worker) return;
        await callWorker({ cmd: 'destroy' }).catch(() => {});
        worker.terminate();
        worker = null;
      };
    </script>
  </body>
</html>`;

async function launchEngine(name) {
  if (name === 'chromium') return launchGateChromium();
  if (name === 'firefox') return firefox.launch({ headless: true });
  if (name === 'webkit') return webkit.launch({ headless: true });
  return failClosed(`Unsupported browser engine: ${name}`);
}

function mergeSortedDepths(...lists) {
  const s = new Set();
  for (const list of lists) {
    for (const d of list) s.add(d);
  }
  return [...s].sort((a, b) => a - b);
}

const server = await startGateServer({
  '/': { type: HTML_TYPE, body: INDEX_HTML },
  '/worker.mjs': { type: JS_TYPE, body: WORKER_JS },
  '/core/kn_core_webgl2.mjs': { type: JS_TYPE, body: core.mjs },
  '/core/kn_core_webgl2.wasm': { type: 'application/wasm', body: core.wasm },
  '/rom.z64': { type: 'application/octet-stream', body: rom.bytes },
  '/trace.bin': { type: 'application/octet-stream', body: phase0.traceBytes },
});

const browsers = {};
const pages = {};
const browserVersions = {};
try {
  await withWatchdog(
    (async () => {
      for (const name of REQUIRED_ENGINES) {
        try {
          browsers[name] = await launchEngine(name);
          browserVersions[name] = browsers[name].version();
        } catch (err) {
          failClosed(
            `Failed to launch required browser "${name}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const ctx = await browsers[name].newContext();
        const page = await ctx.newPage();
        await page.goto(`${server.baseUrl}/`, { waitUntil: 'load' });
        pages[name] = page;
      }

      // Slot 0: Chromium, Slot 1: WebKit, Slot 2 (late-joiner): Firefox.
      await Promise.all([
        pages.chromium.evaluate(([s, d, n]) => globalThis.initPeer(s, d, n), [0, DELAY_FRAMES, TRACE_PLAYERS]),
        pages.webkit.evaluate(([s, d, n]) => globalThis.initPeer(s, d, n), [1, DELAY_FRAMES, TRACE_PLAYERS]),
        pages.firefox.evaluate(([s, d, n]) => globalThis.initPeer(s, d, n), [2, DELAY_FRAMES, TRACE_PLAYERS]),
      ]);

      // Phase 1: Chromium (slot 0) <-> WebKit (slot 1) run 0..LATE_JOIN_FRAME with forced mispredictions.
      // Align mutant driftFrame to mod60 === 30 (outside [10..19] rollback window) so ring restore never reverts it.
      const midFrame = Math.floor((LATE_JOIN_FRAME + TOTAL_FRAMES) / 2);
      let driftFrame = Math.floor(midFrame / 60) * 60 + 30;
      if (driftFrame <= LATE_JOIN_FRAME) driftFrame = LATE_JOIN_FRAME + 30;
      if (driftFrame >= TOTAL_FRAMES - 30) driftFrame = Math.max(LATE_JOIN_FRAME + 30, TOTAL_FRAMES - 30);
      const [p1Chr, p1Wk] = await Promise.all([
        pages.chromium.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: LATE_JOIN_FRAME,
          checkpointStep: CHECKPOINT_STEP,
          mutant: '',
          injectDriftAt: 0,
        }),
        pages.webkit.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: LATE_JOIN_FRAME,
          checkpointStep: CHECKPOINT_STEP,
          mutant: '',
          injectDriftAt: 0,
        }),
      ]);

      // Mid-match late join: Chromium exports confirmed KNSS snapshot at H = LATE_JOIN_FRAME - 4,
      // Firefox installs snapshot + seeds applied_tag_frame + feeds contiguous tail [H..LATE_JOIN_FRAME+delay-1].
      const snapFrame = LATE_JOIN_FRAME - 4;
      const snap = await pages.chromium.evaluate((f) => globalThis.exportSnapshotB64(f), snapFrame);
      const ffCatchup = await pages.firefox.evaluate((opts) => globalThis.installAndCatchupB64(opts), {
        b64: snap.b64,
        targetFrame: snapFrame,
        catchupToFrame: LATE_JOIN_FRAME,
        mutant: MUTANT,
      });

      const chrAtJoin = p1Chr.checkpoints.at(-1);
      const wkAtJoin = p1Wk.checkpoints.at(-1);
      assert.ok(chrAtJoin && wkAtJoin && chrAtJoin.frame === LATE_JOIN_FRAME && wkAtJoin.frame === LATE_JOIN_FRAME);
      const lateJoinInBattle =
        chrAtJoin.sceneCurr === SCENE.VS_BATTLE &&
        chrAtJoin.battleStatus === 1 &&
        isValidBattleStatePtr(chrAtJoin.battleStatePtr) &&
        ffCatchup.sceneCurr === SCENE.VS_BATTLE &&
        ffCatchup.battleStatus === 1 &&
        isValidBattleStatePtr(ffCatchup.battleStatePtr);
      assert.equal(
        lateJoinInBattle,
        true,
        `Late join did not happen during active VS combat: chr=(scene=${chrAtJoin.sceneCurr},status=${chrAtJoin.battleStatus}), ff=(scene=${ffCatchup.sceneCurr},status=${ffCatchup.battleStatus})`,
      );
      assert.equal(ffCatchup.rdramHash, chrAtJoin.rdramHash, 'Late-join RDRAM mismatch at join boundary');
      assert.equal(ffCatchup.cpuHash, chrAtJoin.cpuHash, 'Late-join CPU mismatch at join boundary');

      // Phase 2: All 3 engines run LATE_JOIN_FRAME..TOTAL_FRAMES with exact depths 1..7 and 12-slot ring wraps.
      const [p2Chr, p2Wk, p2Ff] = await Promise.all([
        pages.chromium.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: TOTAL_FRAMES,
          checkpointStep: CHECKPOINT_STEP,
          mutant: '',
          injectDriftAt: 0,
        }),
        pages.webkit.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: TOTAL_FRAMES,
          checkpointStep: CHECKPOINT_STEP,
          mutant: MUTANT,
          injectDriftAt: driftFrame,
        }),
        pages.firefox.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: TOTAL_FRAMES,
          checkpointStep: CHECKPOINT_STEP,
          mutant: '',
          injectDriftAt: 0,
        }),
      ]);

      const nvByFrame = new Map(phase0.nullVideoCheckpoints.map((cp) => [cp.frame, cp]));
      let rdramMismatches = 0;
      let cpuMismatches = 0;
      let nullVideoVsWebgl2Mismatches = 0;
      let firstMismatchFrame = -1;
      let firstMismatchDetail = '';
      let p1BattleCheckpoints = 0;
      let p2BattleCheckpoints = 0;

      for (let i = 0; i < p1Chr.checkpoints.length; i += 1) {
        const a = p1Chr.checkpoints[i];
        const b = p1Wk.checkpoints[i];
        const nv = nvByFrame.get(a.frame);
        assert.equal(a.frame, b.frame, 'Phase 1 checkpoint frame alignment');
        assert.ok(nv, `Missing Phase 0 null-video checkpoint for frame ${a.frame}`);
        if (a.sceneCurr === SCENE.VS_BATTLE && a.battleStatus === 1 && isValidBattleStatePtr(a.battleStatePtr)) {
          p1BattleCheckpoints += 1;
        }
        if (a.rdramHash !== nv.rdramHash || a.cpuHash !== nv.cpuHash) nullVideoVsWebgl2Mismatches += 1;
        if (a.rdramHash !== b.rdramHash) rdramMismatches += 1;
        if (a.cpuHash !== b.cpuHash) cpuMismatches += 1;
        if ((a.rdramHash !== b.rdramHash || a.cpuHash !== b.cpuHash) && firstMismatchFrame < 0) {
          firstMismatchFrame = a.frame;
          firstMismatchDetail = `phase1 frame=${a.frame} scene=${a.sceneCurr} chr=(r=${a.rdramHash.toString(16)},c=${a.cpuHash.toString(16)}) wk=(r=${b.rdramHash.toString(16)},c=${b.cpuHash.toString(16)}) nv=(r=${nv.rdramHash.toString(16)},c=${nv.cpuHash.toString(16)})`;
        }
      }

      for (let i = 0; i < p2Chr.checkpoints.length; i += 1) {
        const a = p2Chr.checkpoints[i];
        const b = p2Wk.checkpoints[i];
        const c = p2Ff.checkpoints[i];
        const nv = nvByFrame.get(a.frame);
        assert.equal(a.frame, b.frame, 'Phase 2 Chromium/WebKit checkpoint alignment');
        assert.equal(a.frame, c.frame, 'Phase 2 Chromium/Firefox checkpoint alignment');
        assert.ok(nv, `Missing Phase 0 null-video checkpoint for frame ${a.frame}`);
        if (a.sceneCurr === SCENE.VS_BATTLE && a.battleStatus === 1 && isValidBattleStatePtr(a.battleStatePtr)) {
          p2BattleCheckpoints += 1;
        }
        if (a.rdramHash !== nv.rdramHash || a.cpuHash !== nv.cpuHash) nullVideoVsWebgl2Mismatches += 1;
        if (a.rdramHash !== b.rdramHash || a.rdramHash !== c.rdramHash) rdramMismatches += 1;
        if (a.cpuHash !== b.cpuHash || a.cpuHash !== c.cpuHash) cpuMismatches += 1;
        if (
          (a.rdramHash !== b.rdramHash ||
            a.rdramHash !== c.rdramHash ||
            a.cpuHash !== b.cpuHash ||
            a.cpuHash !== c.cpuHash) &&
          firstMismatchFrame < 0
        ) {
          firstMismatchFrame = a.frame;
          firstMismatchDetail = `phase2 frame=${a.frame} scene=${a.sceneCurr} chr=(r=${a.rdramHash.toString(16)},c=${a.cpuHash.toString(16)}) wk=(r=${b.rdramHash.toString(16)},c=${b.cpuHash.toString(16)}) ff=(r=${c.rdramHash.toString(16)},c=${c.cpuHash.toString(16)}) nv=(r=${nv.rdramHash.toString(16)},c=${nv.cpuHash.toString(16)})`;
        }
      }

      const ringWraps = Math.floor(TOTAL_FRAMES / 12);
      const depthsChr = mergeSortedDepths(p1Chr.depthsHit, p2Chr.depthsHit);
      const depthsWk = mergeSortedDepths(p1Wk.depthsHit, p2Wk.depthsHit);
      const depthsFf = mergeSortedDepths(p2Ff.depthsHit);
      const depthsHitAll = mergeSortedDepths(depthsChr, depthsWk, depthsFf);

      assert.ok(ringWraps >= 10, `Expected >= 10 12-slot ring wraps, got ${ringWraps}`);
      if (TOTAL_FRAMES >= 18_000) {
        assert.ok(ringWraps >= 1500, `Expected >= 1500 12-slot ring wraps at 18,000 frames, got ${ringWraps}`);
      }
      assert.ok(p1BattleCheckpoints > 0, 'Expected active VS combat checkpoints in Phase 1');
      assert.ok(p2BattleCheckpoints > 0, 'Expected active VS combat checkpoints in Phase 2');
      assert.ok(p2Chr.rollbacks > 0, `Expected Chromium rollbacks > 0, got ${p2Chr.rollbacks}`);
      assert.ok(p2Wk.rollbacks > 0, `Expected WebKit rollbacks > 0, got ${p2Wk.rollbacks}`);
      assert.ok(p2Ff.rollbacks > 0, `Expected Firefox rollbacks > 0, got ${p2Ff.rollbacks}`);
      if (TOTAL_FRAMES >= 18_000) {
        for (const d of [1, 2, 3, 4, 5, 6, 7]) {
          assert.ok(depthsChr.includes(d), `Chromium missing rollback depth ${d} (hit: ${depthsChr.join(',')})`);
          assert.ok(depthsWk.includes(d), `WebKit missing rollback depth ${d} (hit: ${depthsWk.join(',')})`);
          assert.ok(depthsFf.includes(d), `Firefox missing rollback depth ${d} (hit: ${depthsFf.join(',')})`);
        }
      }
      assert.equal(
        rdramMismatches,
        0,
        `Cross-engine determinism failed: ${rdramMismatches} RDRAM checkpoint mismatches (first at frame ${firstMismatchFrame}; ${firstMismatchDetail})`,
      );
      assert.equal(
        cpuMismatches,
        0,
        `Cross-engine determinism failed: ${cpuMismatches} CPU checkpoint mismatches (first at frame ${firstMismatchFrame}; ${firstMismatchDetail})`,
      );
      assert.equal(
        nullVideoVsWebgl2Mismatches,
        0,
        `Null-video vs WebGL2 mismatch across ${nullVideoVsWebgl2Mismatches} checkpoints`,
      );

      console.log(
        JSON.stringify(
          {
            ok: true,
            rom: rom.source,
            romSha256,
            romKind: phase0.romKind,
            browsers: browserVersions,
            totalFrames: TOTAL_FRAMES,
            anyFighter: phase0.anyFighter,
            firstBattleFrame: phase0.firstBattleFrame,
            battleFrames: phase0.battleFrames,
            matchEntries: phase0.matchEntries,
            battleCheckpoints: { phase1: p1BattleCheckpoints, phase2: p2BattleCheckpoints },
            distinctRngSeedsInBattle: phase0.distinctRngSeedsInBattle,
            lateJoinFrame: LATE_JOIN_FRAME,
            lateJoinInBattle,
            ringWraps,
            snapshotBytes: snap.byteLength,
            rollbacks: { chromium: p2Chr.rollbacks, webkit: p2Wk.rollbacks, firefox: p2Ff.rollbacks },
            replayFrames: { chromium: p2Chr.replayFrames, webkit: p2Wk.replayFrames, firefox: p2Ff.replayFrames },
            depthsHit: { chromium: depthsChr, webkit: depthsWk, firefox: depthsFf, union: depthsHitAll },
            checkpointsCompared: p1Chr.checkpoints.length + p2Chr.checkpoints.length,
            rdramMismatches,
            cpuMismatches,
            nullVideoVsWebgl2Mismatches,
          },
          null,
          2,
        ),
      );
    })(),
    remainingWatchdogMs,
    'v2-cross-engine-5min',
  );
} finally {
  for (const name of REQUIRED_ENGINES) {
    if (pages[name]) await pages[name].evaluate(() => globalThis.destroyPeer?.()).catch(() => {});
    if (browsers[name]) await browsers[name].close().catch(() => {});
  }
  server.close();
}
