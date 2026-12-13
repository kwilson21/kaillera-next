import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { PLAY_IDS, idSelector } from '../../web/play/play-ids.ts';

const bo = { bundle: true, format: 'esm' as const, platform: 'node' as const, logLevel: 'silent' as const };
async function mut<T>(rel: string, find: RegExp, rep: string): Promise<T> {
  const abs = new URL(`../../${rel}`, import.meta.url).pathname;
  const orig = readFileSync(abs, 'utf8'),
    contents = orig.replace(find, rep);
  assert.notEqual(contents, orig, rel);
  const stdin = { contents, resolveDir: abs.replace(/\/[^/]+$/, ''), loader: 'ts' as const };
  const { outputFiles } = await build({ ...bo, external: ['livekit-client'], write: false, stdin });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles![0]!.contents).toString('base64')}`);
}
const noop = () => {};
const el = { hidden: true, setAttribute: noop, replaceChildren: noop, appendChild: noop, querySelector: () => null };
const mk = () => Object.assign(new EventTarget(), el);
// SAFETY: stand-in Document supplies only the minimal query/getElement hooks exercised by each mutant check.
const mkDoc = <T extends object>(f: T) => Object.assign(Object.create(null) satisfies object as Document, f);
const g0 = { addEventListener: noop, removeEventListener: noop, RTCPeerConnection: noop, crossOriginIsolated: true };
const Off = new Proxy(Object, { construct: () => ({ getContext: () => ({}) }) });
const loc = { search: '?room=M1&pid=p1&solo=1', protocol: 'https:', host: 't', origin: 'https://t' };
test('K4 Play leave/end mutants fail RED: leave navigation and #toolbar-end button', async () => {
  const checkLeave = async (mod: typeof import('../../web/play/index.ts')) => {
    const nav: string[] = [];
    const byId = new Map<string, EventTarget>(Object.values(PLAY_IDS).map((id) => [idSelector(id), mk()]));
    const gs = { ...g0, OffscreenCanvas: Off, location: { ...loc, replace: (u: string) => void nav.push(u) } };
    Object.assign(globalThis, gs);
    const df = { querySelector: (s: string) => byId.get(s) ?? null, getElementById: () => null, createElement: mk };
    const app = await mod.mountPlayV2Dom(mkDoc(df), { fetchImpl: () => Promise.reject(new Error('off')) });
    byId.get(idSelector(PLAY_IDS.leaveBtn))!.dispatchEvent(new Event('click'));
    return (app?.dispose(), Object.keys(gs).forEach((k) => Reflect.deleteProperty(globalThis, k)), nav[0] === '/');
  };
  const ci = await import('../../web/play/index.ts');
  const mi = await mut<typeof ci>('web/play/index.ts', /goHome\('\/'\)/, "void '/'");
  assert.ok((await checkLeave(ci)) && !(await checkLeave(mi)));
  const checkEnd = (mod: typeof import('../../web/play/shell-binder.ts')) => {
    const endBtn = new EventTarget();
    let [ended, left] = [0, 0];
    const sbCfg = { doc: mkDoc({ getElementById: (id: string) => (id === PLAY_IDS.toolbarEnd ? endBtn : null) }) };
    const cbs = { onEndMatch: () => void (ended += 1), onLeave: () => void (left += 1) };
    const sb = mod.createShellBinder({ ...sbCfg, localPid: 'p1', soloRequested: false, debugUi: false, ...cbs });
    sb.dispatch({ type: 'SET_ROLE', role: 'host' });
    sb.dispatch({ type: 'SET_ROSTER', playerCount: 2, readyCount: 2, ownRomHashed: true, romSharing: false });
    for (const type of ['START_CLICK', 'CORE_READY'] as const) sb.dispatch({ type });
    endBtn.dispatchEvent(new Event('click'));
    return (sb.dispose(), ended === 1 && left === 0);
  };
  const cs = await import('../../web/play/shell-binder.ts');
  const r = /listenClick\(PLAY_IDS\.toolbarEnd,\s*\(\)\s*=>\s*\{[\s\S]*?\}\);/;
  const m = await mut<typeof cs>('web/play/shell-binder.ts', r, 'listenClick(PLAY_IDS.toolbarEnd, requestHostLeave);');
  assert.ok(checkEnd(cs) && !checkEnd(m));
});
