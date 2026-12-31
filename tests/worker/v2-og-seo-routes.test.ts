import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { LobbyListItemSchema, RoomViewSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import * as AR from '../../worker/src/http/v2-asset-routes.ts';
import { registerV2SeoRoutes } from '../../worker/src/http/v2-seo-routes.ts';
import { createInMemoryR2Bucket } from '../../worker/src/http/worker-bindings.ts';

const B = 'https://kaillera.test';
const HTML =
  '<!doctype html><html><head><meta property="og:title" content="stale" /><meta name="twitter:card" content="summary" /></head><body>ok</body></html>';
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const seat = (i: number, n: string | null) =>
  `{"slot":${i},"pid":${n ? '"p1"' : 'null'},"name":${JSON.stringify(n)},"seatGeneration":${n ? 1 : 0},"connected":${Boolean(n)},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":${Boolean(n)},"sealedAtFrame":null}`;
const mkView = (
  id: string,
  n: string,
  listed = true,
  hasPassword = false,
  captureAllowed = true,
  st = 'playing',
): RoomView =>
  RoomViewSchema.parse(
    JSON.parse(
      `{"roomId":"${id}","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":${listed},"hasPassword":${hasPassword},"captureAllowed":${captureAllowed},"roomOwnerId":"p1","matchHostSlot":0,"attemptId":1,"delay":0,"gameId":"ssb64","romSha256":null,"sessionSaveHash":null,"spectatorCount":0,"state":"${st}","seats":[${seat(0, n)},${seat(1, null)},${seat(2, null)},${seat(3, null)}]}`,
    ),
  );
const fetchAsset = (miss?: boolean) => async (req: Request) => {
  const p = new URL(req.url).pathname;
  if (p === '/static/favicon.svg') return new Response(miss ? 'x' : '<svg/>', { status: miss ? 404 : 200 });
  if (p === '/static/apple-touch-icon.png') return new Response(miss ? 'x' : 'P', { status: miss ? 404 : 200 });
  if (p === '/static/app.js') return new Response('1;', { headers: { 'Content-Type': 'text/javascript' } });
  if (p === '/missing-page') return new Response('no', { status: 404 });
  return new Response(HTML, { headers: { 'Content-Type': 'text/html', 'Content-Length': `${HTML.length}` } });
};
type O = { noB?: boolean; b?: AR.R2BucketWithHead; m?: boolean; lf?: string | null; rw?: () => AR.HtmlRewriterLike };
function mkApp(o: O = {}) {
  const [app, views, mem] = [new Hono(), new Map<string, RoomView>(), createInMemoryR2Bucket()];
  const assetsFetcher = fetchAsset(o.m);
  const lj = `{"room_name":"O","room_code":"OG1234","game_id":"ssb64","host_name":"A","player_count":1,"max_players":4,"status":"playing","has_password":false,"listed":true,"frame_url":${JSON.stringify(o.lf ?? null)}}`;
  const getList = async () => (o.lf === undefined ? [] : [LobbyListItemSchema.parse(JSON.parse(lj))]);
  registerV2SeoRoutes(app, { assetsFetcher });
  const ogPreviewsBucket = o.b ?? (o.noB ? undefined : mem);
  const rooms = { getRoomView: async (id: string) => views.get(id) ?? null };
  const deps: AR.V2AssetRouteDeps = { assetsFetcher, rooms, lobby: { getList }, ogPreviewsBucket };
  return (AR.registerV2AssetRoutes(app, { ...deps, htmlRewriterFactory: o.rw }), { app, views, bucket: mem });
}
const body = async (app: Hono, p: string, method = 'GET') => (await app.request(`${B}${p}`, { method })).text();

describe('V2 OG tag rewriter and SEO/icon routes', () => {
  it('rewrites OG tags on / and /index.html with absolute home.png and deletes Content-Length', async () => {
    const { app } = mkApp();
    for (const p of ['/', '/index.html']) {
      const res = await app.request(`${B}${p}`);
      const h = await res.text();
      assert.ok(res.status === 200 && res.headers.get('content-length') === null);
      assert.ok(!h.includes('content="stale"') && h.includes('og:title" content="kaillera-next"'));
      assert.ok(h.includes(`og:image" content="${B}/static/og/home.png"`) && h.includes(`og:url" content="${B}/"`));
      assert.ok(h.includes('twitter:card" content="summary_large_image"'));
    }
  });
  it('injects live og.jpg, escaped host/game title, and masks passworded/unlisted/closed rooms', async () => {
    const { app, views, bucket } = mkApp();
    views.set('OG1234', mkView('OG1234', '"A"<&>'));
    views.set('PW1234', mkView('PW1234', 'SecretHost', false, true, false));
    views.set('UN9999', mkView('UN9999', 'Bob', false, false, true));
    views.set('CL8888', mkView('CL8888', 'ClosedHost', true, false, true, 'closed'));
    views.set('DL1111', mkView('DL1111', '$`</head>$& $$'));
    for (const id of ['OG1234', 'PW1234', 'UN9999', 'CL8888']) await bucket.put(`og-previews/${id}.jpg`, JPG);
    const j = await body(app, '/join?room=OG1234&spectate=1');
    const p = await body(app, '/play/play-v2.html?room=OG1234');
    const pw = await body(app, '/join?room=PW1234');
    const [un, cl] = [await body(app, '/join?room=UN9999'), await body(app, '/join?room=CL8888')];
    const dl = await body(app, '/join?room=DL1111');
    assert.ok(j.includes('Come watch! &quot;A&quot;&lt;&amp;&gt; is playing · Super Smash Bros.'));
    assert.ok(j.includes(`${B}/api/v2/rooms/OG1234/og.jpg`) && j.includes(`${B}/join?room=OG1234&amp;spectate=1`));
    assert.ok(p.includes('Ready to fight? &quot;A&quot;&lt;&amp;&gt; is waiting · Super Smash Bros.'));
    assert.ok(p.includes(`${B}/play?room=OG1234`));
    assert.ok(pw.includes('og:title" content="kaillera-next"') && pw.includes(`${B}/static/og/home.png`));
    assert.ok(!pw.includes('PW1234 is waiting') && !pw.includes('SecretHost') && !pw.includes('Super Smash Bros.'));
    for (const x of [un, cl]) assert.ok(x.includes('og:title" content="kaillera-next"') && !x.includes('Super Smash'));
    assert.ok(un.includes('/static/og/home.png') && !un.includes('Bob'));
    assert.ok(cl.includes('/static/og/home.png') && !cl.includes('ClosedHost'));
    assert.ok(dl.includes('Ready to fight? $`&lt;/head&gt;$&amp; $$ is waiting'));
    assert.equal((dl.match(/<\/head>/gi) ?? []).length, 1);
  });
  it('prefers R2 head(), cancels get() streams, and falls back to lobby ONLY when bucket absent', async () => {
    let [heads, cancelled] = [0, false];
    const h = mkApp({ b: { head: async () => ((heads += 1), { size: 42 }), get: async () => null } });
    h.views.set('OG1234', mkView('OG1234', 'Alice'));
    assert.ok((await body(h.app, '/join?room=OG1234')).includes('/og.jpg') && heads === 1);
    const b = { get: async () => ({ size: 42, body: { cancel: async () => void (cancelled = true) } }) };
    const g = mkApp({ b });
    g.views.set('OG1234', mkView('OG1234', 'Alice'));
    await body(g.app, '/join?room=OG1234');
    assert.equal(cancelled, true);
    for (const noB of [false, true]) {
      const x = mkApp({ noB, lf: '/room/OG1234/frame.jpg?t=1' });
      x.views.set('OG1234', mkView('OG1234', 'Alice'));
      assert.ok((await body(x.app, '/join?room=OG1234')).includes(noB ? '/og.jpg' : '/static/og/cards/ssb64-play.jpg'));
    }
  });
  it('supports htmlRewriterFactory seam, leaves HEAD/non-HTML//privacy//missing safe, and serves SEO/icon routes', async () => {
    let [calls, appended] = [0, ''];
    const rw = (): AR.HtmlRewriterLike => {
      calls += 1;
      const hs: Array<{ s: string; h: AR.HtmlRewriterHandler }> = [];
      const ins: AR.HtmlRewriterLike = {
        on: (s, h) => (hs.push({ s, h }), ins),
        transform: (r) => (hs.forEach((x) => x.h.element({ remove: () => {}, append: (c) => void (appended = c) })), r),
      };
      return ins;
    };
    const { app } = mkApp({ rw });
    assert.ok((await body(app, '/join?room=OG1234', 'HEAD')) === '' && calls + 0 === 0);
    assert.equal((await app.request(`${B}/join?room=../bad`)).headers.get('content-length'), null);
    assert.ok(calls === 1 && appended.includes(`content="${B}/join"`));
    assert.ok((await body(app, '/privacy')) === HTML && (await body(app, '/static/app.js')) === '1;');
    assert.equal((await app.request(`${B}/missing-page`)).status, 404);
    const rb = await app.request(`${B}/robots.txt`);
    const txt = (assert.equal(rb.headers.get('cache-control'), 'public, max-age=3600'), await rb.text());
    for (const s of ['Allow: /', 'Allow: /api/v2/rooms/*/og.jpg', 'Disallow: /play', 'Disallow: /api/'])
      assert.ok(txt.includes(s));
    assert.ok(txt.includes(`Sitemap: ${B}/sitemap.xml`) && !txt.includes('Disallow: /join'));
    for (const p of ['/robots.txt', '/sitemap.xml', '/favicon.ico', '/apple-touch-icon.png'])
      assert.equal(await body(app, p, 'HEAD'), '');
    assert.ok((await body(app, '/sitemap.xml')).includes(`<loc>${B}/</loc>`));
    assert.equal((await app.request(`${B}/favicon.ico`)).headers.get('content-type'), 'image/svg+xml');
    assert.equal((await app.request(`${B}/apple-touch-icon.png`)).headers.get('content-type'), 'image/png');
    const miss = mkApp({ m: true }).app;
    assert.equal((await miss.request(`${B}/favicon.ico`)).headers.get('location'), '/static/favicon.svg');
    assert.equal((await miss.request(`${B}/apple-touch-icon.png`)).status, 302);
  });
  it('resolves Smash Remix 2.0.1 title and serves per-game box-art cards before falling back to home.png', async () => {
    const { app, views } = mkApp();
    views.set('RM2010', {
      ...mkView('RM2010', 'RemixHost'),
      gameId: 'smash-remix',
      romSha256: '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403',
    });
    views.set('RMGEN0', {
      ...mkView('RMGEN0', 'GenericHost'),
      gameId: 'smash-remix',
      romSha256: null,
    });
    views.set('UNK001', {
      ...mkView('UNK001', 'CustomHost'),
      gameId: 'homebrew-64',
      romSha256: null,
    });
    const r201 = await body(app, '/join?room=RM2010');
    const r201Watch = await body(app, '/join?room=RM2010&spectate=1');
    const rSsbWatch = await body(app, '/play?room=RMGEN0&spectate=1');
    const rGen = await body(app, '/join?room=RMGEN0');
    const rUnk = await body(app, '/join?room=UNK001');
    assert.ok(r201.includes('Smash Remix 2.0.1') && !r201.includes('Smash Remix 2.0.0'));
    assert.ok(
      r201.includes(`${B}/static/og/cards/smash-remix-play.jpg`) &&
        r201.includes('content="image/jpeg"') &&
        r201.includes('content="1200"') &&
        r201.includes('content="630"'),
    );
    assert.ok(r201Watch.includes(`${B}/static/og/cards/smash-remix-watch.jpg`));
    assert.ok(rSsbWatch.includes(`${B}/static/og/cards/smash-remix-watch.jpg`));
    assert.ok(rGen.includes('Ready to fight? GenericHost is waiting · Smash Remix') && !rGen.includes('2.0.0'));
    assert.ok(rUnk.includes(`${B}/static/og/home.png`) && rUnk.includes('content="image/png"'));
  });
});
