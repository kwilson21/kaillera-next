import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const apiSandboxSrc = readFileSync(new URL('../web/static/api-sandbox.js', import.meta.url), 'utf8');
const ejsLoaderSrc = readFileSync(new URL('../web/static/ejs-loader.js', import.meta.url), 'utf8');
const playSrc = readFileSync(new URL('../web/static/play.js', import.meta.url), 'utf8');
const fflateSrc = readFileSync(new URL('../web/static/vendor/fflate.min.js', import.meta.url), 'utf8');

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

const loadExtractRomFromZip = ({ romMaxSize = 128 * 1024 * 1024, useMessageChannel = true } = {}) => {
  const start = playSrc.indexOf('const _ROM_ZIP_EXTS =');
  const end = playSrc.indexOf('const hashArrayBuffer =', start);
  assert.ok(start > 0 && end > start, 'extractRomFromZip block should exist in play.js');
  const snippet = playSrc.slice(start, end);

  const ctx = {
    ROM_MAX_SIZE: romMaxSize,
    MessageChannel: useMessageChannel ? globalThis.MessageChannel : undefined,
    setTimeout,
    Uint8Array,
    Promise,
    Error,
    Math,
  };
  ctx.self = ctx;
  ctx.window = ctx;
  vm.runInNewContext(fflateSrc, ctx);
  const extract = vm.runInNewContext(`${snippet}\nextractRomFromZip;`, ctx);
  return { extract, fflate: ctx.fflate };
};

test('M18: extractRomFromZip skips macOS __MACOSX/._ metadata and 0-byte entries and extracts real ROM', async () => {
  const { extract, fflate } = loadExtractRomFromZip();
  const realBytes = new Uint8Array([0x80, 0x37, 0x12, 0x40, 0xde, 0xad, 0xbe, 0xef]);
  const appleDouble = new Uint8Array([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]);
  const zipBytes = fflate.zipSync({
    '__MACOSX/._Smash.z64': appleDouble,
    '._RootDotUnderscore.n64': appleDouble,
    'nested/__MACOSX/._Nested.v64': appleDouble,
    'empty-placeholder.z64': new Uint8Array(0),
    'roms/Smash.z64': realBytes,
  });

  const result = await extract(zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength));
  assert.ok(result, 'expected real ROM to be extracted');
  assert.equal(result.name, 'Smash.z64');
  assert.deepEqual(Array.from(result.data), Array.from(realBytes));
});

test('M18: extractRomFromZip recovers when a 0-byte entry has unknown originalSize and works without MessageChannel', async () => {
  const { extract, fflate } = loadExtractRomFromZip({ useMessageChannel: false });
  const realBytes = new Uint8Array([0x80, 0x37, 0x12, 0x40, 1, 2, 3, 4]);
  // Wrap Unzip so the first matching entry has undefined originalSize and delivers 0 bytes on final.
  const origUnzip = fflate.Unzip;
  fflate.Unzip = class extends origUnzip {
    constructor(cb) {
      super((file) => {
        if (file.name === 'zero-unknown.z64') {
          cb({
            name: file.name,
            originalSize: undefined,
            start() {
              this.ondata?.(null, new Uint8Array(0), true);
            },
          });
          return;
        }
        cb(file);
      });
    }
  };
  const zipBytes = fflate.zipSync({
    'zero-unknown.z64': new Uint8Array(0),
    'real.z64': realBytes,
  });
  const result = await extract(zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength));
  assert.ok(result);
  assert.equal(result.name, 'real.z64');
  assert.deepEqual(Array.from(result.data), Array.from(realBytes));
});

test('M18: extractRomFromZip uses 32 KB slices and rejects oversized entries before full allocation', async () => {
  const { extract, fflate } = loadExtractRomFromZip({ romMaxSize: 64 * 1024 });
  const big = new Uint8Array(256 * 1024); // highly compressible zeros
  const zipBytes = fflate.zipSync({ 'bomb.z64': big });
  await assert.rejects(
    () => extract(zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength)),
    /exceeds .* limit/,
  );
});
