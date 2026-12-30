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

async function createRoom(baseUrl, roomName, password) {
  const body = { roomName, mode: 'rollback', listed: false };
  if (password) body.password = password;
  const res = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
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

const HOVER_REGRESSION_SELECTORS = ['.vgp-start', '.vgp-l', '.vgp-r', '.vgp-z'];
const MONITORED_LAYOUT_SELECTORS = ['.vgp-start', '.vgp-l', '.vgp-r', '.vgp-z', '.vgp-a', '.vgp-b', '.vgp-stick-zone'];

async function forcePseudoOnVisible(cdp, selector, pseudoClasses) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
  for (const nodeId of nodeIds) {
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId }).catch(() => ({ model: null }));
    if (model && model.width > 0 && model.height > 0) {
      await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: pseudoClasses });
      return nodeId;
    }
  }
  throw new Error(`No visible element matched ${selector}`);
}

function measureVgpSnapshot({ targetSel, monitoredSelectors }) {
  const rectOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const visibleEl = (sel) =>
    Array.from(document.querySelectorAll(sel)).find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }) ?? null;
  const target = visibleEl(targetSel);
  const cs = target ? getComputedStyle(target) : null;
  const monitored = {};
  for (const sel of monitoredSelectors) {
    monitored[sel] = rectOf(visibleEl(sel));
  }
  return {
    vgp: rectOf(document.getElementById('virtual-gamepad')),
    game: rectOf(document.getElementById('game')),
    targetActive: Boolean(target?.classList.contains('active')),
    targetStyle: cs
      ? {
          position: cs.position,
          paddingLeft: parseFloat(cs.paddingLeft) || 0,
          paddingRight: parseFloat(cs.paddingRight) || 0,
          borderTopLeftRadius: cs.borderTopLeftRadius,
        }
      : null,
    monitored,
  };
}

function assertRectStable(actual, expected, label) {
  assert.ok(actual && expected, `${label} must exist`);
  for (const key of ['left', 'top', 'width', 'height']) {
    assert.ok(
      Math.abs(actual[key] - expected[key]) <= 0.5,
      `${label}.${key} shifted from ${expected[key]} to ${actual[key]}`,
    );
  }
}

test(
  'VGP Start/L/R/Z hover and touch press cause zero layout shift or DOM re-render',
  { timeout: 90_000 },
  async (t) => {
    const browser = await h.launchParityBrowser();
    t.after(async () => {
      await browser.close().catch(() => {});
    });

    for (const spec of [
      { name: 'portrait', viewport: { width: 390, height: 844 } },
      { name: 'landscape', viewport: { width: 844, height: 390 } },
    ]) {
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
          const cdp = await ctx.newCDPSession(page);
          await cdp.send('DOM.enable');
          await cdp.send('CSS.enable');

          const roomId = await createRoom(srv.baseUrl, 'VgpHover');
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

          await page.evaluate(() => {
            window.__vgpChildListMutations = 0;
            const vgp = document.getElementById('virtual-gamepad');
            window.__vgpObserver = new MutationObserver((records) => {
              window.__vgpChildListMutations += records.length;
            });
            window.__vgpObserver.observe(vgp, { childList: true, subtree: true });
          });

          const baseline = await page.evaluate(measureVgpSnapshot, {
            targetSel: '.vgp-start',
            monitoredSelectors: MONITORED_LAYOUT_SELECTORS,
          });
          const isPortrait = spec.viewport.height > spec.viewport.width;

          for (const sel of HOVER_REGRESSION_SELECTORS) {
            const btnBase = await page.evaluate(measureVgpSnapshot, {
              targetSel: sel,
              monitoredSelectors: MONITORED_LAYOUT_SELECTORS,
            });
            assert.ok(btnBase.targetStyle, `${sel} computed style must exist`);
            if (isPortrait || sel === '.vgp-start' || sel === '.vgp-z') {
              assert.equal(btnBase.targetStyle.position, 'static', `${spec.name} ${sel} baseline must be static`);
            }
            const expectedRadius = sel === '.vgp-start' ? '14px' : '8px';
            assert.equal(btnBase.targetStyle.borderTopLeftRadius, expectedRadius, `${sel} baseline border-radius`);

            const nodeId = await forcePseudoOnVisible(cdp, sel, ['hover']);
            const rect = btnBase.monitored[sel];
            const cx = rect.left + rect.width / 2;
            const cy = sel === '.vgp-r' && !isPortrait ? rect.top + 4 : rect.top + rect.height / 2;

            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [{ x: cx, y: cy, id: 1 }],
            });
            const duringPress = await page.evaluate(measureVgpSnapshot, {
              targetSel: sel,
              monitoredSelectors: MONITORED_LAYOUT_SELECTORS,
            });
            assert.equal(duringPress.targetActive, true, `${spec.name} ${sel} must become .active on touchStart`);
            assert.equal(
              duringPress.targetStyle.position,
              btnBase.targetStyle.position,
              `${spec.name} ${sel} position must not change on hover/press`,
            );
            assert.ok(duringPress.targetStyle.paddingLeft > 0, `${spec.name} ${sel} paddingLeft must stay > 0`);
            assert.ok(duringPress.targetStyle.paddingRight > 0, `${spec.name} ${sel} paddingRight must stay > 0`);
            assert.equal(
              duringPress.targetStyle.borderTopLeftRadius,
              expectedRadius,
              `${spec.name} ${sel} border-radius must stay ${expectedRadius}`,
            );
            assertRectStable(duringPress.vgp, baseline.vgp, `${spec.name} ${sel} press #virtual-gamepad`);
            assertRectStable(duringPress.game, baseline.game, `${spec.name} ${sel} press #game`);
            for (const mSel of MONITORED_LAYOUT_SELECTORS) {
              assertRectStable(
                duringPress.monitored[mSel],
                baseline.monitored[mSel],
                `${spec.name} ${sel} press ${mSel}`,
              );
            }

            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            const afterRelease = await page.evaluate(measureVgpSnapshot, {
              targetSel: sel,
              monitoredSelectors: MONITORED_LAYOUT_SELECTORS,
            });
            assert.equal(afterRelease.targetActive, false, `${spec.name} ${sel} must clear .active on touchEnd`);
            assert.equal(
              afterRelease.targetStyle.position,
              btnBase.targetStyle.position,
              `${spec.name} ${sel} position must stay stable with sticky :hover`,
            );
            assert.equal(
              afterRelease.targetStyle.borderTopLeftRadius,
              expectedRadius,
              `${spec.name} ${sel} border-radius must stay ${expectedRadius} with sticky :hover`,
            );
            assertRectStable(afterRelease.vgp, baseline.vgp, `${spec.name} ${sel} release #virtual-gamepad`);
            assertRectStable(afterRelease.game, baseline.game, `${spec.name} ${sel} release #game`);
            for (const mSel of MONITORED_LAYOUT_SELECTORS) {
              assertRectStable(
                afterRelease.monitored[mSel],
                baseline.monitored[mSel],
                `${spec.name} ${sel} release ${mSel}`,
              );
            }

            await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
          }

          const mutations = await page.evaluate(() => {
            window.__vgpObserver?.disconnect();
            return window.__vgpChildListMutations;
          });
          assert.equal(mutations, 0, `${spec.name} #virtual-gamepad must have 0 DOM childList mutations`);
        } finally {
          await ctx.close().catch(() => {});
          await srv.close();
        }
      });
    }
  },
);

function measureOpenDialog(dialogId) {
  const dlg = document.getElementById(dialogId);
  if (!dlg) return null;
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const heading = dlg.querySelector('h1, h2, h3');
  const paragraphs = Array.from(dlg.querySelectorAll('p')).filter(visible).map(rectOf);
  const inputs = Array.from(dlg.querySelectorAll('input')).filter(visible).map(rectOf);
  const buttons = Array.from(dlg.querySelectorAll('button')).filter(visible).map(rectOf);
  return {
    open: dlg.hasAttribute('open'),
    viewport: { width: window.innerWidth, height: window.innerHeight },
    dialog: rectOf(dlg),
    heading: heading && visible(heading) ? rectOf(heading) : null,
    paragraphs,
    inputs,
    buttons,
  };
}

function assertDialogCenteredAndSpaced(snap, label) {
  assert.ok(snap && snap.open, `${label} must be open`);
  const { viewport: vp, dialog: d, heading, paragraphs, inputs, buttons } = snap;
  const cx = (d.left + d.right) / 2;
  const cy = (d.top + d.bottom) / 2;
  assert.ok(Math.abs(cx - vp.width / 2) <= 4, `${label} horizontal center=${cx} vs viewport=${vp.width / 2}`);
  assert.ok(Math.abs(cy - vp.height / 2) <= 4, `${label} vertical center=${cy} vs viewport=${vp.height / 2}`);
  assert.ok(d.left >= 12, `${label} left=${d.left} must have >=12px edge inset`);
  assert.ok(d.right <= vp.width - 12, `${label} right=${d.right} must have >=12px edge inset (vp=${vp.width})`);
  assert.ok(d.top >= 12, `${label} top=${d.top} must have >=12px edge inset`);
  assert.ok(d.bottom <= vp.height - 12, `${label} bottom=${d.bottom} must have >=12px edge inset (vp=${vp.height})`);

  assert.ok(heading, `${label} must have a visible heading`);
  assert.ok(paragraphs.length > 0, `${label} must have visible body text`);
  assert.ok(heading.bottom + 6 <= paragraphs[0].top, `${label} heading overlaps paragraph`);

  const aboveButtons = [...paragraphs, ...inputs];
  const lastAbove = aboveButtons.reduce((best, r) => (r.bottom > best.bottom ? r : best), aboveButtons[0]);
  assert.ok(buttons.length > 0, `${label} must have visible buttons`);
  const topButton = buttons.reduce((best, r) => (r.top < best.top ? r : best), buttons[0]);
  assert.ok(
    lastAbove.bottom + 10 <= topButton.top,
    `${label} content bottom=${lastAbove.bottom} too close to button top=${topButton.top}`,
  );

  for (let i = 0; i < buttons.length; i += 1) {
    assert.ok(buttons[i].height >= 44, `${label} button[${i}] height=${buttons[i].height} must be >=44`);
    for (let j = i + 1; j < buttons.length; j += 1) {
      const a = buttons[i];
      const b = buttons[j];
      const horizOverlap = a.left < b.right && b.left < a.right;
      const vertOverlap = a.top < b.bottom && b.top < a.bottom;
      assert.equal(horizOverlap && vertOverlap, false, `${label} buttons ${i} and ${j} overlap`);
      if (vertOverlap) {
        const hGap = Math.max(b.left - a.right, a.left - b.right);
        assert.ok(hGap >= 8, `${label} same-row buttons ${i},${j} horizontal gap=${hGap} must be >=8`);
      } else {
        const vGap = Math.max(b.top - a.bottom, a.top - b.bottom);
        assert.ok(vGap >= 8, `${label} stacked buttons ${i},${j} vertical gap=${vGap} must be >=8`);
      }
    }
  }
}

test(
  'Play modal dialogs are centered and spaced without overlapping text or buttons',
  { timeout: 90_000 },
  async (t) => {
    const browser = await h.launchParityBrowser();
    t.after(async () => {
      await browser.close().catch(() => {});
    });

    for (const spec of [
      { name: 'portrait', viewport: { width: 390, height: 844 } },
      { name: 'landscape', viewport: { width: 844, height: 390 } },
    ]) {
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
          const roomId = await createRoom(srv.baseUrl, 'Modals');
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
          await page.locator('#training-consent-dialog[open]').waitFor({ state: 'visible', timeout: 10_000 });
          assertDialogCenteredAndSpaced(
            await page.evaluate(measureOpenDialog, 'training-consent-dialog'),
            `${spec.name} #training-consent-dialog`,
          );

          await enterPlayingState(page);
          await page.locator('#toolbar-more').click();
          await page.locator('#more-dropdown').waitFor({ state: 'visible', timeout: 5_000 });
          await page.locator('#toolbar-leave').click();
          await page.locator('#host-leave-dialog[open]').waitFor({ state: 'visible', timeout: 5_000 });
          assertDialogCenteredAndSpaced(
            await page.evaluate(measureOpenDialog, 'host-leave-dialog'),
            `${spec.name} #host-leave-dialog`,
          );
          await page.evaluate(() => {
            const dlg = document.getElementById('host-leave-dialog');
            if (!dlg || !dlg.open) return;
            delete dlg.dataset.leaveClosed;
            dlg.addEventListener(
              'close',
              () => {
                dlg.dataset.leaveClosed = '1';
              },
              { once: true },
            );
          });
          await page.locator('#host-leave-dialog button[type="submit"]').click();
          await page
            .locator('#host-leave-dialog[data-leave-closed="1"]')
            .waitFor({ state: 'attached', timeout: 5_000 });

          await page.evaluate(() => {
            const dlg = document.getElementById('host-return-dialog');
            dlg.hidden = false;
            const status = dlg.querySelector('[role="status"]');
            status.textContent = 'Host controls are available in this tab.';
            for (const btn of dlg.querySelectorAll('button')) btn.hidden = false;
            dlg.showModal();
          });
          assertDialogCenteredAndSpaced(
            await page.evaluate(measureOpenDialog, 'host-return-dialog'),
            `${spec.name} #host-return-dialog`,
          );
          await page.evaluate(() => {
            const dlg = document.getElementById('host-return-dialog');
            dlg?.close();
            if (dlg) dlg.hidden = true;
          });

          const pwRoomId = await createRoom(srv.baseUrl, 'PwModal', 'secret123');
          const page2 = await ctx.newPage();
          await page2.goto(`${srv.baseUrl}/play?room=${pwRoomId}&pid=p-guest&name=Guest`, { waitUntil: 'load' });
          await page2.locator('#kn-password-dialog[open]').waitFor({ state: 'visible', timeout: 5_000 });
          assertDialogCenteredAndSpaced(
            await page2.evaluate(measureOpenDialog, 'kn-password-dialog'),
            `${spec.name} #kn-password-dialog`,
          );
          await page2.close();
        } finally {
          await ctx.close().catch(() => {});
          await srv.close();
        }
      });
    }
  },
);
