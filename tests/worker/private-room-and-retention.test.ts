import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from '../../shared/zod-jitless.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import type { SqlRow, SqlValue } from '../../worker/src/do/do-schema.ts';
import { toSqliteUtc } from '../../worker/src/http/observability-schemas.ts';
import { createDefaultRouteLimiters, resetIsolateRateLimitersForTest } from '../../worker/src/http/rate-limit.ts';
import { maybeRewriteOgHtml } from '../../worker/src/http/v2-og-rewriter.ts';
import { createLocalWorkerHarness, resetIsolateCachesForTest } from '../../worker/src/http/worker-bindings.ts';
import { createWorkerApp } from '../../worker/src/index.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const SEC = 'priv-ret-signing-secret-32-bytes-minimum!!';
const SHA = 'a'.repeat(64);
const NOW = 1_797_000_000_000;
const B = 'https://w.test';
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 2, 1, 1, 17, 0, 0xff, 0xd9]);
const TokS = z.object({ reconnectToken: z.string() });
const RowS = z.object({ v: z.union([z.string(), z.number()]) });
type Extra = { listed: boolean; hasPassword?: boolean; password?: string; captureAllowed?: boolean };

it('auth-gates private GET /matches, hides private OG behind miss guard, and upserts standalone retention', async () => {
  resetIsolateCachesForTest();
  resetIsolateRateLimitersForTest();
  const sqlite = new DatabaseSync(':memory:');
  const dir = resolve(fileURLToPath(new URL('../../', import.meta.url)), 'server/migrations');
  for (const f of readdirSync(dir).sort()) if (f.endsWith('.sql')) sqlite.exec(readFileSync(resolve(dir, f), 'utf8'));
  const stmt = (sql: string, p: readonly SqlValue[] = []): D1PreparedStatementLike => ({
    bind: (...next) => stmt(sql, next),
    // SAFETY: SqlValue members match node:sqlite SQLOutputValue parameter primitives.
    run: async () => (sqlite.prepare(sql).run(...(p as readonly SQLOutputValue[])), { success: true }),
    // SAFETY: D1 test schema queries return rows composed strictly of SqlValue columns.
    all: async () => ({ results: sqlite.prepare(sql).all(...(p as readonly SQLOutputValue[])) as SqlRow[] }),
  });
  const db: D1DatabaseLike = { prepare: stmt };
  const h = createLocalWorkerHarness(SEC, { nowMs: () => NOW });
  const html = new Response('<html><head></head></html>', { headers: { 'Content-Type': 'text/html' } });
  const sfuBroker = new SfuCredentialBroker({ cfRealtimeEndpoint: 'https://sfu.test/v1', signingSecret: SEC });
  const [rooms, lobby, krecBucket, nowMs] = [h.roomAdapter, h.lobbyAdapter, h.krecBucket, () => NOW];
  const app = createWorkerApp({
    tokenSigningSecret: SEC,
    ipHashSalt: SEC,
    adminKey: SEC,
    isProd: false,
    nowMs,
    rooms,
    lobby,
    db,
    krecBucket,
    assetsFetcher: async () => html.clone(),
    sfuBroker,
  });
  const post = (p: string, body: string, tok?: string) => {
    const headers = new Headers({ 'content-type': 'application/json' });
    if (tok) headers.set('authorization', `Bearer ${tok}`);
    return app.request(`${B}${p}`, { method: 'POST', headers, body });
  };
  const join = async (id: string, extra: Extra, start = false) => {
    const createBody = JSON.stringify({ roomId: id, roomName: id, mode: 'rollback', ...extra });
    assert.equal((await post('/api/v2/rooms', createBody)).status, 201);
    const ctrl = h.rooms.get(id)!;
    const pw = extra.password ? `,"password":${JSON.stringify(extra.password)}` : '';
    const jStr = (pid: string) =>
      `{"type":"join","wireVersion":2,"pid":"${pid}","name":"${pid}","role":"player","sfuOnlyPreferred":false,"capabilities":[],"trainingConsent":"consented"${pw}}`;
    const tok = TokS.parse((await ctrl.handleWsMessage('c0', jStr('p0'))).reply).reconnectToken;
    if (start) {
      await ctrl.handleWsMessage('c1', jStr('p1'));
      const rr = `{"type":"rom-ready","ready":true,"sha256":"${SHA}"}`;
      await ctrl.handleWsMessage('c0', rr);
      await ctrl.handleWsMessage('c1', rr);
      const sa = `{"type":"start-attempt","mode":"rollback","delay":2,"romSha256":"${SHA}","sessionSaveHash":null}`;
      assert.equal((await ctrl.handleWsMessage('c0', sa)).ok, true);
    }
    return tok;
  };
  const pwTok = await join('PWRM01', { listed: true, hasPassword: true, password: 'pw' });
  const ulTok = await join('ULRM01', { listed: false });
  const pubTok = await join('PUBR01', { listed: true, captureAllowed: true }, true);
  for (const [id, tok] of [
    ['PWRM01', pwTok],
    ['ULRM01', ulTok],
  ] as const) {
    const u = `${B}/api/v2/rooms/${id}/matches`;
    assert.equal((await app.request(u)).status, 401);
    assert.equal((await app.request(u, { headers: { authorization: 'Bearer bad' } })).status, 401);
    assert.equal((await app.request(u, { headers: { authorization: `Bearer ${pubTok}` } })).status, 403);
    assert.equal((await app.request(u, { headers: { authorization: `Bearer ${tok}` } })).status, 200);
  }
  assert.equal((await app.request(`${B}/api/v2/rooms/PUBR01/matches`)).status, 200);
  await krecBucket.put('og-previews/PWRM01.jpg', JPG);
  const ogHdr = { headers: { 'x-forwarded-for': '10.0.0.1' } };
  const pwOg = await (await app.request(`${B}/join?room=PWRM01`, ogHdr)).text();
  const missOg = await (await app.request(`${B}/join?room=NONE01`, ogHdr)).text();
  assert.equal(pwOg.replaceAll('PWRM01', 'R'), missOg.replaceAll('NONE01', 'R'));
  assert.ok(pwOg.includes('og:title" content="kaillera-next"') && !pwOg.includes('PWRM01 is waiting'));
  let calls = 0;
  const lim = {
    routeLimiters: createDefaultRouteLimiters(),
    nowMs: () => 1_000,
    rooms: { getRoomView: async () => ((calls += 1), null) },
  };
  for (let i = 0; i < 6; i += 1)
    await maybeRewriteOgHtml('GET', new URL(`${B}/join?room=MS000${i}`), html.clone(), lim, new Headers());
  assert.equal(calls, 5);
  const insEv = sqlite.prepare('INSERT INTO client_events (type, meta, room, slot, created_at) VALUES (?, ?, ?, 0, ?)');
  const oldTs = toSqliteUtc(NOW - 8 * 86_400_000);
  insEv.run('old', null, 'PUBR01', oldTs);
  insEv.run('keep', '{"match_id":"PUBR01-1"}', 'PUBR01', oldTs);
  const c = (u: string, b: string) => post(`/api/v2/observability/${u}`, b, pubTok);
  const ce = await c('client-events', '{"roomId":"PUBR01","events":[{"type":"info","matchId":"PUBR01-1-CE"}]}');
  const mm = await c('match-metrics', '{"roomId":"PUBR01","matchId":"PUBR01-1-MM","attemptId":1}');
  const ssU = `${B}/api/v2/observability/screenshots?roomId=PUBR01&matchId=PUBR01-1-SS&attemptId=1&frame=1&reason=desync`;
  const ssHdr = { authorization: `Bearer ${pubTok}`, 'content-type': 'image/jpeg' };
  const ss = await app.request(ssU, { method: 'POST', headers: ssHdr, body: JPG });
  assert.deepEqual([ce.status, mm.status, ss.status], [201, 200, 201]);
  const q = (sql: string, arg: string) => RowS.parse(sqlite.prepare(sql).get(arg)).v;
  const tier = (id: string) => q('SELECT tier AS v FROM match_retention WHERE match_id = ?', id);
  const cnt = (t: string) => q('SELECT COUNT(*) AS v FROM client_events WHERE type = ?', t);
  const got = [tier('PUBR01-1-CE'), tier('PUBR01-1-MM'), tier('PUBR01-1-SS'), cnt('old'), cnt('keep')];
  assert.deepEqual(got, ['normal', 'normal', 'normal', 0, 1]);
});
