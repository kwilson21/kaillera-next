import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium as _chromium } from 'playwright';
import * as h from './helpers/v2-parity-harness.mjs';

const ALLOWED_MUTANTS = new Set(['', 'zero-stick', 'expose-fullscreen', 'block-classic-watch']);
const MUTANT = process.env.KN_PARITY_MUTANT ?? '';
if (!ALLOWED_MUTANTS.has(MUTANT)) throw new Error(`K4 FAIL-CLOSED: unknown KN_PARITY_MUTANT="${MUTANT}"`);
const ROM = { name: 'ssb64.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(h.buildSyntheticZ64()) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wf = (p, fn, arg, timeout = 10_000) => p.waitForFunction(fn, arg, { timeout });
const click = (p, s) => p.locator(s).click();
const upRom = (p) => p.locator('#v2-rom-file-input').setInputFiles(ROM);
const goHome = (p) => p.waitForURL((u) => new URL(u).pathname === '/', { timeout: 10_000 });
const waitVgp = (p, on) => wf(p, (v) => document.body.classList.contains('vgp-visible') === v, on, 5_000);
const okText = async (u) => {
  const r = await fetch(u);
  assert.equal(r.status, 200);
  return r.text();
};
const pAll = (arr, fn) => Promise.all(arr.map((x) => fn(x)));
const closeClean = (...cs) => pAll(cs, async (c) => (await c.assertAllClean(), await c.close()));
const hasOg = (doc, p, v) => assert.ok(doc.includes(`property="${p}" content="${v}`));
const rectOf = (p, s) => p.evaluate((sel) => document.querySelector(sel).getBoundingClientRect().toJSON(), s);

const installTap = () => {
  const Orig = globalThis.Worker;
  [globalThis.__knInputs, globalThis.__knStats] = [[], []];
  globalThis.Worker = class extends Orig {
    constructor(u, o) {
      super(u, o);
      this.addEventListener('message', ({ data: d }) => {
        if (d?.kind === 'local-input' && Array.isArray(d.frames)) {
          globalThis.__knInputs.push(...d.frames);
          if (globalThis.__knInputs.length > 400) globalThis.__knInputs.splice(0, 200);
        } else if (d?.kind === 'stats') {
          globalThis.__knStats.push(d.frame);
          if (globalThis.__knStats.length > 100) globalThis.__knStats.splice(0, 50);
        }
      });
    }
  };
};

async function waitUntil(fn, ms = 10_000, msg = 'timeout') {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await sleep(60);
  }
  throw new Error(msg);
}

async function mkRoom(baseUrl, roomName, extra = {}) {
  const body = JSON.stringify({ roomName, mode: 'rollback', listed: false, ...extra });
  const r = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(r.status, 201);
  return (await r.json()).roomId;
}

async function waitPlay(page, ms = 15_000) {
  await waitUntil(async () => {
    const st = await page.evaluate(() => {
      if (document.getElementById('training-consent-dialog')?.hasAttribute('open')) return 'consent';
      const g = document.getElementById('gesture-prompt');
      if (g && !g.hidden && getComputedStyle(g).display !== 'none') return 'gesture';
      return !document.getElementById('game')?.hidden && document.getElementById('overlay')?.hidden ? 'ok' : 'wait';
    });
    if (st === 'ok') return true;
    const s =
      st === 'consent' ? '#training-consent-dialog button[value="decline"]' : st === 'gesture' ? '#gesture-prompt' : '';
    if (s) await click(page, s).catch(() => {});
    return false;
  }, ms);
}

const slotReady = (p, s) =>
  wf(
    p,
    (i) => {
      const e = document.querySelector(`[data-slot="${i}"] .rom-status`);
      return e?.textContent === 'Ready' && e.classList.contains('ready');
    },
    s,
  );

const readFs = (p) =>
  p.evaluate(() => {
    const b = document.getElementById('toolbar-fullscreen');
    return {
      vgp: document.body.classList.contains('vgp-visible'),
      hidden: Boolean(b?.hidden),
      disabled: Boolean(b && 'disabled' in b && b.disabled),
      display: b ? getComputedStyle(b).display : 'missing',
    };
  });

async function startHostMatch(p, baseUrl, roomId, pid, name, mode = 'rollback') {
  await p.goto(`${baseUrl}/play?room=${roomId}&pid=${pid}&name=${name}`, { waitUntil: 'load' });
  if (mode === 'lockstep') await p.selectOption('#mode-select', 'classic');
  await upRom(p);
  await slotReady(p, 0);
  await click(p, '#start-btn');
  await waitPlay(p);
}

test('Wave 6 Suite A (#1-#8): Deterministic ROM-less Browser Parity', { timeout: 120_000 }, async (t) => {
  let [browser, relay] = [null, null];
  const closers = [];
  t.after(async () => {
    while (closers.length > 0) await closers.pop()();
    await relay?.close();
    if (browser) {
      let timer = null;
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => ((timer = setTimeout(r, 5_000)), timer.unref?.())),
      ]).finally(() => clearTimeout(timer));
    }
  });
  browser = await h.launchParityBrowser();
  relay = await h.createLoopbackRelay(browser);
  const track = (c) => closers.push(c);
  const sub = (title, fn) =>
    t.test(title, async () => {
      const srv = await h.startParityServer({ mutant: MUTANT, relay });
      try {
        await fn(srv);
      } finally {
        await srv.close();
      }
    });

  await sub('#1-#3: Touch VGP & Desktop stick, zero #game shift, fullscreen guard', async (srv) => {
    const touch = await h.createTouchContext(browser);
    track(() => touch.close());
    await touch.page.addInitScript(installTap);
    await startHostMatch(touch.page, srv.baseUrl, await mkRoom(srv.baseUrl, 'TouchVgp'), 'p-t1', 'TouchHost');
    await waitVgp(touch.page, true);

    const rectBefore = await rectOf(touch.page, '#game');
    const bA = await touch.page.locator('.vgp-btn.vgp-a').boundingBox();
    const bS = await touch.page.locator('.vgp-stick-zone').boundingBox();
    assert.ok(bA && bS);
    for (const b of [bA, bS]) {
      let during = null;
      await h.cdpTouchTap(touch.page, b.x + b.width / 2, b.y + b.height / 2, {
        holdMs: 80,
        onHold: async () => (during = await rectOf(touch.page, '#game')),
      });
      assert.deepStrictEqual(during, rectBefore);
      assert.deepStrictEqual(await rectOf(touch.page, '#game'), rectBefore);
    }

    await touch.page.evaluate(() => (globalThis.__knInputs.length = 0));
    const [sx, sy] = [bS.x + bS.width / 2, bS.y + bS.height / 2];
    await h.cdpTouchDrag(touch.page, sx, sy, sx + 30, sy + 25, { steps: 6, stepDelayMs: 20, holdEndMs: 120 });
    const drag = await touch.page.evaluate(() => [...globalThis.__knInputs]);
    assert.ok(
      drag.some((f) => f.lx > 20 && f.ly > 20),
      `expected lx>20 && ly>20, got ${JSON.stringify(drag.at(-1))}`,
    );
    await touch.page.evaluate(() => (globalThis.__knInputs.length = 0));
    await wf(touch.page, () => globalThis.__knInputs.length >= 3, undefined, 5_000);
    const rel = await touch.page.evaluate(() => globalThis.__knInputs.at(-1));
    assert.ok(Math.abs(rel.lx) <= 2 && Math.abs(rel.ly) <= 2);

    await click(touch.page, '#toolbar-more');
    if (MUTANT === 'expose-fullscreen') {
      await touch.page.evaluate(() => {
        const fs = document.getElementById('toolbar-fullscreen');
        if (fs) [fs.hidden, fs.disabled] = [false, false];
        fs?.classList.remove('hidden');
      });
    }
    assert.deepEqual(await readFs(touch.page), { vgp: true, hidden: true, disabled: true, display: 'none' });
    await touch.page.selectOption('#v2-vgp-visibility', 'hide');
    await waitVgp(touch.page, false);
    const fsHide = await readFs(touch.page);
    assert.ok(!fsHide.hidden && !fsHide.disabled && fsHide.display !== 'none');

    await touch.page.selectOption('#v2-vgp-visibility', 'auto');
    await waitVgp(touch.page, true);
    assert.equal(await touch.page.evaluate(() => localStorage.getItem('kn_vgp_visibility_v2')), 'auto');
    assert.deepEqual(await readFs(touch.page), { vgp: true, hidden: true, disabled: true, display: 'none' });

    await touch.page.evaluate(() => {
      const b = Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }));
      Object.defineProperty(navigator, 'getGamepads', {
        configurable: true,
        value: () => [{ id: 'Xbox', index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: b }],
      });
      globalThis.dispatchEvent(new Event('gamepadconnected'));
    });
    await waitVgp(touch.page, false);
    const fsPad = await readFs(touch.page);
    assert.ok(!fsPad.hidden && !fsPad.disabled);
    await closeClean(touch);

    const desk = await h.createDesktopContext(browser);
    track(() => desk.close());
    await desk.page.addInitScript(installTap);
    await startHostMatch(desk.page, srv.baseUrl, await mkRoom(srv.baseUrl, 'DeskAxes'), 'p-d1', 'DeskHost');
    await click(desk.page, '#toolbar-more');
    const deskFs = await readFs(desk.page);
    assert.ok(!deskFs.vgp && !deskFs.hidden && !deskFs.disabled && deskFs.display !== 'none');
    await desk.page.keyboard.press('Escape');
    await click(desk.page, '#v2-play-canvas');
    await desk.page.evaluate(() => (globalThis.__knInputs.length = 0));
    await desk.page.keyboard.down('KeyD');
    await desk.page.keyboard.down('KeyS');
    await wf(desk.page, () => globalThis.__knInputs.some((f) => f.lx > 0 && f.ly > 0), undefined, 5_000);
    await desk.page.keyboard.up('KeyD');
    await desk.page.keyboard.up('KeyS');
    await closeClean(desk);
  });

  await sub('#4-#6: ROM Ready, End Game -> Lobby -> Match #2, Leave -> /', async (srv) => {
    const [host, guest] = [await h.createDesktopContext(browser), await h.createDesktopContext(browser)];
    track(() => host.close());
    track(() => guest.close());
    await Promise.all([host.page.addInitScript(installTap), guest.page.addInitScript(installTap)]);

    const roomId = await mkRoom(srv.baseUrl, 'TwoPlayerArena');
    await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-host&name=Alice`, { waitUntil: 'load' });
    await waitUntil(async () => (await srv.getView(roomId))?.seats[0]?.pid === 'p-host', 5_000, 'Host joined seat 0');
    await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-guest&name=Bob`, { waitUntil: 'load' });
    const hasRoster = () =>
      document.querySelector('[data-slot="0"] .name')?.textContent?.includes('Alice') &&
      document.querySelector('[data-slot="1"] .name')?.textContent?.includes('Bob');
    await pAll([host.page, guest.page], (p) => wf(p, hasRoster));

    const romsOf = (p) =>
      p.evaluate(() => [0, 1].map((s) => document.querySelector(`[data-slot="${s}"] .rom-status`)?.textContent));
    assert.deepEqual(await pAll([host.page, guest.page], romsOf), [
      ['No ROM', 'No ROM'],
      ['No ROM', 'No ROM'],
    ]);
    assert.equal(await host.page.locator('#start-btn').isDisabled(), true);
    await upRom(host.page);
    await pAll([host.page, guest.page], (p) => slotReady(p, 0));
    await wf(guest.page, () => !document.getElementById('host-rom-info')?.hidden, undefined, 5_000);
    await upRom(guest.page);
    await pAll([host.page, guest.page], (p) => slotReady(p, 1));
    await wf(host.page, () => !document.getElementById('start-btn')?.disabled, undefined, 5_000);

    await click(host.page, '#start-btn');
    await pAll([host.page, guest.page], waitPlay);
    assert.equal((await srv.getView(roomId))?.attemptId, 1);
    await pAll([host.page, guest.page], (p) =>
      p.evaluate(() => (globalThis.__knCanvas1 = document.getElementById('v2-play-canvas'))),
    );

    await click(host.page, '#toolbar-end');
    const inLobby = () =>
      !document.getElementById('overlay')?.hidden && Boolean(document.getElementById('game')?.hidden);
    await pAll([host.page, guest.page], (p) => wf(p, inLobby));
    assert.equal((await srv.getView(roomId))?.state, 'lobby');
    await pAll([host.page, guest.page], (p) => p.evaluate(() => (globalThis.__knStats.length = 0)));

    await click(host.page, '#start-btn');
    await pAll([host.page, guest.page], waitPlay);
    assert.equal((await srv.getView(roomId))?.attemptId, 2);
    for (const p of [host.page, guest.page]) {
      await wf(p, () => globalThis.__knStats.length >= 2 && globalThis.__knStats.at(-1) > globalThis.__knStats[0]);
      assert.equal(
        await p.evaluate(() => {
          const c = document.getElementById('v2-play-canvas');
          return Boolean(c && c !== globalThis.__knCanvas1 && c.width > 0 && c.height > 0);
        }),
        true,
      );
    }

    await click(host.page, '#toolbar-more');
    await click(host.page, '#toolbar-leave');
    await click(host.page, '#host-leave-dialog[open] #confirm-host-leave');
    await goHome(host.page);
    await waitUntil(async () => {
      const s = (await srv.getView(roomId))?.seats[0];
      return !s?.pid || (!s.connected && s.disconnectedAtMs !== null);
    }, 5_000);

    const lobbyRoom = await mkRoom(srv.baseUrl, 'LeaveLobby');
    const lobbyGuest = await h.createDesktopContext(browser);
    track(() => lobbyGuest.close());
    await lobbyGuest.page.goto(`${srv.baseUrl}/play?room=${lobbyRoom}&pid=p-lg&name=LobbyGuest`, { waitUntil: 'load' });
    await click(lobbyGuest.page, '#leave-btn');
    await goHome(lobbyGuest.page);
    await waitUntil(async () => (await srv.getView(lobbyRoom))?.seats[0]?.pid === null, 5_000);
    await closeClean(host, guest, lobbyGuest);
  });

  await sub('#7-#8: /join OG & Watch Link video in rollback & lockstep without ROM', async (srv) => {
    const ogRoom = await mkRoom(srv.baseUrl, 'OG Room', { gameId: 'ssb64', listed: true, captureAllowed: true });
    const ogHost = await h.createDesktopContext(browser);
    track(() => ogHost.close());
    await startHostMatch(ogHost.page, srv.baseUrl, ogRoom, 'p-og', 'OgHost');
    await waitUntil(() => srv.ogPreviewsBucket.get(`og-previews/${ogRoom}.jpg`), 10_000, 'OG frame');

    const joinHtml = await okText(`${srv.baseUrl}/join?room=${ogRoom}`);
    hasOg(joinHtml, 'og:image', `${srv.baseUrl}/api/v2/rooms/${ogRoom}/og.jpg"`);
    hasOg(joinHtml, 'og:title', 'Ready to fight?');
    hasOg(joinHtml, 'og:url', `${srv.baseUrl}/join?room=${ogRoom}"`);
    hasOg(await okText(`${srv.baseUrl}/join?room=${ogRoom}&spectate=1`), 'og:title', 'Come watch!');
    const jpg = await fetch(`${srv.baseUrl}/api/v2/rooms/${ogRoom}/og.jpg`);
    assert.ok(jpg.status === 200 && jpg.headers.get('content-type')?.startsWith('image/jpeg'));

    const pwRoom = await mkRoom(srv.baseUrl, 'SecretName', {
      listed: true,
      hasPassword: true,
      password: 'parity-room-secret',
      captureAllowed: true,
    });
    await srv.ogPreviewsBucket.put(`og-previews/${pwRoom}.jpg`, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const pwHtml = await okText(`${srv.baseUrl}/join?room=${pwRoom}`);
    hasOg(pwHtml, 'og:image', `${srv.baseUrl}/static/og/home.png"`);
    assert.equal(pwHtml.includes('SecretName'), false);
    assert.equal((await fetch(`${srv.baseUrl}/api/v2/rooms/${pwRoom}/og.jpg`)).status, 404);
    await closeClean(ogHost);

    for (const mode of ['rollback', 'lockstep']) {
      await relay.setBlockClassicAudioOnlyFallback(mode === 'lockstep' && MUTANT === 'block-classic-watch');
      const roomId = await mkRoom(srv.baseUrl, `Watch-${mode}`, { mode, listed: true });
      const [hCtx, wCtx] = [await h.createDesktopContext(browser), await h.createDesktopContext(browser)];
      track(() => hCtx.close());
      track(() => wCtx.close());
      await startHostMatch(hCtx.page, srv.baseUrl, roomId, `p-wh-${mode}`, 'StreamHost', mode);
      assert.equal((await srv.getView(roomId))?.mode, mode);

      await wCtx.page.goto(`${srv.baseUrl}/join?room=${roomId}&spectate=1`, { waitUntil: 'load' });
      await wCtx.page.locator('#inv-watch').waitFor({ state: 'visible', timeout: 10_000 });
      await click(wCtx.page, '#inv-watch');
      await wCtx.page.waitForURL((u) => new URL(u).pathname.startsWith('/play'), { timeout: 10_000 });
      const vOk = () => {
        const [ov, so, v] = ['overlay', 'stream-overlay', 'guest-video'].map((id) => document.getElementById(id));
        return Boolean(
          ov?.hidden && so && !so.hidden && v?.readyState >= 2 && v.videoWidth * v.videoHeight > 0 && !v.paused,
        );
      };
      await wf(wCtx.page, vOk, undefined, 12_000);

      const advancing = await wCtx.page.evaluate(async () => {
        const [v, c] = [document.getElementById('guest-video'), document.createElement('canvas')];
        [c.width, c.height] = [64, 48];
        const ctx = c.getContext('2d', { willReadFrequently: true });
        const snap = () => (ctx.drawImage(v, 0, 0, 64, 48), ctx.getImageData(0, 0, 64, 48).data);
        const first = snap();
        for (const end = Date.now() + 4_000; Date.now() < end;) {
          await new Promise((r) => setTimeout(r, 120));
          const cur = snap();
          for (let i = 0; i < first.length; i += 4) if (first[i] !== cur[i]) return true;
        }
        return false;
      });
      assert.equal(advancing, true, `Watcher #guest-video advancing in ${mode}`);
      await closeClean(hCtx, wCtx);
    }
  });
});
