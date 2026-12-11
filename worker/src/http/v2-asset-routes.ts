import type { Hono } from 'hono';

const HTML_REWRITES = new Map<string, string>([
  ['/', '/landing/landing-v2.html'],
  ['/index.html', '/landing/landing-v2.html'],
  ['/privacy', '/privacy.html'],
  ['/privacy/', '/privacy.html'],
  ['/join', '/join.html'],
  ['/join/', '/join.html'],
  ['/play', '/play/play-v2.html'],
  ['/play/', '/play/play-v2.html'],
  ['/play.html', '/play/play-v2.html'],
  ['/demo', '/demo/lab.html'],
  ['/demo/', '/demo/lab.html'],
  ['/demo.html', '/demo/lab.html'],
  ['/admin', '/admin/admin-v2.html'],
  ['/admin/', '/admin/admin-v2.html'],
]);

export function registerV2AssetRoutes(app: Hono, assetsFetcher?: (request: Request) => Promise<Response>): void {
  app.all('*', async (c) => {
    if (!assetsFetcher || (c.req.method !== 'GET' && c.req.method !== 'HEAD')) {
      return c.json({ error: 'Not found' }, 404);
    }
    const url = new URL(c.req.url);
    const rewritten = HTML_REWRITES.get(url.pathname);
    if (rewritten) {
      url.pathname = rewritten;
      return assetsFetcher(new Request(url.toString(), c.req.raw));
    }
    return assetsFetcher(c.req.raw);
  });
}
