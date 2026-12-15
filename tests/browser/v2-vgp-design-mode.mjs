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
  let touch = null;

  try {
    browser = await h.launchParityBrowser();
    srv = await h.startParityServer();
    touch = await h.createTouchContext(browser);
    await touch.page.addInitScript(installInputTap);

    const roomId = await mkRoom(srv.baseUrl, 'VgpDesignRoom');
    await touch.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-vgp&name=VgpHost`, { waitUntil: 'load' });
    await upRom(touch.page);
    await slotReady(touch.page, 0);
    await click(touch.page, '#start-btn');
    await waitPlay(touch.page);
    await wf(touch.page, () => document.body.classList.contains('vgp-visible'));

    // Enter VGP Design Mode from toolbar More menu.
    await click(touch.page, '#toolbar-more');
    await click(touch.page, '#v2-toolbar-customize-touch');
    await wf(
      touch.page,
      () =>
        document.getElementById('virtual-gamepad')?.classList.contains('vgp-design-active') &&
        Boolean(document.querySelector('.vgp-design-overlay.vgp-design-visible')),
    );

    // 1. Edit input isolation: tapping A button inside Design Mode must emit zero gameplay inputs.
    const aBox = await touch.page.locator('.vgp-btn.vgp-a').boundingBox();
    assert.ok(aBox, 'Expected .vgp-btn.vgp-a bounding box');
    await touch.page.evaluate(() => (globalThis.__knInputs.length = 0));
    await h.cdpTouchTap(touch.page, aBox.x + aBox.width / 2, aBox.y + aBox.height / 2, { holdMs: 120 });
    await wf(touch.page, () => globalThis.__knInputs.length >= 4);
    const isolatedInputs = await touch.page.evaluate(() => [...globalThis.__knInputs]);
    for (const frame of isolatedInputs) {
      assert.equal(frame.buttons, 0, `Design Mode must suppress gameplay buttons, got ${JSON.stringify(frame)}`);
      assert.equal(frame.lx, 0);
      assert.equal(frame.ly, 0);
    }

    // 2. Drag/reposition AB group and scale it up.
    const abBox = await touch.page.locator('.vgp-ab').boundingBox();
    assert.ok(abBox, 'Expected .vgp-ab group bounding box');
    const [cx, cy] = [abBox.x + abBox.width / 2, abBox.y + abBox.height / 2];
    await h.cdpTouchDrag(touch.page, cx, cy, cx - 50, cy - 50, { steps: 6, stepDelayMs: 16, holdEndMs: 40 });
    await click(touch.page, '.vgp-design-btn[data-vgp-action="scale-up"]');

    const editedAttrs = await touch.page.evaluate(() => {
      const el = document.querySelector('.vgp-ab');
      return {
        dx: el?.getAttribute('data-vgp-dx') ?? null,
        dy: el?.getAttribute('data-vgp-dy') ?? null,
        scale: el?.getAttribute('data-vgp-scale') ?? null,
      };
    });
    assert.ok(
      editedAttrs.dx !== null || editedAttrs.dy !== null,
      `Expected drag offset, got ${JSON.stringify(editedAttrs)}`,
    );
    assert.equal(editedAttrs.scale, '1.1', `Expected scale-up step to 1.1, got ${JSON.stringify(editedAttrs)}`);

    // 3. Save with Done -> Design Mode closes, layout persists in localStorage, gameplay input resumes.
    await click(touch.page, '.vgp-design-btn[data-vgp-action="done"]');
    await wf(touch.page, () => !document.getElementById('virtual-gamepad')?.classList.contains('vgp-design-active'));

    const savedJson = await touch.page.evaluate(() => localStorage.getItem('kn_vgp_layout_v2'));
    assert.ok(savedJson, 'Expected kn_vgp_layout_v2 in localStorage');
    const saved = JSON.parse(savedJson);
    assert.equal(saved.version, 2);
    assert.equal(saved.portrait.ab.scale, 1.1);

    const aBoxAfter = await touch.page.locator('.vgp-btn.vgp-a').boundingBox();
    assert.ok(aBoxAfter);
    await touch.page.evaluate(() => (globalThis.__knInputs.length = 0));
    await h.cdpTouchTap(touch.page, aBoxAfter.x + aBoxAfter.width / 2, aBoxAfter.y + aBoxAfter.height / 2, {
      holdMs: 120,
    });
    await wf(touch.page, () => globalThis.__knInputs.some((f) => f.buttons !== 0), undefined, 6_000);

    // 4. Reload persistence: open a fresh waiting room + reload page, start match, and verify saved layout persists.
    const roomId2 = await mkRoom(srv.baseUrl, 'VgpDesignPersist');
    await touch.page.goto(`${srv.baseUrl}/play?room=${roomId2}&pid=p-host2&name=Host`, { waitUntil: 'load' });
    await touch.page.reload({ waitUntil: 'load' });
    await upRom(touch.page);
    await slotReady(touch.page, 0);
    await wf(touch.page, () => !document.getElementById('start-btn')?.disabled);
    await click(touch.page, '#start-btn');
    await waitPlay(touch.page);
    await wf(touch.page, () => document.body.classList.contains('vgp-visible'));

    const reloadedAttrs = await touch.page.evaluate(() => {
      const el = document.querySelector('.vgp-ab');
      return {
        dx: el?.getAttribute('data-vgp-dx') ?? null,
        dy: el?.getAttribute('data-vgp-dy') ?? null,
        scale: el?.getAttribute('data-vgp-scale') ?? null,
      };
    });
    assert.deepEqual(reloadedAttrs, editedAttrs, 'VGP layout attributes must persist across reload');

    await touch.assertAllClean();
    console.log(
      '[v2-vgp-design-mode] PASS: design mode drag/resize, edit input isolation, and reload persistence verified.',
    );
  } finally {
    await touch?.close();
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
  console.error('[v2-vgp-design-mode] FAILED:', err);
  process.exit(1);
});
