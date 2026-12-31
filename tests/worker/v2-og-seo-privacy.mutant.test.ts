import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { RoomViewSchema } from '../../shared/protocol/room-schemas.ts';

const ROOT = new URL('../..', import.meta.url).pathname;
const vj = `{"roomId":"RM3B","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":true,"hasPassword":false,"captureAllowed":true,"roomOwnerId":"p1","matchHostSlot":0,"attemptId":1,"delay":0,"gameId":"ssb64","romSha256":null,"sessionSaveHash":null,"spectatorCount":0,"state":"playing","seats":[${[0, 1, 2, 3].map((i) => `{"slot":${i},"pid":${i ? 'null' : '"p1"'},"name":${i ? 'null' : '"Secret"'},"seatGeneration":${i ? 0 : 1},"connected":${!i},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":${!i},"sealedAtFrame":null}`).join(',')}]}`;
const vPub = RoomViewSchema.parse(JSON.parse(vj));
const vPw = { ...vPub, listed: false, hasPassword: true, captureAllowed: false };

test('K4 OG/SEO privacy mutants fail RED: /list metadata, OG masking/fallback, and SEO routes', async () => {
  let [tmp, seq] = [mkdtempSync(join(tmpdir(), 'kn-og-seo-mut-')), 0];
  const ok = async <T>(rel: string, fn: (m: T) => boolean | Promise<boolean>, f?: string | RegExp, r = '') => {
    const [abs, outfile] = [join(ROOT, 'worker/src', rel), join(tmp, `${++seq}.mjs`)];
    const orig = readFileSync(abs, 'utf8');
    const contents = f ? orig.replace(f, r) : orig;
    if (f) assert.notEqual(contents, orig, `no-op: ${rel}`);
    const bo = { bundle: true, format: 'esm' as const, platform: 'node' as const, logLevel: 'silent' as const };
    await build({ ...bo, stdin: { contents, resolveDir: dirname(abs), loader: 'ts' }, outfile });
    assert.equal(await fn(await import(`file://${outfile}`)), !f, rel);
  };
  try {
    const cL = (m: typeof import('../../worker/src/do/lobby-view-store.ts')) => {
      const [t, st] = [1_700_000_000_000, new m.LobbyViewStore()];
      st.upsertRoom({ view: vPub, roomName: 'R', gameTitle: 'G', nowMs: t, startedAtMs: t });
      const it = (st.noteRoomFrame('RM3B', t + 5000), st.toLobbyListResponse(t + 7000)[0]);
      return it?.started_at === 1_700_000_000 && it.frame_url === '/room/RM3B/frame.jpg?t=1700000005';
    };
    const cR = (m: typeof import('../../worker/src/domain/room-state.ts')) => {
      const d = new m.RoomDomain({ ...vPw, roomId: 'RS1', listed: true, hasPassword: false, nowMs: 100 });
      d.joinPlayer('p1', 'A', 'c1', false, 200);
      d.setRomReady('p1', true, { sha256: 'a'.repeat(64) }, 250);
      d.startAttempt('p1', 'rollback', 0, 'a'.repeat(64), null, 300);
      return (d.endAttempt('p1', d.attemptId, 400), d.state === 'lobby' && d.startedAtMs === null);
    };
    const h = new Response('<html><head></head><body></body></html>', { headers: { 'Content-Type': 'text/html' } });
    const [u, deps] = [new URL('https://t.test/join?room=RM3B'), { rooms: { getRoomView: async () => vPw } }];
    const cO = async (m: typeof import('../../worker/src/http/v2-og-rewriter.ts')) => {
      const b = await (await m.maybeRewriteOgHtml('GET', u, h.clone(), deps)).text();
      return b.includes('https://t.test/static/og/home.png') && !b.includes('Secret') && !b.includes('Super Smash');
    };
    const cS = async (m: typeof import('../../worker/src/http/v2-seo-routes.ts')) => {
      const app = new Hono();
      m.registerV2SeoRoutes(app);
      const g = (p: string) => app.request(`https://t.test${p}`);
      const [a, b, c] = [await g('/robots.txt'), await g('/sitemap.xml'), await g('/favicon.ico')];
      const t = await a.text();
      return t.includes('Allow: /api/v2/rooms/*/og.jpg') && a.status === 200 && b.status === 200 && c.status !== 404;
    };
    const P = ['do/lobby-view-store.ts', 'domain/room-state.ts', 'http/v2-og-rewriter.ts', 'http/v2-seo-routes.ts'];
    await Promise.all([ok(P[0]!, cL), ok(P[1]!, cR), ok(P[2]!, cO), ok(P[3]!, cS)]);
    await ok(P[0]!, cL, 'Math.floor(entry.startedAtMs / 1000)', 'entry.startedAtMs');
    await ok(P[0]!, cL, 'frame_url: frameUrl,', 'frame_url: null,');
    await ok(P[1]!, cR, /this\.state = 'lobby';\s*this\.startedAtMs = null;/, "this.state = 'lobby';");
    await ok(P[2]!, cO, /(\.listed) && !((?:fetched|view)\.hasPassword)/g, '$1 || $2');
    await ok(P[2]!, cO, '${origin}/static/og/home.png', '${origin}/bad.png');
    await ok(P[3]!, cS, "'Allow: /api/v2/rooms/*/og.jpg',", '');
    await ok(P[3]!, cS, /textOrHead\(c, body, 'application\/xml[^)]+\)/, "c.text('no', 404)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
