import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const apiSandboxSrc = readFileSync(new URL('../web/static/api-sandbox.js', import.meta.url), 'utf8');
const ejsLoaderSrc = readFileSync(new URL('../web/static/ejs-loader.js', import.meta.url), 'utf8');

test('H21: api-sandbox tracks WebGL1/WebGL2 texture bindings without calling gl.getParameter()', () => {
  const texCalls = [];
  let getParameterCalls = 0;
  const fakeCtx = {
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_3D: 0x806f,
    getParameter() {
      getParameterCalls++;
      return {};
    },
    activeTexture() {},
    bindTexture() {},
    deleteTexture() {},
    texParameteri(target, pname, param) {
      texCalls.push([target, pname, param]);
    },
  };
  class HTMLCanvasElement {}
  HTMLCanvasElement.prototype.getContext = () => fakeCtx;

  const win = {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  vm.runInNewContext(apiSandboxSrc, {
    window: win,
    performance: { now: () => 0 },
    navigator: {},
    Navigator: { prototype: { getGamepads: () => [] } },
    HTMLCanvasElement,
    Map,
  });

  const gl = new HTMLCanvasElement().getContext('webgl2');
  // Unbound target is skipped
  gl.texParameteri(gl.TEXTURE_2D, 1, 2);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, 3, 4);
  assert.equal(texCalls.length, 0);

  // Binding TEXTURE_2D_ARRAY allows texParameteri on that target without getParameter()
  const texA = { id: 'a' };
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texA);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, 3, 4);
  assert.deepEqual(texCalls, [[gl.TEXTURE_2D_ARRAY, 3, 4]]);

  // Different texture unit starts unbound
  gl.activeTexture(gl.TEXTURE1);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, 5, 6);
  assert.equal(texCalls.length, 1);

  // Switching back to TEXTURE0 still sees texA until deleted
  gl.activeTexture(gl.TEXTURE0);
  gl.deleteTexture(texA);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, 7, 8);
  assert.equal(texCalls.length, 1);

  assert.equal(getParameterCalls, 0);
});

test('M17: ejs-loader skips en-US localization fetch by default and fetches explicit non-English locales', async () => {
  const runLoader = async ({ locale, ejsLanguage, disableAutoLang } = {}) => {
    const fetched = [];
    let constructedConfig = null;
    const assets = [];
    const head = {
      querySelector: () => null,
      querySelectorAll: () => assets,
      appendChild(el) {
        assets.push(el);
        queueMicrotask(() => el.onload?.());
      },
    };
    const ctx = {
      Intl: {
        DateTimeFormat: () => ({ resolvedOptions: () => ({ locale }) }),
      },
      URL,
      Event: class {
        constructor(type) {
          this.type = type;
        }
      },
      CustomEvent: class {
        constructor(type) {
          this.type = type;
        }
      },
      console: { log() {}, warn() {}, error() {} },
      document: {
        currentScript: { src: 'https://example.test/static/ejs-loader.js', dispatchEvent() {} },
        head,
        createElement: () => ({ dataset: {}, remove() {} }),
      },
      EmulatorJS: class {
        constructor(_player, config) {
          constructedConfig = config;
        }
        on() {}
      },
      EJS_player: '#game',
      fetch: async (url) => {
        fetched.push(url);
        return { text: async () => '{"ok":true}' };
      },
      dispatchEvent() {},
    };
    ctx.window = ctx;
    if (ejsLanguage !== undefined) ctx.EJS_language = ejsLanguage;
    if (disableAutoLang !== undefined) ctx.EJS_disableAutoLang = disableAutoLang;

    vm.runInNewContext(ejsLoaderSrc, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { fetched, config: constructedConfig };
  };

  const enDefault = await runLoader({ locale: 'en-US' });
  assert.deepEqual(enDefault.fetched, []);
  assert.equal(enDefault.config.language, undefined);

  const esExplicit = await runLoader({ locale: 'en-US', ejsLanguage: 'es' });
  assert.deepEqual(esExplicit.fetched, ['/static/localization/es.json']);
  assert.equal(esExplicit.config.language, 'es');

  const frDisabled = await runLoader({ locale: 'fr-FR', disableAutoLang: true });
  assert.deepEqual(frDisabled.fetched, []);
});

test('api-sandbox wraps navigator.wakeLock.request so denied permission settles to a no-op sentinel', async () => {
  const bootWithWakeLock = (requestImpl) => {
    const nav = { wakeLock: { request: requestImpl } };
    class HTMLCanvasElement {}
    HTMLCanvasElement.prototype.getContext = () => null;
    vm.runInNewContext(apiSandboxSrc, {
      window: { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} },
      performance: { now: () => 0 },
      navigator: nav,
      Navigator: { prototype: { getGamepads: () => [] } },
      HTMLCanvasElement,
      Map,
      Promise,
    });
    return nav.wakeLock;
  };

  const denied = bootWithWakeLock(() => Promise.reject(new Error('Wake Lock permission request denied')));
  const sentinel = await denied.request('screen');
  assert.equal(sentinel.released, true);
  await sentinel.release();

  const syncThrow = bootWithWakeLock(() => {
    throw new Error('blocked');
  });
  const sentinel2 = await syncThrow.request('screen');
  assert.equal(sentinel2.released, true);

  const realSentinel = { released: false, release: async () => {} };
  const allowed = bootWithWakeLock(() => Promise.resolve(realSentinel));
  assert.equal(await allowed.request('screen'), realSentinel);
});
