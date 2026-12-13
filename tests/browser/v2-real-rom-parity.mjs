/**
 * Suite B: Real-ROM WebGL2 Parity Gate (`KN_ROM` + `core/dist/kn_core_webgl2.{mjs,wasm}`).
 * Fail-closed per K4 (`loadRomBytes` + `loadCoreDist('webgl2')`); covers all 8 Wave 6 assertions.
 */
import assert from 'node:assert/strict';
import * as H from '../helpers/v2-parity-harness.mjs';
import { loadCoreDist, loadRomBytes, withWatchdog } from './lib-gate-common.mjs';

const rom = await loadRomBytes();
loadCoreDist('webgl2');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(ms, label, fn) {
  let last = '';
  for (let dl = Date.now() + ms; Date.now() < dl; await sleep(75)) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = `: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  throw new Error(`${label} timed out after ${ms}ms${last}`);
}

const INIT_TAP = `(() => {
  const W = globalThis.Worker;
  [globalThis.__knInputs, globalThis.__knFrame, globalThis.__knShift] = [[], 0, 0];
  globalThis.Worker = class extends W { constructor(u, o) { super(u, o); this.addEventListener('message', ({ data: d }) => {
    if (d?.kind === 'local-input' && d.frames?.[0]) globalThis.__knInputs.push(d.frames[0]);
    if (globalThis.__knInputs.length > 200) globalThis.__knInputs.splice(0, 100);
    if (d?.kind === 'stats' && typeof d.frame === 'number') globalThis.__knFrame = d.frame;
  }); } };
  const $ = (s) => document.querySelector(s);
  const rect = () => $('#game').getBoundingClientRect();
  globalThis.__knMark = () => { const r = rect(); globalThis.__knBase = { x: r.x, y: r.y, w: r.width, h: r.height }; globalThis.__knShift = 0; };
  globalThis.__knDelta = () => { const [r, b] = [rect(), globalThis.__knBase]; return b ? (globalThis.__knShift = Math.max(globalThis.__knShift, Math.abs(r.x - b.x), Math.abs(r.y - b.y), Math.abs(r.width - b.w), Math.abs(r.height - b.h))) : 0; };
  document.addEventListener('touchstart', () => globalThis.__knDelta(), true);
  globalThis.__knCenter = (s) => ((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }))($(s).getBoundingClientRect());
  globalThis.__knReady = (n) => ($('#gesture-prompt:not([hidden])')?.click(), !$('#game')?.hidden && Boolean($('#v2-play-canvas')) && globalThis.__knFrame >= n);
  globalThis.__knSample = () => {
    const v = $('#guest-video');
    if (!v || v.hidden || v.readyState < 2 || v.videoWidth <= 0 || v.videoHeight <= 0 || v.paused) return null;
    const c = document.createElement('canvas'); [c.width, c.height] = [64, 48];
    const ctx = c.getContext('2d'); if (!ctx) return null;
    ctx.drawImage(v, 0, 0, 64, 48);
    const px = ctx.getImageData(0, 0, 64, 48).data;
    let [sum, sig] = [0, ''];
    for (let i = 0; i < px.length; i += 4) { sum += px[i] + px[i + 1] + px[i + 2]; if ((i & 63) === 0) sig += px[i] + ',' + px[i + 1] + ';'; }
    return { sum, sig };
  };
})();`;

const romFile = { name: 'ssb64-us.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(rom.bytes) };
const go = (p, u) => p.goto(u, { waitUntil: 'domcontentloaded' });
const ev = (p, fn, a) => p.evaluate(fn, a);
const wfn = (p, fn, a, timeout = 15_000) => p.waitForFunction(fn, a, { timeout });
const clk = (p, s) => p.locator(s).click();
const txt = (p, s) => ev(p, (q) => (document.querySelector(q)?.textContent ?? '').trim(), s);
const slotTxt = (p, i, c = '') => txt(p, `.player-slot[data-slot="${i}"] .rom-status${c}`);
const upRom = (p) => p.locator('#v2-rom-file-input').setInputFiles(romFile);
const center = (p, s) => ev(p, (q) => globalThis.__knCenter(q), s);
const inLobby = (p) =>
  ev(p, () => !document.getElementById('overlay')?.hidden && Boolean(document.getElementById('game')?.hidden));
const hasStick = (p, a, b) =>
  wfn(p, ([x, y]) => globalThis.__knInputs.some((f) => f.lx > x && f.ly > y), [a, b], 5_000);
const waitFrames = (p, min) => wfn(p, (n) => globalThis.__knReady(n), min, 45_000);
const createRoom = async (baseUrl, mode) => {
  const res = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: `Parity ${mode}`, mode, listed: true, hasPassword: false, captureAllowed: true }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).roomId;
};
const startMatch = async (p) => {
  await clk(p, '#start-btn');
  await p
    .locator('#training-consent-dialog[open] button[value="decline"]')
    .click({ timeout: 800 })
    .catch(() => {});
};
const readFs = async (p) => {
  await clk(p, '#toolbar-more');
  await p.locator('#more-dropdown').waitFor({ state: 'visible', timeout: 5_000 });
  const st = await p
    .locator('#toolbar-fullscreen')
    .evaluate((e) => ({ hidden: e.hidden, disabled: Boolean(e.disabled), display: getComputedStyle(e).display }));
  await p.keyboard.press('Escape');
  return st;
};

async function runSuite() {
  const browser = await H.launchParityBrowser();
  const relay = await H.createLoopbackRelay(browser);
  const srv = await H.startParityServer({ useRealCore: true, relay });
  const ctxs = [];
  try {
    // --- Assertions #1..#7: 2P Rollback (Touch Host 390x844 + Desktop Guest 1280x720) ---
    const roomId = await createRoom(srv.baseUrl, 'rollback');
    const [host, guest] = [await H.createTouchContext(browser), await H.createDesktopContext(browser)];
    const [hp, gp] = [host.page, guest.page];
    ctxs.push(host, guest);
    await Promise.all([hp.addInitScript(INIT_TAP), gp.addInitScript(INIT_TAP)]);
    await go(hp, `${srv.baseUrl}/play?room=${roomId}&role=host`);
    await poll(10_000, 'host seat', async () => Boolean((await srv.getView(roomId))?.seats[0]?.pid));
    await go(gp, `${srv.baseUrl}/play?room=${roomId}`);

    // #4: Initial 'No ROM' -> upload real ssb64-us.z64 -> 'Ready' + Verified SSB64
    const noRom = async () => (await slotTxt(hp, 0)) === 'No ROM' && (await slotTxt(gp, 1)) === 'No ROM';
    await poll(15_000, 'No ROM', noRom);
    await Promise.all([upRom(hp), upRom(gp)]);
    const romOk = async () =>
      (await slotTxt(hp, 0, '.ready')) === 'Ready' &&
      (await slotTxt(gp, 1, '.ready')) === 'Ready' &&
      (await txt(hp, '#rom-library')).includes('Verified — Super Smash Bros.') &&
      (await ev(hp, () => !document.getElementById('start-btn')?.disabled));
    await poll(30_000, 'ROM Ready & Verified', romOk);

    // Match #1 (attemptId = 1, >= 60 frames)
    await startMatch(hp);
    await poll(15_000, 'attempt 1', async () => (await srv.getView(roomId))?.attemptId === 1);
    await Promise.all([waitFrames(hp, 60), waitFrames(gp, 60)]);
    await ev(hp, () => (globalThis.__c1 = document.getElementById('v2-play-canvas')));

    // #1: Touch VGP stick (+30px X, +25px Y) -> lx > 20 && ly > 20; Desktop KeyD/KeyS -> lx > 0 && ly > 0
    const stick = await center(hp, '.vgp-stick-zone');
    assert.ok(stick.w > 0, 'VGP stick visible');
    await ev(hp, () => (globalThis.__knInputs.length = 0));
    await H.cdpTouchDrag(hp, stick.x, stick.y, stick.x + 30, stick.y + 25, { holdEndMs: 120 });
    await hasStick(hp, 20, 20);
    await gp.locator('#v2-play-canvas').focus();
    await ev(gp, () => (globalThis.__knInputs.length = 0));
    await Promise.all([gp.keyboard.down('KeyD'), gp.keyboard.down('KeyS')]);
    await hasStick(gp, 0, 0);
    await Promise.all([gp.keyboard.up('KeyD'), gp.keyboard.up('KeyS')]);

    // #2: Touch VGP tap (.vgp-a & stick zone) -> 0px #game bounding-box shift
    const btnA = await center(hp, '.vgp-btn.vgp-a');
    await ev(hp, () => globalThis.__knMark());
    await H.cdpTouchTap(hp, btnA.x, btnA.y);
    await H.cdpTouchTap(hp, stick.x, stick.y);
    assert.equal(await ev(hp, () => globalThis.__knDelta()), 0, '#game shifted during VGP touch');

    // #3: Fullscreen hidden/disabled with VGP on 390x844; shown/enabled on Desktop 1280x720
    const [fsT, fsD] = [await readFs(hp), await readFs(gp)];
    assert.ok(fsT.hidden && fsT.disabled && fsT.display === 'none', 'touch fullscreen hidden');
    assert.ok(!fsD.hidden && !fsD.disabled && fsD.display !== 'none', 'desktop fullscreen enabled');

    // #7: OG preview frame + /join?room=CODE meta tags
    const ogUrl = `${srv.baseUrl}/api/v2/rooms/${roomId}/og.jpg`;
    const ogOk = async () =>
      ((h) => h.includes(ogUrl) && h.includes('Super Smash Bros.'))(
        await (await fetch(`${srv.baseUrl}/join?room=${roomId}`)).text(),
      );
    await poll(20_000, 'OG HTML', ogOk);
    const ogJpg = await fetch(ogUrl);
    assert.equal(ogJpg.status, 200);
    assert.ok((ogJpg.headers.get('content-type') ?? '').startsWith('image/jpeg'));

    // #5: End Game -> Lobby -> Match #2 (attemptId = 2, re-query #v2-play-canvas, >= 60 frames)
    await clk(hp, '#toolbar-more');
    await clk(hp, '#toolbar-end');
    const bothLobby = async () =>
      (await srv.getView(roomId))?.state === 'lobby' && (await inLobby(hp)) && (await inLobby(gp));
    await poll(15_000, 'lobby', bothLobby);
    await Promise.all([ev(hp, () => (globalThis.__knFrame = 0)), ev(gp, () => (globalThis.__knFrame = 0))]);
    await startMatch(hp);
    await poll(15_000, 'attempt 2', async () => (await srv.getView(roomId))?.attemptId === 2);
    await Promise.all([waitFrames(hp, 60), waitFrames(gp, 60)]);
    assert.ok(await ev(hp, () => document.getElementById('v2-play-canvas') !== globalThis.__c1), 'canvas replaced');

    // #6: Leave -> / & seat vacated
    await clk(hp, '#toolbar-leave');
    await clk(hp, '#confirm-host-leave');
    await hp.waitForURL((u) => new URL(u).pathname === '/', { timeout: 10_000 });
    await poll(10_000, 'seat vacated', async () => !(await srv.getView(roomId))?.seats[0]?.connected);
    await Promise.all([host.assertAllClean(), guest.assertAllClean()]);
    await Promise.all([host.close(), guest.close()]);

    // --- Assertion #8: Watch Link live video in BOTH rollback & lockstep (NO ROM on Watcher) ---
    for (const mode of ['rollback', 'lockstep']) {
      const watchRoom = await createRoom(srv.baseUrl, mode);
      const [h, w] = [await H.createDesktopContext(browser), await H.createDesktopContext(browser)];
      const [hp8, wp8] = [h.page, w.page];
      ctxs.push(h, w);
      await Promise.all([hp8.addInitScript(INIT_TAP), wp8.addInitScript(INIT_TAP)]);
      await go(hp8, `${srv.baseUrl}/play?room=${watchRoom}&role=host`);
      await upRom(hp8);
      await wfn(hp8, () => !document.getElementById('start-btn')?.disabled, null, 20_000);
      if (mode === 'lockstep') await hp8.selectOption('#mode-select', 'classic');
      await startMatch(hp8);
      await waitFrames(hp8, 30);

      await go(wp8, `${srv.baseUrl}/join?room=${watchRoom}&spectate=1`);
      await wp8.locator('#inv-watch').waitFor({ state: 'visible', timeout: 10_000 });
      await clk(wp8, '#inv-watch');
      await wp8.waitForURL((u) => new URL(u).pathname.startsWith('/play'), { timeout: 10_000 });
      await wfn(
        wp8,
        () => !document.getElementById('stream-overlay')?.hidden && document.getElementById('overlay')?.hidden,
      );
      await wfn(wp8, () => globalThis.__knSample()?.sum > 20_000, null, 25_000);
      const sig0 = await ev(wp8, () => globalThis.__knSample().sig);
      await wfn(wp8, (p) => ((s) => Boolean(s?.sum > 20_000 && s.sig !== p))(globalThis.__knSample()), sig0);
      await Promise.all([h.assertAllClean(), w.assertAllClean()]);
      await Promise.all([h.close(), w.close()]);
    }
    console.log('PASS [Suite B Real-ROM WebGL2 Parity]: all 8 Wave 6 assertions verified on ssb64-us.z64.');
  } finally {
    await Promise.allSettled(ctxs.map((c) => c.close()));
    await relay.close().catch(() => {});
    await browser.close().catch(() => {});
    await srv.close().catch(() => {});
  }
}

await withWatchdog(runSuite(), 180_000, 'v2-real-rom-parity');
