import assert from 'node:assert/strict';
import * as h from '../helpers/v2-parity-harness.mjs';

const srv = await h.startParityServer();
const browser = await h.launchParityBrowser();

try {
  const ctx = await h.createDesktopContext(browser);

  // Intercept /static/version.json with 0.21.0 so the Agent's Version dedication line is exercised.
  await ctx.page.route('**/static/version.json', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ version: '0.21.0', commit: 'agent21' }),
    });
  });

  // 1. Landing page: HELLO room-code -> HELLOD00D overlay, click and key dismiss.
  await ctx.page.goto(`${srv.baseUrl}/`, { waitUntil: 'load' });
  const codeLink = ctx.page.locator('#code-link');
  if (await codeLink.isVisible()) {
    await codeLink.click();
  }
  const codeInput = ctx.page.locator('#room-code');
  await codeInput.waitFor({ state: 'visible', timeout: 5000 });
  await codeInput.fill('hello');

  const overlay = ctx.page.locator('.hellod00d-overlay[role="dialog"][aria-label="HELLOD00D"]');
  await overlay.waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await codeInput.inputValue(), '', 'HELLO easter egg should clear #room-code');

  const overlayText = (await overlay.textContent()) ?? '';
  assert.ok(overlayText.includes('HELLOD00D'), 'overlay hero text missing');
  assert.ok(overlayText.includes('Server Connection Response — port: 27888'), 'port 27888 line missing');
  assert.ok(overlayText.includes('Kaillera (2001) by Christophe Thibault'), 'Christophe Thibault tribute missing');
  assert.ok(overlayText.includes('kaillera-next — continuing the legacy · v0.9 forever'), 'v0.9 forever line missing');

  await overlay.click();
  await overlay.waitFor({ state: 'detached', timeout: 5000 });

  // Verify keyboard dismissal after the 100ms guard.
  await codeInput.fill('HELLO');
  await overlay.waitFor({ state: 'visible', timeout: 5000 });
  await ctx.page.waitForTimeout(150);
  await ctx.page.keyboard.press('Escape');
  await overlay.waitFor({ state: 'detached', timeout: 5000 });

  // 2. About modal: 12-row lineage + v0.21.0 dedication line.
  await ctx.page.locator('#kn-about').click();
  const aboutDialog = ctx.page.locator('dialog.kn-site-dialog.kn-about-dialog');
  await aboutDialog.waitFor({ state: 'visible', timeout: 5000 });

  const lineageRows = aboutDialog.locator('.kn-about-lineage-row');
  const rowCount = await lineageRows.count();
  assert.equal(rowCount, 12, `expected 12 lineage rows, got ${rowCount}`);

  const firstRowText = (await lineageRows.first().textContent()) ?? '';
  const lastRowText = (await lineageRows.last().textContent()) ?? '';
  assert.ok(firstRowText.includes('Kaillera (2001)'), `unexpected first lineage row: ${firstRowText}`);
  assert.ok(lastRowText.includes('kaillera-next — Agent 21'), `unexpected last lineage row: ${lastRowText}`);

  const dedication = (await aboutDialog.locator('p.kn-about-dedication').textContent()) ?? '';
  assert.ok(
    dedication.includes("v0.21.0 — Agent's Version"),
    `expected Agent's Version dedication for 0.21.0, got: ${dedication}`,
  );

  await ctx.page.keyboard.press('Escape');
  await aboutDialog.waitFor({ state: 'hidden', timeout: 5000 });

  // 3. Play page startup console announcements.
  const consoleMessages = [];
  ctx.page.on('console', (msg) => {
    consoleMessages.push(msg.text());
  });

  const mk = await fetch(`${srv.baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'EasterEggs', mode: 'rollback', listed: false }),
  });
  assert.equal(mk.status, 201);
  const { roomId } = await mk.json();

  await ctx.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-egg&name=EggPlayer`, { waitUntil: 'load' });
  await ctx.page.waitForFunction(() => document.querySelector('#overlay') !== null, undefined, {
    timeout: 10000,
  });

  // Give the startup binder a short window if logs fire right after mount.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !consoleMessages.includes('kaillera-next — v0.9 forever')) {
    await ctx.page.waitForTimeout(50);
  }

  assert.ok(
    consoleMessages.includes('kaillera-next — v0.9 forever'),
    `missing v0.9 forever console log; saw: ${JSON.stringify(consoleMessages)}`,
  );
  assert.ok(
    consoleMessages.includes('Welcome to a new EmuLinker Server!'),
    'missing Welcome to a new EmuLinker Server! console log',
  );
  assert.ok(
    consoleMessages.includes('Edit language.properties to setup your login announcements'),
    'missing EmuLinker language.properties console log',
  );

  await ctx.assertAllClean();
  console.log('PASS v2-easter-eggs');
} finally {
  await browser.close();
  await srv.close();
}
