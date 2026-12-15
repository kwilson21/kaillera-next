/**
 * 4P Rollback Real-ROM Browser Suite (ADR v3.1 D7, D10, D13, C-MODES-RB-LS-STREAM, K4).
 *
 * Launches 4 real desktop browser players (slots 0..3) against the v2 Play app
 * (`startParityServer({ useRealCore: true })` + `kn_core_webgl2.{mjs,wasm}` + `KN_ROM`),
 * drives live inputs across all 4 slots, and asserts:
 *   - All 4 seats (`slots 0..3`) join, load `KN_ROM`, and boot into the same `attemptId`
 *   - Fixed multiplayer `delay >= 1` and `attemptSlots = [0, 1, 2, 3]`
 *   - All 4 players advance >= `KN_4P_MIN_FRAMES` (default 150) frames
 *   - 0 confirmed-hash mismatches across all 4 slots (`#v2-desync-banner` stays hidden)
 *   - 0 console errors and 0 CSP violations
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

const MIN_FRAMES = readNumberEnv('KN_4P_MIN_FRAMES', 150, 60);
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
  globalThis.__knRollbacks = 0;
  globalThis.__knHashes = [];
  globalThis.Worker = class extends W {
    constructor(u, o) {
      super(u, o);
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
      body: JSON.stringify({ roomName: '4P Rollback Gate', mode: 'rollback', listed: false, hasPassword: false }),
    });
    assert.equal(res.status, 201);
    const { roomId } = await res.json();

    for (let i = 0; i < 4; i += 1) {
      const ctx = await H.createDesktopContext(browser);
      await ctx.page.addInitScript(INIT_TAP);
      ctxs.push(ctx);
    }

    await ctxs[0].page.goto(`${srv.baseUrl}/play?room=${roomId}&role=host&name=P1`, { waitUntil: 'domcontentloaded' });
    await poll(15_000, 'host seat 0', async () => Boolean((await srv.getView(roomId))?.seats[0]?.pid));

    for (let i = 1; i < 4; i += 1) {
      await ctxs[i].page.goto(`${srv.baseUrl}/play?room=${roomId}&name=P${i + 1}`, { waitUntil: 'domcontentloaded' });
    }

    await poll(20_000, 'all 4 seats connected', async () => {
      const v = await srv.getView(roomId);
      return Boolean(v && v.seats.every((s) => s.pid !== null && s.connected));
    });

    await Promise.all(ctxs.map((c) => c.page.locator('#v2-rom-file-input').setInputFiles(romFile)));
    await poll(45_000, 'all 4 ROMs ready', async () => {
      const v = await srv.getView(roomId);
      if (!v || !v.seats.every((s) => s.romReady)) return false;
      return ctxs[0].page.evaluate(() => !document.getElementById('start-btn')?.disabled);
    });

    await ctxs[0].page.locator('#start-btn').click();
    await ctxs[0].page
      .locator('#training-consent-dialog[open] button[value="decline"]')
      .click({ timeout: 1000 })
      .catch(() => {});

    await poll(15_000, 'attempt 1 started', async () => {
      const v = await srv.getView(roomId);
      return v?.state === 'playing' && v.attemptId === 1 ? v : null;
    });

    const view = await srv.getView(roomId);
    assert.deepEqual(view.attemptSlots, [0, 1, 2, 3], 'All 4 slots must participate in attemptSlots');
    assert.ok(view.delay >= 1, `4P rollback delay must be >= 1, got ${view.delay}`);

    await Promise.all(
      ctxs.map((c) =>
        c.page.waitForFunction(
          () => {
            document.querySelector('#gesture-prompt:not([hidden])')?.click();
            return !document.getElementById('game')?.hidden && globalThis.__knFrame >= 30;
          },
          null,
          { timeout: 45_000 },
        ),
      ),
    );

    // Exercise live keyboard inputs across all 4 players while advancing past MIN_FRAMES.
    const keys = ['KeyD', 'KeyA', 'KeyW', 'KeyS'];
    for (let i = 0; i < 4; i += 1) {
      await ctxs[i].page
        .locator('#v2-play-canvas')
        .focus()
        .catch(() => {});
      await ctxs[i].page.keyboard.down(keys[i]);
    }
    await Promise.all(
      ctxs.map((c) => c.page.waitForFunction((min) => globalThis.__knFrame >= min, MIN_FRAMES, { timeout: 60_000 })),
    );
    for (let i = 0; i < 4; i += 1) {
      await ctxs[i].page.keyboard.up(keys[i]);
    }

    const snapshots = await Promise.all(
      ctxs.map((c) =>
        c.page.evaluate(() => ({
          frame: globalThis.__knFrame,
          rollbacks: globalThis.__knRollbacks,
          hashes: globalThis.__knHashes,
          desyncVisible: !document.getElementById('v2-desync-banner')?.hidden,
        })),
      ),
    );

    for (let i = 0; i < 4; i += 1) {
      assert.equal(snapshots[i].desyncVisible, false, `Slot ${i} surfaced unexpected desync banner`);
    }

    // Compare confirmed hashes across all 4 slots at shared checkpoint frames.
    const maps = snapshots.map((s) => new Map(s.hashes.map((entry) => [entry.frame, entry.hash])));
    const sharedFrames = [];
    for (const f of maps[0].keys()) {
      if (maps[1].has(f) && maps[2].has(f) && maps[3].has(f)) sharedFrames.push(f);
    }
    assert.ok(
      sharedFrames.length >= 2,
      `Expected >= 2 shared confirmed hash checkpoints across 4P, got ${sharedFrames.length}`,
    );

    let mismatches = 0;
    for (const f of sharedFrames) {
      const ref = maps[0].get(f);
      for (let i = 1; i < 4; i += 1) {
        if (maps[i].get(f) !== ref) mismatches += 1;
      }
    }
    assert.equal(mismatches, 0, `4P rollback had ${mismatches} confirmed hash mismatches across slots 0..3`);

    await Promise.all(ctxs.map((c) => c.assertAllClean()));
    console.log(
      JSON.stringify(
        {
          ok: true,
          rom: rom.source,
          delay: view.delay,
          frames: snapshots.map((s) => s.frame),
          rollbacks: snapshots.map((s) => s.rollbacks),
          sharedCheckpoints: sharedFrames.length,
          mismatches,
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

await withWatchdog(runSuite(), WATCHDOG_MS, 'v2-4p-rollback');
