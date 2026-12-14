/**
 * Playwright E2E acceptance suite for R1–R5 (replaces tests/desync-e2e.spec.mjs).
 *
 * Verifies real browser DOM + Socket.IO + WebRTC/engine behavior against the live
 * FastAPI server:
 *   1. K_confirm = 3 + 600-frame episode hysteresis, zero Vision requests / 503s / scripts
 *   2. _syncEnabled = false honored on all 7 guest paths + UI copy
 *   3. Manual #toolbar-resync inside #more-dropdown (host & guest + 5s cooldown, bypasses _syncEnabled = false)
 *   4. CSS-boundary transition auto-resync (_matchHadConfirmedDesync + post-battle -> scene 16)
 *   5. KNCapture board preview (GET /room/{id}/frame.jpg) & R5 mobile #more-dropdown / VirtualGamepad intact
 *
 * Run:
 *   node --test tests/desync-resync-e2e.spec.mjs
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIR = path.join(ROOT, 'server');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

async function launchBrowser() {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const attempts = [];
  if (explicit) {
    attempts.push({ executablePath: explicit, headless: true });
  } else {
    attempts.push({ headless: true });
    if (fs.existsSync(macChrome)) {
      attempts.push({ executablePath: macChrome, headless: true });
    }
    attempts.push({ channel: 'chrome', headless: true });
  }

  let lastErr = null;
  for (const opts of attempts) {
    try {
      return await chromium.launch({
        ...opts,
        args: [
          '--use-gl=angle',
          '--use-angle=swiftshader',
          '--enable-webgl',
          '--autoplay-policy=no-user-gesture-required',
        ],
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Installs a lightweight mock N64 WASM Module + Canvas on the page before play.js
 * starts NetplayRollback, so real Socket.IO + real RTCPeerConnection + real
 * NetplayRollback.init / tick / KNDesync / play.js UI run end-to-end without a
 * proprietary N64 ROM or downloading the 30MB EmulatorJS WASM core.
 */
async function installFakeEmulator(page, { initialScene = 22 } = {}) {
  await page.evaluate((initScene) => {
    const heapBytes = new Uint8Array(12 * 1024 * 1024);
    const heapU32 = new Uint32Array(heapBytes.buffer);
    let _heapPtr = 4096;
    let _frame = 0;
    let _scene = initScene;
    let _running = true;
    const saved = new Uint8Array(4096);
    saved[0] = 0x4b;
    saved[1] = 0x4e;

    window.__test_setScene = (s) => {
      _scene = s;
    };
    window.__test_getScene = () => _scene;
    window.__test_loadStateCalls = 0;

    // Minimal canvas so KNCapture can read frames if requested
    const gameEl = document.getElementById('game');
    if (gameEl && !gameEl.querySelector('canvas')) {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#1b4965';
        ctx.fillRect(0, 0, 320, 240);
        ctx.fillStyle = '#cae9ff';
        ctx.fillRect(40, 40, 120, 80);
      }
      gameEl.appendChild(canvas);
    }

    const fakeMod = {
      HEAPU8: heapBytes,
      HEAPU32: heapU32,
      HEAP16: new Int16Array(heapBytes.buffer),
      _malloc: (sz) => {
        const p = _heapPtr;
        _heapPtr = (_heapPtr + (sz >>> 0) + 7) & ~7;
        return p;
      },
      _free: () => {},
      _get_current_frame_count: () => 125,
      _kn_netplay_simulate_input: () => {},
      _simulate_input: () => {},
      _kn_set_deterministic: () => {},
      _kn_set_frame_time: () => {},
      _kn_rollback_init: () => {},
      _kn_rollback_shutdown: () => {},
      _kn_rollback_slot_reset: () => {},
      _kn_rollback_did_restore: () => 0,
      _kn_peek_pending_rollback: () => -1,
      _kn_clear_replay_state: () => {},
      _kn_feed_input: () => {},
      _kn_set_frame: (f) => {
        _frame = f;
      },
      _kn_get_frame: () => _frame,
      _kn_get_scene_curr: () => _scene,
      _kn_pre_tick: () => 0,
      _kn_step_frame: () => {},
      _kn_post_tick: () => {
        _frame += 1;
        return _frame;
      },
      _kn_get_rdram_ptr: () => 0x1000,
      _kn_get_rdram_offset: () => 0x1000,
      _kn_get_state_size: () => saved.length,
      _kn_gameplay_hash: () => 0x11112222,
      _kn_game_state_hash: () => 0x33334444,
      _kn_full_state_hash: () => 0x55556666,
      _kn_live_gameplay_hash: () => 0x11112222,
      _kn_sync_hash: () => 0x11112222,
      _kn_eventqueue_hash: () => 0x77778888,
      _kn_get_hidden_state_fingerprint: () => 0,
      _kn_get_rollback_count: () => 0,
      _kn_get_prediction_count: () => 0,
      _kn_get_correct_predictions: () => 0,
      _kn_get_max_depth: () => 0,
      _kn_get_failed_rollbacks: () => 0,
      _kn_get_fatal_stale: () => 0,
      _kn_field_map_set: () => 1,
      _kn_hash_stocks: () => 1111,
      _kn_hash_character_id: () => 1111,
      _kn_hash_css_cursor: () => 1111,
      _kn_hash_css_selected: () => 1111,
      _kn_hash_rng: () => 1111,
      _kn_hash_match_phase: () => Math.imul(0x811c9dc5 ^ _scene, 0x01000193) >>> 0,
      _kn_hash_vs_battle_hdr: () => 1111,
      _kn_hash_physics_motion: () => 1111,
      _kn_hash_ft_buffer: () => 1111,
      _kn_get_pre_replay_hash: () => 0,
      _kn_get_post_replay_hash: () => 0,
      _kn_get_last_replay_target_frame: () => -1,
      _kn_get_last_replay_final_frame: () => -1,
      _kn_get_replay_frame_hash: () => 0,
      _kn_get_last_replay_length: () => 0,
      _kn_get_replay_depth: () => 0,
      _kn_set_delay_frames: () => {},
      _kn_set_num_players: () => {},
      _kn_set_rng_sync: () => {},
      _kn_set_deferred_inputs: () => {},
      _kn_write_player_input: () => {},
      _kn_set_controller_present_mask: () => {},
      _kn_set_state_backend: () => {},
      _kn_get_state_backend: () => 0,
      _kn_sync_read: (ptr, max) => {
        const n = Math.min(saved.length, max >>> 0);
        heapBytes.set(saved.subarray(0, n), ptr >>> 0);
        return n;
      },
      _kn_sync_write: () => 0,
      _kn_reset_sync_state: () => {},
      _kn_load_state_immediate: () => 0,
      _kn_post_state_load_cleanup: () => {},
      _emscripten_set_main_loop_timing: () => {},
      pauseMainLoop: () => {
        _running = false;
      },
      resumeMainLoop: () => {
        _running = true;
        function MainLoop_runner() {
          if (_running) window.requestAnimationFrame(MainLoop_runner);
        }
        window.requestAnimationFrame(MainLoop_runner);
      },
    };

    window.EJS_emulator = {
      paused: false,
      isRunning: () => _running,
      gameManager: {
        Module: fakeMod,
        toggleMainLoop: () => {},
        setKeyboardEnabled: () => {},
        getState: () => saved.slice(),
        saveState: () => saved.slice(),
        loadState: () => {
          window.__test_loadStateCalls += 1;
        },
        getFrameNum: () => _frame,
      },
    };
  }, initialScene);
}

async function attachDummyRom(page) {
  await page.waitForSelector('#rom-drop input[type="file"]', { state: 'attached', timeout: 10000 });
  await page.setInputFiles('#rom-drop input[type="file"]', {
    name: 'smash-test.z64',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(4096, 0x80),
  });
  await page.waitForFunction(
    () => !!window.EJS_gameUrl || document.getElementById('rom-drop')?.classList.contains('loaded'),
  );
  // Skip downloading real EmulatorJS core when game-started runs
  await page.evaluate(() => {
    window.__test_skipBoot = true;
    if (!window.EJS_gameUrl) window.EJS_gameUrl = 'blob:fake-rom';
  });
}

async function startTwoPlayerMatch(browser, baseUrl, roomCode, { resyncEnabled = true, initialScene = 22 } = {}) {
  const hostCtx = await browser.newContext();
  const guestCtx = await browser.newContext();
  const host = await hostCtx.newPage();
  const guest = await guestCtx.newPage();

  const visionRequests = [];
  const server503s = [];
  for (const p of [host, guest]) {
    p.on('request', (req) => {
      if (req.url().includes('desync-vision') || req.url().includes('kn-vision-client')) {
        visionRequests.push(req.url());
      }
    });
    p.on('response', (res) => {
      if (res.status() === 503) {
        server503s.push({ url: res.url(), status: res.status() });
      }
    });
  }

  await host.goto(`${baseUrl}/play.html?room=${roomCode}&host=1&name=Host`, { waitUntil: 'domcontentloaded' });
  await guest.goto(`${baseUrl}/play.html?room=${roomCode}&name=Guest`, { waitUntil: 'domcontentloaded' });

  await host.waitForFunction(() => window.__test_socket?.connected);
  await guest.waitForFunction(() => window.__test_socket?.connected);

  await attachDummyRom(host);
  await attachDummyRom(guest);

  // Set #opt-resync as requested (verify default checked first if testing default)
  if (!resyncEnabled) {
    await host.evaluate(() => {
      const adv = document.querySelector('.advanced-options');
      if (adv) adv.open = true;
    });
    await host.uncheck('#opt-resync');
  }

  // Wait until Start Game is enabled
  await host.waitForFunction(() => {
    const btn = document.getElementById('start-btn');
    return btn && !btn.disabled;
  });

  await installFakeEmulator(host, { initialScene });
  await installFakeEmulator(guest, { initialScene });

  await host.click('#start-btn');

  // Dismiss gesture prompt on both peers once shown
  for (const p of [host, guest]) {
    await p.waitForSelector('#gesture-prompt:not(.hidden)', { timeout: 15000 });
    await installFakeEmulator(p, { initialScene });
    await p.click('#gesture-prompt');
  }

  // Wait for both engines to reach running state with open peer DC
  try {
    await host.waitForFunction(() => window.NetplayRollback?.getInfo?.().running === true, null, { timeout: 15000 });
    await guest.waitForFunction(() => window.NetplayRollback?.getInfo?.().running === true, null, { timeout: 15000 });
  } catch (err) {
    const hDiag = await host.evaluate(() => ({
      info: window.NetplayRollback?.getInfo?.(),
      status: document.getElementById('toolbar-status')?.textContent,
      logs: window.NetplayRollback?.exportSyncLog?.(),
    }));
    const gDiag = await guest.evaluate(() => ({
      info: window.NetplayRollback?.getInfo?.(),
      status: document.getElementById('toolbar-status')?.textContent,
      logs: window.NetplayRollback?.exportSyncLog?.(),
    }));
    throw new Error(`${err.message}\nHost: ${JSON.stringify(hDiag)}\nGuest: ${JSON.stringify(gDiag)}`);
  }

  return { hostCtx, guestCtx, host, guest, visionRequests, server503s };
}

let serverProc = null;
let baseUrl = '';
let browser = null;

before(async () => {
  const port = await findFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  const venvBin = path.join(SERVER_DIR, '.venv', 'bin', 'kaillera-server');
  const cmd = fs.existsSync(venvBin) ? venvBin : 'uv';
  const args = fs.existsSync(venvBin) ? [] : ['run', '--offline', '--no-sync', 'kaillera-server'];
  serverProc = spawn(cmd, args, {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      DISABLE_HTTPS: '1',
      DISABLE_RATE_LIMIT: '1',
      KN_ADMIN_KEY: 'test-admin-key',
    },
    stdio: 'pipe',
  });
  let startupLogs = '';
  serverProc.stdout.on('data', (d) => {
    startupLogs += d.toString();
  });
  serverProc.stderr.on('data', (d) => {
    startupLogs += d.toString();
  });
  try {
    await waitForHealth(baseUrl, 25000);
  } catch (err) {
    throw new Error(`${err.message}\nServer logs:\n${startupLogs}`);
  }
  browser = await launchBrowser();
});

after(async () => {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
    await new Promise((r) => {
      serverProc.once('exit', r);
      setTimeout(r, 3000);
    });
  }
});

test('E2E 1: K_confirm = 3 + 600-frame hysteresis and zero Desync Vision traffic/scripts', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const visionRequests = [];
  const statuses503 = [];
  page.on('request', (req) => {
    if (req.url().includes('desync-vision') || req.url().includes('kn-vision-client')) {
      visionRequests.push(req.url());
    }
  });
  page.on('response', (res) => {
    if (res.status() === 503) statuses503.push(res.url());
  });

  try {
    await page.goto(`${baseUrl}/play.html?room=VISN01&host=1&name=Host&desync=force`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => window.__test_socket?.connected && typeof window.KNDesync === 'object');

    // No vision client script or global
    const visionCheck = await page.evaluate(() => ({
      scripts: [...document.querySelectorAll('script[src]')]
        .map((s) => s.getAttribute('src'))
        .filter((s) => s.includes('vision')),
      hasGlobal: typeof window.KNVision !== 'undefined',
    }));
    assert.deepEqual(visionCheck.scripts, []);
    assert.equal(visionCheck.hasGlobal, false);

    await attachDummyRom(page);
    await installFakeEmulator(page, { initialScene: 22 });
    await page.waitForFunction(() => !document.getElementById('start-btn')?.disabled);
    await page.click('#start-btn');
    await page.waitForSelector('#gesture-prompt:not(.hidden)', { timeout: 15000 });
    await installFakeEmulator(page, { initialScene: 22 });
    await page.click('#gesture-prompt');
    try {
      await page.waitForFunction(() => window.NetplayRollback?.getInfo?.().running === true, null, { timeout: 10000 });
    } catch (err) {
      const diag = await page.evaluate(() => ({
        info: window.NetplayRollback?.getInfo?.(),
        status: document.getElementById('toolbar-status')?.textContent,
        engineStatus: document.getElementById('engine-status')?.textContent,
        logs: window.NetplayRollback?.exportSyncLog?.(),
      }));
      throw new Error(`${err.message}\nDiag: ${JSON.stringify(diag, null, 2)}`);
    }

    // Drive KNDesync in battle scene (22):
    // Step A: 2 consecutive mismatched frames -> agree -> 0 confirmations!
    const afterTransient = await page.evaluate(() => {
      window.NetplayRollback.pauseTick();
      window.__knForceDesyncTick = true;
      const d = window.KNDesync;
      d.setConfirmWindow(0);
      window.__e2eConfirmedEvents = 0;
      d.events.addEventListener('desync-confirmed', () => {
        window.__e2eConfirmedEvents += 1;
      });
      const battlePhaseHash = Math.imul(0x811c9dc5 ^ 22, 0x01000193) >>> 0;
      const makeHashes = (stockVal) => {
        const arr = new Array(21).fill(1111);
        arr[0] = stockVal;
        arr[17] = battlePhaseHash;
        return arr;
      };

      // Frame 180 & 186 mismatch -> 192 agrees -> resets streak before K_confirm=3
      d.onPeerDigest('peer-1', { frame: 180, hashes: makeHashes(2222) });
      d.tick(180);

      d.onPeerDigest('peer-1', { frame: 186, hashes: makeHashes(2222) });
      d.tick(186);

      d.onPeerDigest('peer-1', { frame: 192, hashes: makeHashes(1111) });
      d.tick(192);

      const confirmedCount = window.__e2eConfirmedEvents;
      const toasts = [...document.querySelectorAll('#toast-container .toast')].map((el) => el.textContent);
      const badgeHidden = document.getElementById('info-desync-badge')?.classList.contains('hidden');
      return {
        confirmedCount,
        toasts,
        badgeHidden,
        infoDesync: window.NetplayRollback.getInfo().desyncConfirmed,
      };
    });

    assert.equal(afterTransient.confirmedCount, 0, '2 transient mismatched frames must not confirm desync');
    assert.ok(!afterTransient.toasts.some((t) => /out of sync|Desync detected/i.test(t)));
    assert.equal(afterTransient.badgeHidden, true);
    assert.equal(afterTransient.infoDesync, false);

    // Step B: 3 consecutive mismatched frames -> fires desync-confirmed ONCE, shows toast ONCE,
    // updates Info overlay badge without mutating #toolbar-status.
    const statusBefore = await page.textContent('#toolbar-status');
    const afterConfirm = await page.evaluate(() => {
      const d = window.KNDesync;
      const battlePhaseHash = Math.imul(0x811c9dc5 ^ 22, 0x01000193) >>> 0;
      const makeHashes = (stockVal) => {
        const arr = new Array(21).fill(1111);
        arr[0] = stockVal;
        arr[17] = battlePhaseHash;
        return arr;
      };
      for (const f of [198, 204, 210]) {
        d.onPeerDigest('peer-1', { frame: f, hashes: makeHashes(9999) });
        d.tick(f);
      }
      // Continue mismatching within the 600-frame episode hysteresis window -> must NOT re-emit
      for (const f of [216, 222, 228]) {
        d.onPeerDigest('peer-1', { frame: f, hashes: makeHashes(9999) });
        d.tick(f);
      }
      return {
        confirmedCount: window.__e2eConfirmedEvents,
        desyncToasts: [...document.querySelectorAll('#toast-container .toast')]
          .map((el) => el.textContent)
          .filter((t) => /out of sync|Desync detected/i.test(t)),
        infoDesync: window.NetplayRollback.getInfo().desyncConfirmed,
        diagLogs: window.NetplayRollback.exportSyncLog()
          .split('\n')
          .filter((l) => /desync|KNDesync/i.test(l)),
      };
    });

    assert.equal(afterConfirm.confirmedCount, 1, `K_confirm=3 must fire once (diag=${JSON.stringify(afterConfirm)})`);
    assert.equal(afterConfirm.desyncToasts.length, 1);
    assert.equal(afterConfirm.infoDesync, true);

    // Open Info overlay -> #info-desync-badge shows "Desync detected" and #toolbar-status wasn't replaced
    await page.click('#toolbar-more');
    await page.click('#toolbar-info');
    await page.waitForFunction(() => !document.getElementById('info-desync-badge')?.classList.contains('hidden'));
    assert.equal((await page.textContent('#info-desync-badge')).trim(), 'Desync detected');
    assert.equal(await page.textContent('#toolbar-status'), statusBefore);

    // Step C: forgetFrom(frame) clears episode hysteresis -> next 3 mismatches confirm again
    const afterForget = await page.evaluate(() => {
      const d = window.KNDesync;
      const battlePhaseHash = Math.imul(0x811c9dc5 ^ 22, 0x01000193) >>> 0;
      const makeHashes = (stockVal) => {
        const arr = new Array(21).fill(1111);
        arr[0] = stockVal;
        arr[17] = battlePhaseHash;
        return arr;
      };
      d.forgetFrom(234);
      for (const f of [234, 240, 246]) {
        d.onPeerDigest('peer-1', { frame: f, hashes: makeHashes(7777) });
        d.tick(f);
      }
      return window.__e2eConfirmedEvents;
    });
    assert.equal(afterForget, 2, 'forgetFrom() should reset hysteresis and allow next 3-frame confirmation');

    assert.deepEqual(visionRequests, []);
    assert.deepEqual(statuses503, []);
  } finally {
    await ctx.close();
  }
});

test('E2E 2: _syncEnabled = false honored on all 7 guest paths + default opt-resync checked', async () => {
  const ctxHostCheck = await browser.newContext();
  const checkPage = await ctxHostCheck.newPage();
  try {
    await checkPage.goto(`${baseUrl}/play.html?room=OPTCHK&host=1&name=Host`, { waitUntil: 'domcontentloaded' });
    await checkPage.evaluate(() => {
      const adv = document.querySelector('.advanced-options');
      if (adv) adv.open = true;
    });
    await checkPage.waitForSelector('#opt-resync');
    assert.equal(await checkPage.isChecked('#opt-resync'), true, '#opt-resync must default to checked');
    const optLabel = await checkPage.evaluate(() =>
      document.getElementById('opt-resync')?.closest('label')?.textContent?.trim(),
    );
    assert.match(optLabel || '', /Auto-resync on reconnect/);
  } finally {
    await ctxHostCheck.close();
  }

  const room = `NOAUTO${Math.floor(Math.random() * 9000 + 1000)}`;
  const session = await startTwoPlayerMatch(browser, baseUrl, room, { resyncEnabled: false });
  const { hostCtx, guestCtx, host, guest, visionRequests, server503s } = session;

  try {
    assert.equal(await host.evaluate(() => window.NetplayRollback.isSyncEnabled()), false);
    assert.equal(await guest.evaluate(() => window.NetplayRollback.isSyncEnabled()), false);

    // Pause emulator tick briefly only while probing wire traffic so normal keepalives don't interfere
    const guestChecks = await guest.evaluate(async () => {
      const sentDcMessages = [];
      const sentSocketResyncs = [];
      const peers = window.NetplayRollback._getPeers();
      const hostPeer = Object.values(peers).find((p) => p.slot === 0);
      if (hostPeer?.dc) {
        const origSend = hostPeer.dc.send.bind(hostPeer.dc);
        hostPeer.dc.send = (data) => {
          if (typeof data === 'string') sentDcMessages.push(data);
          return origSend(data);
        };
      }
      const sock = window.__test_socket;
      const origEmit = sock.emit.bind(sock);
      sock.emit = (ev, ...args) => {
        if (ev === 'data-message' && String(args[0]?.data?.type || '').includes('sync-request')) {
          sentSocketResyncs.push(args[0]);
        }
        return origEmit(ev, ...args);
      };

      // Path 1: network change ('online' -> _networkChangeHandler)
      window.dispatchEvent(new Event('online'));

      // Path 2: host sends 'sync-hash:...' over DC (guest must NOT request resync on mismatch)
      if (hostPeer?.dc?.onmessage) {
        hostPeer.dc.onmessage({ data: 'sync-hash:999:deadbeef:11112222:33334444' });
        hostPeer.dc.onmessage({ data: 'sync-hash:1000:deadbeef:11112222:33334444' });
        hostPeer.dc.onmessage({ data: 'sync-hash:1001:deadbeef:11112222:33334444' });
      }

      // Path 3: DC reconnect onopen -> no sync-request-* and no "— resyncing" status text
      const statusesSeen = [];
      const statusEl = document.getElementById('toolbar-status');
      const obs = new MutationObserver(() => statusesSeen.push(statusEl.textContent || ''));
      if (statusEl) obs.observe(statusEl, { childList: true, characterData: true, subtree: true });
      if (hostPeer?.dc?.onclose) hostPeer.dc.onclose();
      if (hostPeer?.dc?.onopen) hostPeer.dc.onopen();
      obs.disconnect();

      await new Promise((r) => setTimeout(r, 50));

      const logs = window.NetplayRollback.exportSyncLog();
      return {
        sentDcSyncRequests: sentDcMessages.filter((m) => m.startsWith('sync-request')),
        sentSocketResyncs,
        statusesSeen,
        toolbarStatus: statusEl?.textContent || '',
        hasNetworkOffLog: logs.includes('network change detected — auto-resync is off'),
      };
    });

    assert.deepEqual(guestChecks.sentDcSyncRequests, [], 'no DC sync-request allowed when _syncEnabled=false');
    assert.deepEqual(guestChecks.sentSocketResyncs, [], 'no socket sync-request allowed when _syncEnabled=false');
    assert.equal(guestChecks.hasNetworkOffLog, true);
    for (const s of [...guestChecks.statusesSeen, guestChecks.toolbarStatus]) {
      assert.ok(!s.includes('— resyncing') && !s.includes('& resyncing'), `unexpected resyncing text: ${s}`);
    }

    // Also confirm all 4 remaining _syncEnabled guards on the live guest runtime & bundle:
    // delta-base-missing, _escalateLostInput, _resyncAfterLostHost, _askAgainForOwedResync
    const sourceGuards = await guest.evaluate(async () => {
      const res = await fetch('/static/netplay-rollback.js');
      const src = await res.text();
      return {
        escalate: /const _escalateLostInput[\s\S]{0,1500}if \(!_syncEnabled\) return;/.test(src),
        lostHost: /const _resyncAfterLostHost[\s\S]{0,120}if \(!_syncEnabled\) return/.test(src),
        deltaMissing: /delta base missing or mismatch[\s\S]{0,400}if \(_syncEnabled\)/.test(src),
        owedResync: /const _askAgainForOwedResync[\s\S]{0,300}if \(!_syncEnabled/.test(src),
        syncHashRemoved: !/msg\.startsWith\('sync-hash:'\)/.test(src) && !/\.startsWith\('sync-hash:'\)/.test(src),
      };
    });
    assert.equal(sourceGuards.escalate, true);
    assert.equal(sourceGuards.lostHost, true);
    assert.equal(sourceGuards.deltaMissing, true);
    assert.equal(sourceGuards.owedResync, true);
    assert.equal(sourceGuards.syncHashRemoved, true);

    assert.deepEqual(visionRequests, []);
    assert.deepEqual(server503s, []);
  } finally {
    await hostCtx.close();
    await guestCtx.close();
  }
});

test('E2E 3: Manual #toolbar-resync inside #more-dropdown works for guest (5s cooldown) and host even with _syncEnabled = false', async () => {
  const room = `MANR${Math.floor(Math.random() * 9000 + 1000)}`;
  const session = await startTwoPlayerMatch(browser, baseUrl, room, { resyncEnabled: false });
  const { hostCtx, guestCtx, host, guest } = session;

  try {
    assert.equal(await host.evaluate(() => window.NetplayRollback.isSyncEnabled()), false);
    assert.equal(await guest.evaluate(() => window.NetplayRollback.isSyncEnabled()), false);

    const beforeGuestResyncs = await guest.evaluate(() => window.NetplayRollback.getInfo().resyncCount);

    // Guest opens #more-dropdown and clicks #toolbar-resync (bypasses _syncEnabled = false)
    await guest.click('#toolbar-more');
    await guest.waitForSelector('#more-dropdown:not(.hidden)');
    assert.equal(await guest.isVisible('#toolbar-resync'), true);
    await guest.click('#toolbar-resync');

    await guest.waitForFunction((prev) => window.NetplayRollback.getInfo().resyncCount > prev, beforeGuestResyncs, {
      timeout: 10000,
    });
    const afterGuestManual = await guest.evaluate(() => window.NetplayRollback.getInfo().resyncCount);
    assert.ok(
      afterGuestManual > beforeGuestResyncs,
      'host must accept guest sync-request-manual when auto-resync is off',
    );

    // Second immediate guest manualResync hits 5s rate-limit cooldown
    const cooldownResult = await guest.evaluate(() => window.NetplayRollback.manualResync());
    assert.equal(cooldownResult.sent, false);
    assert.equal(cooldownResult.reason, 'cooldown');
    assert.ok(cooldownResult.cooldownRemainingMs > 0 && cooldownResult.cooldownRemainingMs <= 5000);

    // Click #toolbar-resync on guest UI during cooldown -> toast mentions wait/cooldown
    await guest.click('#toolbar-more');
    await guest.click('#toolbar-resync');
    await guest.waitForFunction(() =>
      [...document.querySelectorAll('#toast-container .toast')].some((el) =>
        /wait|cooldown|sec/i.test(el.textContent || ''),
      ),
    );

    // Host opens #more-dropdown and clicks #toolbar-resync while _syncEnabled === false -> pushes immediately
    await host.click('#toolbar-more');
    await host.waitForSelector('#more-dropdown:not(.hidden)');
    assert.equal(await host.isVisible('#toolbar-resync'), true);
    await host.click('#toolbar-resync');

    try {
      await guest.waitForFunction((prev) => window.NetplayRollback.getInfo().resyncCount > prev, afterGuestManual, {
        timeout: 10000,
      });
    } catch (err) {
      const hLog = await host.evaluate(() => window.NetplayRollback.exportSyncLog());
      const gLog = await guest.evaluate(() => window.NetplayRollback.exportSyncLog());
      throw new Error(`${err.message}\nHOST:\n${hLog}\nGUEST:\n${gLog}`);
    }
  } finally {
    await hostCtx.close();
    await guestCtx.close();
  }
});

test('E2E 4: CSS-boundary transition auto-resync fires once on battle (22) -> CSS (16) after confirmed desync', async () => {
  const room = `CSSR${Math.floor(Math.random() * 9000 + 1000)}`;
  const session = await startTwoPlayerMatch(browser, baseUrl, room, { resyncEnabled: true, initialScene: 22 });
  const { hostCtx, guestCtx, host, guest } = session;

  try {
    const initialResyncs = await guest.evaluate(() => window.NetplayRollback.getInfo().resyncCount);

    // Trigger confirmed desync on host while still in battle (scene = 22)
    await host.evaluate(() => {
      window.KNDesync?.events?.dispatchEvent(new CustomEvent('desync-confirmed', { detail: { frame: 100 } }));
    });
    await host.waitForFunction(() => window.NetplayRollback.getInfo().desyncConfirmed === true);

    // Remain in scene 22 for a few frames -> NO CSS-TRANSITION-RESYNC yet
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await guest.evaluate(() => window.NetplayRollback.getInfo().resyncCount), initialResyncs);

    // Transition host scene 22 -> 16 (CSS) -> triggers CSS-TRANSITION-RESYNC once
    await host.evaluate(() => window.__test_setScene(16));

    try {
      await guest.waitForFunction((prev) => window.NetplayRollback.getInfo().resyncCount > prev, initialResyncs, {
        timeout: 10000,
      });
    } catch (err) {
      const hLog = await host.evaluate(() => window.NetplayRollback.exportSyncLog());
      const gLog = await guest.evaluate(() => window.NetplayRollback.exportSyncLog());
      throw new Error(`${err.message}\nHOST:\n${hLog}\nGUEST:\n${gLog}`);
    }
    await host.waitForFunction(() => window.NetplayRollback.getInfo().desyncConfirmed === false);

    const logText = await host.evaluate(() => window.NetplayRollback.exportSyncLog());
    assert.match(logText, /CSS-TRANSITION-RESYNC/);

    // Subsequent ticks at scene 16 must NOT keep firing CSS-TRANSITION-RESYNC
    const afterTransition = await guest.evaluate(() => window.NetplayRollback.getInfo().resyncCount);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await guest.evaluate(() => window.NetplayRollback.getInfo().resyncCount), afterTransition);
  } finally {
    await hostCtx.close();
    await guestCtx.close();
  }
});

test('E2E 5: KNCapture board preview frame.jpg and R5 mobile #more-dropdown + VirtualGamepad layout intact', async () => {
  const room = `CAPM${Math.floor(Math.random() * 9000 + 1000)}`;
  const mobileCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await mobileCtx.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.goto(`${baseUrl}/play.html?room=${room}&host=1&name=MobileHost`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__test_socket?.connected && typeof window.KNCapture === 'object');

    await attachDummyRom(page);
    await installFakeEmulator(page, { initialScene: 22 });

    // Enable room listing + diagnostic images before start so board preview uploads
    try {
      await page.waitForSelector('#opt-listed', { state: 'visible', timeout: 10000 });
    } catch (err) {
      const domDiag = await page.evaluate(() => ({
        overlayHidden: document.getElementById('overlay')?.classList.contains('hidden'),
        hostControlsDisplay: document.getElementById('host-controls')?.style.display,
        listedDisplay: getComputedStyle(document.getElementById('opt-listed')).display,
        listedRect: document.getElementById('opt-listed')?.getBoundingClientRect(),
        errorText: document.getElementById('error-msg')?.textContent?.trim(),
        hostControlsRect: document.getElementById('host-controls')?.getBoundingClientRect(),
      }));
      throw new Error(`${err.message}\nDOM: ${JSON.stringify(domDiag)}`);
    }
    await page.check('#opt-listed');
    await page.waitForFunction(() => !document.getElementById('start-btn')?.disabled);
    await page.click('#start-btn');

    await page.waitForSelector('#gesture-prompt:not(.hidden)', { timeout: 15000 });
    await installFakeEmulator(page, { initialScene: 22 });
    await page.click('#gesture-prompt');

    try {
      await page.waitForFunction(() => window.NetplayRollback?.getInfo?.().running === true, null, { timeout: 10000 });
    } catch (err) {
      const diag = await page.evaluate(() => ({
        info: window.NetplayRollback?.getInfo?.(),
        status: document.getElementById('toolbar-status')?.textContent,
        engineStatus: document.getElementById('engine-status')?.textContent,
        logs: window.NetplayRollback?.exportSyncLog?.(),
      }));
      throw new Error(`${err.message}\nDiag: ${JSON.stringify(diag, null, 2)}`);
    }

    // R5 Mobile: #more-dropdown + #toolbar-resync + VirtualGamepad rendered on 390x844
    await page.click('#toolbar-more');
    await page.waitForSelector('#more-dropdown:not(.hidden)');
    const layout = await page.evaluate(() => {
      const dd = document.getElementById('more-dropdown')?.getBoundingClientRect();
      const resync = document.getElementById('toolbar-resync')?.getBoundingClientRect();
      const vg = document.querySelector('.vg-container, #virtual-gamepad');
      return {
        ddVisible: !!dd && dd.width > 0 && dd.height > 0 && dd.right <= window.innerWidth + 2,
        resyncVisible: !!resync && resync.width > 0 && resync.height > 0,
        hasVirtualGamepad: !!vg || !!window.VirtualGamepad,
      };
    });
    assert.equal(layout.ddVisible, true, 'mobile #more-dropdown should fit within 390px viewport');
    assert.equal(layout.resyncVisible, true, 'mobile #toolbar-resync should be visible in #more-dropdown');
    assert.equal(layout.hasVirtualGamepad, true, 'VirtualGamepad should exist on mobile touch layout');

    // Emit a real canvas JPEG via game-screenshot and verify GET /room/{room}/frame.jpg returns 200 JPEG
    await page.waitForFunction(() => !!window.KNState?.matchId, null, { timeout: 5000 });
    const jpegSent = await page.evaluate(() => {
      const canvas = document.querySelector('#game canvas');
      const sock = window.__test_socket;
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      const b64 = dataUrl.split(',')[1];
      sock.emit('game-screenshot', {
        matchId: window.KNState.matchId,
        slot: 0,
        frame: Math.max(1, window.NetplayRollback?.getInfo?.().frame || 1),
        data: b64,
      });
      return b64.length;
    });
    assert.ok(jpegSent > 100);

    // Poll /room/{room}/frame.jpg until server stores and serves JPEG
    let frameRes = null;
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${baseUrl}/room/${room}/frame.jpg`);
      if (r.status === 200) {
        frameRes = r;
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(frameRes, 'GET /room/{room}/frame.jpg must return 200 after game-screenshot upload');
    assert.match(frameRes.headers.get('content-type') || '', /image\/jpeg/);
    const buf = new Uint8Array(await frameRes.arrayBuffer());
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8);
    assert.deepEqual(pageErrors, []);
  } finally {
    await mobileCtx.close();
  }
});

test('E2E 6: Guest clearing _guestSyncBase + sync-request-manual / sync-request-full gets full sync without delta mismatch loop', async () => {
  const cases = [
    {
      label: '_syncEnabled=false + #toolbar-resync (sync-request-manual)',
      resyncEnabled: false,
      trigger: 'toolbar',
    },
    {
      label: '_syncEnabled=true + manualResync() (sync-request-manual)',
      resyncEnabled: true,
      trigger: 'manual',
    },
    {
      label: '_syncEnabled=true + online event (sync-request-full)',
      resyncEnabled: true,
      trigger: 'full',
    },
  ];

  for (const { label, resyncEnabled, trigger } of cases) {
    const room = `FULL${Math.floor(Math.random() * 9000 + 1000)}`;
    const session = await startTwoPlayerMatch(browser, baseUrl, room, { resyncEnabled });
    const { hostCtx, guestCtx, host, guest } = session;

    try {
      assert.equal(await host.evaluate(() => window.NetplayRollback.isSyncEnabled()), resyncEnabled, label);
      assert.equal(await guest.evaluate(() => window.NetplayRollback.isSyncEnabled()), resyncEnabled, label);

      await guest.waitForFunction(
        () => {
          const hostPeer = Object.values(window.NetplayRollback._getPeers()).find((p) => p.slot === 0);
          return hostPeer?.dc?.readyState === 'open' && hostPeer?.syncDc?.readyState === 'open';
        },
        null,
        { timeout: 10000 },
      );

      // Suppress the 120-frame BOOT-SYNC timer and spy on guest syncDc headers + outgoing sync-request messages.
      await guest.evaluate(() => {
        window._knBootSyncDone = true;
        const hostPeer = Object.values(window.NetplayRollback._getPeers()).find((p) => p.slot === 0);
        window.__test_syncDcMsgs = [];
        window.__test_dcRequests = [];
        window.__test_socketRequests = [];

        const origSyncOnMessage = hostPeer.syncDc.onmessage;
        hostPeer.syncDc.onmessage = (ev) => {
          if (
            typeof ev.data === 'string' &&
            (ev.data.startsWith('sync-base-id:') || ev.data.startsWith('sync-start:'))
          ) {
            window.__test_syncDcMsgs.push(ev.data);
          }
          return origSyncOnMessage?.call(hostPeer.syncDc, ev);
        };

        const origDcSend = hostPeer.dc.send.bind(hostPeer.dc);
        hostPeer.dc.send = (data) => {
          if (typeof data === 'string' && data.startsWith('sync-request')) {
            window.__test_dcRequests.push(data);
          }
          return origDcSend(data);
        };

        const sock = window.__test_socket;
        const origEmit = sock.emit.bind(sock);
        sock.emit = (ev, ...args) => {
          if (ev === 'data-message' && String(args[0]?.data?.type || '').includes('sync-request')) {
            window.__test_socketRequests.push(args[0].data);
          }
          return origEmit(ev, ...args);
        };
      });

      // Step 1: Host pushes a prior state sync so host populates _guestSyncBases and guest sets _guestSyncBase.
      const pushRes = await host.evaluate(() => window.NetplayRollback.manualResync());
      assert.equal(pushRes.sent, true, `${label}: initial host push must send`);

      await guest.waitForFunction(() => window.NetplayRollback.getInfo().resyncCount >= 1, null, { timeout: 10000 });

      const afterFirstSync = await guest.evaluate(() => ({
        resyncCount: window.NetplayRollback.getInfo().resyncCount,
        syncDcMsgs: window.__test_syncDcMsgs.slice(),
        dcReqCount: window.__test_dcRequests.length,
        socketReqCount: window.__test_socketRequests.length,
        log: window.NetplayRollback.exportSyncLog(),
      }));

      assert.match(afterFirstSync.syncDcMsgs[0] || '', /^sync-base-id:0:1$/, `${label}: first sync base header`);
      assert.match(afterFirstSync.syncDcMsgs[1] || '', /^sync-start:\d+:\d+:1:0$/, `${label}: first sync is full`);
      assert.match(afterFirstSync.log, /deltaBase SET .* baseId=1/, `${label}: guest cached initial baseId=1`);

      const syncMsgMark = afterFirstSync.syncDcMsgs.length;
      const dcReqMark = afterFirstSync.dcReqCount;
      const socketReqMark = afterFirstSync.socketReqCount;
      const writeCountBefore = (afterFirstSync.log.match(/kn_sync_write:/g) || []).length;

      // Step 2: Guest clears _guestSyncBase and requests sync-request-manual or sync-request-full.
      if (trigger === 'toolbar') {
        await guest.click('#toolbar-more');
        await guest.waitForSelector('#more-dropdown:not(.hidden)');
        await guest.click('#toolbar-resync');
      } else if (trigger === 'manual') {
        const res = await guest.evaluate(() => window.NetplayRollback.manualResync());
        assert.equal(res.sent, true, `${label}: guest manualResync() must send`);
      } else {
        await guest.evaluate(() => window.dispatchEvent(new Event('online')));
      }

      try {
        await guest.waitForFunction(
          (prev) => window.NetplayRollback.getInfo().resyncCount > prev,
          afterFirstSync.resyncCount,
          { timeout: 10000 },
        );
      } catch (err) {
        const hLog = await host.evaluate(() => window.NetplayRollback.exportSyncLog());
        const gLog = await guest.evaluate(() => window.NetplayRollback.exportSyncLog());
        throw new Error(`${label}: ${err.message}\nHOST:\n${hLog}\nGUEST:\n${gLog}`);
      }

      // Allow any erroneous delta-mismatch retry loop or follow-up traffic to surface.
      await new Promise((r) => setTimeout(r, 300));
      const resyncCountAfterSettle = await guest.evaluate(() => window.NetplayRollback.getInfo().resyncCount);
      await new Promise((r) => setTimeout(r, 200));

      const afterSecondSync = await guest.evaluate(
        ({ msgMark, reqMark, sockMark }) => ({
          resyncCount: window.NetplayRollback.getInfo().resyncCount,
          newSyncDcMsgs: window.__test_syncDcMsgs.slice(msgMark),
          newDcRequests: window.__test_dcRequests.slice(reqMark),
          newSocketRequests: window.__test_socketRequests.slice(sockMark),
          log: window.NetplayRollback.exportSyncLog(),
        }),
        { msgMark: syncMsgMark, reqMark: dcReqMark, sockMark: socketReqMark },
      );

      const expectedReq = trigger === 'full' ? 'sync-request-full' : 'sync-request-manual';
      const expectedClearReason = trigger === 'full' ? 'network-change' : 'manual-resync';

      assert.equal(
        afterSecondSync.newDcRequests.length,
        2,
        `${label}: guest must send a single request pair (got ${JSON.stringify(afterSecondSync.newDcRequests)})`,
      );
      assert.match(afterSecondSync.newDcRequests[0], /^sync-request-id:\d+$/, `${label}: request id prefix`);
      assert.equal(
        afterSecondSync.newDcRequests[1],
        expectedReq,
        `${label}: guest must send ${expectedReq} once with zero retry loops`,
      );
      assert.deepEqual(afterSecondSync.newSocketRequests, [], `${label}: no socket fallback retry expected`);
      assert.match(
        afterSecondSync.log,
        new RegExp(`deltaBase NULL reason=${expectedClearReason}`),
        `${label}: guest cleared _guestSyncBase before requesting`,
      );

      const baseHeaders = afterSecondSync.newSyncDcMsgs.filter((m) => m.startsWith('sync-base-id:'));
      const startHeaders = afterSecondSync.newSyncDcMsgs.filter((m) => m.startsWith('sync-start:'));
      assert.ok(baseHeaders.length >= 1, `${label}: expected sync-base-id header`);
      assert.ok(startHeaders.length >= 1, `${label}: expected sync-start header`);

      // First response to the request MUST be a full sync (baseId=0, nextBaseId>=2, isFull=1), NOT an XOR delta.
      assert.match(
        baseHeaders[0],
        /^sync-base-id:0:[2-9]\d*$/,
        `${label}: host must clear _guestSyncBases and send baseId=0 (got ${baseHeaders[0]})`,
      );
      assert.equal(startHeaders[0].split(':')[3], '1', `${label}: host must send isFull=1 (got ${startHeaders[0]})`);

      const nextBaseId = baseHeaders[0].split(':')[2];
      const writeCountAfter = (afterSecondSync.log.match(/kn_sync_write:/g) || []).length;
      assert.ok(writeCountAfter > writeCountBefore, `${label}: guest must apply the full sync via kn_sync_write`);
      assert.match(
        afterSecondSync.log,
        new RegExp(`deltaBase SET .* baseId=${nextBaseId}\\b`),
        `${label}: guest updated _guestSyncBase to nextBaseId=${nextBaseId}`,
      );
      assert.equal(
        afterSecondSync.log.includes('delta base missing or mismatch'),
        false,
        `${label}: zero delta base missing or mismatch errors allowed`,
      );
      assert.equal(
        afterSecondSync.resyncCount,
        resyncCountAfterSettle,
        `${label}: resyncCount must stabilize with zero infinite retry loops`,
      );
    } finally {
      await hostCtx.close();
      await guestCtx.close();
    }
  }
});
