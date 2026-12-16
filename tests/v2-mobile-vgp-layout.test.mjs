import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium as _chromium } from 'playwright';
import * as h from './helpers/v2-parity-harness.mjs';

const ROM = { name: 'ssb64.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(h.buildSyntheticZ64()) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VGP_SELECTORS = [
  '.vgp-l',
  '.vgp-r',
  '.vgp-z',
  '.vgp-start',
  '.vgp-du',
  '.vgp-dd',
  '.vgp-dl',
  '.vgp-dr',
  '.vgp-cu',
  '.vgp-cd',
  '.vgp-cl',
  '.vgp-cr',
  '.vgp-a',
  '.vgp-b',
  '.vgp-stick-zone',
];

const VIEWPORTS = [
  { name: 'iPhone SE portrait', viewport: { width: 375, height: 667 } },
  { name: 'iPhone Edge portrait', viewport: { width: 390, height: 675 } },
  { name: 'iPhone 14 portrait', viewport: { width: 390, height: 844 } },
  { name: 'iPhone 14 portrait + safe-area inset', viewport: { width: 390, height: 844 }, safeArea: { bottom: 34 } },
  { name: 'Pixel 7 portrait', viewport: { width: 412, height: 732 } },
  { name: 'iPhone Pro Max Edge portrait', viewport: { width: 430, height: 740 } },
  { name: 'iPhone 14 landscape', viewport: { width: 844, height: 390 } },
  {
    name: 'iPhone 14 landscape + safe-area inset',
    viewport: { width: 844, height: 390 },
    safeArea: { bottom: 21, left: 47, right: 47 },
  },
];

async function createRoom(baseUrl, roomName) {
  const res = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, mode: 'rollback', listed: false }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).roomId;
}

async function enterPlayingState(page) {
  for (let i = 0; i < 160; i++) {
    const state = await page.evaluate(() => ({
      consent: Boolean(document.getElementById('training-consent-dialog')?.hasAttribute('open')),
      gesture: (() => {
        const g = document.getElementById('gesture-prompt');
        return Boolean(g && !g.hidden && getComputedStyle(g).display !== 'none');
      })(),
      playing:
        !document.getElementById('game')?.hidden &&
        Boolean(document.getElementById('overlay')?.hidden) &&
        document.body.classList.contains('vgp-visible'),
    }));
    if (state.playing) return;
    if (state.consent) {
      await page
        .locator('#training-consent-dialog button[value="decline"]')
        .click()
        .catch(() => {});
    } else if (state.gesture) {
      await page
        .locator('#gesture-prompt')
        .click()
        .catch(() => {});
    }
    await sleep(60);
  }
  throw new Error('Timed out waiting for playing state with VGP visible');
}

function measureLayout(selectors) {
  const rectOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const toolbar = document.getElementById('toolbar');
  const vgp = document.getElementById('virtual-gamepad');
  const controls = {};
  for (const sel of selectors) {
    controls[sel] = Array.from(document.querySelectorAll(sel))
      .map(rectOf)
      .filter((r) => r && r.width > 0 && r.height > 0);
  }
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    toolbarScrollWidth: toolbar?.scrollWidth ?? 0,
    toolbar: rectOf(toolbar),
    vgpMaxHeight: vgp ? getComputedStyle(vgp).maxHeight : '',
    roomLabel: rectOf(document.getElementById('toolbar-room')),
    endBtn: rectOf(document.getElementById('toolbar-end')),
    moreBtn: rectOf(document.getElementById('toolbar-more')),
    inlineAudio: rectOf(document.querySelector('#toolbar > #v2-audio-controls')),
    controls,
  };
}

function assertBoxWithinViewport(rect, vp, label) {
  assert.ok(rect && rect.width > 0 && rect.height > 0, `${label} must be visible`);
  assert.ok(rect.left >= -1, `${label} left=${rect.left} clipped off left edge`);
  assert.ok(rect.right <= vp.width + 1, `${label} right=${rect.right} exceeds viewport width=${vp.width}`);
  assert.ok(rect.top >= -1, `${label} top=${rect.top} clipped off top edge`);
  assert.ok(rect.bottom <= vp.height + 1, `${label} bottom=${rect.bottom} exceeds viewport height=${vp.height}`);
}

test('Mobile portrait & landscape toolbar fit and VGP clearance above #toolbar', { timeout: 90_000 }, async (t) => {
  const browser = await h.launchParityBrowser();
  t.after(async () => {
    await browser.close().catch(() => {});
  });

  for (const spec of VIEWPORTS) {
    await t.test(spec.name, async () => {
      const srv = await h.startParityServer();
      const ctx = await browser.newContext({
        viewport: spec.viewport,
        deviceScaleFactor: 3,
        hasTouch: true,
        isMobile: true,
      });
      try {
        const page = await ctx.newPage();
        if (spec.safeArea) {
          const cdp = await ctx.newCDPSession(page);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: spec.safeArea });
        }
        const roomId = await createRoom(srv.baseUrl, 'VgpLayout');
        await page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-host&name=Host`, { waitUntil: 'load' });
        await page.locator('#v2-rom-file-input').setInputFiles(ROM);
        await page.waitForFunction(
          () =>
            document.querySelector('[data-slot="0"] .rom-status')?.textContent === 'Ready' &&
            !document.getElementById('start-btn')?.disabled,
          undefined,
          { timeout: 15_000 },
        );
        await page.locator('#start-btn').click();
        await enterPlayingState(page);

        const snap = await page.evaluate(measureLayout, VGP_SELECTORS);
        if (spec.safeArea?.bottom && spec.viewport.height > spec.viewport.width) {
          const expectedMaxH = `${spec.viewport.height - 56 - spec.safeArea.bottom}px`;
          assert.equal(snap.vgpMaxHeight, expectedMaxH, 'portrait max-height must subtract bottom safe-area inset');
        }
        assert.equal(snap.inlineAudio, null, '#v2-audio-controls must not live directly inside #toolbar');
        assert.ok(
          snap.toolbarScrollWidth <= snap.viewport.width + 1,
          `#toolbar scrollWidth=${snap.toolbarScrollWidth} overflows viewport width=${snap.viewport.width}`,
        );
        assertBoxWithinViewport(snap.toolbar, snap.viewport, '#toolbar');
        assertBoxWithinViewport(snap.roomLabel, snap.viewport, '#toolbar-room');
        assertBoxWithinViewport(snap.endBtn, snap.viewport, '#toolbar-end');
        assertBoxWithinViewport(snap.moreBtn, snap.viewport, '#toolbar-more');

        for (const sel of VGP_SELECTORS) {
          const rects = snap.controls[sel] ?? [];
          assert.ok(rects.length > 0, `${sel} must have at least one visible control`);
          const isPortrait = spec.viewport.height > spec.viewport.width;
          for (const rect of rects) {
            assertBoxWithinViewport(rect, snap.viewport, sel);
            assert.ok(
              rect.bottom <= snap.toolbar.top + 1,
              `${sel} bottom=${rect.bottom} overlaps #toolbar top=${snap.toolbar.top}`,
            );
            if (isPortrait && sel === '.vgp-start') {
              assert.ok(
                rect.bottom <= snap.toolbar.top - 8,
                `portrait ${sel} bottom=${rect.bottom} must keep >=8px clearance above #toolbar top=${snap.toolbar.top}`,
              );
            }
          }
        }

        await page.locator('#toolbar-more').click();
        await page.locator('#more-dropdown').waitFor({ state: 'visible', timeout: 5_000 });
        const menu = await page.evaluate(() => {
          const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
          };
          const dd = document.getElementById('more-dropdown');
          const muteBtn = document.getElementById('v2-audio-mute-btn');
          const vol = document.getElementById('v2-audio-volume');
          return {
            viewport: { width: window.innerWidth, height: window.innerHeight },
            ddScrollOverflow: dd ? dd.scrollWidth > dd.clientWidth + 1 : true,
            dd: rectOf(dd),
            audioHidden: Boolean(document.getElementById('v2-audio-controls')?.hidden),
            muteBtn: rectOf(muteBtn),
            vol: rectOf(vol),
            pressedBefore: muteBtn?.getAttribute('aria-pressed'),
          };
        });
        assert.equal(menu.audioHidden, false, '#v2-audio-controls should be visible in #more-dropdown');
        assert.equal(menu.ddScrollOverflow, false, '#more-dropdown must not overflow horizontally');
        assertBoxWithinViewport(menu.dd, menu.viewport, '#more-dropdown');
        assertBoxWithinViewport(menu.muteBtn, menu.viewport, '#v2-audio-mute-btn');
        assertBoxWithinViewport(menu.vol, menu.viewport, '#v2-audio-volume');
        assert.equal(menu.pressedBefore, 'false');

        await page.locator('#v2-audio-mute-btn').click();
        const afterMute = await page.evaluate(() => ({
          dropdownHidden: Boolean(document.getElementById('more-dropdown')?.hidden),
          pressedAfter: document.getElementById('v2-audio-mute-btn')?.getAttribute('aria-pressed'),
        }));
        assert.equal(afterMute.dropdownHidden, false, 'Muting audio must keep #more-dropdown open');
        assert.equal(afterMute.pressedAfter, 'true');
      } finally {
        await ctx.close().catch(() => {});
        await srv.close();
      }
    });
  }
});
