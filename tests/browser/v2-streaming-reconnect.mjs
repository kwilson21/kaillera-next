import assert from 'node:assert/strict';
import * as h from '../helpers/v2-parity-harness.mjs';

const dismissModals = async (page) => {
  await page.evaluate(() => {
    const decline = document.querySelector('#training-consent-dialog button[value="decline"]');
    if (decline instanceof HTMLElement && decline.offsetParent !== null) {
      decline.click();
    }
    const gesture = document.querySelector('#gesture-prompt');
    if (gesture instanceof HTMLElement && !gesture.hidden) {
      gesture.click();
    }
  });
};

const waitGuestStreamActive = async (page) => {
  await page.locator('#stream-overlay').waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForFunction(
    () => {
      const video = document.querySelector('#guest-video');
      if (!(video instanceof HTMLVideoElement)) return false;
      return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && !video.paused;
    },
    undefined,
    { timeout: 15000 },
  );

  // Confirm pixels actually advance across frames on #guest-video (independent of video.currentTime).
  const captureFramePixels = async () =>
    page.evaluate(() => {
      const video = document.querySelector('#guest-video');
      if (!(video instanceof HTMLVideoElement) || video.videoWidth === 0) return null;
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 48;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let acc = 0;
      let nonZeroPixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        if ((r | g | b) !== 0) nonZeroPixels += 1;
        acc = (acc * 31 + r + g * 3 + b * 7) % 1000000007;
      }
      return { pixelHash: acc, nonZeroPixels, currentTime: video.currentTime };
    });

  const first = await captureFramePixels();
  assert.ok(first, 'expected initial #guest-video frame snapshot');
  assert.ok(
    first.nonZeroPixels > 0,
    `expected non-blank initial #guest-video frame (nonZeroPixels=${first.nonZeroPixels})`,
  );
  let advanced = false;
  let last = first;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(150);
    const next = await captureFramePixels();
    if (next) {
      last = next;
      if (next.nonZeroPixels > 0 && next.pixelHash !== first.pixelHash) {
        advanced = true;
        break;
      }
    }
  }
  assert.ok(
    advanced,
    `expected #guest-video pixels to advance (initialHash=${first.pixelHash}, lastHash=${last.pixelHash}, nonZeroPixels=${last.nonZeroPixels})`,
  );

  const audioTrackCount = await page.evaluate(() => {
    const video = document.querySelector('#guest-video');
    const audio = document.querySelector('#guest-audio');
    const tracks = (obj) => {
      if (!(obj instanceof HTMLMediaElement)) return 0;
      const stream = obj.srcObject;
      return stream instanceof MediaStream ? stream.getAudioTracks().length : 0;
    };
    return Math.max(tracks(video), tracks(audio));
  });
  assert.ok(audioTrackCount > 0, `expected guest stream audio track > 0, got ${audioTrackCount}`);
};

const browser = await h.launchParityBrowser();
const relay = await h.createLoopbackRelay(browser);
const srv = await h.startParityServer({ relay });

try {
  const mkRes = await fetch(`${srv.baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'StreamReconnect', mode: 'rollback', listed: false }),
  });
  assert.equal(mkRes.status, 201);
  const { roomId } = await mkRes.json();
  const host = await h.createDesktopContext(browser);
  const guest = await h.createDesktopContext(browser);

  // Tap Worker.prototype.postMessage on Host to observe streaming-input messages forwarded to CoreHost.
  await host.context.addInitScript(() => {
    const captured = [];
    globalThis.__knStreamingInputs = captured;
    const orig = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function wrappedPostMessage(message, ...rest) {
      if (message && typeof message === 'object' && message.kind === 'streaming-input') {
        captured.push({ slot: message.slot, buttons: message.input?.buttons ?? 0 });
      }
      return orig.call(this, message, ...rest);
    };
  });

  // 1. Host enters room, switches mode to streaming, uploads ROM, starts.
  await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-shost&name=StreamHost`, {
    waitUntil: 'load',
  });
  await host.page.locator('#overlay').waitFor({ state: 'visible', timeout: 10000 });
  await host.page.locator('#mode-select').selectOption('streaming');
  const rom = h.buildSyntheticZ64('STREAM RECONNECT');
  await host.page.locator('#v2-rom-file-input').setInputFiles({
    name: 'smash-stream.z64',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(rom),
  });
  await host.page.waitForFunction(
    () => {
      const st = document.querySelector('[data-slot="0"] .rom-status');
      return st?.textContent === 'Ready' && st.classList.contains('ready');
    },
    undefined,
    { timeout: 10000 },
  );
  // 2. Guest joins without ROM (streaming mode enables #start-btn once 2+ players are present).
  await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-sguest&name=StreamGuest`, {
    waitUntil: 'load',
  });

  await host.page.locator('#start-btn:not([disabled])').waitFor({ state: 'visible', timeout: 10000 });
  await host.page.locator('#start-btn').click();
  await host.page.waitForTimeout(300);
  await dismissModals(host.page);
  await guest.page.waitForTimeout(300);
  await dismissModals(guest.page);
  await waitGuestStreamActive(guest.page);

  // Verify reconnect + player return tokens were stored on Guest.
  const storedTokens = await guest.page.evaluate(
    (rid) => ({
      reconnect: sessionStorage.getItem(`kn-reconnect-token:${rid}`),
      playerReturn: localStorage.getItem(`kn-player-return:${rid}:p-sguest`),
    }),
    roomId,
  );
  assert.ok(storedTokens.reconnect, 'guest reconnect token should be persisted in sessionStorage');
  assert.ok(storedTokens.playerReturn, 'guest player return token should be persisted in localStorage');

  // Click unmute banner if visible, then send KeyC from Guest.
  await guest.page.evaluate(() => {
    const banner = document.querySelector('#unmute-banner');
    if (banner instanceof HTMLElement && !banner.hidden) banner.click();
  });
  await guest.page.keyboard.down('KeyC');
  await guest.page.waitForTimeout(120);
  await guest.page.keyboard.up('KeyC');

  await host.page.waitForFunction(
    () => {
      const list = globalThis.__knStreamingInputs;
      return Array.isArray(list) && list.some((entry) => entry.slot === 1 && entry.buttons !== 0);
    },
    undefined,
    { timeout: 10000 },
  );

  // Clear captured inputs and clear the worker's 2s per-seat SFU /sessions/new cooldown before guest reload.
  await host.page.evaluate(() => {
    const list = globalThis.__knStreamingInputs;
    if (Array.isArray(list)) list.length = 0;
  });
  await guest.page.waitForTimeout(2200);

  // 3. Reload Guest: reconnect token must preserve slot 1, re-attach video+audio, and resume input.
  await guest.page.reload({ waitUntil: 'load' });
  await guest.page.waitForTimeout(300);
  await dismissModals(guest.page);
  await waitGuestStreamActive(guest.page);

  const viewAfterReload = await srv.getView(roomId);
  assert.ok(viewAfterReload, 'room view should exist after guest reload');
  const reloadedGuest = viewAfterReload.seats.find((s) => s.pid === 'p-sguest');
  assert.ok(reloadedGuest, 'guest player should remain in room view after reload');
  assert.equal(reloadedGuest.slot, 1, 'guest should preserve slot 1 on streaming reconnect');

  await guest.page.evaluate(() => {
    const banner = document.querySelector('#unmute-banner');
    if (banner instanceof HTMLElement && !banner.hidden) banner.click();
  });
  await guest.page.keyboard.down('KeyC');
  await guest.page.waitForTimeout(120);
  await guest.page.keyboard.up('KeyC');

  await host.page.waitForFunction(
    () => {
      const list = globalThis.__knStreamingInputs;
      return Array.isArray(list) && list.some((entry) => entry.slot === 1 && entry.buttons !== 0);
    },
    undefined,
    { timeout: 10000 },
  );

  await host.assertAllClean();
  await guest.assertAllClean();
  console.log('PASS v2-streaming-reconnect');
} finally {
  await browser.close();
  await relay.close();
  await srv.close();
}
