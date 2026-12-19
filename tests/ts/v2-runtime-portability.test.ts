import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COI_RELOAD_STORAGE_KEY,
  bootIsolatedPage,
  ensureCrossOriginIsolation,
  type CoiRegistrationLike,
  type CoiServiceWorkerContainerLike,
  type CoiStorageLike,
  type CoiWorkerLike,
} from '../../web/site/coi-guard.ts';
import { handleCoiFetch, needsCoiHeaders } from '../../web/site/coi-sw.ts';
import { startVersionGuard } from '../../web/site/version-guard.ts';
import {
  DEFAULT_RUNTIME_CONFIG,
  RuntimeConfigSchema,
  createDeferredRuntimeFetch,
  createRuntimeFetch,
  isBackendApiPath,
  loadRuntimeConfig,
  resolveAbsoluteApiUrl,
  resolveApiUrl,
  resolveWsUrl,
} from '../../web/site/runtime-config.ts';

function createMemoryStorage(): CoiStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

interface FakeSwHandle {
  readonly sw: CoiServiceWorkerContainerLike;
  readonly registered: Array<{ readonly url: string; readonly scope: string | undefined }>;
}

function createFakeSw(
  opts: {
    readonly controller?: CoiWorkerLike | null;
    readonly reg?: CoiRegistrationLike;
    readonly fail?: boolean;
  } = {},
): FakeSwHandle {
  const registered: Array<{ readonly url: string; readonly scope: string | undefined }> = [];
  const controllerListeners = new Set<() => void>();
  const reg: CoiRegistrationLike = opts.reg ?? {
    active: { state: 'activated', addEventListener: () => {}, removeEventListener: () => {} },
    installing: null,
    waiting: null,
  };
  return {
    registered,
    sw: {
      controller: opts.controller ?? null,
      register: async (scriptUrl, options) => {
        if (opts.fail) throw new Error('SW registration blocked');
        registered.push({ url: scriptUrl, scope: options?.scope });
        return reg;
      },
      addEventListener: (_t, fn) => void controllerListeners.add(fn),
      removeEventListener: (_t, fn) => void controllerListeners.delete(fn),
    },
  };
}

describe('v2 runtime config portability', () => {
  it('validates strict RuntimeConfig origins and rejects insecure/path/trailing-slash URLs', () => {
    assert.deepEqual(
      RuntimeConfigSchema.parse({
        activeTarget: 'home-box',
        apiOrigin: 'https://api.kaillera-next.thesuperhuman.us',
        wsOrigin: 'wss://api.kaillera-next.thesuperhuman.us',
        sfuProvider: 'livekit',
      }),
      {
        activeTarget: 'home-box',
        apiOrigin: 'https://api.kaillera-next.thesuperhuman.us',
        wsOrigin: 'wss://api.kaillera-next.thesuperhuman.us',
        sfuProvider: 'livekit',
      },
    );
    assert.equal(
      RuntimeConfigSchema.safeParse({ apiOrigin: 'http://localhost:8787', wsOrigin: 'ws://127.0.0.1:8787' }).success,
      true,
    );
    assert.equal(RuntimeConfigSchema.safeParse({ apiOrigin: 'http://api.example.com' }).success, false);
    assert.equal(RuntimeConfigSchema.safeParse({ apiOrigin: 'https://api.example.com/' }).success, false);
    assert.equal(RuntimeConfigSchema.safeParse({ apiOrigin: 'https://api.example.com/api' }).success, false);
    assert.equal(RuntimeConfigSchema.safeParse({ wsOrigin: 'ws://api.example.com' }).success, false);
    assert.equal(RuntimeConfigSchema.safeParse({ apiOrigin: '', extra: true }).success, false);
  });

  it('loads runtime-config.json safely and fails open to same-origin defaults on error/404/timeout/bad schema', async () => {
    const valid = await loadRuntimeConfig(async () =>
      Response.json({
        activeTarget: 'home-box',
        apiOrigin: 'https://api.kaillera-next.thesuperhuman.us',
      }),
    );
    assert.equal(valid.apiOrigin, 'https://api.kaillera-next.thesuperhuman.us');
    assert.equal(valid.wsOrigin, '');

    assert.deepEqual(
      await loadRuntimeConfig(async () => new Response('missing', { status: 404 })),
      DEFAULT_RUNTIME_CONFIG,
    );
    assert.deepEqual(
      await loadRuntimeConfig(async () => Response.json({ apiOrigin: 'http://evil.example' })),
      DEFAULT_RUNTIME_CONFIG,
    );
    assert.deepEqual(
      await loadRuntimeConfig(async () => new Response('not json', { status: 200 })),
      DEFAULT_RUNTIME_CONFIG,
    );
    const timedOut = await loadRuntimeConfig(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      '/runtime-config.json',
      15,
    );
    assert.deepEqual(timedOut, DEFAULT_RUNTIME_CONFIG);
  });

  it('rewrites only backend API/room/list/health paths and resolves WS origins accurately', async () => {
    assert.equal(isBackendApiPath('/api/v2/rooms'), true);
    assert.equal(isBackendApiPath('/admin/api/stats'), true);
    assert.equal(isBackendApiPath('/room/ABCDE'), true);
    assert.equal(isBackendApiPath('/list?foo=1'), true);
    assert.equal(isBackendApiPath('/health'), true);
    assert.equal(isBackendApiPath('/static/version.json'), false);
    assert.equal(isBackendApiPath('/core/kn_core_webgl2.wasm'), false);
    assert.equal(isBackendApiPath('/runtime-config.json'), false);

    const cfg = { apiOrigin: 'https://api.kaillera-next.thesuperhuman.us', wsOrigin: '' };
    assert.equal(resolveApiUrl('/api/v2/rooms', cfg), 'https://api.kaillera-next.thesuperhuman.us/api/v2/rooms');
    assert.equal(resolveApiUrl('/static/version.json', cfg), '/static/version.json');
    assert.equal(resolveApiUrl('/api/v2/rooms', DEFAULT_RUNTIME_CONFIG), '/api/v2/rooms');
    assert.equal(
      resolveAbsoluteApiUrl('/api/v2/sfu/cf', cfg, 'https://backup.kaillera-next.thesuperhuman.us'),
      'https://api.kaillera-next.thesuperhuman.us/api/v2/sfu/cf',
    );
    assert.equal(
      resolveAbsoluteApiUrl('/api/v2/sfu/cf', DEFAULT_RUNTIME_CONFIG, 'https://kaillera-next.thesuperhuman.us'),
      'https://kaillera-next.thesuperhuman.us/api/v2/sfu/cf',
    );
    assert.equal(
      resolveWsUrl('/api/v2/rooms/ABCD/ws', cfg),
      'wss://api.kaillera-next.thesuperhuman.us/api/v2/rooms/ABCD/ws',
    );
    assert.equal(
      resolveWsUrl('/api/v2/rooms/ABCD/ws', { apiOrigin: 'https://api.example', wsOrigin: 'wss://ws.example' }),
      'wss://ws.example/api/v2/rooms/ABCD/ws',
    );
    assert.equal(
      resolveWsUrl('/api/v2/rooms/ABCD/ws', DEFAULT_RUNTIME_CONFIG, { protocol: 'https:', host: 'kaillera.test' }),
      'wss://kaillera.test/api/v2/rooms/ABCD/ws',
    );

    const seen: string[] = [];
    const baseFetch: typeof fetch = async (input) => {
      seen.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return Response.json({ ok: true });
    };
    const wrapped = createRuntimeFetch(baseFetch, cfg);
    await wrapped('/api/v2/rooms');
    await wrapped('/static/version.json');
    assert.deepEqual(seen, ['https://api.kaillera-next.thesuperhuman.us/api/v2/rooms', '/static/version.json']);

    const deferredSeen: string[] = [];
    const deferredBase: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      deferredSeen.push(url);
      if (url === '/runtime-config.json') return Response.json(cfg);
      return Response.json({ ok: true });
    };
    const noMetaFetch = createDeferredRuntimeFetch(deferredBase);
    await noMetaFetch('/list');
    assert.deepEqual(deferredSeen, ['/list']);
    deferredSeen.length = 0;

    const deferred = createDeferredRuntimeFetch(deferredBase, undefined, '/runtime-config.json');
    await deferred('/static/version.json');
    assert.deepEqual(deferredSeen, ['/static/version.json']);
    await deferred('/list');
    assert.deepEqual(deferredSeen, [
      '/static/version.json',
      '/runtime-config.json',
      'https://api.kaillera-next.thesuperhuman.us/list',
    ]);
  });
});

describe('v2 COI service worker & guard', () => {
  it('is a no-op when crossOriginIsolated is already true and clears reload latch', async () => {
    const storage = createMemoryStorage();
    storage.setItem(COI_RELOAD_STORAGE_KEY, '1');
    const { sw, registered } = createFakeSw();
    let reloaded = false;
    const halted = await ensureCrossOriginIsolation({
      crossOriginIsolated: true,
      isSecureContext: true,
      serviceWorker: sw,
      sessionStorage: storage,
      reload: () => {
        reloaded = true;
      },
    });
    assert.equal(halted, false);
    assert.equal(reloaded, false);
    assert.equal(registered.length, 0);
    assert.equal(storage.getItem(COI_RELOAD_STORAGE_KEY), null);
  });

  it('registers /coi-sw.js once when unisolated and refuses infinite reload loops', async () => {
    const storage = createMemoryStorage();
    const { sw, registered } = createFakeSw();
    let reloads = 0;
    let mounted = 0;
    await bootIsolatedPage(
      () => {
        mounted += 1;
      },
      {
        crossOriginIsolated: false,
        isSecureContext: true,
        serviceWorker: sw,
        sessionStorage: storage,
        reload: () => {
          reloads += 1;
        },
      },
    );
    assert.deepEqual(registered, [{ url: '/coi-sw.js', scope: '/' }]);
    assert.equal(reloads, 1);
    assert.equal(mounted, 0);
    assert.equal(storage.getItem(COI_RELOAD_STORAGE_KEY), '1');

    // Second load still unisolated -> latch stops reload loop and mounts gracefully
    await bootIsolatedPage(
      () => {
        mounted += 1;
      },
      {
        crossOriginIsolated: false,
        isSecureContext: true,
        serviceWorker: sw,
        sessionStorage: storage,
        reload: () => {
          reloads += 1;
        },
      },
    );
    assert.equal(reloads, 1);
    assert.equal(mounted, 1);
  });

  it('handles SW registration errors without blocking page boot', async () => {
    const storage = createMemoryStorage();
    const { sw } = createFakeSw({ fail: true });
    let mounted = false;
    await bootIsolatedPage(
      () => {
        mounted = true;
      },
      {
        crossOriginIsolated: false,
        isSecureContext: true,
        serviceWorker: sw,
        sessionStorage: storage,
      },
    );
    assert.equal(mounted, true);
  });

  it('injects COOP/COEP/CORP only on scoped same-origin non-redirected non-opaque responses', async () => {
    const scopeOrigin = 'https://backup.kaillera-next.thesuperhuman.us';
    assert.equal(needsCoiHeaders('/play.html'), true);
    assert.equal(needsCoiHeaders('/play/index.html'), true);
    assert.equal(needsCoiHeaders('/demo'), true);
    assert.equal(needsCoiHeaders('/demo/index.html'), true);
    assert.equal(needsCoiHeaders('/core/kn_core_webgl2.wasm'), true);
    assert.equal(needsCoiHeaders('/workers/v2-core-worker.js'), true);
    assert.equal(needsCoiHeaders('/audio/sab-worklet-processor.js'), true);
    assert.equal(needsCoiHeaders('/'), false);
    assert.equal(needsCoiHeaders('/index.html'), false);
    assert.equal(needsCoiHeaders('/join.html'), false);
    assert.equal(needsCoiHeaders('/privacy.html'), false);
    assert.equal(needsCoiHeaders('/admin.html'), false);

    const fakeFetch: typeof fetch = async () =>
      new Response('hello', { status: 200, headers: { 'Content-Type': 'text/html' } });

    const sameOriginRes = await handleCoiFetch(new Request(`${scopeOrigin}/play.html`), scopeOrigin, fakeFetch);
    assert.equal(sameOriginRes.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
    assert.equal(sameOriginRes.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
    assert.equal(sameOriginRes.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');

    const landingRes = await handleCoiFetch(new Request(`${scopeOrigin}/`), scopeOrigin, fakeFetch);
    assert.equal(landingRes.headers.get('Cross-Origin-Embedder-Policy'), null);

    const redirectedFetch: typeof fetch = async () => {
      const r = new Response('redir', { status: 200 });
      Object.defineProperty(r, 'redirected', { value: true });
      return r;
    };
    const redirectedRes = await handleCoiFetch(new Request(`${scopeOrigin}/play.html`), scopeOrigin, redirectedFetch);
    assert.equal(redirectedRes.headers.get('Cross-Origin-Embedder-Policy'), null);

    for (const status of [204, 205, 304]) {
      const nullBodyFetch: typeof fetch = async () => new Response(null, { status });
      const res = await handleCoiFetch(new Request(`${scopeOrigin}/play.html`), scopeOrigin, nullBodyFetch);
      assert.equal(res.status, status);
      assert.equal(res.headers.get('Cross-Origin-Embedder-Policy'), null);
    }

    const crossOriginRes = await handleCoiFetch(
      new Request('https://api.kaillera-next.thesuperhuman.us/list'),
      scopeOrigin,
      fakeFetch,
    );
    assert.equal(crossOriginRes.headers.get('Cross-Origin-Embedder-Policy'), null);
  });

  it('refuses reload when sessionStorage is blocked or non-writable', async () => {
    const blockedStorage: CoiStorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('SecurityError');
      },
      removeItem: () => {},
    };
    const { sw } = createFakeSw();
    let reloads = 0;
    const halted = await ensureCrossOriginIsolation({
      crossOriginIsolated: false,
      isSecureContext: true,
      serviceWorker: sw,
      sessionStorage: blockedStorage,
      reload: () => {
        reloads += 1;
      },
    });
    assert.equal(halted, false);
    assert.equal(reloads, 0);
  });

  it('skips reload in version-guard when /api/version responds from a different origin', async () => {
    const prevLocation = globalThis.location;
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: {
        origin: 'https://backup.kaillera-next.thesuperhuman.us',
        href: 'https://backup.kaillera-next.thesuperhuman.us/',
      },
    });
    try {
      let reloads = 0;
      const guard = startVersionGuard({
        doc: {
          querySelector: (sel) => (sel === 'meta[name="kn-asset-version"]' ? { getAttribute: () => '1.0.0' } : null),
        },
        location: {
          href: 'https://backup.kaillera-next.thesuperhuman.us/',
          reload: () => {
            reloads += 1;
          },
        },
        eventTarget: null,
        pollIntervalMs: 60_000,
        reloadDelayMs: 5,
        fetchImpl: async () => {
          const r = Response.json({ version: '2.0.0' });
          Object.defineProperty(r, 'url', { value: 'https://api.kaillera-next.thesuperhuman.us/api/version' });
          return r;
        },
      });
      const action = await guard.checkNow();
      assert.equal(action, 'nothing');
      assert.equal(reloads, 0);
      guard.dispose();
    } finally {
      Object.defineProperty(globalThis, 'location', { configurable: true, value: prevLocation });
    }
  });
});
