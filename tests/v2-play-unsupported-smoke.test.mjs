import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildResponseHeaders } from '../worker/src/http/headers.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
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

function startNonIsolatedServer() {
  const sockets = new Set();
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const rel = pathname.startsWith('/workers/') ? `web/static/dist/${pathname.slice(9)}` : `web${pathname}`;
    const diskPath = resolve(ROOT, rel);
    if (!diskPath.startsWith(resolve(ROOT, 'web'))) return res.writeHead(403).end();
    try {
      const ext = extname(diskPath);
      const cspHeaders = buildResponseHeaders(pathname, ext === '.html');
      const headers = { 'Content-Type': MIME[ext] ?? 'application/octet-stream' };
      if (cspHeaders['Content-Security-Policy']) {
        headers['Content-Security-Policy'] = cspHeaders['Content-Security-Policy'];
      }
      // Deliberately omit COOP/COEP headers so `crossOriginIsolated === false` and `SharedArrayBuffer` is unavailable.
      res.writeHead(200, headers);
      res.end(readFileSync(diskPath));
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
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
  'play-v2.html without COOP/COEP renders #unsupported-browser with zero console/CSP errors',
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
          console.error('[v2-play-unsupported-smoke] Browser close exceeded 5000ms; sending SIGKILL');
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

    srv = await startNonIsolatedServer();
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

    await page.goto(`${srv.baseUrl}/play/play-v2.html?room=UNSUP1&pid=p1`, { waitUntil: 'load', timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const el = document.getElementById('unsupported-browser');
        return Boolean(el && !el.hidden && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none');
      },
      undefined,
      { timeout: 10_000 },
    );
    const snap = await page.evaluate(() => ({
      detail: document.getElementById('unsupported-detail')?.textContent ?? '',
      watchVisible: !document.getElementById('unsupported-watch')?.hidden,
      csp: [...globalThis.__knCspViolations],
    }));
    assert.ok(snap.detail.length > 0);
    // `?room=UNSUP1` + RTCPeerConnection wires `#unsupported-watch` to spectator navigation.
    assert.equal(snap.watchVisible, true);
    assert.deepEqual([snap.csp, consoleErrors], [[], []]);
  },
);
