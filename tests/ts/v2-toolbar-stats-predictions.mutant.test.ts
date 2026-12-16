import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { build, type BuildOptions, type Plugin } from 'esbuild';
import type * as LE from '../../web/play/live-emulator.ts';
import { PLAY_IDS as I } from '../../web/play/play-ids.ts';
import * as S6 from '../../web/play/hud-dialog-binders.ts';
import * as SB from '../../web/play/shell-binder.ts';
// SAFETY: minimal structural stub cast helper for K4 mutant checks.
const u = <T>(x: Partial<T>) => x satisfies Partial<T> as T;
const [z, seq, sab, stage] = [() => {}, [0], new SharedArrayBuffer(64), u<HTMLElement>({})];
const stub = `const n=()=>({dispose(){},clear(){},syncRoomView(){},onDesyncNotice(){}});export class CoreHost{constructor(o){o.onMessage({kind:'stats',generation:1,frame:1,rollbacks:0,fps:60,confirmedFrame:0,confirmedHash:0,predictions:9})}async stop(){}dispose(){}}export const DEFAULT_BOOT_READY_TIMEOUT_MS=1,DEFAULT_TEARDOWN_TIMEOUT_MS=1,DEFAULT_ROM_LOAD_TIMEOUT_MS=1,mountPlayAudioRuntime=n,bindLiveInputControls=n,bindRomLoader=n,mountResyncCoordinator=n,loadNeuralPredictionEnabled=()=>!1,saveNeuralPredictionEnabled=n,fetchNeuralWeightsB64=async()=>null;`;
const f = /^\.\/(core-host|play-audio-runtime|controls|rom-loader|resync-coordinator|neural-weights)\.ts$/;
const [r, l] = [() => ({ path: 's', namespace: 's' }), () => ({ contents: stub })];
const q: Plugin['setup'] = (b) => void [b.onResolve({ filter: f }, r), b.onLoad({ filter: /./, namespace: 's' }, l)];
const p = { name: 's', setup: q };
const bo: BuildOptions = { bundle: true, format: 'esm', platform: 'node', logLevel: 'silent', plugins: [p] };
const mut = async <T>(tmp: string, rel: string, find: string, rep: string): Promise<T> => {
  const abs = new URL(`../../${rel}`, import.meta.url).pathname;
  const [orig, out, dir] = [readFileSync(abs, 'utf8'), `${tmp}/${++seq[0]!}.mjs`, abs.replace(/\/[^/]+$/, '')];
  const contents = find ? orig.replace(find, rep) : orig;
  assert.ok(!find || contents !== orig, rel);
  return (await build({ ...bo, stdin: { contents, resolveDir: dir, loader: 'ts' }, outfile: out }), import(out));
};
const d = (x: string, e: Partial<HTMLElement> | null) =>
  u<Document>({ getElementById: (i: string) => (i === x && e ? u<HTMLElement>(e) : null) });
const checkShell = (m: typeof SB): boolean => {
  let on = false;
  const classList = u<DOMTokenList>({ toggle: (_: string, v?: boolean) => (on = Boolean(v)) });
  const doc = d(I.toolbarInfo, { hidden: false, classList });
  const sb = m.createShellBinder({ doc, localPid: 'p0', soloRequested: false, debugUi: false });
  sb.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  for (const type of ['START_CLICK', 'CORE_READY'] as const) sb.dispatch({ type });
  return (sb.dispatch({ type: 'OPEN_OVERLAY', overlay: I.infoOverlay }), sb.dispose(), on);
};
type H = Parameters<S6.Slice6BindersOptions['notices']['updateInfoHud']>[0];
const s = '{"roomId":"R1","mode":"streaming","delay":2,"attemptId":1,"state":"playing","roomOwnerId":"p0","seats":[]}';
// SAFETY: minimal RoomView literal supplies fields read by syncRoomMeta for K4 mutant check.
const rv = JSON.parse(s) as Parameters<S6.Slice6BindersHandle['syncRoomMeta']>[0];
const checkS6 = async (m: typeof S6): Promise<readonly [boolean, boolean]> => {
  const hud: H[] = [];
  const no = { placeNoticeLayer: z, setMatchId: z, showErrorCard: z, updateInfoHud: (x: H) => hud.push(x) };
  const opt = { doc: d(I.infoOverlay, { hidden: false }), notices: no, getShellBinder: () => null, localPid: 'p0' };
  const s6 = m.mountSlice6Binders({ ...opt, getStreamStats: async () => ({ codec: 'VP8' }) });
  void [s6.syncRoomMeta(rv), s6.syncStats({ fps: 60, frame: 10, rollbacks: 1, predictions: 5 })];
  await new Promise((res) => setTimeout(res, 15));
  return (s6.dispose(), [hud[1]?.predictions === 5, hud.at(-1)?.codec === 'VP8']);
};
const le = (m: typeof LE): number | undefined => {
  let v: number | undefined;
  const c = u<LE.LiveEmulatorOptions['controller']>({ getLocalSlot: () => 0, getLatestView: () => null });
  const t = u<LE.LiveEmulatorOptions['transport']>({ onInputs: () => z, onControl: () => z });
  const base = { doc: d('', null), stage, inputSab: sab, audioSab: sab, controller: c, transport: t };
  const onStats = (x: { predictions?: number | undefined }) => void (v = x.predictions);
  return (m.mountLiveEmulator({ ...base, roomId: 'R1', soloRequested: true, onStatus: z, onStats }).dispose(), v);
};
test('K4 toolbar stats & predictions mutants fail RED: #toolbar-info.active, live-emulator predictions, getStreamStats', async () => {
  const tmp = mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-toolbar-stats-`);
  try {
    const m1 = await mut<typeof SB>(tmp, 'web/play/shell-binder.ts', 'PLAY_IDS.infoOverlay', "('info' as never)");
    const m2 = await mut<typeof S6>(tmp, 'web/play/hud-dialog-binders.ts', 'stats?.predictions', 'undefined');
    const m3 = await mut<typeof S6>(tmp, 'web/play/hud-dialog-binders.ts', '!opts.getStreamStats ||', 'true ||');
    const le0 = await mut<typeof LE>(tmp, 'web/play/live-emulator.ts', '', '');
    const m4 = await mut<typeof LE>(tmp, 'web/play/live-emulator.ts', ', predictions: msg.predictions', '');
    const [b0, b1, b2] = await Promise.all([checkS6(S6), checkS6(m2), checkS6(m3)]);
    assert.ok(checkShell(SB) && !checkShell(m1) && b0[0] && b0[1] && !b1[0] && !b2[1] && le(le0) === 9 && !le(m4));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
