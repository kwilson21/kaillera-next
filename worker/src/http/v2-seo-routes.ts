import type { Context, Hono } from 'hono';

export interface V2SeoRouteDeps {
  readonly assetsFetcher?: ((request: Request) => Promise<Response>) | undefined;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function textOrHead(c: Context, body: string, contentType: string, cacheControl: string): Response {
  const headers = { 'Content-Type': contentType, 'Cache-Control': cacheControl };
  return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
}

async function serveStaticIcon(
  c: Context,
  assetsFetcher: ((request: Request) => Promise<Response>) | undefined,
  assetPath: string,
  contentType: string,
): Promise<Response> {
  if (assetsFetcher) {
    try {
      const targetUrl = new URL(c.req.url);
      targetUrl.pathname = assetPath;
      targetUrl.search = '';
      const res = await assetsFetcher(new Request(targetUrl.toString(), { method: c.req.method }));
      if (res.ok) {
        if (c.req.method === 'HEAD') {
          void res.body?.cancel?.().catch(() => {});
        }
        return new Response(c.req.method === 'HEAD' ? null : res.body, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=86400',
          },
        });
      }
      void res.body?.cancel?.().catch(() => {});
    } catch {
      // Fall through to 302 redirect when asset lookup fails.
    }
  }
  return new Response(null, { status: 302, headers: { Location: assetPath } });
}

export function registerV2SeoRoutes(app: Hono, deps: V2SeoRouteDeps = {}): void {
  app.on(['GET', 'HEAD'], '/robots.txt', (c) => {
    const origin = new URL(c.req.url).origin;
    const body = [
      'User-agent: *',
      'Allow: /',
      'Allow: /api/v2/rooms/*/og.jpg',
      'Disallow: /play',
      'Disallow: /play.html',
      'Disallow: /demo',
      'Disallow: /demo.html',
      'Disallow: /room/',
      'Disallow: /api/',
      'Disallow: /admin',
      'Disallow: /list',
      'Disallow: /health',
      `Sitemap: ${origin}/sitemap.xml`,
      '',
    ].join('\n');
    return textOrHead(c, body, 'text/plain; charset=utf-8', 'public, max-age=3600');
  });

  app.on(['GET', 'HEAD'], '/sitemap.xml', (c) => {
    const origin = new URL(c.req.url).origin;
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${escapeXml(origin)}/</loc></url></urlset>\n`;
    return textOrHead(c, body, 'application/xml; charset=utf-8', 'public, max-age=3600');
  });

  app.on(['GET', 'HEAD'], '/favicon.ico', (c) =>
    serveStaticIcon(c, deps.assetsFetcher, '/static/favicon.svg', 'image/svg+xml'),
  );

  app.on(['GET', 'HEAD'], '/apple-touch-icon.png', (c) =>
    serveStaticIcon(c, deps.assetsFetcher, '/static/apple-touch-icon.png', 'image/png'),
  );
}
