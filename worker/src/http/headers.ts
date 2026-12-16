/**
 * D3 & D17 Security Headers, COOP/COEP Isolation, and Strict CSP for `run_worker_first`.
 *
 * - `/play.html`, `/demo.html`, `/v2/*`, and worker scripts receive:
 *     `Cross-Origin-Opener-Policy: same-origin`
 *     `Cross-Origin-Embedder-Policy: require-corp`
 *     `Cross-Origin-Resource-Policy: same-origin`
 *     Strict CSP WITHOUT `'unsafe-eval'` or `'unsafe-inline'` (`'wasm-unsafe-eval'` only)
 * - Landing `/`, `/join`, `/privacy` stay FREE of COEP so OG crawlers & embeds work cleanly.
 */
const ISOLATED_EXACT_PATHS = new Set(['/play', '/play.html', '/demo', '/demo.html']);
const ISOLATED_PREFIXES = ['/play/', '/demo/', '/v2/', '/workers/', '/core/', '/audio/'];

export const STRICT_V2_PLAY_CSP =
  "default-src 'self'; " +
  "script-src 'self' 'wasm-unsafe-eval'; " +
  "worker-src 'self' blob:; " +
  "style-src 'self'; " +
  "connect-src 'self' wss: https:; " +
  "img-src 'self' blob: data:; " +
  "media-src 'self' blob:; " +
  "font-src 'self'; " +
  "object-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'self'; " +
  "frame-ancestors 'self'";

/* Strict landing CSP: landing-v2.html, join-v2.html, and privacy.html have zero inline scripts or styles. */
export const LANDING_PAGE_CSP =
  "default-src 'self'; " +
  "script-src 'self'; " +
  "style-src 'self'; " +
  "connect-src 'self'; " +
  "img-src 'self' data:; " +
  "font-src 'self'; " +
  'frame-src https://www.youtube-nocookie.com; ' +
  "object-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'self'; " +
  "frame-ancestors 'self'";

const NO_STORE_API_PREFIXES = ['/api/', '/admin/api/'] as const;
const NO_STORE_API_EXACT = new Set(['/list', '/health']);

export function isNoStoreApiPath(pathname: string): boolean {
  return NO_STORE_API_EXACT.has(pathname) || NO_STORE_API_PREFIXES.some((p) => pathname.startsWith(p));
}

export function needsCrossOriginIsolation(pathname: string): boolean {
  if (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/join' ||
    pathname === '/join.html' ||
    pathname.startsWith('/join/') ||
    pathname === '/privacy' ||
    pathname === '/privacy.html' ||
    pathname.startsWith('/privacy/')
  ) {
    return false;
  }
  if (ISOLATED_EXACT_PATHS.has(pathname)) {
    return true;
  }
  return ISOLATED_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export interface SecurityResponseHeaders {
  'X-Content-Type-Options': string;
  'X-Frame-Options': string;
  'Referrer-Policy': string;
  'Strict-Transport-Security': string;
  'Permissions-Policy': string;
  'Cross-Origin-Opener-Policy'?: string;
  'Cross-Origin-Embedder-Policy'?: string;
  'Cross-Origin-Resource-Policy'?: string;
  'Content-Security-Policy'?: string;
  'Cache-Control'?: string;
}

export function buildResponseHeaders(pathname: string, isHtmlPage: boolean): SecurityResponseHeaders {
  const headers: SecurityResponseHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };

  if (needsCrossOriginIsolation(pathname)) {
    headers['Cross-Origin-Opener-Policy'] = 'same-origin';
    headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
    headers['Cross-Origin-Resource-Policy'] = 'same-origin';
    if (isHtmlPage || pathname.startsWith('/workers/')) {
      headers['Content-Security-Policy'] = STRICT_V2_PLAY_CSP;
    }
    if (isHtmlPage) {
      headers['Cache-Control'] = 'no-store';
    }
  } else if (isHtmlPage) {
    headers['Content-Security-Policy'] = LANDING_PAGE_CSP;
    headers['Cache-Control'] = 'no-store';
  }

  return headers;
}
