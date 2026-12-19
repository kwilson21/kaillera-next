/**
 * Zero-dependency Cross-Origin Isolation (COOP/COEP/CORP) Service Worker fallback.
 *
 * Activates only when a static host (e.g. GitHub Pages) cannot send native HTTP
 * COOP/COEP headers required for `SharedArrayBuffer`. Never modifies cross-origin
 * responses (e.g. API requests to `api.kaillera-next.thesuperhuman.us`).
 */

interface CoiExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface CoiFetchEvent extends Event {
  readonly request: Request;
  respondWith(response: Promise<Response> | Response): void;
}

interface CoiClients {
  claim(): Promise<void>;
}

interface CoiSwScope {
  readonly location: { readonly origin: string };
  readonly clients?: CoiClients;
  readonly skipWaiting?: () => Promise<void>;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

function isExtendableEvent(event: Event): event is CoiExtendableEvent {
  return 'waitUntil' in event && typeof event.waitUntil === 'function';
}

function isFetchEvent(event: Event): event is CoiFetchEvent {
  return 'respondWith' in event && typeof event.respondWith === 'function' && 'request' in event;
}

const COI_EXACT_PATHS = new Set([
  '/play',
  '/play.html',
  '/play/',
  '/play/index.html',
  '/demo',
  '/demo.html',
  '/demo/',
  '/demo/index.html',
]);
const COI_PREFIXES = ['/workers/', '/core/', '/audio/'] as const;

export function needsCoiHeaders(pathname: string): boolean {
  if (COI_EXACT_PATHS.has(pathname)) return true;
  return COI_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export async function handleCoiFetch(
  request: Request,
  scopeOrigin: string,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
    return fetchImpl(request);
  }
  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return fetchImpl(request);
  }
  if (requestUrl.origin !== scopeOrigin || !needsCoiHeaders(requestUrl.pathname)) {
    return fetchImpl(request);
  }
  const response = await fetchImpl(request);
  if (
    response.status === 0 ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304 ||
    response.redirected ||
    response.type === 'opaque' ||
    response.type === 'opaqueredirect'
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const sw: CoiSwScope = globalThis;
if (
  typeof sw.addEventListener === 'function' &&
  typeof sw.skipWaiting === 'function' &&
  sw.clients &&
  typeof sw.clients.claim === 'function'
) {
  const skipWaiting = sw.skipWaiting.bind(sw);
  const clients = sw.clients;
  sw.addEventListener('install', () => {
    void skipWaiting();
  });
  sw.addEventListener('activate', (event: Event) => {
    if (isExtendableEvent(event)) event.waitUntil(clients.claim());
  });
  sw.addEventListener('fetch', (event: Event) => {
    if (isFetchEvent(event)) {
      event.respondWith(handleCoiFetch(event.request, sw.location.origin, globalThis.fetch.bind(globalThis)));
    }
  });
}
