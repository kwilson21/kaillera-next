import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildResponseHeaders } from '../worker/src/http/headers.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(resolve(ROOT, 'tests/ts/fixtures/play-parity-manifest.json'), 'utf8'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const deadline = new Promise((resolveDeadline) => {
    timer = setTimeout(() => {
      onTimeout?.();
      resolveDeadline();
    }, ms);
    timer.unref();
  });
  return Promise.race([Promise.resolve(promise).catch(() => {}), deadline]).finally(() => {
    clearTimeout(timer);
  });
}

function startSmokeServer() {
  const sockets = new Set();
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const rel = pathname.startsWith('/workers/') ? `web/static/dist/${pathname.slice(9)}` : `web${pathname}`;
    const diskPath = resolve(ROOT, rel);
    if (!diskPath.startsWith(resolve(ROOT, 'web'))) return res.writeHead(403).end();
    try {
      const body = readFileSync(diskPath);
      const ext = extname(diskPath);
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        ...buildResponseHeaders(pathname, ext === '.html'),
      });
      return res.end(body);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      return res.end('not found');
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const seats = [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot ? null : 'p-host',
      name: slot ? null : 'Alice',
      seatGeneration: slot ? 0 : 1,
      connected: !slot,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: false,
      sealedAtFrame: null,
    }));
    const view = {
      roomId: 'SMK001',
      roomVersion: 1,
      engineVersion: 'v2',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      roomOwnerId: 'p-host',
      matchHostSlot: 0,
      attemptId: 0,
      delay: 2,
      gameId: 'ssb64',
      romSha256: null,
      sessionSaveHash: null,
      spectatorCount: 0,
      state: 'lobby',
      seats,
    };
    const payload = Buffer.from(
      JSON.stringify({ type: 'joined', role: 'player', slot: 0, seatGeneration: 1, reconnectToken: null, view }),
    );
    socket.write(
      Buffer.concat([
        Buffer.from(
          payload.length < 126 ? [0x81, payload.length] : [0x81, 126, payload.length >> 8, payload.length & 0xff],
        ),
        payload,
      ]),
    );
  });

  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad server address');
      resolveStart({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => {
          for (const s of sockets) s.destroy();
          server.closeAllConnections?.();
          return withTimeout(new Promise((r) => server.close(() => r())), 3_000);
        },
      });
    });
  });
}

test(
  'play-v2.html smoke: zero CSP/console errors and manifest class/attribute parity in lobby and ?solo=1',
  { timeout: 25_000 },
  async (t) => {
    let srv = null;
    let browserServer = null;
    let browser = null;
    let context = null;
    t.after(async () => {
      if (context) {
        const currentContext = context;
        context = null;
        await withTimeout(currentContext.close(), 3_000);
      }
      if (browser || browserServer) {
        const currentBrowser = browser;
        const currentBrowserServer = browserServer;
        browser = null;
        browserServer = null;
        const closeBrowserPhase = async () => {
          if (currentBrowser) await currentBrowser.close();
          if (currentBrowserServer) await currentBrowserServer.close();
        };
        await withTimeout(closeBrowserPhase(), 5_000, () => {
          console.error('[v2-play-shell-smoke] Browser close exceeded 5000ms; sending SIGKILL');
          try {
            currentBrowserServer?.process()?.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        });
      }
      if (srv) {
        const currentSrv = srv;
        srv = null;
        await currentSrv.close();
      }
    });

    srv = await startSmokeServer();
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const executablePath = process.env.KN_CHROMIUM || (existsSync(macChrome) ? macChrome : undefined);
    const launchOpts = {
      headless: true,
      timeout: 15_000,
      args: process.platform === 'linux' ? ['--disable-dev-shm-usage'] : [],
    };
    if (executablePath) launchOpts.executablePath = executablePath;
    browserServer = await chromium.launchServer(launchOpts);
    browser = await chromium.connect(browserServer.wsEndpoint(), { timeout: 15_000 });
    context = await browser.newContext();
    const page = await context.newPage();
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => consoleErrors.push(String(err)));
    await page.addInitScript(() => {
      globalThis.__knCspViolations = [];
      document.addEventListener('securitypolicyviolation', (ev) => {
        globalThis.__knCspViolations.push(`${ev.violatedDirective}:${ev.blockedURI}`);
      });
    });

    const prodIds = Object.keys(manifest.ids);
    const hiddenExtraIds = manifest.allowedExtras.filter((e) => e.category !== 'architectural').map((e) => e.id);
    const hostIds =
      'host-controls mode-select opt-listed delay-picker rollback-options rom-sharing-options early-video-option start-btn'.split(
        ' ',
      );
    const hiddenLobbyIds =
      'unsupported-browser game-loading gesture-prompt game error-msg toolbar guest-status player-controls v2-desync-banner v2-match-save-banner'.split(
        ' ',
      );

    function snapDom([pIds, hExtras, hIds, hidIds]) {
      const byId = (id) => document.getElementById(id);
      const isHidden = (el) => {
        for (let c = el; c; c = c.parentElement) if (getComputedStyle(c).display === 'none') return true;
        return false;
      };
      const isShown = (id) =>
        Boolean(byId(id) && !byId(id).hidden && !byId(id).classList.contains('hidden') && !isHidden(byId(id)));
      return {
        missing: pIds.filter((id) => !byId(id)),
        badExtras: hExtras.filter((id) => !byId(id) || !isHidden(byId(id))),
        badHost: hIds.filter((id) => !isShown(id)),
        notHidden: hidIds.filter(
          (id) => !byId(id) || !byId(id).hidden || getComputedStyle(byId(id)).display !== 'none',
        ),
        overlayOk: isShown('overlay'),
        pickerOk: Boolean(byId('v2-rom-file-input')) && isShown('rom-drop'),
        slot0: document.querySelector('.player-slot[data-slot="0"] .name')?.textContent ?? '',
        csp: [...globalThis.__knCspViolations],
      };
    }

    await page.goto(`${srv.baseUrl}/play/play-v2.html?room=SMK001&pid=p-host&name=Alice`, {
      waitUntil: 'load',
      timeout: 10_000,
    });
    await page.waitForFunction(() => document.getElementById('room-display')?.textContent === 'SMK001', undefined, {
      timeout: 10_000,
    });
    const lobby = await page.evaluate(snapDom, [prodIds, hiddenExtraIds, hostIds, hiddenLobbyIds]);
    assert.deepEqual(
      [lobby.missing, lobby.badExtras, lobby.badHost, lobby.notHidden, lobby.overlayOk],
      [[], [], [], [], true],
    );
    assert.match(lobby.slot0, /Alice/);

    await page.goto(`${srv.baseUrl}/play/play-v2.html?room=SOLO01&pid=p-solo&name=Alice&solo=1`, {
      waitUntil: 'load',
      timeout: 10_000,
    });
    await page.waitForFunction(
      () => document.getElementById('engine-status')?.textContent?.includes('Solo mode ready'),
      undefined,
      { timeout: 10_000 },
    );
    const solo = await page.evaluate(snapDom, [prodIds, hiddenExtraIds, [], ['game-loading', 'game', 'toolbar']]);
    assert.deepEqual(
      [solo.overlayOk, solo.pickerOk, solo.notHidden, solo.badExtras, [...lobby.csp, ...solo.csp], consoleErrors],
      [true, true, [], [], [], []],
    );
  },
);
