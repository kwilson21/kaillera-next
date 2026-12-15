import assert from 'node:assert/strict';
import * as h from '../helpers/v2-parity-harness.mjs';

const browser = await h.launchParityBrowser();
const relay = await h.createLoopbackRelay(browser);
const srv = await h.startParityServer({ relay });

const waitForCondition = async (fn, msg, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(msg);
};

try {
  const mkRes = await fetch(`${srv.baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName: 'InviteRoom', mode: 'rollback', gameId: 'ssb64', listed: false }),
  });
  assert.equal(mkRes.status, 201);
  const { roomId } = await mkRes.json();
  const host = await h.createDesktopContext(browser);
  const guest = await h.createDesktopContext(browser);
  const spectator = await h.createDesktopContext(browser);
  const returnGuest = await h.createDesktopContext(browser);
  const fallbackCtx = await h.createDesktopContext(browser);

  // 1. Host opens waiting room.
  await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-host&name=Alice`, { waitUntil: 'load' });
  await waitForCondition(
    async () => ((await srv.getView(roomId))?.seats?.filter((s) => s.pid !== null).length ?? 0) === 1,
    'host should appear in invite room',
  );
  await host.page.waitForFunction((rid) => Boolean(localStorage.getItem(`kn-host-return:${rid}`)), roomId, {
    timeout: 5000,
  });

  // 2. Open waiting room invite: /join?room=INV001.
  await guest.page.goto(`${srv.baseUrl}/join?room=${roomId}`, { waitUntil: 'load' });
  await guest.page.locator('#inv-main').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await guest.page.locator('#inv-kicker').textContent(), 'Alice invited you to play');
  assert.equal(await guest.page.locator('#inv-title').textContent(), 'Super Smash Bros. 64');
  const factsText = (await guest.page.locator('#inv-facts').textContent()) ?? '';
  assert.ok(factsText.includes('1 of 4 in the room · waiting for players'), `unexpected facts: ${factsText}`);

  const joinBtn = guest.page.locator('#inv-join');
  const joinHref = await joinBtn.getAttribute('href');
  assert.ok(joinHref?.includes(`/play/play-v2.html?room=${roomId}`), `unexpected #inv-join href: ${joinHref}`);
  const joinClass = (await joinBtn.getAttribute('class')) ?? '';
  assert.ok(joinClass.includes('primary') && joinClass.includes('big'), `unexpected #inv-join class: ${joinClass}`);

  await joinBtn.click();
  await guest.page.waitForURL(`**/play/play-v2.html?room=${roomId}**`, { timeout: 10000 });
  await waitForCondition(
    async () => ((await srv.getView(roomId))?.seats?.filter((s) => s.pid !== null).length ?? 0) === 2,
    'guest clicking #inv-join should join invite room',
  );

  // 3. Spectator invite: /join?room=INV001&spectate=1.
  await spectator.page.goto(`${srv.baseUrl}/join?room=${roomId}&spectate=1`, { waitUntil: 'load' });
  await spectator.page.locator('#inv-main').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await spectator.page.locator('#inv-kicker').textContent(), "Watch Alice's room");

  const firstStackBtnId = await spectator.page.evaluate(() => {
    const stack = document.querySelector('#inv-stack');
    const first = stack?.firstElementChild;
    return first ? { id: first.id, cls: first.className, href: first.getAttribute('href') } : null;
  });
  assert.equal(firstStackBtnId?.id, 'inv-watch', 'spectator invite must promote #inv-watch first');
  assert.ok(
    firstStackBtnId?.cls.includes('primary') && firstStackBtnId?.cls.includes('big'),
    `expected primary big class on #inv-watch, got ${firstStackBtnId?.cls}`,
  );
  assert.equal(
    firstStackBtnId?.href,
    `/play/play-v2.html?room=${roomId}&role=spectator`,
    `unexpected #inv-watch href: ${firstStackBtnId?.href}`,
  );

  await spectator.page.locator('#inv-watch').click();
  await spectator.page.waitForURL(`**/play/play-v2.html?room=${roomId}&role=spectator**`, { timeout: 10000 });
  await waitForCondition(async () => {
    const view = await srv.getView(roomId);
    return view?.spectatorCount === 1 && (view?.seats?.filter((s) => s.pid !== null).length ?? 0) === 2;
  }, 'spectator clicking #inv-watch should enter as spectator without claiming player seat');

  // 4. Player return-token prompt when player has reserved seat on same origin.
  await returnGuest.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-ret&name=Returner`, {
    waitUntil: 'load',
  });
  await waitForCondition(
    async () => Boolean((await srv.getView(roomId))?.seats?.some((s) => s.pid === 'p-ret')),
    'returnGuest should join invite room',
  );
  await returnGuest.page.waitForFunction(
    (rid) => Boolean(localStorage.getItem(`kn-player-return:${rid}:p-ret`)),
    roomId,
    { timeout: 5000 },
  );

  // Navigating away closes returnGuest WS and activates returnDeadline while host remains connected.
  await returnGuest.page.goto(`${srv.baseUrl}/join?room=${roomId}`, { waitUntil: 'load' });
  const playerReturnLink = returnGuest.page.locator('#room-returns a[href*="#returnPlayer=p-ret"]');
  await playerReturnLink.waitFor({ state: 'visible', timeout: 10000 });
  const returnsText = (await returnGuest.page.locator('#room-returns').textContent()) ?? '';
  assert.ok(
    returnsText.includes('Seat reserved for'),
    `expected seat reserved label on player return card, got: ${returnsText}`,
  );
  assert.equal((await playerReturnLink.textContent())?.trim(), 'Return to room');
  // Clear the worker's 2s SFU /sessions/new cooldown before clicking player return prompt.
  await new Promise((r) => setTimeout(r, 2200));
  await playerReturnLink.click();
  await returnGuest.page.waitForURL(`**/play/play-v2.html?room=${roomId}#returnPlayer=p-ret`, {
    timeout: 10000,
  });
  await waitForCondition(async () => {
    const seat = (await srv.getView(roomId))?.seats?.find((s) => s.pid === 'p-ret');
    return Boolean(seat && seat.connected);
  }, 'clicking player return prompt should restore Returner seat');

  // 5. Host return-token prompt when host temporarily disconnects (clear 2s SFU /sessions/new cooldown).
  await new Promise((r) => setTimeout(r, 2200));
  await host.page.goto(`${srv.baseUrl}/join?room=${roomId}`, { waitUntil: 'load' });
  const hostReturnLink = host.page.locator('#room-returns a[href*="returnHost=1"]');
  await hostReturnLink.waitFor({ state: 'visible', timeout: 10000 });
  const closedTitleOnReturn = (await host.page.locator('#closed-title').textContent()) ?? '';
  assert.equal(closedTitleOnReturn, 'Return to your room');
  await hostReturnLink.click();
  await host.page.waitForURL(`**/play/play-v2.html?room=${roomId}&returnHost=1`, { timeout: 10000 });
  await waitForCondition(async () => {
    const seat = (await srv.getView(roomId))?.seats?.find((s) => s.pid === 'p-host');
    return Boolean(seat && seat.slot === 0 && seat.connected);
  }, 'clicking host return prompt should restore host seat 0');

  // 6. Invalid, missing, closed room states + #open-own room creation.
  await fallbackCtx.page.goto(`${srv.baseUrl}/join`, { waitUntil: 'load' });
  await fallbackCtx.page.locator('#inv-closed').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await fallbackCtx.page.locator('#closed-title').textContent(), "This invite link isn't valid.");

  await fallbackCtx.page.goto(`${srv.baseUrl}/join?room=bad!`, { waitUntil: 'load' });
  await fallbackCtx.page.locator('#inv-closed').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await fallbackCtx.page.locator('#closed-title').textContent(), "This invite link isn't valid.");
  await fallbackCtx.assertAllClean();

  const closedCtx = await h.createDesktopContext(browser);
  await closedCtx.page.goto(`${srv.baseUrl}/join?room=NOPE99`, { waitUntil: 'load' });
  await closedCtx.page.locator('#inv-closed').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await closedCtx.page.locator('#closed-title').textContent(), 'This room has closed.');
  // Intentional lookup of nonexistent NOPE99 logs one 404 resource error from /room/NOPE99; reset before #open-own.
  assert.ok(
    closedCtx.errors.every((e) => e.includes('404 (Not Found)')),
    `unexpected errors on closed room lookup: ${closedCtx.errors.join('; ')}`,
  );
  closedCtx.errors.length = 0;

  await closedCtx.page.locator('#open-own').click();
  await closedCtx.page.waitForURL('**/play/play-v2.html?room=**', { timeout: 10000 });
  assert.ok(
    !closedCtx.page.url().includes('room=NOPE99'),
    `#open-own should navigate to a new room, got ${closedCtx.page.url()}`,
  );
  await closedCtx.assertAllClean();

  // 7. In-app Discord browser banner.
  const discordRawContext = await browser.newContext({
    ...h.DESKTOP_PROFILE,
    userAgent: 'Mozilla/5.0 Discord/1.0',
  });
  const discordErrors = [];
  const discordPage = await discordRawContext.newPage();
  discordPage.on('pageerror', (err) => discordErrors.push(`pageerror: ${err.message}`));
  discordPage.on('console', (msg) => {
    if (msg.type() === 'error') discordErrors.push(`console.error: ${msg.text()}`);
  });
  await discordPage.goto(`${srv.baseUrl}/join?room=${roomId}`, { waitUntil: 'load' });
  await discordPage.locator('#inapp').waitFor({ state: 'visible', timeout: 5000 });
  const inAppText = (await discordPage.locator('#inapp-text').textContent()) ?? '';
  assert.ok(
    inAppText.includes("You're in Discord's built-in browser. Open this link in Safari or Chrome for the game to run."),
    `unexpected Discord banner text: ${inAppText}`,
  );
  assert.deepEqual(discordErrors, [], `unexpected console/page errors on Discord context: ${discordErrors.join('; ')}`);
  await discordRawContext.close();

  await host.assertAllClean();
  await guest.assertAllClean();
  await spectator.assertAllClean();
  await returnGuest.assertAllClean();
  console.log('PASS v2-join-invites');
} finally {
  await browser.close();
  await relay.close();
  await srv.close();
}
