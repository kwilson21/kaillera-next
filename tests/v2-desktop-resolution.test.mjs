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

async function waitUntil(fn, ms = 12_000, msg = 'timeout') {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await sleep(60);
  }
  throw new Error(msg);
}

async function mkRoom(baseUrl, roomName) {
  const r = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, mode: 'rollback', listed: false }),
  });
  assert.equal(r.status, 201);
  return (await r.json()).roomId;
}

async function waitPlay(page) {
  await waitUntil(async () => {
    const st = await page.evaluate(() => {
      if (document.getElementById('training-consent-dialog')?.hasAttribute('open')) return 'consent';
      const g = document.getElementById('gesture-prompt');
      if (g && !g.hidden && getComputedStyle(g).display !== 'none') return 'gesture';
      return !document.getElementById('game')?.hidden && document.getElementById('overlay')?.hidden ? 'ok' : 'wait';
    });
    if (st === 'consent')
      await page
        .locator('#training-consent-dialog button[value="decline"]')
        .click()
        .catch(() => {});
    else if (st === 'gesture')
      await page
        .locator('#gesture-prompt')
        .click()
        .catch(() => {});
    return st === 'ok';
  });
}

test(
  'Desktop render resolution persists across reload and sizes canvas/worker boot; mobile stays locked to 1x',
  { timeout: 60_000 },
  async (t) => {
    let browser = null;
    let srv = null;
    const closers = [];
    t.after(async () => {
      while (closers.length > 0) await closers.pop()();
      await srv?.close();
      await browser?.close().catch(() => {});
    });

    browser = await h.launchParityBrowser();
    srv = await h.startParityServer();

    // 1. Desktop persists selection across reload without opts.storage passed explicitly and boots at 4x (1280x960).
    const desk = await h.createDesktopContext(browser);
    closers.push(() => desk.close());
    await desk.page.addInitScript(installBootTap);
    await desk.page.goto(`${srv.baseUrl}/play?solo=1`, { waitUntil: 'load' });
    await desk.page.locator('#kn-desktop-res-select').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await desk.page.locator('#kn-desktop-res-select').inputValue(), '1');

    await desk.page.selectOption('#kn-desktop-res-select', '4');
    await desk.page.reload({ waitUntil: 'load' });
    await desk.page.locator('#kn-desktop-res-select').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await desk.page.locator('#kn-desktop-res-select').inputValue(), '4');

    const deskRoom = await mkRoom(srv.baseUrl, 'ResDesk');
    await desk.page.goto(`${srv.baseUrl}/play?room=${deskRoom}&pid=p-rd&name=DeskHost`, { waitUntil: 'load' });
    await desk.page.locator('#kn-desktop-res-select').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await desk.page.locator('#kn-desktop-res-select').inputValue(), '4');

    await upRom(desk.page);
    await desk.page.waitForFunction(
      () => document.querySelector('[data-slot="0"] .rom-status')?.textContent === 'Ready',
    );
    await desk.page.locator('#start-btn').click();
    await waitPlay(desk.page);
    const deskBoot = await desk.page.evaluate(() => globalThis.__knBootMsgs.at(-1));
    assert.deepEqual(deskBoot, { resFactor: 4, canvasWidth: 1280, canvasHeight: 960 });
    await desk.assertAllClean();

    // 2. Touch/mobile device hides selector and stays locked at 1x (640x480) even if storage holds '4'.
    const touch = await h.createTouchContext(browser);
    closers.push(() => touch.close());
    await touch.page.addInitScript(() => {
      localStorage.setItem('kn-v2-desktop-res-factor', '4');
    });
    await touch.page.addInitScript(installBootTap);
    const touchRoom = await mkRoom(srv.baseUrl, 'ResTouch');
    await touch.page.goto(`${srv.baseUrl}/play?room=${touchRoom}&pid=p-rt&name=TouchHost`, { waitUntil: 'load' });
    assert.equal(await touch.page.locator('.kn-res-setting').count(), 0);
    await upRom(touch.page);
    await touch.page.waitForFunction(
      () => document.querySelector('[data-slot="0"] .rom-status')?.textContent === 'Ready',
    );
    await touch.page.locator('#start-btn').click();
    await waitPlay(touch.page);
    const touchBoot = await touch.page.evaluate(() => globalThis.__knBootMsgs.at(-1));
    assert.deepEqual(touchBoot, { resFactor: 1, canvasWidth: 640, canvasHeight: 480 });
    await touch.assertAllClean();
  },
);
