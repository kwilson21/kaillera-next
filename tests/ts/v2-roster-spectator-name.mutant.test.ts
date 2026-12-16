import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { parsePlayLaunchParams } from '../../web/play/launch-params.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import * as S3B from '../../web/play/lobby-chrome-binders.ts';
import * as RS from '../../worker/src/domain/room-state.ts';

const [bo, z] = [{ bundle: true, format: 'esm' as const, platform: 'node' as const, logLevel: 'silent' as const }, [0]];
async function mut<T>(tmp: string, rel: string, find: string, rep: string): Promise<T> {
  const abs = new URL(`../../${rel}`, import.meta.url).pathname;
  const orig = readFileSync(abs, 'utf8');
  const contents = orig.replace(find, rep);
  assert.notEqual(contents, orig, rel);
  const out = `${tmp}/${++z[0]!}.mjs`;
  await build({ ...bo, stdin: { contents, resolveDir: abs.replace(/\/[^/]+$/, ''), loader: 'ts' }, outfile: out });
  return import(out);
}
class El {
  hidden = false;
  readOnly = false;
  textContent = '';
  value = '';
  l = new Map<string, (e: Event) => void>();
  addEventListener = (t: string, f: (e: Event) => void) => void this.l.set(t, f);
  removeEventListener = (t: string) => void this.l.delete(t);
  // SAFETY: synthetic Event carries type for DOM binder mutant check.
  dispatch = (t: string) =>
    void this.l.get(t)?.(Object.assign(Object.create(null), { type: t }) satisfies object as Event);
  querySelector = () => null;
}
const cfg = JSON.parse(
  '{"roomId":"M1","mode":"rollback","listed":true,"hasPassword":false,"captureAllowed":false,"nowMs":1}',
);
const mkR = (m: typeof RS) => {
  const r = new m.RoomDomain(cfg);
  return (r.joinSpectator('sp1', 'c1', 2, 'Watcher'), r);
};
const checkClient = (m: typeof S3B): boolean => {
  const byId = new Map<string, El>(Object.values(PLAY_IDS).map((id) => [id, new El()]));
  const map = new Map<string, string>();
  const d0 = { body: new El(), getElementById: (i: string) => byId.get(i) ?? null, createElement: () => new El() };
  // SAFETY: minimal Document stub supplying getElementById/createElement for K4 mutant test.
  const doc = Object.assign(Object.create(null), d0) satisfies object as Document;
  const st = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  const s3 = m.prepSlice3(doc, 'https://kn.test', parsePlayLaunchParams('?room=M1'), { storage: st }, () => null);
  const [b, inp] = [m.mountSlice3Binders(s3.options), byId.get(PLAY_IDS.playerNameInput)!];
  inp.value = 'Peach';
  inp.dispatch('change');
  m.syncRoomRoster(b.roster, mkR(RS).toView(), 'sp1', true);
  b.dispose();
  return map.get('kaillera-name') === 'Peach' && byId.get(PLAY_IDS.spectatorList)!.textContent === 'Watching: Watcher';
};
test('K4 roster & spectator name mutants fail RED: kaillera-name/syncRoomRoster and RoomDomain spectator name', async () => {
  const tmp = mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-roster-spec-`);
  const [s3p, rsp] = ['web/play/lobby-chrome-binders.ts', 'worker/src/domain/room-state.ts'];
  try {
    const m1 = await mut<typeof S3B>(tmp, s3p, 'persistPlayerName(normalized, opts.storage);', '');
    const m2 = await mut<typeof S3B>(tmp, s3p, 'roster.render({', 'if (false) roster.render({');
    const m3 = await mut<typeof RS>(tmp, rsp, '({ pid: s.pid, name: s.name })', '({ pid: s.pid, name: null })');
    const m4 = await mut<typeof RS>(tmp, rsp, 'nowMs, name)', 'nowMs, null)');
    const ok3 = (m: typeof RS) => mkR(m).toView().spectators?.[0]?.name === 'Watcher';
    assert.ok(checkClient(S3B) && !checkClient(m1) && !checkClient(m2) && ok3(RS) && !ok3(m3) && !ok3(m4));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
