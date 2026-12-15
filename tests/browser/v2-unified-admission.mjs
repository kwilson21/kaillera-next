/**
 * Unified Admission Primitive Real-ROM Browser Suite (ADR v3.1 D14, D18, C-UNIFIED-ADMISSION, K4).
 *
 * Verifies the single admission primitive across:
 *   1. Solo (`delay === 0`) -> 2P (`delay >= 1` on new attempt; mid-solo admission rejected)
 *   2. 30s grace reconnect & frozen-tab return (preserves slot & attemptId without creating phantom attempts)
 *   3. Contextual reset element hidden during normal unpaused play
 *   4. Host ephemeral in-memory session save (`_kn_host_write_session_save` / `_kn_host_read_session_save`)
 *      with personal IndexedDB completely untouched by cartridge/session saves
 *   5. Real-ROM WebGL2 `'KNSS'` v1 snapshot export (`_kn_host_rb_export_snapshot`) -> admission install
 *      (`_kn_host_rb_install_snapshot`, seeding `applied_tag_frame`) + contiguous tail `[H..head]`
 *      producing bit-identical RDRAM + CPU hashes on late-joining slot 2
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  failClosed,
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  loadCoreDist,
  loadRomBytes,
  readNumberEnv,
  ROOT,
  startGateServer,
  withWatchdog,
} from './lib-gate-common.mjs';

const rom = await loadRomBytes();
const core = loadCoreDist('webgl2');
if (!existsSync(resolve(ROOT, 'web/dist/play/play-v2.html'))) {
  failClosed('web/dist/play/play-v2.html missing. Run KN_REQUIRE_CORE=1 npm run build first.');
}
const H = await import('../helpers/v2-parity-harness.mjs');

const WATCHDOG_MS = readNumberEnv('KN_WATCHDOG_MS', 180_000, 10_000);
const romFile = { name: 'ssb64-us.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(rom.bytes) };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(ms, label, fn) {
  let last = '';
  for (let dl = Date.now() + ms; Date.now() < dl; await sleep(75)) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = `: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  throw new Error(`${label} timed out after ${ms}ms${last}`);
}

const INIT_TAP = `(() => {
  const W = globalThis.Worker;
  globalThis.__knFrame = 0;
  globalThis.Worker = class extends W {
    constructor(u, o) {
      super(u, o);
      this.addEventListener('message', ({ data: d }) => {
        if (d?.kind === 'stats' && typeof d.frame === 'number') globalThis.__knFrame = d.frame;
      });
    }
  };
})();`;

const ADMISSION_WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

function scriptedInput(slot, frame) {
  if (slot === 0) return { buttons: frame >= 260 && frame < 266 ? 0x1000 : 0, lx: ((frame * 11) % 101) - 50, ly: 0, cx: 0, cy: 0 };
  if (slot === 1) return { buttons: 0, lx: (((frame * 17) + 9) % 101) - 50, ly: ((frame * 7) % 81) - 40, cx: 0, cy: 0 };
  return { buttons: 0, lx: (((frame * 13) + 3) % 81) - 40, ly: 0, cx: 0, cy: 0 };
}

async function bootCore(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: false,
  });
  if (!gl) throw new Error('OffscreenCanvas WebGL2 unavailable');
  const mod = await createCore({ locateFile: (p) => '/core/' + p });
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
  return mod;
}

self.onmessage = async (ev) => {
  const { canvasHost, canvasGuest, totalFrames, snapFrame, joinFrame, delay } = ev.data;
  try {
    const hostMod = await bootCore(canvasHost);
    const guestMod = await bootCore(canvasGuest);

    // Ephemeral session save test (host writes save bytes in-memory; read back matches byte-for-byte, then restore original save RAM).
    const saveSize = (hostMod._kn_host_read_session_save(0, 0) >>> 0) || 256;
    const origPtr = hostMod._malloc(saveSize);
    const origLen = hostMod._kn_host_read_session_save(origPtr, saveSize) >>> 0;
    const origBytes = hostMod.HEAPU8.slice(origPtr, origPtr + origLen);
    hostMod._free(origPtr);

    const saveBytes = new Uint8Array(saveSize);
    for (let i = 0; i < saveBytes.length; i += 1) saveBytes[i] = (i * 29 + 7) & 0xff;
    const sPtr = hostMod._malloc(saveSize);
    hostMod.HEAPU8.set(saveBytes, sPtr);
    const wRc = hostMod._kn_host_write_session_save(sPtr, saveSize);
    hostMod._free(sPtr);

    const outPtr = hostMod._malloc(saveSize);
    const readLen = hostMod._kn_host_read_session_save(outPtr, saveSize) >>> 0;
    const readBack = hostMod.HEAPU8.slice(outPtr, outPtr + readLen);
    hostMod._free(outPtr);
    const sessionSaveMatch = wRc === 0 && readLen === saveSize && readBack.every((v, idx) => v === saveBytes[idx]);

    if (origLen > 0) {
      const rPtr = hostMod._malloc(origLen);
      hostMod.HEAPU8.set(origBytes, rPtr);
      hostMod._kn_host_write_session_save(rPtr, origLen);
      hostMod._free(rPtr);
    }

    if (hostMod._kn_host_rb_init(1, 0, 3, delay) !== 0) throw new Error('host rb_init failed');
    if (guestMod._kn_host_rb_init(1, 2, 3, delay) !== 0) throw new Error('guest rb_init failed');

    for (let f = 0; f < delay; f += 1) {
      for (let s = 1; s < 3; s += 1) {
        const inp = s === 2 && f < joinFrame ? { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 } : scriptedInput(s, f);
        hostMod._kn_host_rb_feed(s, f, inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy);
      }
    }

    let snapBytes = null;
    const hostCheckpoints = new Map();
    const guestCheckpoints = new Map();

    for (let f = 0; f < totalFrames; f += 1) {
      for (let s = 1; s < 3; s += 1) {
        const tf = f + delay;
        const inp = s === 2 && tf < joinFrame ? { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 } : scriptedInput(s, tf);
        hostMod._kn_host_rb_feed(s, tf, inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy);
      }
      const p0 = scriptedInput(0, f + delay);
      if (hostMod._kn_host_rb_step(p0.buttons, p0.lx, p0.ly, p0.cx, p0.cy) < 0) {
        throw new Error('host step failed at ' + f);
      }
      const simF = f + 1;
      if (simF === joinFrame) {
        const sz = hostMod._kn_host_rb_export_snapshot(snapFrame, 0, 0) >>> 0;
        if (sz === 0) throw new Error('export_snapshot returned 0 at frame ' + snapFrame);
        const bufPtr = hostMod._malloc(sz);
        const written = hostMod._kn_host_rb_export_snapshot(snapFrame, bufPtr, sz) >>> 0;
        snapBytes = hostMod.HEAPU8.slice(bufPtr, bufPtr + written);
        hostMod._free(bufPtr);

        // Install KNSS snapshot on late-joining guest (slot 2) + feed contiguous tail [snapFrame..joinFrame+delay-1].
        const gPtr = guestMod._malloc(snapBytes.byteLength);
        guestMod.HEAPU8.set(snapBytes, gPtr);
        const instRc = guestMod._kn_host_rb_install_snapshot(gPtr, snapBytes.byteLength);
        guestMod._free(gPtr);
        if (instRc !== 0) throw new Error('guest install_snapshot failed: ' + instRc);

        for (let tf = snapFrame; tf < joinFrame + delay; tf += 1) {
          for (let s = 0; s < 3; s += 1) {
            const inp = s === 2 && tf < joinFrame ? { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 } : scriptedInput(s, tf);
            guestMod._kn_host_rb_feed(s, tf, inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy);
          }
        }
        for (let gf = snapFrame; gf < joinFrame; gf += 1) {
          const gIn = gf + delay < joinFrame ? { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 } : scriptedInput(2, gf + delay);
          if (guestMod._kn_host_rb_step(gIn.buttons, gIn.lx, gIn.ly, gIn.cx, gIn.cy) < 0) {
            throw new Error('guest catchup step failed at ' + gf);
          }
        }
      } else if (simF > joinFrame) {
        for (let s = 0; s < 2; s += 1) {
          const inp = scriptedInput(s, f + delay);
          guestMod._kn_host_rb_feed(s, f + delay, inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy);
        }
        const gIn = scriptedInput(2, f + delay);
        if (guestMod._kn_host_rb_step(gIn.buttons, gIn.lx, gIn.ly, gIn.cx, gIn.cy) < 0) {
          throw new Error('guest step failed at ' + f);
        }
      }

      if (simF >= joinFrame && simF % 30 === 0) {
        hostCheckpoints.set(simF, {
          rdram: hostMod._kn_host_rb_rdram_hash() >>> 0,
          cpu: hostMod._kn_host_rb_cpu_hash() >>> 0,
        });
        guestCheckpoints.set(simF, {
          rdram: guestMod._kn_host_rb_rdram_hash() >>> 0,
          cpu: guestMod._kn_host_rb_cpu_hash() >>> 0,
        });
      }
    }

    hostMod._kn_host_rb_destroy();
    hostMod._kn_host_deinit();
    guestMod._kn_host_rb_destroy();
    guestMod._kn_host_deinit();

    const comparisons = [];
    let mismatches = 0;
    for (const [f, hVal] of hostCheckpoints.entries()) {
      const gVal = guestCheckpoints.get(f);
      const match = Boolean(gVal && gVal.rdram === hVal.rdram && gVal.cpu === hVal.cpu);
      if (!match) mismatches += 1;
      comparisons.push({ frame: f, match });
    }
    self.postMessage({
      ok: true,
      sessionSaveMatch,
      snapshotBytes: snapBytes?.byteLength ?? 0,
      comparisons,
      mismatches,
    });
  } catch (err) {
    self.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
`;

const ADMISSION_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>V2 Unified Admission Native Gate</title></head>
  <body>
    <canvas id="c-host" width="320" height="240"></canvas>
    <canvas id="c-guest" width="320" height="240"></canvas>
    <script type="module">
      globalThis.runNativeAdmission = () => new Promise((resolve, reject) => {
        const ch = document.getElementById('c-host').transferControlToOffscreen();
        const cg = document.getElementById('c-guest').transferControlToOffscreen();
        const w = new Worker('/admission-worker.mjs', { type: 'module' });
        w.onmessage = (ev) => { w.terminate(); resolve(ev.data); };
        w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'worker error')); };
        w.postMessage({ canvasHost: ch, canvasGuest: cg, totalFrames: 240, snapFrame: 110, joinFrame: 120, delay: 2 }, [ch, cg]);
      });
    </script>
  </body>
</html>`;

async function runSuite() {
  // Part A: Live v2 /play lifecycle (solo->2P, 30s grace reconnect, frozen-tab return, personal IDB check)
  const browser = await H.launchParityBrowser();
  const relay = await H.createLoopbackRelay(browser);
  const srv = await H.startParityServer({ useRealCore: true, relay });
  const ctxs = [];
  let gateServer = null;
  let gateBrowser = null;
  try {
    const res = await fetch(`${srv.baseUrl}/api/v2/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Unified Admission Gate', mode: 'rollback', listed: false, hasPassword: false }),
    });
    assert.equal(res.status, 201);
    const { roomId } = await res.json();

    const host = await H.createDesktopContext(browser);
    ctxs.push(host);
    await host.page.addInitScript(INIT_TAP);
    await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&role=host&name=AdmitHost`, {
      waitUntil: 'domcontentloaded',
    });
    await host.page.locator('#v2-rom-file-input').setInputFiles(romFile);
    await poll(30_000, 'host solo ROM ready', () =>
      host.page.evaluate(() => !document.getElementById('start-btn')?.disabled),
    );

    // 1. Solo attempt (delay === 0)
    await host.page.locator('#start-btn').click();
    await host.page
      .locator('#training-consent-dialog[open] button[value="decline"]')
      .click({ timeout: 800 })
      .catch(() => {});
    const soloView = await poll(15_000, 'solo attempt 1', async () => {
      const v = await srv.getView(roomId);
      return v?.state === 'playing' && v.attemptId === 1 ? v : null;
    });
    assert.equal(soloView.delay, 0, 'Solo attempt must have delay === 0');
    await host.page.waitForFunction(
      () => {
        document.querySelector('#gesture-prompt:not([hidden])')?.click();
        return !document.getElementById('game')?.hidden && globalThis.__knFrame >= 45;
      },
      null,
      { timeout: 45_000 },
    );
    const resetHidden = await host.page.evaluate(() => Boolean(document.getElementById('contextual-reset')?.hidden));
    assert.equal(resetHidden, true, '#contextual-reset must remain hidden during normal unpaused play');

    // 2. Solo->2P D18 rule: mid-solo join must NOT disrupt attempt 1; guest joins seat 1 in lobby for attempt 2 (delay >= 1).
    const guest = await H.createDesktopContext(browser);
    ctxs.push(guest);
    await guest.page.addInitScript(INIT_TAP);
    await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}&name=AdmitGuest`, { waitUntil: 'domcontentloaded' });
    await poll(5_000, 'solo attempt 1 unperturbed by mid-solo join', async () => {
      const v = await srv.getView(roomId);
      return v?.attemptId === 1 && !v.seats[1]?.connected;
    });

    // Host ends solo attempt -> guest joins in lobby -> starts 2P attempt 2 (delay >= 1)
    await host.page.locator('#toolbar-end').click();
    await poll(15_000, 'back in lobby', async () => (await srv.getView(roomId))?.state === 'lobby');
    await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}&name=AdmitGuest`, { waitUntil: 'domcontentloaded' });
    await poll(20_000, 'guest joined room', async () => Boolean((await srv.getView(roomId))?.seats[1]?.connected));
    await guest.page.locator('#v2-rom-file-input').setInputFiles(romFile);
    await poll(20_000, 'both ROMs ready for 2P', async () => {
      const v = await srv.getView(roomId);
      return Boolean(v && v.seats[0].romReady && v.seats[1].romReady);
    });
    await host.page.locator('#start-btn').click();
    const view2 = await poll(15_000, '2P attempt 2', async () => {
      const v = await srv.getView(roomId);
      return v?.state === 'playing' && v.attemptId === 2 ? v : null;
    });
    assert.ok(view2.delay >= 1, `2P attempt must have delay >= 1, got ${view2.delay}`);
    assert.deepEqual(view2.attemptSlots, [0, 1]);

    await Promise.all([
      host.page.waitForFunction(
        () => {
          document.querySelector('#gesture-prompt:not([hidden])')?.click();
          return globalThis.__knFrame >= 60;
        },
        null,
        { timeout: 45_000 },
      ),
      guest.page.waitForFunction(
        () => {
          document.querySelector('#gesture-prompt:not([hidden])')?.click();
          return globalThis.__knFrame >= 60;
        },
        null,
        { timeout: 45_000 },
      ),
    ]);

    // 3. 30s grace reconnect / frozen-tab return: disconnect guest briefly, then reload in same context.
    await guest.page.goto('about:blank');
    await poll(10_000, 'guest disconnected within grace', async () => {
      const s1 = (await srv.getView(roomId))?.seats[1];
      return Boolean(s1 && !s1.connected && s1.sealedAtFrame === null);
    });
    await sleep(1_200);
    await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}`, { waitUntil: 'domcontentloaded' });
    await poll(15_000, 'guest reconnected within 30s grace', async () => {
      const v = await srv.getView(roomId);
      return Boolean(v && v.attemptId === 2 && v.seats[1]?.connected && v.seats[1]?.sealedAtFrame === null);
    });
    await guest.page.locator('#v2-rom-file-input').setInputFiles(romFile);
    await guest.page.waitForFunction(
      () => {
        document.querySelector('#gesture-prompt:not([hidden])')?.click();
        return !document.getElementById('game')?.hidden && globalThis.__knFrame >= 30;
      },
      null,
      { timeout: 45_000 },
    );

    // 4. Verify personal IndexedDB was never polluted with host session-save cartridge data.
    const guestIdbNames = await guest.page.evaluate(async () => {
      if (typeof indexedDB.databases !== 'function') return [];
      const dbs = await indexedDB.databases();
      return dbs.map((d) => d.name ?? '');
    });
    assert.equal(
      guestIdbNames.some((n) => n.includes('session-save')),
      false,
      `Personal IDB must not contain ephemeral session-save DB: ${JSON.stringify(guestIdbNames)}`,
    );

    await Promise.all([host.assertAllClean(), guest.assertAllClean()]);

    // Part B: Real-ROM WebGL2 KNSS snapshot + applied_tag_frame admission + ephemeral session-save bytes
    gateServer = await startGateServer({
      '/': { type: HTML_TYPE, body: ADMISSION_HTML },
      '/admission-worker.mjs': { type: JS_TYPE, body: ADMISSION_WORKER_JS },
      '/core/kn_core_webgl2.mjs': { type: JS_TYPE, body: core.mjs },
      '/core/kn_core_webgl2.wasm': { type: 'application/wasm', body: core.wasm },
      '/rom.z64': { type: 'application/octet-stream', body: rom.bytes },
    });
    gateBrowser = await launchGateChromium();
    const gPage = await gateBrowser.newPage();
    await gPage.goto(`${gateServer.baseUrl}/`, { waitUntil: 'load' });
    const nativeRes = await gPage.evaluate(() => globalThis.runNativeAdmission());
    assert.equal(nativeRes.ok, true, `Native admission failed: ${nativeRes.error ?? 'unknown'}`);
    assert.equal(nativeRes.sessionSaveMatch, true, 'Host ephemeral in-memory session save roundtrip failed');
    assert.ok(
      nativeRes.snapshotBytes > 8_000_000,
      `Expected full KNSS snapshot > 8 MiB, got ${nativeRes.snapshotBytes}`,
    );
    assert.ok(nativeRes.comparisons.length >= 4, 'Expected >= 4 post-admission comparison checkpoints');
    assert.equal(nativeRes.mismatches, 0, `Late-join KNSS admission had ${nativeRes.mismatches} RDRAM/CPU mismatches`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          rom: rom.source,
          soloDelay: soloView.delay,
          twoPlayerDelay: view2.delay,
          graceReconnectAttemptId: 2,
          guestIdbNames,
          sessionSaveMatch: nativeRes.sessionSaveMatch,
          snapshotBytes: nativeRes.snapshotBytes,
          admissionCheckpoints: nativeRes.comparisons.length,
          mismatches: nativeRes.mismatches,
        },
        null,
        2,
      ),
    );
  } finally {
    if (gateBrowser) await gateBrowser.close().catch(() => {});
    gateServer?.close();
    await Promise.allSettled(ctxs.map((c) => c.close()));
    await relay.close().catch(() => {});
    await browser.close().catch(() => {});
    await srv.close().catch(() => {});
  }
}

await withWatchdog(runSuite(), WATCHDOG_MS, 'v2-unified-admission');
