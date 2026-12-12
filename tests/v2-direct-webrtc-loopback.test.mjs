import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';
import { buildResponseHeaders } from '../worker/src/http/headers.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const withTimeout = (promise, ms, onTimeout) => {
  let timer;
  const deadline = new Promise((r) => ((timer = setTimeout(() => (onTimeout?.(), r()), ms)), timer.unref()));
  return Promise.race([Promise.resolve(promise).catch(() => {}), deadline]).finally(() => clearTimeout(timer));
};

async function startBundleServer() {
  const contents = `export * from './web/transport/direct-path-controller.ts'; export { ControlMessageSchema } from './shared/protocol/control-schemas.ts';`;
  const built = await esbuild.build({
    stdin: { contents, resolveDir: ROOT, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });
  const jsText = built.outputFiles[0].text;
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><title>Direct WebRTC</title></head><body><script type="module" src="/direct.js"></script></body></html>';
  const sockets = new Set();
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const isJs = pathname === '/direct.js';
    res.writeHead(200, {
      'Content-Type': `${isJs ? 'application/javascript' : 'text/html'}; charset=utf-8`,
      ...buildResponseHeaders(pathname, !isJs),
    });
    res.end(isJs ? jsText : html);
  });
  server.on('connection', (s) => (sockets.add(s), s.on('close', () => sockets.delete(s))));
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolveStart({
        baseUrl: `http://127.0.0.1:${port}`,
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
  'Real Chromium RTCPeerConnection 1v1 loopback promotes to direct-1v1, exchanges inputs, polls stats RTT, and guards sfuOnlyPreferred',
  { timeout: 30_000 },
  async (t) => {
    let srv = null,
      browserServer = null,
      browser = null,
      context = null;
    t.after(async () => {
      if (context) await withTimeout(context.close(), 3_000);
      if (browser || browserServer) {
        await withTimeout(
          (async () => {
            await browser?.close();
            await browserServer?.close();
          })(),
          5_000,
          () => {
            try {
              browserServer?.process()?.kill('SIGKILL');
            } catch {
              /* exited */
            }
          },
        );
      }
      if (srv) await srv.close();
    });

    srv = await startBundleServer();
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
    const errors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(`${srv.baseUrl}/`, { waitUntil: 'load', timeout: 10_000 });
    const r = await page.evaluate(async () => {
      const { DirectPathController, ControlMessageSchema } = await import('/direct.js');
      let pcConstructed = 0;
      const RealPc = globalThis.RTCPeerConnection;
      globalThis.RTCPeerConnection = function CountingPc(cfg) {
        pcConstructed += 1;
        return new RealPc(cfg);
      };
      const makeRelay = (slot) => {
        const inH = new Set(),
          ctrlH = new Set(),
          sentControls = [];
        let peer = null;
        return {
          localSlot: slot,
          sentControls,
          ctrlH,
          link(p) {
            peer = p;
          },
          getActivePath: () => 'sfu',
          getRttMs: () => 25,
          sendInputs() {},
          sendControl(msg) {
            const valid = ControlMessageSchema.parse(msg);
            sentControls.push(valid.type);
            queueMicrotask(() => {
              for (const h of peer.ctrlH) h(slot, valid);
            });
          },
          onInputs(h) {
            inH.add(h);
            return () => inH.delete(h);
          },
          onControl(h) {
            ctrlH.add(h);
            return () => ctrlH.delete(h);
          },
          switchPath() {},
          close() {
            inH.clear();
            ctrlH.clear();
          },
        };
      };

      const sfuOnlyCtrl = new DirectPathController({
        localSlot: 0,
        remoteSlot: 1,
        attemptId: 1,
        sfu: makeRelay(0),
        policy: { activePlayers: 2, localSfuOnlyPreferred: true, remoteSfuOnlyPreferred: false },
      });
      sfuOnlyCtrl.onSfuOpened();
      const sfuOnlyStarted = sfuOnlyCtrl.startDirectProbe(),
        sfuOnlyPcCount = pcConstructed;
      sfuOnlyCtrl.close();

      const sfu0 = makeRelay(0),
        sfu1 = makeRelay(1);
      sfu0.link(sfu1);
      sfu1.link(sfu0);
      const policy = { activePlayers: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false };
      const c0 = new DirectPathController({ localSlot: 0, remoteSlot: 1, attemptId: 9, sfu: sfu0, policy });
      const c1 = new DirectPathController({ localSlot: 1, remoteSlot: 0, attemptId: 9, sfu: sfu1, policy });
      c0.onSfuOpened();
      c1.onSfuOpened();
      c0.startDirectProbe();
      c1.startDirectProbe();

      for (
        let t = Date.now() + 8_000;
        Date.now() < t &&
        (c0.getTransport().getActivePath() !== 'direct-1v1' || c1.getTransport().getActivePath() !== 'direct-1v1');
      )
        await new Promise((res) => setTimeout(res, 25));
      const rx0 = [],
        rx1 = [];
      c0.getTransport().onInputs((from, bytes) => rx0.push({ from, bytes: [...bytes] }));
      c1.getTransport().onInputs((from, bytes) => rx1.push({ from, bytes: [...bytes] }));
      c0.getTransport().sendInputs(new Uint8Array([1, 2, 3, 4]), 1);
      c1.getTransport().sendInputs(new Uint8Array([9, 8, 7, 6]), 0);
      c0.getTransport().sendControl(
        { type: 'manual-resync-request', attemptId: 9, requesterSlot: 0, reason: 'user-opt-in' },
        1,
      );
      for (let t = Date.now() + 3_000; Date.now() < t && (rx0.length === 0 || rx1.length === 0);)
        await new Promise((res) => setTimeout(res, 15));
      let rtt0 = await c0.pollRtt();
      for (
        let t = Date.now() + 2_000;
        Date.now() < t && (typeof rtt0 !== 'number' || !Number.isFinite(rtt0) || rtt0 < 0);
      ) {
        await new Promise((res) => setTimeout(res, 25));
        rtt0 = await c0.pollRtt();
      }
      const out = {
        sfuOnlyStarted,
        sfuOnlyPcCount,
        phase0: c0.getState().phase,
        phase1: c1.getState().phase,
        path0: c0.getTransport().getActivePath(),
        path1: c1.getTransport().getActivePath(),
        rx0,
        rx1,
        sfuLastControl: sfu0.sentControls.at(-1),
        rtt0,
      };
      c0.close();
      c1.close();
      return out;
    });

    assert.deepEqual(errors, []);
    assert.deepEqual(
      [r.sfuOnlyStarted, r.sfuOnlyPcCount, r.phase0, r.phase1, r.path0, r.path1, r.sfuLastControl],
      [false, 0, 'direct-connected', 'direct-connected', 'direct-1v1', 'direct-1v1', 'manual-resync-request'],
    );
    assert.deepEqual(r.rx1, [{ from: 0, bytes: [1, 2, 3, 4] }]);
    assert.deepEqual(r.rx0, [{ from: 1, bytes: [9, 8, 7, 6] }]);
    assert.equal(typeof r.rtt0 === 'number' && Number.isFinite(r.rtt0) && r.rtt0 >= 0, true);
  },
);
