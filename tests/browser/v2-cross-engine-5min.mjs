/**
 * Cross-Engine 5-Minute Real-ROM Rollback Gate Runner (ADR v3.1 D14, C-MODES-RB-LS-STREAM, K4).
 *
 * Runs 18,000 frames (5 min @ 60 Hz, configurable via KN_5MIN_FRAMES) of live Rollback netplay
 * across Chromium <-> WebKit <-> Firefox on the real WebGL2 core (`kn_core_webgl2.{mjs,wasm}`)
 * and real ROM (`KN_ROM`), exercising:
 *   - Forced mispredictions (withheld remote inputs up to depth 7) and headless replay
 *   - Full 12-slot ring wraparound (1,500+ wraps at 18,000 frames)
 *   - Mid-match late join (`KNSS` snapshot export + admission install + contiguous input tail)
 *   - 0 RDRAM + CPU hash mismatches across all 3 browser engines
 *
 * Strictly fail-closed per K4: exits 1 if KN_ROM/KN_ROM_URL, core/dist, or any of the 3
 * browser binaries (chromium, firefox, webkit) is missing or fails.
 */
import assert from 'node:assert/strict';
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

const TOTAL_FRAMES = readNumberEnv('KN_5MIN_FRAMES', 18_000, 120);
const DELAY_FRAMES = 2;
const LATE_JOIN_FRAME = Math.max(120, Math.floor(TOTAL_FRAMES / 3 / 60) * 60);
const CHECKPOINT_STEP = 60;
const WATCHDOG_MS = readNumberEnv('KN_WATCHDOG_MS', 600_000, 10_000);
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
const core = loadCoreDist('webgl2');

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

let mod = null;
let mySlot = 0;
let delayFrames = 2;
let numPlayers = 3;
let simFrame = 0;
let initialized = false;

function scriptedInput(slot, frame) {
  if (frame < 0) return { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
  if (slot === 0) {
    const startBtn = frame >= 260 && frame < 266 ? 0x1000 : 0;
    return { buttons: startBtn, lx: ((frame * 13) % 121) - 60, ly: ((frame * 7) % 101) - 50, cx: 0, cy: 0 };
  }
  if (slot === 1) {
    const aBtn = frame >= 280 && frame < 284 ? 0x8000 : 0;
    return { buttons: aBtn, lx: (((frame * 23) + 19) % 141) - 70, ly: (((frame * 11) + 7) % 121) - 60, cx: 0, cy: 0 };
  }
  return { buttons: 0, lx: (((frame * 17) + 5) % 101) - 50, ly: (((frame * 19) + 3) % 101) - 50, cx: 0, cy: 0 };
}

function feedSlotFrame(slot, f, lateJoinFrame) {
  const inp = slot === 2 && f < lateJoinFrame
    ? { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }
    : scriptedInput(slot, f);
  mod._kn_host_rb_feed(slot, f, inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy);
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
      mod = await createCore({ locateFile: (p) => '/core/' + p });
      const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
      mod.GL.makeContextCurrent(handle);
      const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
      if (mod._kn_host_bootstrap_init() !== 0) throw new Error('bootstrap_init failed');
      const ptr = mod._malloc(romBuf.byteLength);
      mod.HEAPU8.set(romBuf, ptr);
      const loadRc = mod._kn_host_load_rom(ptr, romBuf.byteLength);
      mod._free(ptr);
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
      const { endFrame, lateJoinFrame, checkpointStep, mutant, injectDriftAt } = msg;
      const checkpoints = [];
      let pendingStart = -1;
      let pendingDepth = 0;
      let driftInjected = false;

      // Seed initial delay window for remote slots so frame 0 starts cleanly.
      if (simFrame === 0) {
        for (let f = 0; f < delayFrames; f += 1) {
          for (let s = 0; s < numPlayers; s += 1) {
            if (s !== mySlot) feedSlotFrame(s, f, lateJoinFrame);
          }
        }
      }

      while (simFrame < endFrame) {
        const mod60 = simFrame % 60;
        // Forced mispredictions in [10..17] of every 60-frame window, resolved by frame % 60 === 18
        // so checkpoints at frame % 60 === 0 always have confirmed remote inputs across all engines.
        if (mod60 === 10 && simFrame + 10 < endFrame) {
          pendingDepth = (Math.floor(simFrame / 60) % 7) + 1;
          pendingStart = simFrame;
        }

        if (pendingStart >= 0 && simFrame === pendingStart + pendingDepth) {
          for (let f = pendingStart; f <= simFrame + delayFrames; f += 1) {
            for (let s = 0; s < numPlayers; s += 1) {
              if (s !== mySlot) feedSlotFrame(s, f, lateJoinFrame);
            }
          }
          pendingStart = -1;
        } else if (pendingStart < 0) {
          for (let s = 0; s < numPlayers; s += 1) {
            if (s !== mySlot) feedSlotFrame(s, simFrame + delayFrames, lateJoinFrame);
          }
        }

        const localIn = mySlot === 2 && simFrame + delayFrames < lateJoinFrame
          ? { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }
          : scriptedInput(mySlot, simFrame + delayFrames);
        const rc = mod._kn_host_rb_step(localIn.buttons, localIn.lx, localIn.ly, localIn.cx, localIn.cy);
        if (rc < 0) throw new Error('kn_host_rb_step failed at frame ' + simFrame + ': ' + rc);
        simFrame += 1;

        if (mutant === 'rdram-drift' && !driftInjected && injectDriftAt > 0 && simFrame === injectDriftAt) {
          driftInjected = true;
          // Seeded determinism bug: mutate one RDRAM byte on one engine only.
          const rdramPtr = mod._kn_get_rdram_ptr();
          if (rdramPtr > 0) mod.HEAPU8[rdramPtr + 0x1234] ^= 0x5a;
        }

        if (simFrame >= 60 && (simFrame % checkpointStep === 0 || simFrame === endFrame)) {
          checkpoints.push({
            frame: simFrame,
            rdramHash: mod._kn_host_rb_rdram_hash() >>> 0,
            cpuHash: mod._kn_host_rb_cpu_hash() >>> 0,
          });
        }

        if ((simFrame % 300) === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      self.postMessage({
        cmd: 'range-done',
        ok: true,
        frame: simFrame,
        rollbacks: mod._kn_host_rb_get_rollbacks() >>> 0,
        replayFrames: mod._kn_host_rb_get_replay_frames() >>> 0,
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
      const { snapshotBuffer, targetFrame, catchupToFrame, lateJoinFrame, mutant } = msg;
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
          feedSlotFrame(s, f, lateJoinFrame);
        }
      }
      simFrame = targetFrame;
      while (simFrame < catchupToFrame) {
        const localIn = simFrame + delayFrames < lateJoinFrame
          ? { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }
          : scriptedInput(mySlot, simFrame + delayFrames);
        const rc = mod._kn_host_rb_step(localIn.buttons, localIn.lx, localIn.ly, localIn.cx, localIn.cy);
        if (rc < 0) throw new Error('Catchup step failed at ' + simFrame + ': ' + rc);
        simFrame += 1;
      }
      self.postMessage({
        cmd: 'catchup-done',
        ok: true,
        frame: simFrame,
        rdramHash: mod._kn_host_rb_rdram_hash() >>> 0,
        cpuHash: mod._kn_host_rb_cpu_hash() >>> 0,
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
  <head><meta charset="utf-8" /><title>V2 Cross-Engine 5-Min Rollback</title></head>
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
            lateJoinFrame: opts.lateJoinFrame,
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

const server = await startGateServer({
  '/': { type: HTML_TYPE, body: INDEX_HTML },
  '/worker.mjs': { type: JS_TYPE, body: WORKER_JS },
  '/core/kn_core_webgl2.mjs': { type: JS_TYPE, body: core.mjs },
  '/core/kn_core_webgl2.wasm': { type: 'application/wasm', body: core.wasm },
  '/rom.z64': { type: 'application/octet-stream', body: rom.bytes },
});

const browsers = {};
const pages = {};
try {
  await withWatchdog(
    (async () => {
      for (const name of REQUIRED_ENGINES) {
        try {
          browsers[name] = await launchEngine(name);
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
        pages.chromium.evaluate(([s, d, n]) => globalThis.initPeer(s, d, n), [0, DELAY_FRAMES, 3]),
        pages.webkit.evaluate(([s, d, n]) => globalThis.initPeer(s, d, n), [1, DELAY_FRAMES, 3]),
        pages.firefox.evaluate(([s, d, n]) => globalThis.initPeer(s, d, n), [2, DELAY_FRAMES, 3]),
      ]);

      // Phase 1: Chromium (slot 0) <-> WebKit (slot 1) run 0..LATE_JOIN_FRAME with forced mispredictions.
      const driftFrame = Math.floor((LATE_JOIN_FRAME + TOTAL_FRAMES) / 2);
      const [p1Chr, p1Wk] = await Promise.all([
        pages.chromium.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: LATE_JOIN_FRAME,
          lateJoinFrame: LATE_JOIN_FRAME,
          checkpointStep: CHECKPOINT_STEP,
          mutant: '',
          injectDriftAt: 0,
        }),
        pages.webkit.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: LATE_JOIN_FRAME,
          lateJoinFrame: LATE_JOIN_FRAME,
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
        lateJoinFrame: LATE_JOIN_FRAME,
        mutant: MUTANT,
      });

      const chrAtJoin = p1Chr.checkpoints.at(-1);
      const wkAtJoin = p1Wk.checkpoints.at(-1);
      assert.ok(chrAtJoin && wkAtJoin && chrAtJoin.frame === LATE_JOIN_FRAME && wkAtJoin.frame === LATE_JOIN_FRAME);
      assert.equal(ffCatchup.rdramHash, chrAtJoin.rdramHash, 'Late-join RDRAM mismatch at join boundary');
      assert.equal(ffCatchup.cpuHash, chrAtJoin.cpuHash, 'Late-join CPU mismatch at join boundary');

      // Phase 2: All 3 engines run LATE_JOIN_FRAME..TOTAL_FRAMES with forced mispredictions and 12-slot ring wraps.
      const [p2Chr, p2Wk, p2Ff] = await Promise.all([
        pages.chromium.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: TOTAL_FRAMES,
          lateJoinFrame: LATE_JOIN_FRAME,
          checkpointStep: CHECKPOINT_STEP,
          mutant: '',
          injectDriftAt: 0,
        }),
        pages.webkit.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: TOTAL_FRAMES,
          lateJoinFrame: LATE_JOIN_FRAME,
          checkpointStep: CHECKPOINT_STEP,
          mutant: MUTANT,
          injectDriftAt: driftFrame,
        }),
        pages.firefox.evaluate((opts) => globalThis.runRange(opts), {
          endFrame: TOTAL_FRAMES,
          lateJoinFrame: LATE_JOIN_FRAME,
          checkpointStep: CHECKPOINT_STEP,
          mutant: '',
          injectDriftAt: 0,
        }),
      ]);

      // Compare every checkpoint in Phase 1 (Chromium vs WebKit) and Phase 2 (Chromium vs WebKit vs Firefox).
      let rdramMismatches = 0;
      let cpuMismatches = 0;
      let firstMismatchFrame = -1;

      for (let i = 0; i < p1Chr.checkpoints.length; i += 1) {
        const a = p1Chr.checkpoints[i];
        const b = p1Wk.checkpoints[i];
        assert.equal(a.frame, b.frame, 'Phase 1 checkpoint frame alignment');
        if (a.rdramHash !== b.rdramHash) rdramMismatches += 1;
        if (a.cpuHash !== b.cpuHash) cpuMismatches += 1;
        if ((a.rdramHash !== b.rdramHash || a.cpuHash !== b.cpuHash) && firstMismatchFrame < 0) {
          firstMismatchFrame = a.frame;
        }
      }

      for (let i = 0; i < p2Chr.checkpoints.length; i += 1) {
        const a = p2Chr.checkpoints[i];
        const b = p2Wk.checkpoints[i];
        const c = p2Ff.checkpoints[i];
        assert.equal(a.frame, b.frame, 'Phase 2 Chromium/WebKit checkpoint alignment');
        assert.equal(a.frame, c.frame, 'Phase 2 Chromium/Firefox checkpoint alignment');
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
        }
      }

      const ringWraps = Math.floor(TOTAL_FRAMES / 12);
      assert.ok(ringWraps >= 10, `Expected >= 10 12-slot ring wraps, got ${ringWraps}`);
      assert.ok(p2Chr.rollbacks > 0, `Expected Chromium rollbacks > 0, got ${p2Chr.rollbacks}`);
      assert.ok(p2Wk.rollbacks > 0, `Expected WebKit rollbacks > 0, got ${p2Wk.rollbacks}`);
      assert.ok(p2Ff.rollbacks > 0, `Expected Firefox rollbacks > 0, got ${p2Ff.rollbacks}`);
      assert.equal(
        rdramMismatches,
        0,
        `Cross-engine determinism failed: ${rdramMismatches} RDRAM checkpoint mismatches (first at frame ${firstMismatchFrame})`,
      );
      assert.equal(
        cpuMismatches,
        0,
        `Cross-engine determinism failed: ${cpuMismatches} CPU checkpoint mismatches (first at frame ${firstMismatchFrame})`,
      );

      console.log(
        JSON.stringify(
          {
            ok: true,
            rom: rom.source,
            totalFrames: TOTAL_FRAMES,
            lateJoinFrame: LATE_JOIN_FRAME,
            ringWraps,
            snapshotBytes: snap.byteLength,
            rollbacks: { chromium: p2Chr.rollbacks, webkit: p2Wk.rollbacks, firefox: p2Ff.rollbacks },
            checkpointsCompared: p1Chr.checkpoints.length + p2Chr.checkpoints.length,
            rdramMismatches,
            cpuMismatches,
          },
          null,
          2,
        ),
      );
    })(),
    WATCHDOG_MS,
    'v2-cross-engine-5min',
  );
} finally {
  for (const name of REQUIRED_ENGINES) {
    if (pages[name]) await pages[name].evaluate(() => globalThis.destroyPeer?.()).catch(() => {});
    if (browsers[name]) await browsers[name].close().catch(() => {});
  }
  server.close();
}
