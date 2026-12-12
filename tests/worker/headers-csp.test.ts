import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LANDING_PAGE_CSP,
  STRICT_V2_PLAY_CSP,
  buildResponseHeaders,
  needsCrossOriginIsolation,
} from '../../worker/src/http/headers.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SIGN_SECRET = 'headers-test-signing-secret-32-bytes-min!!';
const IP_SALT = 'headers-test-ip-hash-salt-32-bytes-minimum!';

function makeTestApp() {
  const harness = createLocalWorkerHarness(SIGN_SECRET);
  return createWorkerApp({
    tokenSigningSecret: SIGN_SECRET,
    ipHashSalt: IP_SALT,
    adminKey: 'admin-headers-test-key',
    isProd: true,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    sfuBroker: new SfuCredentialBroker({
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1/apps/test',
      signingSecret: SIGN_SECRET,
    }),
    assetsFetcher: async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/workers/')) {
        return new Response('export {};', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
        });
      }
      return new Response('<!doctype html><html><body>ok</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    },
  });
}

describe('C-HEADERS-COOP-COEP-CSP (D3, D17 run_worker_first isolation & strict CSP)', () => {
  it('applies COOP, COEP, CORP, and strict CSP without unsafe-eval/unsafe-inline on /play*, /demo*, and /workers/*', async () => {
    const app = makeTestApp();
    const isolatedPaths = [
      '/play.html',
      '/play',
      '/play/session',
      '/demo.html',
      '/demo',
      '/workers/core-worker.js',
      '/workers/audio-worklet.js',
    ];

    for (const path of isolatedPaths) {
      assert.equal(needsCrossOriginIsolation(path), true, `expected isolation on ${path}`);
      const res = await app.request(`https://kaillera.test${path}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin', `${path} COOP`);
      assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp', `${path} COEP`);
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin', `${path} CORP`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

      const csp = res.headers.get('content-security-policy');
      assert.equal(csp, STRICT_V2_PLAY_CSP, `${path} must emit STRICT_V2_PLAY_CSP`);
      assert.ok(csp?.includes("'wasm-unsafe-eval'"), `${path} CSP must allow wasm-unsafe-eval`);
      assert.equal(csp?.includes("'unsafe-eval'"), false, `${path} CSP must forbid unsafe-eval`);
      assert.equal(csp?.includes("'unsafe-inline'"), false, `${path} CSP must forbid unsafe-inline`);
    }
  });

  it('keeps landing /, /join*, and /privacy* free of COEP and applies LANDING_PAGE_CSP', async () => {
    const app = makeTestApp();
    const publicPaths = ['/', '/index.html', '/join', '/join?room=ABC123', '/join/ABC123', '/privacy', '/privacy.html'];

    for (const fullPath of publicPaths) {
      const pathname = new URL(`https://kaillera.test${fullPath}`).pathname;
      assert.equal(needsCrossOriginIsolation(pathname), false, `expected COEP-free on ${pathname}`);
      const res = await app.request(`https://kaillera.test${fullPath}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cross-origin-embedder-policy'), null, `${fullPath} must NOT set COEP`);
      assert.equal(res.headers.get('cross-origin-opener-policy'), null, `${fullPath} must NOT set COOP`);
      const csp = res.headers.get('content-security-policy');
      assert.equal(csp, LANDING_PAGE_CSP, `${fullPath} must emit LANDING_PAGE_CSP`);
      assert.equal(csp?.includes("'unsafe-inline'"), false, `${fullPath} CSP must forbid unsafe-inline`);
      assert.equal(csp?.includes("'unsafe-eval'"), false, `${fullPath} CSP must forbid unsafe-eval`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  });

  it('sets baseline hardening headers on API responses without leaking COEP onto JSON endpoints', async () => {
    const app = makeTestApp();
    const res = await app.request('https://kaillera.test/health');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), null);

    const workerDirect = buildResponseHeaders('/workers/core-worker.js', false);
    assert.equal(workerDirect['Cross-Origin-Embedder-Policy'], 'require-corp');
    assert.equal(workerDirect['Content-Security-Policy'], STRICT_V2_PLAY_CSP);

    for (const seoPath of ['/robots.txt', '/sitemap.xml', '/favicon.ico', '/apple-touch-icon.png']) {
      const seoRes = await app.request(`https://kaillera.test${seoPath}`);
      assert.equal(seoRes.headers.get('x-content-type-options'), 'nosniff', seoPath);
      assert.equal(seoRes.headers.get('cross-origin-embedder-policy'), null, seoPath);
      assert.equal(seoRes.headers.get('cross-origin-opener-policy'), null, seoPath);
      assert.notEqual(seoRes.headers.get('cache-control'), 'no-store', seoPath);
    }
  });

  it('clones immutable ASSETS responses without throwing in workerd', async () => {
    const harness = createLocalWorkerHarness(SIGN_SECRET);
    const sfuBroker = new SfuCredentialBroker({
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      signingSecret: SIGN_SECRET,
    });
    const app = createWorkerApp({
      tokenSigningSecret: SIGN_SECRET,
      ipHashSalt: IP_SALT,
      adminKey: 'admin-key-0123456789abcdef012345',
      isProd: false,
      rooms: harness.roomAdapter,
      lobby: harness.lobbyAdapter,
      sfuBroker,
      assetsFetcher: async () => {
        const res = new Response('<!doctype html><html><body>play</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
        Object.defineProperty(res.headers, 'set', {
          value() {
            throw new TypeError("Can't modify immutable headers.");
          },
        });
        return res;
      },
    });

    const res = await app.request('https://kaillera.test/play/play-v2.html');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('content-security-policy'), STRICT_V2_PLAY_CSP);
  });
});
