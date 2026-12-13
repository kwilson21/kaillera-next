import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { Hono } from 'hono';
import * as JM from '../../web/join/join-model.ts';
import * as VG from '../../web/site/version-guard.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../../worker/src/cron/cf-adapters.ts';
import * as DF from '../../worker/src/http/d1-feedback-stats.ts';
import * as SR from '../../worker/src/http/site-routes.ts';
import { createLocalWorkerHarness } from '../../worker/src/http/worker-bindings.ts';

const bo = { bundle: true, format: 'esm' as const, platform: 'node' as const, logLevel: 'silent' as const };
let seq = 0;
async function mut<T>(tmp: string, rel: string, find: string, rep: string): Promise<T> {
  const abs = new URL(`../../${rel}`, import.meta.url).pathname;
  const orig = readFileSync(abs, 'utf8');
  const contents = orig.replace(find, rep);
  assert.notEqual(contents, orig, rel);
  const out = `${tmp}/${++seq}.mjs`;
  await build({ ...bo, stdin: { contents, resolveDir: abs.replace(/\/[^/]+$/, ''), loader: 'ts' }, outfile: out });
  return import(out);
}
const ckSr = async (m: typeof SR): Promise<boolean> => {
  const [app, h, got, k] = [new Hono(), createLocalWorkerHarness('s'.repeat(32)), [''], 's'.repeat(32)];
  const sink = (s: SR.FeedbackSubmission) => void (got[0] = s.roomCode ?? '');
  const d = { tokenSigningSecret: k, ipHashSalt: k, rooms: h.roomAdapter, lobby: h.lobbyAdapter, feedbackSink: sink };
  m.registerSiteRoutes(app, d, () => 1e12);
  const body = JSON.stringify({ category: 'bug', message: 'm', context: { roomCode: 'RM1', b: 'z'.repeat(5000) } });
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' };
  const r = await app.request('https://w.test/api/feedback', { method: 'POST', headers, body });
  return r.status === 201 && got[0] === 'RM1';
};
const ckDf = async (m: typeof DF): Promise<boolean> => {
  const qs: string[] = [];
  const all = async () => ({ results: [] });
  const st: D1PreparedStatementLike = { bind: () => st, all, run: async () => ({ success: true }) };
  const s = '{"id":"1","category":"bug","message":"m","matchId":"M1","receivedAtMs":1}';
  await m.createD1FeedbackSink({ prepare: (q) => (qs.push(q), st) } satisfies D1DatabaseLike)(JSON.parse(s));
  return qs.some((q) => q.includes('UPDATE krec_artifacts'));
};
const ckVg = async (m: typeof VG): Promise<boolean> => {
  let act = '';
  const fetchImpl = (async () => new Response('{"version":"1.0.0","commit":"bbb"}')) satisfies typeof fetch;
  const querySelector = (s: string) => ({ getAttribute: () => (s.includes('commit') ? 'aaa' : '1.0.0') });
  const base = { doc: { querySelector }, eventTarget: null, fetchImpl };
  const g = m.startVersionGuard({ ...base, onMismatch: (r) => (act = r.action), warn: () => {} });
  return (await new Promise((r) => setImmediate(r)), g.dispose(), act === 'reload');
};
const r0 = '{"status":"lobby","player_count":0,"max_players":4,"hostReturnDeadline":2e4,"serverTime":1e4}';
const j0 = '{"invite":{"code":"RM1","spectate":false,"sfu":null},"supported":true,"lookupFailed":false}';
const ckJm = (m: typeof JM) => m.evaluateJoinState({ ...JSON.parse(j0), room: JSON.parse(r0) }).kind === 'holding';

test('K4 feedback & version-guard mutants fail RED: feedback context/retention, version-guard commit, and join holding', async () => {
  const tmp = mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-feedback-vg-`);
  try {
    const [p1, p2] = ['worker/src/http/site-routes.ts', 'worker/src/http/d1-feedback-stats.ts'];
    const [p3, p4] = ['web/site/version-guard.ts', 'web/join/join-model.ts'];
    const m1 = await mut<typeof SR>(tmp, p1, 'ownStringProp(rawContext,', 'ownStringProp(null,');
    const m2 = await mut<typeof DF>(tmp, p2, 'if (!targetMatchId) return;', 'if (targetMatchId) return;');
    const m3 = await mut<typeof VG>(tmp, p3, "pageCommit !== '' && serverCommit !== ''", 'false');
    const m4 = await mut<typeof JM>(tmp, p4, 'hostReturnClock(room, 0)', 'null');
    assert.ok((await ckSr(SR)) && !(await ckSr(m1)) && (await ckDf(DF)) && !(await ckDf(m2)));
    assert.ok((await ckVg(VG)) && !(await ckVg(m3)) && ckJm(JM) && !ckJm(m4));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
