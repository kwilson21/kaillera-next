import type { Hono } from 'hono';
import { maybeRewriteOgHtml, type V2AssetRouteDeps } from './v2-og-rewriter.ts';

export type {
  HtmlRewriterElement,
  HtmlRewriterHandler,
  HtmlRewriterLike,
  R2BucketWithHead,
  V2AssetRouteDeps,
} from './v2-og-rewriter.ts';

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
  ['/error', '/static/error-v2.html'],
  ['/error.html', '/static/error-v2.html'],
]);

export function registerV2AssetRoutes(
  app: Hono,
  depsOrFetcher?: V2AssetRouteDeps | ((request: Request) => Promise<Response>),
): void {
  const deps: V2AssetRouteDeps =
    typeof depsOrFetcher === 'function' ? { assetsFetcher: depsOrFetcher } : (depsOrFetcher ?? {});

  app.all('*', async (c) => {
    if (!deps.assetsFetcher || (c.req.method !== 'GET' && c.req.method !== 'HEAD')) {
      return c.json({ error: 'Not found' }, 404);
    }
    const requestUrl = new URL(c.req.url);
    const rewritten = HTML_REWRITES.get(requestUrl.pathname);
    const res = rewritten
      ? await deps.assetsFetcher(
          new Request(new URL(`${rewritten}${requestUrl.search}`, requestUrl.origin).toString(), c.req.raw),
        )
      : await deps.assetsFetcher(c.req.raw);
    return maybeRewriteOgHtml(c.req.method, requestUrl, res, deps, c.req.raw.headers);
  });
}
