/**
 * 2-Minute Match-Save Return Real-ROM Browser Suite (ADR v3.1 D18, D19, C-PARITY-MATCH-SAVE-2MIN, K4).
 *
 * Exercises the complete end-to-end 2-minute match-save return workflow on real `KN_ROM` +
 * `kn_core_webgl2.{mjs,wasm}` via `startParityServer({ useRealCore: true, relay })`:
 *   1. Host boots a room match and advances past frame 900 (`CHECKPOINT_INTERVAL_FRAMES = 900`)
 *   2. Verifies `kn-v2-match-return` IndexedDB stores a sealed checkpoint (`frame >= 900`)
 *      and `localStorage['kn-host-return:<roomId>']` holds the host return token
 *   3. Navigates to homepage `/` (accepting `beforeunload`), sees `#host-returns` link (`returnHost=1`),
 *      and clicks `Return to room`
 *   4. On `/play`, observes `#v2-match-save-banner`, loads `KN_ROM`, clicks `#v2-match-save-resume-btn`,
 *      and verifies the fight restores cleanly at `frame >= savedFrame` and continues advancing
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { failClosed, loadCoreDist, loadRomBytes, readNumberEnv, ROOT, withWatchdog } from './lib-gate-common.mjs';

const rom = await loadRomBytes();
loadCoreDist('webgl2');
if (!existsSync(resolve(ROOT, 'web/dist/play/play-v2.html'))) {
  failClosed('web/dist/play/play-v2.html missing. Run KN_REQUIRE_CORE=1 npm run build first.');
}
const H = await import('../helpers/v2-parity-harness.mjs');

const WATCHDOG_MS = readNumberEnv('KN_WATCHDOG_MS', 180_000, 10_000);
const romFile = { name: 'ssb64-us.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(rom.bytes) };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(ms, label, fn) {
  let last = '';
  for (let dl = Date.now() + ms; Date.now() < dl; await sleep(100)) {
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
  globalThis.__knRestoreTrace = {
    installRequests: [],
    installResults: [],
    firstFrameAfterInstall: null,
    minFrameAfterInstall: null,
    maxFrameAfterInstall: null,
  };
  globalThis.Worker = class extends W {
    constructor(u, o) {
      super(u, o);
      this.addEventListener('message', ({ data: d }) => {
        const trace = globalThis.__knRestoreTrace;
        if (d?.kind === 'resync-snapshot-installed') {
          trace.installResults.push({ frame: d.frame, ok: Boolean(d.ok) });
        }
        if (d?.kind === 'stats' && typeof d.frame === 'number') {
          globalThis.__knFrame = d.frame;
          if (trace.installResults.some((r) => r.ok)) {
            if (trace.firstFrameAfterInstall === null) trace.firstFrameAfterInstall = d.frame;
            trace.minFrameAfterInstall =
              trace.minFrameAfterInstall === null ? d.frame : Math.min(trace.minFrameAfterInstall, d.frame);
            trace.maxFrameAfterInstall =
              trace.maxFrameAfterInstall === null ? d.frame : Math.max(trace.maxFrameAfterInstall, d.frame);
          }
        }
      });
    }
    postMessage(msg, ...rest) {
      if (msg?.kind === 'install-resync-snapshot') {
        globalThis.__knRestoreTrace.installRequests.push({
          targetFrame: msg.targetFrame,
          byteLength: msg.snapshotBytes?.byteLength ?? 0,
        });
      }
      return super.postMessage(msg, ...rest);
    }
  };
})();`;

async function readStoredMatchSave(page, roomId) {
  return page.evaluate(
    (rid) =>
      new Promise((resolve) => {
        const req = indexedDB.open('kn-v2-match-return', 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('matches')) req.result.createObjectStore('matches');
        };
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          try {
            const tx = db.transaction('matches', 'readonly');
            const g = tx.objectStore('matches').get(rid);
            g.onerror = () => {
              db.close();
              resolve(null);
            };
            g.onsuccess = () => {
              const rec = g.result;
              db.close();
              if (!rec || !rec.meta) return resolve(null);
              resolve({ frame: rec.meta.frame, byteLength: rec.meta.byteLength, roomId: rec.meta.roomId });
            };
          } catch {
            db.close();
            resolve(null);
          }
        };
      }),
    roomId,
  );
}

async function runSuite() {
  const browser = await H.launchParityBrowser();
  const relay = await H.createLoopbackRelay(browser);
  const srv = await H.startParityServer({ useRealCore: true, relay });
  const ctxs = [];
  try {
    const res = await fetch(`${srv.baseUrl}/api/v2/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Match Save 2Min Gate', mode: 'rollback', listed: false, hasPassword: false }),
    });
    assert.equal(res.status, 201);
    const { roomId } = await res.json();

    const host = await H.createDesktopContext(browser);
    ctxs.push(host);
    host.page.on('dialog', (dialog) => void dialog.accept().catch(() => {}));
    await host.page.addInitScript(INIT_TAP);

    await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&role=host&name=SaveHost`, {
      waitUntil: 'domcontentloaded',
    });
    await poll(10_000, 'host seat 0', async () => Boolean((await srv.getView(roomId))?.seats[0]?.pid));

    await host.page.locator('#v2-rom-file-input').setInputFiles(romFile);
    await poll(30_000, 'host ROM ready', () =>
      host.page.evaluate(() => !document.getElementById('start-btn')?.disabled),
    );
    await host.page.locator('#start-btn').click();
    await host.page
      .locator('#training-consent-dialog[open] button[value="decline"]')
      .click({ timeout: 800 })
      .catch(() => {});

    await host.page.waitForFunction(
      () => {
        document.querySelector('#gesture-prompt:not([hidden])')?.click();
        return !document.getElementById('game')?.hidden && globalThis.__knFrame >= 920;
      },
      null,
      { timeout: 60_000 },
    );

    const saved = await poll(15_000, 'match-save IDB checkpoint >= 900', async () => {
      const rec = await readStoredMatchSave(host.page, roomId);
      return rec && rec.frame >= 900 ? rec : null;
    });
    const hostToken = await host.page.evaluate((r) => localStorage.getItem(`kn-host-return:${r}`), roomId);
    assert.ok(hostToken, 'Expected kn-host-return token in localStorage');

    // Navigate back to homepage `/` (without clicking Leave) within the 2-minute return window.
    await host.page.goto(`${srv.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    const returnLink = host.page.locator(`#host-returns a[href*="room=${roomId}"][href*="returnHost=1"]`);
    await returnLink.waitFor({ state: 'visible', timeout: 15_000 });
    await returnLink.click();

    await host.page.waitForURL((u) => new URL(u).pathname.startsWith('/play'), { timeout: 10_000 });
    await host.page.locator('#v2-match-save-banner').waitFor({ state: 'visible', timeout: 15_000 });
    assert.equal(
      await host.page.evaluate(() => !document.getElementById('overlay')?.hidden),
      true,
      'Expected #overlay to be visible before ROM load when clicking #v2-match-save-resume-btn',
    );
    const bannerText = await host.page.locator('#v2-match-save-detail').textContent();
    assert.ok(
      bannerText && bannerText.includes(String(saved.frame)),
      `Expected saved frame ${saved.frame} in banner: ${bannerText}`,
    );

    // Click Resume in the lobby overlay BEFORE loading the ROM so EngineSession queues pendingRestoreSnapshot
    // and applies it on coreReady once the ROM boots.
    await host.page.locator('#v2-match-save-resume-btn').click();
    await host.page.waitForFunction(
      (targetFrame) => {
        const bannerHidden = Boolean(document.getElementById('v2-match-save-banner')?.hidden);
        const status = document.getElementById('engine-status')?.textContent ?? '';
        return bannerHidden && status.includes(`Restored saved match snapshot at frame ${targetFrame}`);
      },
      saved.frame,
      { timeout: 15_000 },
    );

    // Load ROM (cached or upload) to boot the returning attempt with the queued snapshot restore.
    const cachedBtn = host.page.locator('#v2-cached-rom-load-btn');
    if ((await cachedBtn.isVisible()) && (await cachedBtn.isEnabled())) {
      await cachedBtn.click();
    } else {
      await host.page.locator('#v2-rom-file-input').setInputFiles(romFile);
    }

    await host.page.waitForFunction(
      (target) => {
        document.querySelector('#gesture-prompt:not([hidden])')?.click();
        const trace = globalThis.__knRestoreTrace;
        const installed = Array.isArray(trace?.installResults) && trace.installResults.some((r) => r.ok);
        return !document.getElementById('game')?.hidden && installed && globalThis.__knFrame >= target + 30;
      },
      saved.frame,
      { timeout: 60_000 },
    );
    const restoredFrame = await host.page.evaluate(() => globalThis.__knFrame);
    const restoreTrace = await host.page.evaluate(() => globalThis.__knRestoreTrace);
    assert.ok(
      restoreTrace.installRequests.length >= 1,
      'Expected Worker.postMessage(install-resync-snapshot) on returning host',
    );
    assert.ok(
      restoreTrace.installRequests.some((r) => r.byteLength === saved.byteLength),
      `Expected install-resync-snapshot byteLength=${saved.byteLength}, got ${JSON.stringify(restoreTrace.installRequests)}`,
    );
    assert.ok(
      restoreTrace.installResults.some((r) => r.ok === true && r.frame === saved.frame),
      `Expected Worker resync-snapshot-installed ok=true frame=${saved.frame}, got ${JSON.stringify(restoreTrace.installResults)}`,
    );
    assert.ok(
      restoreTrace.firstFrameAfterInstall !== null && restoreTrace.firstFrameAfterInstall >= saved.frame,
      `Expected first frame after install >= ${saved.frame}, got ${restoreTrace.firstFrameAfterInstall} (fresh boot regression?)`,
    );
    assert.ok(
      restoreTrace.minFrameAfterInstall !== null && restoreTrace.minFrameAfterInstall >= saved.frame,
      `Expected min frame after install >= ${saved.frame}, got ${restoreTrace.minFrameAfterInstall}`,
    );
    assert.ok(
      restoreTrace.maxFrameAfterInstall !== null && restoreTrace.maxFrameAfterInstall >= saved.frame + 30,
      `Expected max frame after install >= ${saved.frame + 30}, got ${restoreTrace.maxFrameAfterInstall}`,
    );

    await host.assertAllClean();
    console.log(
      JSON.stringify(
        {
          ok: true,
          rom: rom.source,
          roomId,
          savedFrame: saved.frame,
          snapshotBytes: saved.byteLength,
          restoredFrame,
          restoreTrace,
        },
        null,
        2,
      ),
    );
  } finally {
    await Promise.allSettled(ctxs.map((c) => c.close()));
    await relay.close().catch(() => {});
    await browser.close().catch(() => {});
    await srv.close().catch(() => {});
  }
}

await withWatchdog(runSuite(), WATCHDOG_MS, 'v2-match-save-return');
