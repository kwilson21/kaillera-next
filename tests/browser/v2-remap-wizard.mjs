import assert from 'node:assert/strict';
import * as h from '../helpers/v2-parity-harness.mjs';

const ROM = { name: 'ssb64.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(h.buildSyntheticZ64()) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wf = (p, fn, arg, timeout = 12_000) => p.waitForFunction(fn, arg, { timeout });
const click = (p, s) => p.locator(s).click();
const upRom = (p) => p.locator('#v2-rom-file-input').setInputFiles(ROM);

async function waitUntil(fn, ms = 12_000, msg = 'timeout') {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await sleep(60);
  }
  throw new Error(msg);
}

async function mkRoom(baseUrl, roomName) {
  const res = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, mode: 'rollback', listed: false }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).roomId;
}

async function waitPlay(page, ms = 15_000) {
  await waitUntil(
    async () => {
      const st = await page.evaluate(() => {
        if (document.getElementById('training-consent-dialog')?.hasAttribute('open')) return 'consent';
        const g = document.getElementById('gesture-prompt');
        if (g && !g.hidden && getComputedStyle(g).display !== 'none') return 'gesture';
        return !document.getElementById('game')?.hidden && document.getElementById('overlay')?.hidden ? 'ok' : 'wait';
      });
      if (st === 'ok') return true;
      const sel =
        st === 'consent'
          ? '#training-consent-dialog button[value="decline"]'
          : st === 'gesture'
            ? '#gesture-prompt'
            : '';
      if (sel) await click(page, sel).catch(() => {});
      return false;
    },
    ms,
    'waitPlay timed out',
  );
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

const installInputTap = () => {
  const Orig = globalThis.Worker;
  globalThis.__knInputs = [];
  globalThis.Worker = class extends Orig {
    constructor(u, o) {
      super(u, o);
      this.addEventListener('message', ({ data: d }) => {
        if (d?.kind === 'local-input' && Array.isArray(d.frames)) {
          globalThis.__knInputs.push(...d.frames);
          if (globalThis.__knInputs.length > 400) globalThis.__knInputs.splice(0, 200);
        }
      });
    }
  };
};

async function main() {
  let browser = null;
  let srv = null;
  let desk = null;

  try {
    browser = await h.launchParityBrowser();
    srv = await h.startParityServer();
    desk = await h.createDesktopContext(browser);
    await desk.page.addInitScript(installInputTap);

    const roomId = await mkRoom(srv.baseUrl, 'RemapWizardRoom');
    await desk.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-remap&name=RemapHost`, { waitUntil: 'load' });

    // 1. Open Controller Settings -> launch Quick Setup (Remap Wizard).
    await click(desk.page, '.kn-lobby-tab[data-lobby-tab="settings"]');
    await click(desk.page, '#overlay-settings-btn');
    await wf(desk.page, () => Boolean(document.getElementById('controller-settings')?.classList.contains('open')));
    await click(desk.page, '#controller-settings .cs-quick-btn:has-text("Quick Setup")');
    await wf(desk.page, () => !document.getElementById('remap-wizard')?.hidden);

    assert.equal(await desk.page.locator('#remap-prompt').textContent(), 'Press: A (gamepad or key)');
    assert.equal(await desk.page.locator('#remap-progress').textContent(), '(1/18)');
    assert.equal(await desk.page.locator('#remap-back').isDisabled(), true);

    // 2. Capture custom key for A (KeyU = 85), test Back, then capture KeyU (A) + KeyO (B), skip remaining 16 steps.
    await desk.page.keyboard.press('KeyU');
    await wf(desk.page, () => document.getElementById('remap-progress')?.textContent === '(2/18)');
    assert.equal(await desk.page.locator('#remap-back').isDisabled(), false);

    await click(desk.page, '#remap-back');
    await wf(desk.page, () => document.getElementById('remap-progress')?.textContent === '(1/18)');

    await sleep(180); // clear 150ms wizard debounce
    await desk.page.keyboard.press('KeyU');
    await wf(desk.page, () => document.getElementById('remap-progress')?.textContent === '(2/18)');
    await sleep(180);
    await desk.page.keyboard.press('KeyO');
    await wf(desk.page, () => document.getElementById('remap-progress')?.textContent === '(3/18)');

    for (let step = 3; step <= 18; step += 1) {
      await sleep(170);
      await click(desk.page, '#remap-skip');
    }
    await wf(desk.page, () => Boolean(document.getElementById('remap-wizard')?.hidden));

    const savedMapRaw = await desk.page.evaluate(() => localStorage.getItem('keyboard-mapping'));
    assert.ok(savedMapRaw, 'Expected keyboard-mapping saved in localStorage');
    const savedMap = JSON.parse(savedMapRaw);
    assert.equal(savedMap['85'], 0, 'Expected KeyU (85) mapped to A (bit 0)');
    assert.equal(savedMap['79'], 1, 'Expected KeyO (79) mapped to B (bit 1)');

    // 3. Reload page -> verify persistence in localStorage, Controller Settings grid, and live gameplay input.
    await desk.page.reload({ waitUntil: 'load' });
    const reloadedRaw = await desk.page.evaluate(() => localStorage.getItem('keyboard-mapping'));
    assert.equal(reloadedRaw, savedMapRaw, 'keyboard-mapping must persist across reload');

    await click(desk.page, '.kn-lobby-tab[data-lobby-tab="settings"]');
    await click(desk.page, '#overlay-settings-btn');
    await wf(desk.page, () => Boolean(document.getElementById('controller-settings')?.classList.contains('open')));
    const keyLabels = await desk.page.evaluate(() =>
      Array.from(document.querySelectorAll('#controller-settings .cs-map-grid .cs-map-bind')).map((e) => e.textContent),
    );
    assert.ok(keyLabels.includes('U'), `Expected remapped key U in Controller Settings grid, got ${keyLabels}`);
    await click(desk.page, '#controller-settings .cs-close');
    await click(desk.page, '.kn-lobby-tab[data-lobby-tab="play"]');

    // Start match and confirm remapped KeyU (A) + KeyO (B) drive live N64 inputs & #toolbar-remap opens #ingame-remap.
    await upRom(desk.page);
    await slotReady(desk.page, 0);
    await click(desk.page, '#start-btn');
    await waitPlay(desk.page);

    await click(desk.page, '#v2-play-canvas');
    await desk.page.evaluate(() => (globalThis.__knInputs.length = 0));
    await desk.page.keyboard.down('KeyU');
    await wf(desk.page, () => globalThis.__knInputs.some((f) => f.buttons !== 0), undefined, 6_000);
    const uButtonMask = await desk.page.evaluate(
      () => globalThis.__knInputs.find((f) => f.buttons !== 0)?.buttons ?? 0,
    );
    await desk.page.keyboard.up('KeyU');

    await desk.page.waitForFunction(() => true);
    await sleep(60);
    await desk.page.evaluate(() => (globalThis.__knInputs.length = 0));
    await desk.page.keyboard.down('KeyO');
    await wf(desk.page, () => globalThis.__knInputs.some((f) => f.buttons !== 0), undefined, 6_000);
    const oButtonMask = await desk.page.evaluate(
      () => globalThis.__knInputs.find((f) => f.buttons !== 0)?.buttons ?? 0,
    );
    await desk.page.keyboard.up('KeyO');
    assert.ok(uButtonMask !== 0 && oButtonMask !== 0 && uButtonMask !== oButtonMask, 'Expected distinct A/B masks');

    await click(desk.page, '#toolbar-more');
    await click(desk.page, '#toolbar-remap');
    await wf(desk.page, () => !document.getElementById('ingame-remap')?.hidden);
    assert.equal(await desk.page.locator('#ingame-remap-prompt').textContent(), 'Press: A (gamepad or key)');
    await desk.page.keyboard.press('Escape');
    await wf(desk.page, () => Boolean(document.getElementById('ingame-remap')?.hidden));

    await desk.assertAllClean();
    console.log(
      '[v2-remap-wizard] PASS: Remap Wizard flow, Back/Skip, reload persistence, live input, and in-game remap verified.',
    );
  } finally {
    await desk?.close();
    await srv?.close();
    if (browser) {
      let timer = null;
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => ((timer = setTimeout(r, 5_000)), timer.unref?.())),
      ]).finally(() => clearTimeout(timer));
    }
  }
}

main().catch((err) => {
  console.error('[v2-remap-wizard] FAILED:', err);
  process.exit(1);
});
