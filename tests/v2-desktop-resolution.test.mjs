import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium as _chromium } from 'playwright';
import * as h from './helpers/v2-parity-harness.mjs';

const ROM = { name: 'ssb64.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(h.buildSyntheticZ64()) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const upRom = (p) => p.locator('#v2-rom-file-input').setInputFiles(ROM);

const installBootTap = () => {
  const Orig = globalThis.Worker;
  globalThis.__knBootMsgs = [];
  globalThis.Worker = class extends Orig {
    constructor(u, o) {
      super(u, o);
      const origPost = this.postMessage.bind(this);
      this.postMessage = (msg, transfer) => {
        if (msg?.kind === 'boot') {
          globalThis.__knBootMsgs.push({
            resFactor: msg.resFactor,
            canvasWidth: msg.canvas?.width,
            canvasHeight: msg.canvas?.height,
          });
        }
        return origPost(msg, transfer);
      };
    }
  };
};

async function mkRoom(baseUrl, roomName) {
  const r = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, mode: 'rollback', listed: false }),
  });
  assert.equal(r.status, 201);
  return (await r.json()).roomId;
}

async function waitStartReady(page) {
  await page.waitForFunction(
    () =>
      document.querySelector('[data-slot="0"] .rom-status')?.textContent === 'Ready' &&
      !document.getElementById('start-btn')?.disabled,
    undefined,
    { timeout: 15_000 },
  );
}

async function waitPlay(page, ms = 20_000) {
  let lastState = null;
  for (const end = Date.now() + ms; Date.now() < end;) {
    const st = await page.evaluate(() => ({
      consent: Boolean(document.getElementById('training-consent-dialog')?.hasAttribute('open')),
      gesture: (() => {
        const g = document.getElementById('gesture-prompt');
        return Boolean(g && !g.hidden && getComputedStyle(g).display !== 'none');
      })(),
      gameHidden: Boolean(document.getElementById('game')?.hidden),
      overlayHidden: Boolean(document.getElementById('overlay')?.hidden),
      boots: globalThis.__knBootMsgs?.length ?? 0,
      status: (document.getElementById('engine-status')?.textContent ?? '').trim(),
    }));
    lastState = st;
    if (!st.gameHidden && st.overlayHidden) return;
    if (st.consent)
      await page
        .locator('#training-consent-dialog button[value="decline"]')
        .click()
        .catch(() => {});
    else if (st.gesture)
      await page
        .locator('#gesture-prompt')
        .click()
        .catch(() => {});
    await sleep(60);
  }
  throw new Error(`waitPlay timeout after ${ms}ms; lastState=${JSON.stringify(lastState)}`);
}

test(
  'Desktop render resolution persists across reload and sizes canvas/worker boot; mobile stays locked to 1x',
  {
    timeout: 90_000,
  },
  async (t) => {
    const browser = await h.launchParityBrowser();
    t.after(async () => {
      await browser.close().catch(() => {});
    });

    await t.test('desktop persists 4x across reload and sizes canvas/worker boot to 1280x960', async () => {
      const srv = await h.startParityServer();
      const desk = await h.createDesktopContext(browser);
      try {
        await desk.page.addInitScript(installBootTap);
        await desk.page.goto(`${srv.baseUrl}/play?solo=1`, { waitUntil: 'load' });
        await desk.page.locator('.kn-lobby-tab[data-lobby-tab="settings"]').click();
        await desk.page.locator('#kn-desktop-res-select').waitFor({ state: 'visible', timeout: 10_000 });
        assert.equal(await desk.page.locator('#kn-desktop-res-select').inputValue(), '1');

        await desk.page.selectOption('#kn-desktop-res-select', '4');
        await desk.page.reload({ waitUntil: 'load' });
        await desk.page.locator('.kn-lobby-tab[data-lobby-tab="settings"]').click();
        await desk.page.locator('#kn-desktop-res-select').waitFor({ state: 'visible', timeout: 10_000 });
        assert.equal(await desk.page.locator('#kn-desktop-res-select').inputValue(), '4');

        const deskRoom = await mkRoom(srv.baseUrl, 'ResDesk');
        await desk.page.goto(`${srv.baseUrl}/play?room=${deskRoom}&pid=p-rd&name=DeskHost`, { waitUntil: 'load' });
        await desk.page.locator('.kn-lobby-tab[data-lobby-tab="settings"]').click();
        await desk.page.locator('#kn-desktop-res-select').waitFor({ state: 'visible', timeout: 10_000 });
        assert.equal(await desk.page.locator('#kn-desktop-res-select').inputValue(), '4');

        await upRom(desk.page);
        await waitStartReady(desk.page);
        await desk.page.locator('#start-btn').click();
        await waitPlay(desk.page);
        const deskBoot = await desk.page.evaluate(() => globalThis.__knBootMsgs.at(-1));
        assert.deepEqual(deskBoot, { resFactor: 4, canvasWidth: 1280, canvasHeight: 960 });
        await desk.assertAllClean();
      } finally {
        await desk.close().catch(() => {});
        await srv.close();
      }
    });

    await t.test('touch/mobile hides selector and stays locked at 1x (640x480)', async () => {
      const srv = await h.startParityServer();
      const touch = await h.createTouchContext(browser);
      try {
        await touch.page.addInitScript(() => {
          try {
            localStorage.setItem('kn-v2-desktop-res-factor', '4');
          } catch {
            // Ignore non-origin initial documents.
          }
        });
        await touch.page.addInitScript(installBootTap);
        const touchRoom = await mkRoom(srv.baseUrl, 'ResTouch');
        await touch.page.goto(`${srv.baseUrl}/play?room=${touchRoom}&pid=p-rt&name=TouchHost`, { waitUntil: 'load' });
        assert.equal(await touch.page.locator('.kn-res-setting').count(), 0);
        await upRom(touch.page);
        await waitStartReady(touch.page);
        await touch.page.locator('#start-btn').click();
        await waitPlay(touch.page);
        const touchBoot = await touch.page.evaluate(() => globalThis.__knBootMsgs.at(-1));
        assert.deepEqual(touchBoot, { resFactor: 1, canvasWidth: 640, canvasHeight: 480 });
        await touch.assertAllClean();
      } finally {
        await touch.close().catch(() => {});
        await srv.close();
      }
    });
  },
);
