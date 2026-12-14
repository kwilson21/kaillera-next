import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import * as CR from '../../web/play/play-chrome-runtime.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import * as SB from '../../web/play/shell-binder.ts';
import * as SM from '../../web/play/shell-machine.ts';
import type { VgpRuntimeSnapshot } from '../../web/play/vgp-runtime.ts';

const [z, seq, dir] = [() => {}, [0], new URL('../../web/play', import.meta.url).pathname];
const bo = { bundle: true, format: 'esm', platform: 'node', logLevel: 'silent' } as const;
const mu = async <T>(t: string, r: string, f: string, p: string): Promise<T> => {
  const [o, u] = [readFileSync(`${dir}/${r}`, 'utf8'), `${t}/${++seq[0]!}.mjs`];
  const s = { contents: o.replace(f, p), resolveDir: dir, loader: 'ts' as const };
  return (assert.notEqual(s.contents, o, r), await build({ ...bo, stdin: s, outfile: u }), import(u));
};
const c13 = (m: typeof CR) => {
  const ev = { addEventListener: z, removeEventListener: z };
  const [fs, st] = [{ hidden: false, disabled: false, textContent: '', ...ev }, { requestFullscreen: async () => {} }];
  const ac: SM.ShellEvent[] = [];
  const ids = new Map<string, object>([
    [PLAY_IDS.stage, st],
    [PLAY_IDS.toolbarFullscreen, fs],
  ]);
  // SAFETY: minimal Document stub supplying getElementById for mountPlayChromeRuntime.
  const doc = { getElementById: (i: string) => ids.get(i) ?? null } satisfies object as Document;
  // SAFETY: stub supplies role read by syncResyncPhase.
  const role = { role: 'host' } satisfies Partial<SM.ShellState> as SM.ShellState;
  // SAFETY: snapshot stub supplies visible=true for fullscreen VGP guard check.
  const snap = { visible: true } satisfies Partial<VgpRuntimeSnapshot> as VgpRuntimeSnapshot;
  const vgp = { getSnapshot: () => snap, onChange: () => z };
  const sb = { getState: () => role, dispatch: (a: SM.ShellEvent) => (ac.push(a), role) };
  const no = { showToast: () => true, setHostWait: z, setReconnecting: z, showMatchRecovery: () => 'resumed' as const };
  const rt = m.mountPlayChromeRuntime({ doc, notices: no, getShellBinder: () => sb, vgpRuntime: vgp });
  rt.syncResyncPhase('unresolved');
  rt.dispose();
  return [fs.hidden && fs.disabled, ac.some((a) => a.type === 'SET_BANNER' && a.key === 'matchRecovery' && a.open)];
};
const c2 = (m: typeof SM) => {
  const rb = { hidden: false };
  // SAFETY: minimal Document stub supplying #v2-room-btn for applyShellView.
  const doc = { getElementById: (i: string) => (i === PLAY_IDS.roomBtn ? rb : null) } satisfies object as Document;
  const spec = m.shellView({ ...m.initShellState(), screen: 'playing', role: 'spectator' });
  SB.applyShellView(doc, m.shellView({ ...m.initShellState(), screen: 'playing', role: 'host' }), false);
  return [!spec.shown[PLAY_IDS.toolbarResync], rb.hidden] as const;
};

test('K4 VGP fullscreen & banner mutants fail RED: VGP fullscreen guard, resync/roomBtn, and unresolved banner', async () => {
  const t = mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-vgp-fs-`);
  try {
    const m1 = await mu<typeof CR>(t, 'play-chrome-runtime.ts', '?.visible !== true', '?.visible !== undefined');
    const m2a = await mu<typeof SM>(
      t,
      'shell-machine.ts',
      "state.mode !== 'streaming' && state.role !== 'spectator'",
      "state.mode !== 'streaming'",
    );
    const m2b = await mu<typeof SM>(t, 'shell-machine.ts', 'Boolean(false)', 'inPlaying');
    const rec = "phase === 'recovering'";
    const m3 = await mu<typeof CR>(t, 'play-chrome-runtime.ts', `${rec} || phase === 'unresolved'`, rec);
    assert.ok(c13(CR)[0] && !c13(m1)[0]);
    assert.ok(c2(SM)[0] && !c2(m2a)[0] && c2(SM)[1] && !c2(m2b)[1]);
    assert.ok(c13(CR)[1] && !c13(m3)[1]);
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});
