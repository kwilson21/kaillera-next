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
};

function startNonIsolatedServer() {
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
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad server address');
      resolveStart({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test(
  'play-v2.html without COOP/COEP renders #unsupported-browser with zero console/CSP errors',
  { timeout: 25_000 },
  async (t) => {
    const srv = await startNonIsolatedServer();
    t.after(() => srv.close());
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const executablePath = process.env.KN_CHROMIUM || (existsSync(macChrome) ? macChrome : undefined);
    const browser = await chromium.launch(executablePath ? { headless: true, executablePath } : { headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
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

    await page.goto(`${srv.baseUrl}/play/play-v2.html?room=UNSUP1&pid=p1`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => {
      const el = document.getElementById('unsupported-browser');
      return Boolean(el && !el.hidden && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none');
    });
    const snap = await page.evaluate(() => ({
      detail: document.getElementById('unsupported-detail')?.textContent ?? '',
      watchVisible: !document.getElementById('unsupported-watch')?.hidden,
      csp: [...globalThis.__knCspViolations],
    }));
    assert.ok(snap.detail.length > 0);
    assert.equal(snap.watchVisible, false);
    assert.deepEqual([snap.csp, consoleErrors], [[], []]);
  },
);
