import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseRmgkKrec } from '../../web/play/krec-classic.ts';
import * as h from '../helpers/v2-parity-harness.mjs';

const ROM = { name: 'ssb64.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(h.buildSyntheticZ64()) };
const EVIDENCE_DIR = process.env.KN_EVIDENCE_DIR ? resolve(process.env.KN_EVIDENCE_DIR) : null;
const EXPECTED_CYCLE_FROM_AB = ['l', 'r', 'z', 'start', 'dpad', 'stick', 'cbuttons', 'ab'];
const EXPECTED_CYCLE_FROM_DPAD = ['stick', 'cbuttons', 'ab', 'l', 'r', 'z', 'start', 'dpad'];
const GROUP_LABELS = {
  dpad: 'D-Pad',
  stick: 'Analog Stick',
  cbuttons: 'C-Buttons',
  ab: 'A / B',
  l: 'L Shoulder',
  r: 'R Shoulder',
  z: 'Z Trigger',
  start: 'Start',
};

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
          if (globalThis.__knInputs.length > 600) globalThis.__knInputs.splice(0, 300);
        }
      });
    }
  };
};

function parseRgb(str) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i.exec(String(str));
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function relLuminance({ r, g, b }) {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(fg, bg) {
  const l1 = relLuminance(fg);
  const l2 = relLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rectsOverlap(a, b, pad = -0.5) {
  return a.left < b.right + pad && a.right > b.left - pad && a.top < b.bottom + pad && a.bottom > b.top - pad;
}

function maybeSaveEvidence(filename, buf) {
  if (!EVIDENCE_DIR) return null;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const outPath = join(EVIDENCE_DIR, filename);
  writeFileSync(outPath, buf);
  return outPath;
}

async function captureFullOverlayScreenshot(page, filename) {
  if (!EVIDENCE_DIR) return null;
  const origVp = page.viewportSize();
  assert.ok(origVp, 'Expected viewportSize to be defined');
  const cardScrollHeight = await page.evaluate(() => {
    const card = document.querySelector('#overlay .overlay-card');
    if (!card) return 0;
    card.scrollTop = 0;
    return card.scrollHeight;
  });
  assert.ok(cardScrollHeight > 0, 'Expected .overlay-card to have non-zero scrollHeight');
  const fullHeight = Math.max(origVp.height, Math.ceil(cardScrollHeight / 0.9) + 48);
  try {
    await page.setViewportSize({ width: origVp.width, height: fullHeight });
    await sleep(60);
    const fits = await page.evaluate(() => {
      const card = document.querySelector('#overlay .overlay-card');
      return Boolean(card && card.scrollHeight <= card.clientHeight + 2);
    });
    assert.equal(fits, true, `Expected .overlay-card to fit unclipped at height=${fullHeight}`);
    return maybeSaveEvidence(filename, await page.screenshot());
  } finally {
    await page.setViewportSize(origVp);
  }
}

async function measureMenu(page) {
  return page.evaluate(() => {
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const dd = document.getElementById('more-dropdown');
    const sel = document.getElementById('v2-vgp-visibility');
    const trig = dd?.querySelector('.kn-cselect .kn-cselect-trigger') ?? sel;
    const vgp = document.getElementById('virtual-gamepad');
    const fb = dd?.querySelector('.kn-fb-toolbar-item') ?? null;
    const leave = document.getElementById('toolbar-leave');
    const ddStyle = dd ? getComputedStyle(dd) : null;
    const trigStyle = trig ? getComputedStyle(trig) : null;
    const r = dd?.getBoundingClientRect();
    const sr = trig?.getBoundingClientRect();
    const fullRowIds = new Set([
      'v2-toolbar-customize-touch',
      'toolbar-diagnostic-images',
      'toolbar-training-consent',
      'toolbar-export-krec',
      'toolbar-leave',
    ]);
    const twoColHeights = Array.from(dd?.querySelectorAll('.more-option') ?? [])
      .filter((el) => {
        if (fullRowIds.has(el.id)) return false;
        if (el.closest('#v2-audio-controls')) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((el) => el.getBoundingClientRect().height);
    const maxTwoColOptionHeight = twoColHeights.length > 0 ? Math.max(...twoColHeights) : 0;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      ddDisplay: ddStyle?.display ?? null,
      ddCols: ddStyle?.gridTemplateColumns ?? null,
      ddScrollOverflow: dd ? dd.scrollWidth > dd.clientWidth + 1 : true,
      ddScrollHeightOverflow: dd ? dd.scrollHeight > dd.clientHeight + 1 : true,
      maxTwoColOptionHeight,
      ddRect: r
        ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
        : null,
      fbText: fb?.textContent?.trim() ?? '',
      fbRect: rectOf(fb),
      leaveRect: rectOf(leave),
      selText: trig?.querySelector('.kn-cselect-label')?.textContent?.trim() ?? '',
      selValue: sel && 'value' in sel ? sel.value : '',
      selColor: trigStyle?.color ?? '',
      selFillColor: trigStyle?.webkitTextFillColor ?? '',
      selBg: trigStyle?.backgroundColor ?? '',
      selOpacity: Number(trigStyle?.opacity ?? 0),
      selRect: sr
        ? { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height }
        : null,
      vgpVisibleClass: document.body.classList.contains('vgp-visible'),
      vgpDisplay: vgp ? getComputedStyle(vgp).display : null,
    };
  });
}

async function verifyVisibilityControl(page, label, isTouch) {
  await click(page, '#toolbar-more');
  await page.locator('#more-dropdown').waitFor({ state: 'visible', timeout: 5_000 });
  const m = await measureMenu(page);
  assert.equal(m.ddScrollOverflow, false, `${label}: #more-dropdown horizontal overflow`);
  assert.equal(m.ddScrollHeightOverflow, false, `${label}: #more-dropdown vertical scroll overflow`);
  assert.equal(m.selValue, 'auto', `${label}: initial visibility value`);
  assert.equal(m.selText, 'Touch: Auto', `${label}: selected label must be Touch: Auto`);
  assert.ok(m.selRect && m.selRect.width > 80 && m.selRect.height >= 28, `${label}: select rect visible`);
  assert.ok(m.selOpacity >= 0.9, `${label}: select opacity`);

  const fg = parseRgb(m.selColor);
  const fill = parseRgb(m.selFillColor);
  const bg = parseRgb(m.selBg);
  assert.ok(fg && fg.a >= 0.9, `${label}: color must be opaque, got ${m.selColor}`);
  assert.ok(fill && fill.a >= 0.9, `${label}: -webkit-text-fill-color must be opaque, got ${m.selFillColor}`);
  assert.ok(bg && bg.a >= 0.9, `${label}: backgroundColor must be opaque, got ${m.selBg}`);
  assert.ok(
    contrastRatio(fg, bg) >= 4.5 && contrastRatio(fill, bg) >= 4.5,
    `${label}: #v2-vgp-visibility contrast too low (fg=${m.selColor}, fill=${m.selFillColor}, bg=${m.selBg})`,
  );

  if (isTouch) {
    assert.equal(m.ddDisplay, 'grid', `${label}: mobile menu must use CSS grid`);
    assert.equal(m.ddCols.trim().split(/\s+/).length, 2, `${label}: mobile menu must use 2 columns (${m.ddCols})`);
    assert.ok(m.ddRect && m.ddRect.width <= 260, `${label}: mobile menu width=${m.ddRect?.width} must be <= 260px`);
    assert.ok(m.ddRect && m.ddRect.height <= 410, `${label}: mobile menu height=${m.ddRect?.height} must be <= 410px`);
    assert.ok(
      m.maxTwoColOptionHeight <= 38,
      `${label}: 2-col menu button max height=${m.maxTwoColOptionHeight} must be <= 38px (no line wrapping)`,
    );
    assert.ok(m.ddRect.top >= 40, `${label}: mobile menu top=${m.ddRect.top} must stay clear of viewport top`);
  } else {
    assert.ok(m.ddRect, `${label}: #more-dropdown rect must exist`);
    assert.equal(m.fbText, 'Feedback', `${label}: Feedback item must be present in #more-dropdown`);
    assert.ok(m.fbRect && m.fbRect.width > 0 && m.fbRect.height > 0, `${label}: Feedback menu item must be visible`);
    assert.ok(
      m.fbRect.top >= m.ddRect.top - 1 && m.fbRect.bottom <= m.ddRect.bottom + 1,
      `${label}: Feedback clipped (${JSON.stringify(m.fbRect)} vs dropdown ${JSON.stringify(m.ddRect)})`,
    );
    assert.ok(
      m.leaveRect && m.leaveRect.width > 0 && m.leaveRect.height > 0,
      `${label}: #toolbar-leave must be visible`,
    );
    assert.ok(
      m.leaveRect.top >= m.ddRect.top - 1 && m.leaveRect.bottom <= m.ddRect.bottom + 1,
      `${label}: #toolbar-leave clipped (${JSON.stringify(m.leaveRect)} vs dropdown ${JSON.stringify(m.ddRect)})`,
    );
  }
  return m;
}

async function measureDesignGeometry(page) {
  return page.evaluate(() => {
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const isVis = (r) => Boolean(r && r.width > 0 && r.height > 0);
    const gameBox = rectOf(document.getElementById('game'));
    const toolbarBox = rectOf(document.getElementById('toolbar'));
    const barBox = rectOf(document.querySelector('.vgp-design-bar'));
    const svg = document.querySelector('.vgp-design-svg');
    const svgBox = rectOf(svg);
    const selRectEl = document.querySelector('.vgp-design-selection');
    let selPx = null;
    if (selRectEl && isVis(svgBox)) {
      const x = Number(selRectEl.getAttribute('x') ?? 0);
      const y = Number(selRectEl.getAttribute('y') ?? 0);
      const w = Number(selRectEl.getAttribute('width') ?? 0);
      const h = Number(selRectEl.getAttribute('height') ?? 0);
      if (w > 0 && h > 0) {
        selPx = {
          left: svgBox.left + (x / 1000) * svgBox.width,
          top: svgBox.top + (y / 1000) * svgBox.height,
          right: svgBox.left + ((x + w) / 1000) * svgBox.width,
          bottom: svgBox.top + ((y + h) / 1000) * svgBox.height,
          width: (w / 1000) * svgBox.width,
          height: (h / 1000) * svgBox.height,
        };
      }
    }

    const groups = {};
    for (const el of document.querySelectorAll('#virtual-gamepad .vgp-group')) {
      const gid = el.getAttribute('data-vgp-group');
      const box = rectOf(el);
      if (!gid || !isVis(box)) continue;
      const btns = Array.from(el.querySelectorAll('.vgp-btn')).map(rectOf).filter(isVis);
      const ring = rectOf(el.querySelector('.vgp-stick-ring'));
      let tight = box;
      if (btns.length > 0) {
        const left = Math.min(...btns.map((b) => b.left));
        const top = Math.min(...btns.map((b) => b.top));
        const right = Math.max(...btns.map((b) => b.right));
        const bottom = Math.max(...btns.map((b) => b.bottom));
        tight = { left, top, right, bottom, width: right - left, height: bottom - top };
      } else if (isVis(ring)) {
        tight = ring;
      }
      groups[gid] = {
        box,
        tight,
        btns,
        selected: el.classList.contains('vgp-group-selected'),
        dx: el.getAttribute('data-vgp-dx'),
        dy: el.getAttribute('data-vgp-dy'),
        scale: el.getAttribute('data-vgp-scale'),
      };
    }

    const controls = Array.from(
      document.querySelectorAll('#virtual-gamepad .vgp-btn, #virtual-gamepad .vgp-stick-zone'),
    )
      .map((el) => {
        const rect = rectOf(el);
        const groupEl = el.closest('.vgp-group');
        return {
          name: `${groupEl?.getAttribute('data-vgp-group') ?? 'unknown'}:${el.className}`,
          rect,
        };
      })
      .filter((c) => isVis(c.rect));

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      vgpOrientation: document.getElementById('virtual-gamepad')?.getAttribute('data-vgp-orientation') ?? null,
      selectedLabel: document.querySelector('.vgp-design-selected-label')?.textContent ?? '',
      designActive: Boolean(document.getElementById('virtual-gamepad')?.classList.contains('vgp-design-active')),
      designVisible: Boolean(document.querySelector('.vgp-design-overlay.vgp-design-visible')),
      gameBox,
      toolbarBox,
      barBox,
      selPx,
      groups,
      controls,
    };
  });
}

function assertDesignLayoutClean(geo, label) {
  assert.ok(geo.designActive && geo.designVisible, `${label}: design mode must be active and visible`);
  assert.ok(geo.gameBox && geo.gameBox.width > 0 && geo.gameBox.height > 0, `${label}: #game visible`);
  assert.ok(geo.barBox && geo.barBox.width > 0 && geo.barBox.height > 0, `${label}: .vgp-design-bar visible`);
  assert.ok(geo.toolbarBox && geo.toolbarBox.width > 0, `${label}: #toolbar visible`);
  assert.equal(rectsOverlap(geo.barBox, geo.gameBox), false, `${label}: .vgp-design-bar must not overlap #game`);
  assert.equal(rectsOverlap(geo.barBox, geo.toolbarBox), false, `${label}: .vgp-design-bar must not overlap #toolbar`);

  for (const [gid, g] of Object.entries(geo.groups)) {
    assert.equal(
      rectsOverlap(g.tight, geo.gameBox),
      false,
      `${label}: group ${gid} tight=${JSON.stringify(g.tight)} overlaps #game=${JSON.stringify(geo.gameBox)}`,
    );
    assert.equal(
      rectsOverlap(g.tight, geo.barBox),
      false,
      `${label}: group ${gid} tight rect overlaps .vgp-design-bar`,
    );
    assert.equal(rectsOverlap(g.tight, geo.toolbarBox), false, `${label}: group ${gid} tight rect overlaps #toolbar`);
  }
  for (const ctrl of geo.controls) {
    assert.equal(
      rectsOverlap(ctrl.rect, geo.gameBox),
      false,
      `${label}: control ${ctrl.name}=${JSON.stringify(ctrl.rect)} overlaps #game=${JSON.stringify(geo.gameBox)}`,
    );
    assert.equal(rectsOverlap(ctrl.rect, geo.barBox), false, `${label}: control ${ctrl.name} overlaps .vgp-design-bar`);
    assert.equal(rectsOverlap(ctrl.rect, geo.toolbarBox), false, `${label}: control ${ctrl.name} overlaps #toolbar`);
  }
}

function assertNoPortraitControlOverlap(geo, label) {
  const overlaps = [];
  for (let i = 0; i < geo.controls.length; i += 1) {
    for (let j = i + 1; j < geo.controls.length; j += 1) {
      const a = geo.controls[i];
      const b = geo.controls[j];
      if (rectsOverlap(a.rect, b.rect, -0.5)) {
        overlaps.push(`${a.name} (${JSON.stringify(a.rect)}) vs ${b.name} (${JSON.stringify(b.rect)})`);
      }
    }
  }
  assert.deepEqual(overlaps, [], `${label}: expected zero pairwise control overlap in portrait`);
}

async function openDesignMode(page) {
  await click(page, '#toolbar-more');
  await page.locator('#more-dropdown').waitFor({ state: 'visible', timeout: 5_000 });
  await click(page, '#v2-toolbar-customize-touch');
  await wf(
    page,
    () =>
      document.getElementById('virtual-gamepad')?.classList.contains('vgp-design-active') &&
      Boolean(document.querySelector('.vgp-design-overlay.vgp-design-visible')),
  );
  await sleep(60);
}

async function cdpTouchDragWithFrames(page, x0, y0, x1, y1, steps, captureFrame) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
  const pt = (x, y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  try {
    await send('touchStart', pt(x0, y0));
    for (let i = 1; i <= steps; i += 1) {
      await sleep(18);
      await send('touchMove', pt(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps));
      if (captureFrame && (i % 2 === 0 || i === steps)) {
        await captureFrame();
      }
    }
    await sleep(30);
    await send('touchEnd', []);
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function runR1AndR2Suite(browser, srv, gifDir) {
  // 1. Mobile 390x844: R1 menu visibility/compactness + R2 customize, cycling, tight rects, 1px drag + GIF, end-game close
  const touch = await h.createTouchContext(browser);
  try {
    const roomId = await mkRoom(srv.baseUrl, 'TouchR1R2Mobile');
    await touch.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-m1&name=MobileHost`, { waitUntil: 'load' });
    await upRom(touch.page);
    await slotReady(touch.page, 0);
    await click(touch.page, '#start-btn');
    await waitPlay(touch.page);
    await wf(touch.page, () => document.body.classList.contains('vgp-visible'));

    // R1: Open #more-dropdown on mobile, capture mobile-menu-fixed.png, verify Style 1 Touch selector & switching
    const mobileMenu = await verifyVisibilityControl(touch.page, 'mobile-390x844', true);
    maybeSaveEvidence('mobile-menu-fixed.png', await touch.page.screenshot());

    await click(touch.page, '#more-dropdown .kn-cselect .kn-cselect-trigger');
    await touch.page.locator('#more-dropdown .kn-cselect-popover').waitFor({ state: 'visible', timeout: 5_000 });
    await click(touch.page, '#more-dropdown .kn-cselect-option[data-value="hide"]');
    await wf(touch.page, () => !document.body.classList.contains('vgp-visible'));
    await click(touch.page, '#more-dropdown .kn-cselect .kn-cselect-trigger');
    await click(touch.page, '#more-dropdown .kn-cselect-option[data-value="show"]');
    await wf(touch.page, () => document.body.classList.contains('vgp-visible'));
    await click(touch.page, '#more-dropdown .kn-cselect .kn-cselect-trigger');
    await click(touch.page, '#more-dropdown .kn-cselect-option[data-value="auto"]');
    await wf(touch.page, () => document.body.classList.contains('vgp-visible'));
    // Close dropdown via #toolbar-more toggle
    await click(touch.page, '#toolbar-more');
    await touch.page.locator('#more-dropdown').waitFor({ state: 'hidden', timeout: 5_000 });

    // Record normal gameplay #game bounding box before entering Customize Touch Controls
    const playGameBox = await touch.page.locator('#game').boundingBox();
    assert.ok(playGameBox && playGameBox.width > 0 && playGameBox.height > 0);

    // R2: Enter Customize Touch Controls
    await openDesignMode(touch.page);
    const initialGeo = await measureDesignGeometry(touch.page);
    assert.ok(
      Math.abs(initialGeo.gameBox.top - playGameBox.y) <= 4,
      `#game top shifted from ${playGameBox.y} to ${initialGeo.gameBox.top} in Design Mode`,
    );
    assert.ok(
      Math.abs(initialGeo.gameBox.height - playGameBox.height) <= 16,
      `#game height changed excessively from ${playGameBox.height} to ${initialGeo.gameBox.height}`,
    );
    assertDesignLayoutClean(initialGeo, 'mobile-390x844-initial');
    assertNoPortraitControlOverlap(initialGeo, 'mobile-390x844-initial');

    let frameIdx = 0;
    const captureGifFrame = async () => {
      const p = join(gifDir, `frame-${String(frameIdx++).padStart(3, '0')}.png`);
      writeFileSync(p, await touch.page.screenshot());
    };
    await captureGifFrame();

    // Sequential Next cycling through all 8 groups + tight selection verification
    let zEvidenceCaptured = false;
    for (const expectedGid of EXPECTED_CYCLE_FROM_AB) {
      await click(touch.page, '.vgp-design-btn[data-vgp-action="next-group"]');
      await wf(
        touch.page,
        (lbl) => document.querySelector('.vgp-design-selected-label')?.textContent === lbl,
        GROUP_LABELS[expectedGid],
      );
      const geo = await measureDesignGeometry(touch.page);
      assert.equal(geo.selectedLabel, GROUP_LABELS[expectedGid]);
      const selectedGroups = Object.entries(geo.groups)
        .filter(([, g]) => g.selected)
        .map(([gid]) => gid);
      assert.deepEqual(selectedGroups, [expectedGid], `Expected only ${expectedGid} selected`);

      const g = geo.groups[expectedGid];
      assert.ok(g && geo.selPx, `Expected selection rect for ${expectedGid}`);
      assert.ok(
        Math.abs(geo.selPx.left - g.tight.left) <= 3 &&
          Math.abs(geo.selPx.top - g.tight.top) <= 3 &&
          Math.abs(geo.selPx.width - g.tight.width) <= 3 &&
          Math.abs(geo.selPx.height - g.tight.height) <= 3,
        `${expectedGid} selection rect ${JSON.stringify(geo.selPx)} does not tightly match ${JSON.stringify(g.tight)}`,
      );
      if (expectedGid === 'z' || expectedGid === 'start') {
        assert.ok(
          geo.selPx.width <= g.btns[0].width + 16,
          `${expectedGid} selection width=${geo.selPx.width} must tightly fit button width=${g.btns[0].width}`,
        );
      }
      if (expectedGid === 'z' && !zEvidenceCaptured) {
        maybeSaveEvidence('mobile-vgp-customize.png', await touch.page.screenshot());
        zEvidenceCaptured = true;
      }
      await captureGifFrame();
    }

    // Verify canonical order starting from dpad: stick -> cbuttons -> ab -> l -> r -> z -> start -> dpad
    for (const gid of ['l', 'r', 'z', 'start', 'dpad']) {
      await click(touch.page, '.vgp-design-btn[data-vgp-action="next-group"]');
      await wf(
        touch.page,
        (lbl) => document.querySelector('.vgp-design-selected-label')?.textContent === lbl,
        GROUP_LABELS[gid],
      );
    }
    const dpadOrder = [];
    for (let i = 0; i < EXPECTED_CYCLE_FROM_DPAD.length; i += 1) {
      await click(touch.page, '.vgp-design-btn[data-vgp-action="next-group"]');
      const lbl = await touch.page.locator('.vgp-design-selected-label').textContent();
      const matched = Object.entries(GROUP_LABELS).find(([, v]) => v === lbl)?.[0];
      dpadOrder.push(matched);
    }
    assert.deepEqual(dpadOrder, EXPECTED_CYCLE_FROM_DPAD, 'Canonical 8-group cycle from dpad must wrap cleanly');

    // Free >100px non-25px-multiple drag on D-Pad (+117, +17) and AB (-113, -19)
    const beforeDpad = (await measureDesignGeometry(touch.page)).groups.dpad;
    const dpadStart = {
      x: beforeDpad.btns[0].left + beforeDpad.btns[0].width / 2,
      y: beforeDpad.btns[0].top + beforeDpad.btns[0].height / 2,
    };
    await cdpTouchDragWithFrames(
      touch.page,
      dpadStart.x,
      dpadStart.y,
      dpadStart.x + 117,
      dpadStart.y + 17,
      10,
      captureGifFrame,
    );
    const afterDpad = (await measureDesignGeometry(touch.page)).groups.dpad;
    const dpadDx = Number(afterDpad.dx ?? 0);
    const dpadDy = Number(afterDpad.dy ?? 0);
    assert.ok(Math.abs(dpadDx - 117) <= 3, `Expected 1px D-Pad dx near 117, got ${dpadDx}`);
    assert.ok(Math.abs(dpadDy - 17) <= 3, `Expected 1px D-Pad dy near 17, got ${dpadDy}`);
    assert.notEqual(dpadDx % 25, 0, 'D-Pad dx must support 1px offsets instead of snapping to 25px');

    const abGeoBefore = await measureDesignGeometry(touch.page);
    const abBtn = abGeoBefore.groups.ab.btns[0];
    const abStart = { x: abBtn.left + abBtn.width / 2, y: abBtn.top + abBtn.height / 2 };
    await cdpTouchDragWithFrames(
      touch.page,
      abStart.x,
      abStart.y,
      abStart.x - 113,
      abStart.y - 19,
      10,
      captureGifFrame,
    );
    const abGeoAfter = await measureDesignGeometry(touch.page);
    const abDx = Number(abGeoAfter.groups.ab.dx ?? 0);
    const abDy = Number(abGeoAfter.groups.ab.dy ?? 0);
    assert.ok(Math.abs(abDx - -113) <= 3, `Expected 1px AB dx near -113, got ${abDx}`);
    assert.ok(Math.abs(abDy - -19) <= 3, `Expected 1px AB dy near -19, got ${abDy}`);
    assertDesignLayoutClean(abGeoAfter, 'mobile-390x844-after-free-drags');

    // Boundary clamping test: drag Z trigger straight UP into #game / .vgp-design-bar
    const zStartGeo = await measureDesignGeometry(touch.page);
    const zBtn = zStartGeo.groups.z.btns[0];
    await cdpTouchDragWithFrames(
      touch.page,
      zBtn.left + zBtn.width / 2,
      zBtn.top + zBtn.height / 2,
      zBtn.left + zBtn.width / 2,
      20,
      8,
      captureGifFrame,
    );
    const zClampedGeo = await measureDesignGeometry(touch.page);
    assertDesignLayoutClean(zClampedGeo, 'mobile-390x844-clamped');
    assert.ok(
      zClampedGeo.groups.z.tight.top >= zClampedGeo.barBox.bottom - 1,
      `Clamped Z top=${zClampedGeo.groups.z.tight.top} must not cross .vgp-design-bar bottom=${zClampedGeo.barBox.bottom}`,
    );

    // Scale re-clamping: Z is clamped right up against .vgp-design-bar; clicking Larger must keep it clear
    assert.equal(zClampedGeo.selectedLabel, GROUP_LABELS.z, 'Z Trigger must be selected after dragging Z');
    await click(touch.page, '.vgp-design-btn[data-vgp-action="scale-up"]');
    await wf(touch.page, () => document.querySelector('.vgp-z-portrait')?.getAttribute('data-vgp-scale') === '1.1');
    const zScaledGeo = await measureDesignGeometry(touch.page);
    assert.equal(zScaledGeo.groups.z.scale, '1.1', 'Z Trigger scale must update to 1.1');
    assertDesignLayoutClean(zScaledGeo, 'mobile-390x844-scale-reclamp');
    assert.ok(
      zScaledGeo.groups.z.tight.top >= zScaledGeo.barBox.bottom - 1,
      `Scaled Z top=${zScaledGeo.groups.z.tight.top} must stay clear of .vgp-design-bar bottom=${zScaledGeo.barBox.bottom}`,
    );

    // Orientation rotation in Design Mode: portrait 390x844 -> landscape 844x390 -> back to 390x844
    await touch.page.setViewportSize({ width: 844, height: 390 });
    await wf(
      touch.page,
      () => document.getElementById('virtual-gamepad')?.getAttribute('data-vgp-orientation') === 'landscape',
    );
    await sleep(60);
    const rotatedLandscapeGeo = await measureDesignGeometry(touch.page);
    assert.equal(rotatedLandscapeGeo.vgpOrientation, 'landscape');
    assertDesignLayoutClean(rotatedLandscapeGeo, 'mobile-rotated-landscape-844x390');

    await touch.page.setViewportSize({ width: 390, height: 844 });
    await wf(
      touch.page,
      () => document.getElementById('virtual-gamepad')?.getAttribute('data-vgp-orientation') === 'portrait',
    );
    await sleep(60);
    const restoredPortraitGeo = await measureDesignGeometry(touch.page);
    assert.equal(restoredPortraitGeo.vgpOrientation, 'portrait');
    assertDesignLayoutClean(restoredPortraitGeo, 'mobile-rotated-back-portrait-390x844');

    // End game while Customize Touch Controls is STILL open -> overlay + VGP must close immediately
    await click(touch.page, '#toolbar-end');
    await wf(touch.page, () => !document.getElementById('overlay')?.hidden);
    const afterEnd = await touch.page.evaluate(() => ({
      vgpDesignActive: Boolean(document.getElementById('virtual-gamepad')?.classList.contains('vgp-design-active')),
      vgpVisibleClass: document.body.classList.contains('vgp-visible'),
      vgpDesignOpenClass: document.body.classList.contains('vgp-design-open'),
      overlayHidden: Boolean(document.querySelector('.vgp-design-overlay')?.hidden),
      overlayVisibleClass: Boolean(
        document.querySelector('.vgp-design-overlay')?.classList.contains('vgp-design-visible'),
      ),
      vgpDisplay: getComputedStyle(document.getElementById('virtual-gamepad')).display,
    }));
    assert.equal(afterEnd.vgpDesignActive, false, 'Ending game must clear .vgp-design-active');
    assert.equal(afterEnd.vgpVisibleClass, false, 'Ending game must clear body.vgp-visible');
    assert.equal(afterEnd.vgpDesignOpenClass, false, 'Ending game must clear body.vgp-design-open');
    assert.equal(afterEnd.overlayHidden, true, 'Ending game must hide .vgp-design-overlay');
    assert.equal(afterEnd.overlayVisibleClass, false, 'Ending game must remove .vgp-design-visible');
    assert.equal(afterEnd.vgpDisplay, 'none', 'Ending game must hide #virtual-gamepad');

    await touch.assertAllClean();
    return { mobileMenuHeight: mobileMenu.ddRect.height };
  } finally {
    await touch.close();
  }
}

async function verifyShortPortraitAndLandscape(browser, srv) {
  // Short portrait 375x667 + landscape 844x390 non-overlap & height preservation
  for (const spec of [
    { name: 'short-portrait-375x667', viewport: { width: 375, height: 667 }, checkPreserve: true },
    { name: 'landscape-844x390', viewport: { width: 844, height: 390 }, checkPreserve: false },
  ]) {
    const ctx = await browser.newContext({
      viewport: spec.viewport,
      deviceScaleFactor: 3,
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(String(e)));
    try {
      const roomId = await mkRoom(srv.baseUrl, spec.name);
      await page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-${spec.name}&name=TouchTest`, { waitUntil: 'load' });
      await upRom(page);
      await slotReady(page, 0);
      await click(page, '#start-btn');
      await waitPlay(page);
      await wf(page, () => document.body.classList.contains('vgp-visible'));

      const playGameBox = await page.locator('#game').boundingBox();
      assert.ok(playGameBox);
      await openDesignMode(page);
      const geo = await measureDesignGeometry(page);
      if (spec.checkPreserve) {
        assert.ok(
          Math.abs(geo.gameBox.top - playGameBox.y) <= 4,
          `${spec.name}: #game top shifted ${playGameBox.y} -> ${geo.gameBox.top}`,
        );
        assert.ok(
          Math.abs(geo.gameBox.height - playGameBox.height) <= 16,
          `${spec.name}: #game height changed excessively ${playGameBox.height} -> ${geo.gameBox.height}`,
        );
      }
      assertDesignLayoutClean(geo, spec.name);
      if (spec.checkPreserve) {
        assertNoPortraitControlOverlap(geo, spec.name);
      }
      assert.deepEqual(errors, [], `${spec.name} console/page errors`);
    } finally {
      await ctx.close().catch(() => {});
    }
  }
}

async function runMatchHistoryAndLobbySuite(browser, srv, isTouch, mobileMenuHeight) {
  const ctxHandle = isTouch ? await h.createTouchContext(browser) : await h.createDesktopContext(browser);
  const label = isTouch ? 'mobile-390x844' : 'desktop-1280x720';
  try {
    const { page } = ctxHandle;
    await page.addInitScript(installInputTap);
    const roomId = await mkRoom(srv.baseUrl, isTouch ? 'MobileLobbyMatches' : 'DesktopLobbyMatches');
    await page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-${label}&name=${isTouch ? 'MobileP1' : 'DesktopP1'}`, {
      waitUntil: 'load',
    });

    // Verify Concept A Play tab, Style 1 Mode popover, plain numeric Frame Delay, and compact ROM collapse
    await upRom(page);
    await slotReady(page, 0);
    await wf(page, () => Boolean(document.querySelector('.kn-rom-card.kn-rom-collapsed')));
    const rosterCheck = await page.evaluate(() => {
      const nameEl = document.querySelector('#player-list .player-slot.occupied .name');
      const startBtn = document.getElementById('start-btn');
      const nameRect = nameEl?.getBoundingClientRect();
      const startRect = startBtn?.getBoundingClientRect();
      return {
        nameText: nameEl?.textContent?.trim() ?? '',
        scrollW: nameEl?.scrollWidth ?? 0,
        clientW: nameEl?.clientWidth ?? 0,
        scrollH: nameEl?.scrollHeight ?? 0,
        clientH: nameEl?.clientHeight ?? 0,
        textOverflow: nameEl ? getComputedStyle(nameEl).textOverflow : '',
        nameHeight: nameRect?.height ?? 999,
        startBottom: startRect?.bottom ?? 9999,
        innerHeight: window.innerHeight,
      };
    });
    const expectedHostName = isTouch ? 'MobileP1 (host)' : 'DesktopP1 (host)';
    assert.ok(
      rosterCheck.nameText.includes(expectedHostName),
      `${label}: expected full host name "${expectedHostName}", got "${rosterCheck.nameText}"`,
    );
    assert.ok(
      rosterCheck.scrollW <= rosterCheck.clientW + 1 && rosterCheck.scrollH <= rosterCheck.clientH + 1,
      `${label}: player name truncated (scroll=${rosterCheck.scrollW}x${rosterCheck.scrollH}, client=${rosterCheck.clientW}x${rosterCheck.clientH})`,
    );
    assert.notEqual(rosterCheck.textOverflow, 'ellipsis', `${label}: player name must not use ellipsis truncation`);
    assert.ok(
      rosterCheck.nameHeight <= 24,
      `${label}: normal host name should fit on 1 line (h=${rosterCheck.nameHeight})`,
    );
    assert.ok(
      rosterCheck.startBottom <= rosterCheck.innerHeight,
      `${label}: #start-btn dropped below the fold (${rosterCheck.startBottom} > ${rosterCheck.innerHeight})`,
    );
    const advSummary = page.locator('#host-controls details.advanced-options > summary');
    await advSummary.click();
    const delayLabels = await page.evaluate(() => ({
      effective: document.getElementById('delay-effective')?.textContent ?? '',
      options: Array.from(document.querySelectorAll('#delay-select option')).map((o) => o.textContent ?? ''),
    }));
    assert.match(delayLabels.effective, /^Auto \(\d+\)$/, `${label}: delay readout must omit 'f' suffix`);
    assert.equal(
      delayLabels.options.some((t) => /f/i.test(t)),
      false,
      `${label}: delay select options must be plain numbers`,
    );
    await advSummary.click();

    const modeTrigger = page.locator('#host-controls .kn-cselect .kn-cselect-trigger').first();
    const modePopover = page.locator('#host-controls .kn-cselect .kn-cselect-popover').first();
    await modeTrigger.click();
    await modePopover.waitFor({ state: 'visible', timeout: 5_000 });
    maybeSaveEvidence(
      isTouch ? 'mobile-lobby-play-tab.png' : 'desktop-lobby-play-dropdown.png',
      await page.screenshot(),
    );
    await modePopover.locator('.kn-cselect-option[data-value="rollback"]').click();

    if (!isTouch) {
      // Also verify R1 on desktop (menu visibility, contrast, switching, and measurably taller single-col menu)
      await click(page, '#start-btn');
      await waitPlay(page);
      const deskMenu = await verifyVisibilityControl(page, label, false);
      assert.ok(
        mobileMenuHeight < deskMenu.ddRect.height,
        `Mobile menu height=${mobileMenuHeight} must be measurably smaller than desktop=${deskMenu.ddRect.height}`,
      );
      maybeSaveEvidence('desktop-menu.png', await page.screenshot());

      await click(page, '#more-dropdown .kn-cselect .kn-cselect-trigger');
      await click(page, '#more-dropdown .kn-cselect-option[data-value="show"]');
      await wf(page, () => document.body.classList.contains('vgp-visible'));
      await click(page, '#more-dropdown .kn-cselect .kn-cselect-trigger');
      await click(page, '#more-dropdown .kn-cselect-option[data-value="auto"]');
      await wf(page, () => !document.body.classList.contains('vgp-visible'));

      // Finish Match 1 on desktop after collecting frames
      await wf(page, () => globalThis.__knInputs.length >= 8);
      await click(page, '#toolbar-end');
      await wf(page, () => !document.getElementById('overlay')?.hidden);
    } else {
      // Play Match 1 on mobile
      await click(page, '#start-btn');
      await waitPlay(page);
      await wf(page, () => globalThis.__knInputs.length >= 8);
      await click(page, '#toolbar-end');
      await wf(page, () => !document.getElementById('overlay')?.hidden);
    }

    // Play Match 2 in the same room
    await page.evaluate(() => (globalThis.__knInputs.length = 0));
    await wf(page, () => !document.getElementById('start-btn')?.disabled);
    await click(page, '#start-btn');
    await waitPlay(page);
    await wf(page, () => globalThis.__knInputs.length >= 8);
    if (isTouch) {
      await openDesignMode(page);
    }
    await click(page, '#toolbar-end');
    await wf(page, () => !document.getElementById('overlay')?.hidden);

    // Wait for #v2-match-history badge to show 2 matches, then open Concept A Matches tab
    // and await the tab-click refresh response before interacting with row buttons.
    await wf(page, () => document.getElementById('v2-match-history-count')?.textContent === '2');
    await Promise.all([
      page.waitForResponse((res) => res.url().endsWith('/matches') && res.request().method() === 'GET' && res.ok(), {
        timeout: 10_000,
      }),
      click(page, '.kn-lobby-tab[data-lobby-tab="matches"]'),
    ]);
    await wf(
      page,
      () =>
        !document.querySelector('.kn-lobby-panel[data-lobby-panel="matches"]')?.hidden &&
        document.querySelectorAll('#v2-match-history-list > li.kn-match-item').length === 2,
    );

    // Verify Concept A single .overlay-card with 3 tabs + 4 section titles and zero horizontal overflow
    const lobbyLayout = await page.evaluate(() => {
      const cards = document.querySelectorAll('#overlay .overlay-card');
      const card = cards[0];
      const tabs = Array.from(card?.querySelectorAll('.kn-lobby-tab[data-lobby-tab]') ?? []).map((t) =>
        t.getAttribute('data-lobby-tab'),
      );
      const titles = Array.from(card?.querySelectorAll('.v2-section-title') ?? []).map((el) =>
        (el.textContent ?? '').trim(),
      );
      const items = Array.from(document.querySelectorAll('#v2-match-history-list > li.kn-match-item')).map((li) => ({
        attemptId: li.getAttribute('data-attempt-id'),
        title: li.querySelector('.kn-match-title')?.textContent ?? '',
        disabled: Boolean(li.querySelector('.kn-match-export-btn')?.disabled),
      }));
      return {
        cardCount: cards.length,
        tabs,
        titles,
        emptyHidden: Boolean(document.getElementById('v2-match-history-empty')?.hidden),
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        cardOverflow: card ? card.scrollWidth > card.clientWidth + 1 : true,
        items,
        vgpDesignHidden: Boolean(document.querySelector('.vgp-design-overlay')?.hidden ?? true),
      };
    });
    assert.equal(lobbyLayout.cardCount, 1, `${label}: must keep a single .overlay-card`);
    assert.deepEqual(lobbyLayout.tabs, ['play', 'matches', 'settings'], `${label}: Concept A 3 tabs`);
    assert.deepEqual(
      lobbyLayout.titles,
      ['Match Setup', 'Matches & Replays', 'Controls', 'Privacy & Diagnostics'],
      `${label}: expected 4 grouped section titles across tabs`,
    );
    assert.equal(lobbyLayout.emptyHidden, true, `${label}: empty state should be hidden`);
    assert.equal(lobbyLayout.docOverflow, false, `${label}: document horizontal overflow`);
    assert.equal(lobbyLayout.cardOverflow, false, `${label}: .overlay-card horizontal overflow`);
    assert.equal(lobbyLayout.vgpDesignHidden, true, `${label}: customize overlay must stay closed`);
    assert.deepEqual(
      lobbyLayout.items.map((i) => i.attemptId),
      ['2', '1'],
      `${label}: newest-first match rows #2, #1`,
    );
    for (const item of lobbyLayout.items) {
      assert.equal(item.disabled, false, `${label}: export button for attempt ${item.attemptId} must be enabled`);
    }

    // Export .krec for Match #1 and Match #2 and verify valid KRC1 + distinct metadata
    const exportedMeta = [];
    for (const attemptId of [1, 2]) {
      const btn = page.locator(`#v2-match-history-list button.kn-match-export-btn[data-attempt-id="${attemptId}"]`);
      await btn.scrollIntoViewIfNeeded();
      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10_000 }), btn.click()]);
      const dlPath = await download.path();
      assert.ok(dlPath, `${label}: expected downloaded file path for attempt ${attemptId}`);
      const bytes = new Uint8Array(readFileSync(dlPath));
      const parsed = parseRmgkKrec(bytes);
      assert.equal(parsed.magic, 'KRC1', `${label}: attempt ${attemptId} must export valid KRC1`);
      assert.ok(parsed.frames.length > 0, `${label}: attempt ${attemptId} must contain recorded frames`);
      assert.ok(parsed.metadataJson, `${label}: attempt ${attemptId} must contain RMGKMETA trailer`);
      const meta = JSON.parse(parsed.metadataJson);
      assert.equal(meta.attemptId, attemptId, `${label}: metadata attemptId mismatch`);
      assert.equal(meta.matchId, `${roomId}-${attemptId}`, `${label}: metadata matchId mismatch`);
      exportedMeta.push(meta);
    }
    assert.notEqual(
      exportedMeta[0].matchId,
      exportedMeta[1].matchId,
      'Match #1 and #2 exports must have distinct matchId',
    );

    // Capture full unclipped lobby card screenshot (covering item 5, item 6, and item 7)
    await captureFullOverlayScreenshot(page, isTouch ? 'mobile-end-game-lobby.png' : 'desktop-lobby-match-history.png');

    await ctxHandle.assertAllClean();
  } finally {
    await ctxHandle.close();
  }
}

async function runLandingCreateRoomSuite(browser, srv) {
  const hostCtx = await h.createDesktopContext(browser);
  const guestCtx = await h.createDesktopContext(browser);
  try {
    await hostCtx.page.goto(`${srv.baseUrl}/`, { waitUntil: 'load' });
    await click(hostCtx.page, '#create-btn');
    const dlg = hostCtx.page.locator('#kn-create-room-dialog');
    await dlg.waitFor({ state: 'visible', timeout: 5_000 });
    maybeSaveEvidence('create-room-modal.png', await hostCtx.page.screenshot());

    const pwInput = dlg.locator('input[type="password"]');
    const listedCheck = dlg.locator('input[type="checkbox"]');
    assert.equal(await listedCheck.isChecked(), true, 'Create Room modal listing defaults to checked');
    await pwInput.fill('secret42');
    assert.equal(await listedCheck.isChecked(), false, 'Adding password must uncheck listing');
    assert.equal(await listedCheck.isDisabled(), true, 'Adding password must disable listing');
    await pwInput.fill('');
    assert.equal(await listedCheck.isDisabled(), false, 'Clearing password must re-enable listing');
    await pwInput.fill('secret42');

    await Promise.all([
      hostCtx.page.waitForURL(/\/play\/play-v2\.html\?room=/, { timeout: 10_000 }),
      dlg.locator('button[type="submit"]').click(),
    ]);
    const hostUrl = new URL(hostCtx.page.url());
    const createdRoomId = hostUrl.searchParams.get('room');
    assert.ok(createdRoomId, 'Expected created roomId in host URL');
    await wf(
      hostCtx.page,
      () => document.getElementById('kn-host-password-status')?.textContent === 'Password protected (room unlisted)',
    );
    assert.equal(await hostCtx.page.locator('#kn-password-dialog').count(), 0, 'Host must not be prompted');

    // Guest without sessionStorage password must be prompted by #kn-password-dialog
    await guestCtx.page.goto(`${srv.baseUrl}/play?room=${createdRoomId}&pid=p-g1&name=Guest`, { waitUntil: 'load' });
    await guestCtx.page.locator('#kn-password-dialog').waitFor({ state: 'visible', timeout: 10_000 });

    await hostCtx.assertAllClean();
    await guestCtx.assertAllClean();
  } finally {
    await hostCtx.close();
    await guestCtx.close();
  }
}

async function main() {
  let browser = null;
  let relay = null;
  let srv = null;
  const tmpRoot = mkdtempSync(join(tmpdir(), 'kn-touch-ui-test-'));
  const gifFramesDir = join(tmpRoot, 'gif-frames');
  mkdirSync(gifFramesDir, { recursive: true });

  try {
    browser = await h.launchParityBrowser();
    relay = await h.createLoopbackRelay(browser);
    srv = await h.startParityServer({ relay });

    const { mobileMenuHeight } = await runR1AndR2Suite(browser, srv, gifFramesDir);
    await verifyShortPortraitAndLandscape(browser, srv);
    await runMatchHistoryAndLobbySuite(browser, srv, true, mobileMenuHeight);
    await runMatchHistoryAndLobbySuite(browser, srv, false, mobileMenuHeight);
    await runLandingCreateRoomSuite(browser, srv);

    const gifOutPath = EVIDENCE_DIR ? join(EVIDENCE_DIR, 'mobile-vgp-drag.gif') : join(tmpRoot, 'mobile-vgp-drag.gif');
    if (EVIDENCE_DIR) mkdirSync(EVIDENCE_DIR, { recursive: true });
    execFileSync('ffmpeg', [
      '-y',
      '-framerate',
      '4',
      '-i',
      join(gifFramesDir, 'frame-%03d.png'),
      '-vf',
      'fps=6,scale=390:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer',
      gifOutPath,
    ]);
    const gifBytes = readFileSync(gifOutPath);
    assert.ok(gifBytes.byteLength > 1000, 'Generated mobile-vgp-drag.gif must be non-empty');
    assert.equal(gifBytes.subarray(0, 6).toString('ascii'), 'GIF89a', 'Generated file must be valid GIF89a');

    console.log(
      '[v2-touch-ui-and-match-history] PASS: R1 menu, R2 VGP customization/cycling/drag/end-game, and R3/R4 match history + per-match .krec export verified across mobile & desktop.',
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    await srv?.close();
    await relay?.close();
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
  console.error('[v2-touch-ui-and-match-history] FAILED:', err);
  process.exit(1);
});
