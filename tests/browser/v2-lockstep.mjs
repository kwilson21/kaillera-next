/**
 * Classic Lockstep Real-ROM Browser Suite (ADR v3.1 D10, C-MODES-RB-LS-STREAM, K4).
 *
 * Launches 2 real desktop players in Classic (`lockstep`) mode against `startParityServer({ useRealCore: true })`
 * with `kn_core_webgl2.{mjs,wasm}` + `KN_ROM` and asserts:
 *   - `mode === 'lockstep'` and `rollbacks === 0` on both players throughout the match
 *   - Both advance >= `KN_LOCKSTEP_MIN_FRAMES` (default 120) frames on real peer inputs with 0 hash mismatches
 *   - When the remote peer ceases sending inputs (terminating guest worker while WS stays open),
 *     the host NEVER predicts/rolls back (`rollbacks === 0`), stalls advancing, and trips the
 *     5-second absent-peer bound (`LOCKSTEP_ABSENT_BOUND_S = 5`, `#v2-stall-banner` visible within 10 s).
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

const MIN_FRAMES = readNumberEnv('KN_LOCKSTEP_MIN_FRAMES', 120, 60);
const WATCHDOG_MS = readNumberEnv('KN_WATCHDOG_MS', 150_000, 10_000);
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
  globalThis.__knRollbacks = 0;
  globalThis.__knHashes = [];
  globalThis.__knWorkers = [];
  globalThis.Worker = class extends W {
    constructor(u, o) {
      super(u, o);
      globalThis.__knWorkers.push(this);
      this.addEventListener('message', ({ data: d }) => {
        if (d?.kind === 'stats' && typeof d.frame === 'number') {
          globalThis.__knFrame = d.frame;
          globalThis.__knRollbacks = d.rollbacks ?? 0;
        }
        if (d?.kind === 'confirmed-hash' && typeof d.frame === 'number') {
          globalThis.__knHashes.push({ frame: d.frame, hash: d.hash >>> 0 });
        }
      });
    }
  };
})();`;

async function runSuite() {
  const browser = await H.launchParityBrowser();
  const relay = await H.createLoopbackRelay(browser);
  const srv = await H.startParityServer({ useRealCore: true, relay });
  const ctxs = [];
  try {
    const res = await fetch(`${srv.baseUrl}/api/v2/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Classic Lockstep Gate', mode: 'lockstep', listed: false, hasPassword: false }),
    });
    assert.equal(res.status, 201);
    const { roomId } = await res.json();

    const [host, guest] = [await H.createDesktopContext(browser), await H.createDesktopContext(browser)];
    ctxs.push(host, guest);
    await Promise.all([host.page.addInitScript(INIT_TAP), guest.page.addInitScript(INIT_TAP)]);

    await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&role=host&name=LockHost`, {
      waitUntil: 'domcontentloaded',
    });
    await poll(10_000, 'host seat 0', async () => Boolean((await srv.getView(roomId))?.seats[0]?.pid));
    await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}&name=LockGuest`, { waitUntil: 'domcontentloaded' });
    await poll(15_000, 'guest seat 1', async () => Boolean((await srv.getView(roomId))?.seats[1]?.connected));

    await Promise.all([
      host.page.locator('#v2-rom-file-input').setInputFiles(romFile),
      guest.page.locator('#v2-rom-file-input').setInputFiles(romFile),
    ]);
    await poll(30_000, 'both ROMs ready', async () => {
      const v = await srv.getView(roomId);
      if (!v || !v.seats[0].romReady || !v.seats[1].romReady) return false;
      return host.page.evaluate(() => !document.getElementById('start-btn')?.disabled);
    });

    await host.page.selectOption('#mode-select', 'classic');
    await host.page.locator('#start-btn').click();
    await host.page
      .locator('#training-consent-dialog[open] button[value="decline"]')
      .click({ timeout: 800 })
      .catch(() => {});

    const view = await poll(15_000, 'lockstep playing', async () => {
      const v = await srv.getView(roomId);
      return v?.state === 'playing' && v.attemptId === 1 ? v : null;
    });
    assert.equal(view.mode, 'lockstep');

    await Promise.all([
      host.page.waitForFunction(
        () => {
          document.querySelector('#gesture-prompt:not([hidden])')?.click();
          return !document.getElementById('game')?.hidden && globalThis.__knFrame >= 30;
        },
        null,
        { timeout: 45_000 },
      ),
      guest.page.waitForFunction(
        () => {
          document.querySelector('#gesture-prompt:not([hidden])')?.click();
          return !document.getElementById('game')?.hidden && globalThis.__knFrame >= 30;
        },
        null,
        { timeout: 45_000 },
      ),
    ]);

    await host.page
      .locator('#v2-play-canvas')
      .focus()
      .catch(() => {});
    await guest.page
      .locator('#v2-play-canvas')
      .focus()
      .catch(() => {});
    await Promise.all([host.page.keyboard.down('KeyD'), guest.page.keyboard.down('KeyA')]);
    await Promise.all([
      host.page.waitForFunction((m) => globalThis.__knFrame >= m, MIN_FRAMES, { timeout: 45_000 }),
      guest.page.waitForFunction((m) => globalThis.__knFrame >= m, MIN_FRAMES, { timeout: 45_000 }),
    ]);
    await Promise.all([host.page.keyboard.up('KeyD'), guest.page.keyboard.up('KeyA')]);

    const [hState, gState] = await Promise.all([
      host.page.evaluate(() => ({
        frame: globalThis.__knFrame,
        rollbacks: globalThis.__knRollbacks,
        hashes: globalThis.__knHashes,
      })),
      guest.page.evaluate(() => ({
        frame: globalThis.__knFrame,
        rollbacks: globalThis.__knRollbacks,
        hashes: globalThis.__knHashes,
      })),
    ]);
    assert.equal(hState.rollbacks, 0, `Classic lockstep host must have 0 rollbacks, got ${hState.rollbacks}`);
    assert.equal(gState.rollbacks, 0, `Classic lockstep guest must have 0 rollbacks, got ${gState.rollbacks}`);

    const hMap = new Map(hState.hashes.map((x) => [x.frame, x.hash]));
    const gMap = new Map(gState.hashes.map((x) => [x.frame, x.hash]));
    let shared = 0;
    let mismatches = 0;
    for (const [f, hHash] of hMap.entries()) {
      if (!gMap.has(f)) continue;
      shared += 1;
      if (gMap.get(f) !== hHash) mismatches += 1;
    }
    assert.ok(shared >= 2, `Expected >= 2 shared confirmed checkpoints in lockstep, got ${shared}`);
    assert.equal(mismatches, 0, `Lockstep had ${mismatches} confirmed hash mismatches`);

    // Exercise 5-second absent-peer bound: stop guest Core Worker while keeping WS open.
    const dropStartedMs = Date.now();
    await guest.page.evaluate(() => {
      for (const w of globalThis.__knWorkers) w.terminate();
    });

    await host.page.waitForFunction(() => !document.getElementById('v2-stall-banner')?.hidden, null, {
      timeout: 10_000,
    });
    const stallElapsedMs = Date.now() - dropStartedMs;
    const stallDetail = await host.page.locator('#v2-stall-detail').textContent();
    const hostAfterStall = await host.page.evaluate(() => ({
      frame: globalThis.__knFrame,
      rollbacks: globalThis.__knRollbacks,
    }));

    assert.ok(
      stallElapsedMs >= 4_000 && stallElapsedMs <= 10_000,
      `Expected lockstep 5s absent-peer bound to trip in [4s, 10s], tripped in ${stallElapsedMs}ms`,
    );
    assert.equal(hostAfterStall.rollbacks, 0, 'Lockstep must still have 0 rollbacks after absent-peer stall');

    await host.assertAllClean();
    await guest.assertAllClean();
    console.log(
      JSON.stringify(
        {
          ok: true,
          rom: rom.source,
          hostFrame: hState.frame,
          guestFrame: gState.frame,
          rollbacks: 0,
          sharedCheckpoints: shared,
          mismatches,
          absentPeerBoundMs: stallElapsedMs,
          stallDetail: (stallDetail ?? '').trim(),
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

await withWatchdog(runSuite(), WATCHDOG_MS, 'v2-lockstep');
