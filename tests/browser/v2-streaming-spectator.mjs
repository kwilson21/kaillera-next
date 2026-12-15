/**
 * Streaming + Spectator Real-ROM Browser Suite (ADR v3.1 D8, C-MODES-RB-LS-STREAM, K4).
 *
 * Launches 3 real desktop browser contexts against `startParityServer({ useRealCore: true, relay })`:
 *   1. Host (slot 0): loads `KN_ROM`, starts match in `streaming` mode
 *   2. Streaming Guest (slot 1): NO ROM loaded; receives unified SFU MediaStream (video + audio)
 *      and sends live player inputs over the `inputs` DataChannel
 *   3. Spectator (no seat): joins via `/join?room=...&spectate=1` with NO ROM loaded; receives
 *      unified SFU MediaStream (video + audio) and is strictly isolated from sending inputs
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
  globalThis.__knCoreWorkers = 0;
  globalThis.__knDcInputsSent = 0;
  globalThis.Worker = class extends W {
    constructor(u, o) {
      super(u, o);
      if (String(u).includes('core-worker')) globalThis.__knCoreWorkers += 1;
      this.addEventListener('message', ({ data: d }) => {
        if (d?.kind === 'stats' && typeof d.frame === 'number') globalThis.__knFrame = d.frame;
      });
    }
  };
  const OrigSend = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function patchedSend(data) {
    if (this.label === 'inputs' || this.label === 'inputs-p') {
      globalThis.__knDcInputsSent += 1;
    }
    return OrigSend.call(this, data);
  };
  globalThis.__knVideoSample = () => {
    const v = document.getElementById('guest-video');
    if (!v || v.hidden || v.readyState < 2 || v.videoWidth <= 0 || v.videoHeight <= 0 || v.paused) return null;
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 48;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(v, 0, 0, 64, 48);
    const px = ctx.getImageData(0, 0, 64, 48).data;
    let sum = 0;
    let sig = '';
    for (let i = 0; i < px.length; i += 4) {
      sum += px[i] + px[i + 1] + px[i + 2];
      if ((i & 63) === 0) sig += px[i] + ',' + px[i + 1] + ';';
    }
    const stream = v.srcObject;
    const videoTracks = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
    const audioEl = document.getElementById('guest-audio');
    const audioStream = audioEl?.srcObject ?? stream;
    const audioTracks = audioStream && typeof audioStream.getAudioTracks === 'function' ? audioStream.getAudioTracks() : [];
    return {
      sum,
      sig,
      liveVideoTracks: videoTracks.filter((t) => t.readyState === 'live').length,
      liveAudioTracks: audioTracks.filter((t) => t.readyState === 'live').length,
    };
  };
})();`;

async function assertStreamActive(page, label) {
  await page.waitForFunction(
    () => !document.getElementById('stream-overlay')?.hidden && Boolean(document.getElementById('overlay')?.hidden),
    null,
    { timeout: 20_000 },
  );
  await page.waitForFunction(
    () => {
      const s = globalThis.__knVideoSample?.();
      return Boolean(s && s.sum > 20_000 && s.liveVideoTracks >= 1 && s.liveAudioTracks >= 1);
    },
    null,
    { timeout: 30_000 },
  );
  const s0 = await page.evaluate(() => globalThis.__knVideoSample());
  await page.waitForFunction(
    (prevSig) => {
      const s = globalThis.__knVideoSample?.();
      return Boolean(s && s.sum > 20_000 && s.sig !== prevSig);
    },
    s0.sig,
    { timeout: 15_000 },
  );
  return { label, ...s0 };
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
      body: JSON.stringify({
        roomName: 'Streaming Spectator Gate',
        mode: 'streaming',
        listed: true,
        hasPassword: false,
      }),
    });
    assert.equal(res.status, 201);
    const { roomId } = await res.json();

    const [host, guest, watcher] = [
      await H.createDesktopContext(browser),
      await H.createDesktopContext(browser),
      await H.createDesktopContext(browser),
    ];
    ctxs.push(host, guest, watcher);
    await Promise.all(ctxs.map((c) => c.page.addInitScript(INIT_TAP)));

    // 1. Host joins and loads ROM; Streaming Guest joins seat 1 with NO ROM.
    await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&role=host&name=StreamHost`, {
      waitUntil: 'domcontentloaded',
    });
    await poll(10_000, 'host seat 0', async () => Boolean((await srv.getView(roomId))?.seats[0]?.pid));
    await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}&name=StreamGuest`, { waitUntil: 'domcontentloaded' });
    await poll(15_000, 'guest seat 1', async () => Boolean((await srv.getView(roomId))?.seats[1]?.connected));

    await host.page.locator('#v2-rom-file-input').setInputFiles(romFile);
    await poll(10_000, 'host mode streaming synced', async () => {
      return (await host.page.locator('#mode-select').inputValue()) === 'streaming';
    });
    await host.page.selectOption('#mode-select', 'streaming');
    await poll(30_000, 'host ROM ready', async () => {
      const v = await srv.getView(roomId);
      if (!v || !v.seats[0].romReady) return false;
      return host.page.evaluate(() => !document.getElementById('start-btn')?.disabled);
    });
    await host.page.locator('#start-btn').click();
    await host.page
      .locator('#training-consent-dialog[open] button[value="decline"]')
      .click({ timeout: 800 })
      .catch(() => {});

    const view1 = await poll(15_000, 'streaming playing', async () => {
      const v = await srv.getView(roomId);
      return v?.state === 'playing' && v.attemptId === 1 ? v : null;
    });
    assert.equal(view1.mode, 'streaming');

    await host.page.waitForFunction(
      () => {
        document.querySelector('#gesture-prompt:not([hidden])')?.click();
        return !document.getElementById('game')?.hidden && globalThis.__knFrame >= 45;
      },
      null,
      { timeout: 45_000 },
    );

    // 2. Spectator joins via /join?room=...&spectate=1 -> Watch Link with NO ROM.
    await watcher.page.goto(`${srv.baseUrl}/join?room=${roomId}&spectate=1`, { waitUntil: 'domcontentloaded' });
    await watcher.page.locator('#inv-watch').waitFor({ state: 'visible', timeout: 10_000 });
    await watcher.page.locator('#inv-watch').click();
    await watcher.page.waitForURL((u) => new URL(u).pathname.startsWith('/play'), { timeout: 10_000 });
    await poll(15_000, 'spectator registered', async () => ((await srv.getView(roomId))?.spectatorCount ?? 0) >= 1);

    // 3. Verify unified SFU MediaStream video + audio on BOTH Streaming Guest and Spectator.
    const [guestMedia, watcherMedia] = await Promise.all([
      assertStreamActive(guest.page, 'streaming-guest'),
      assertStreamActive(watcher.page, 'spectator'),
    ]);

    // 4. Verify NO Core Worker booted on Streaming Guest or Spectator.
    const [guestWorkers, watcherWorkers] = await Promise.all([
      guest.page.evaluate(() => globalThis.__knCoreWorkers),
      watcher.page.evaluate(() => globalThis.__knCoreWorkers),
    ]);
    assert.equal(guestWorkers, 0, 'Streaming Guest must not boot WASM Core Worker');
    assert.equal(watcherWorkers, 0, 'Spectator must not boot WASM Core Worker');

    // 5. Verify separate player vs watcher input permissions:
    //    Streaming Guest CAN send inputs; Spectator CANNOT send inputs.
    await guest.page.evaluate(() => (globalThis.__knDcInputsSent = 0));
    await watcher.page.evaluate(() => (globalThis.__knDcInputsSent = 0));

    await guest.page.keyboard.down('KeyD');
    await sleep(300);
    await guest.page.keyboard.up('KeyD');
    await watcher.page.keyboard.down('KeyD');
    await watcher.page.keyboard.down('Space');
    await sleep(300);
    await watcher.page.keyboard.up('KeyD');
    await watcher.page.keyboard.up('Space');

    const guestInputsSent = await guest.page.evaluate(() => globalThis.__knDcInputsSent);
    const watcherInputsSent = await watcher.page.evaluate(() => globalThis.__knDcInputsSent);
    assert.ok(guestInputsSent > 0, `Streaming Guest expected to send inputs over DataChannel, sent ${guestInputsSent}`);
    assert.equal(watcherInputsSent, 0, `Spectator must NEVER send inputs over DataChannel, sent ${watcherInputsSent}`);

    await Promise.all(ctxs.map((c) => c.assertAllClean()));
    console.log(
      JSON.stringify(
        {
          ok: true,
          rom: rom.source,
          guestWorkers,
          watcherWorkers,
          guestMedia,
          watcherMedia,
          guestInputsSent,
          watcherInputsSent,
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

await withWatchdog(runSuite(), WATCHDOG_MS, 'v2-streaming-spectator');
