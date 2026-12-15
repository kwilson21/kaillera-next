import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import * as romLib from '../../web/play/rom-library.ts';
import { bindRomLibraryDom } from '../../web/play/rom-library-binder.ts';
import * as romView from '../../web/play/rom-library-view.ts';
import { bindRomLoader } from '../../web/play/rom-loader.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';

type Val = string | number | boolean | null | undefined;
const eq = (exp: string, ...a: Val[]): void => assert.equal(a.join('|'), exp);
const w = romLib.STORAGE_FULL_WARNING;
class LibEl {
  hidden = false;
  textContent = '';
  className = '';
  attrs = new Map<string, string>();
  children: LibEl[] = [];
  ls = new Map<string, Set<(e: Event) => void>>();
  classList = { toggle: () => false };
  setAttribute = (k: string, v: string) => this.attrs.set(k, v);
  append = (...n: LibEl[]) => this.children.push(...n);
  replaceChildren = (...n: LibEl[]) => this.children.splice(0, this.children.length, ...n);
  addEventListener = (t: string, fn: (e: Event) => void) => this.ls.set(t, (this.ls.get(t) ?? new Set()).add(fn));
  removeEventListener = (t: string, fn: (e: Event) => void) => this.ls.get(t)?.delete(fn);
  click(stopped = { value: false }) {
    const raw = { type: 'click', target: this, stopPropagation: () => (stopped.value = true) };
    // SAFETY: synthetic click Event for unit-test ROM item/delete dispatch.
    const ev = Object.assign(Object.create(null), raw) satisfies object as Event;
    for (const fn of this.ls.get('click') ?? []) fn(ev);
  }
  find(c: string): LibEl[] {
    const hit = this.className.split(/\s+/).includes(c) ? [this] : [];
    return [...hit, ...this.children.flatMap((x) => x.find(c))];
  }
}
const makeDoc = () => {
  const byId = new Map<string, LibEl>(Object.values(PLAY_IDS).map((id) => [id, new LibEl()]));
  const raw = { getElementById: (id: string) => byId.get(id) ?? null, createElement: () => new LibEl() };
  // SAFETY: minimal Document implementing getElementById and createElement for rom-library tests.
  return { byId, doc: Object.assign(Object.create(null), raw) satisfies object as Document };
};
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const clk = async (el?: LibEl) => (el?.click(), tick());
const mk = (sha: string, ms = 10, x = {}) => ({ sha256: sha, name: `${sha}.z64`, sizeBytes: 4, savedAtMs: ms, ...x });

test('rom-library-view formats sizes, sorts by recency, validates filenames, and derives mismatch/items', () => {
  const { buildRomLibraryView: bv, buildRomMismatchView: mmv } = romView;
  eq('512 B|2 KB|16 MB', ...[512, 2048, 16 << 20].map(romView.formatRomSize));
  const ext = 'Smash.Z64,r.v64,h.n64,r.zip,r.txt'.split(',').map(romView.isSupportedRomFileName).join(',');
  eq('true,true,true,true,false', ext);
  const base = { isHost: true, activeHash: null, hostHash: null };
  const s = romView.sortRomsByRecency([mk('a', 10), mk('b', 50, { verified: true, gameName: 'Smash 64' })]);
  const gv = bv([...s, mk('c', 30, { source: 'p2p' })], { isHost: false, activeHash: 'a', hostHash: 'c' });
  const [h1, sp, em] = [bv([s[0]!], base), bv(s, { ...base, isSpectator: true }), bv([], base)];
  const ids = s.map((e) => e.sha256).join(',');
  eq('b,a|true|Your ROMs on this device|3 ROMs', ids, gv.visible, gv.headerLabel, gv.countText);
  eq('false|false|ROM Library|1 ROM', sp.visible, em.visible, h1.headerLabel, h1.countText);
  const badges = gv.items.map((x) => `${x.badgeText}:${x.fromHost}:${x.active}:${x.showUseButton}`).join(',');
  eq("Verified — Smash 64:false:false:true,Matches host's game:true:false:true,Unverified:false:true:false", badges);
  const m2 = mmv({ activeHash: 'a', hostHash: 'b', hostGameName: 'Smash' });
  eq('false|true', mmv({ activeHash: 'a', hostHash: 'a' }).mismatch, /Smash/.test(m2.message));
});

test('rom-library storage preflight, timeouts, cursor projection, and getAll fallback', async () => {
  let persisted = false;
  const bytes = new Uint8Array([1, 2, 3, 4]),
    noDb = async () => null;
  const qSt = { persist: async () => ((persisted = true), true), estimate: async () => ({ quota: 100, usage: 99 }) };
  const hSt = { persist: () => new Promise<boolean>(() => {}), estimate: () => new Promise<never>(() => {}) };
  const qPre = await romLib.saveRomToLibrary('ssb.z64', bytes, { storage: qSt, openDb: noDb });
  const hung = await romLib.saveRomToLibrary('h.z64', bytes, { storageTimeoutMs: 15, storage: hSt, openDb: noDb });
  eq(`true|false|${w}|h.z64|false`, persisted, qPre.cached, qPre.cacheWarning, hung.name, hung.cached);

  type Row = romLib.StoredRomMeta & { buffer?: ArrayBuffer | undefined };
  type DbOpt = { quota?: boolean; row?: Row; rows?: Row[]; cur?: boolean; stall?: boolean };
  type EvFn = ((e: Event) => void) | null;
  type Req<T> = { readonly result: T; onsuccess: EvFn; onerror: EvFn };
  const ev = new Event('ok');
  const fire = (fn: EvFn | undefined, stall?: boolean) => !stall && queueMicrotask(() => fn?.(ev));
  const mkReq = <T>(res: () => T, stall?: boolean): Req<T> => {
    const r: Req<T> = {
      get result() {
        return res();
      },
      onsuccess: null,
      onerror: null,
    };
    return (fire(() => r.onsuccess?.(ev), stall), r);
  };
  const mkDb = (o: DbOpt) => {
    const closed = { v: false },
      rows = o.rows ?? [];
    const onTx = () => fire((e) => (o.quota ? tx.onerror?.(e) : tx.oncomplete?.(e)), o.stall);
    const openCursor = () => {
      let i = 0;
      const c: romLib.RomIdbCursor = {
        get value() {
          return rows[i];
        },
        continue: () => ((i += 1), fire((e) => r.onsuccess?.(e))),
      };
      const r = mkReq(() => (i < rows.length ? c : null), o.stall);
      return r;
    };
    const store: romLib.RomIdbStore = {
      put: (v) => (o.row && Object.assign(o.row, v), onTx(), { error: tx.error }),
      delete: () => fire((e) => tx.oncomplete?.(e), o.stall),
      get: () => mkReq(() => o.row ?? null, o.stall),
      ...(o.cur ? { openCursor } : { getAll: () => mkReq(() => rows, o.stall) }),
    };
    const err = o.quota ? { name: 'QuotaExceededError' } : null,
      objectStore = () => store;
    const tx: romLib.RomIdbTx = { error: err, oncomplete: null, onerror: null, onabort: null, objectStore };
    return { closed, db: { transaction: () => tx, close: () => (closed.v = true) } satisfies romLib.RomDbLike };
  };
  const [qDb, sDb, row] = [mkDb({ quota: true }), mkDb({ stall: true }), mk('abc', 10)];
  const op = (o: DbOpt) => async () => mkDb(o).db;
  const hungDb = () => new Promise<romLib.RomDbLike | null>(() => {});
  const [qRes, , d1, d0, sOpen, dStall] = await Promise.all([
    romLib.saveRomToLibrary('r.z64', bytes, { storage: null, openDb: async () => qDb.db }),
    romLib.touchCachedRom('abc', 999, { openDb: op({ row }) }),
    romLib.deleteCachedRom('abc', { openDb: op({}) }),
    romLib.deleteCachedRom('abc', { openDb: noDb }),
    romLib.saveRomToLibrary('s.z64', bytes, { storage: null, idbTimeoutMs: 15, openDb: hungDb }),
    romLib.deleteCachedRom('abc', { idbTimeoutMs: 15, openDb: async () => sDb.db }),
  ]);
  eq(`false|${w}|true|999`, qRes.cached, qRes.cacheWarning, qDb.closed.v, row.savedAtMs);
  eq('true|false|false|false|true', d1, d0, sOpen.cached, dStall, sDb.closed.v);
  const b = bytes.buffer,
    newMeta = mk('new', 50, { sizeBytes: 8, source: 'p2p', verified: true, gameName: 'Remix' });
  const raw: Row[] = [
    { ...mk('old', 10), buffer: b },
    { ...newMeta, buffer: b },
  ];
  const curM = await romLib.listCachedRoms({ openDb: op({ rows: raw, cur: true }) });
  const allM = await romLib.listCachedRoms({ openDb: op({ rows: raw, cur: false }) });
  eq('new,old|false|p2p|2', curM.map((m) => m.sha256).join(','), 'buffer' in curM[0]!, curM[0]!.source, allM.length);
});

test('rom-library-binder & loader handle DOM actions, touchRom race, cache coalescing, and activeHash delete', async () => {
  const { doc, byId } = makeDoc();
  const [sel, del]: [string[], string[]] = [[], []],
    el = (id: string) => byId.get(id)!;
  let chose = 0;
  const binder = bindRomLibraryDom({
    doc,
    onSelectRom: (s) => sel.push(s),
    onDeleteRom: (s) => del.push(s),
    onChooseAnother: () => (chose += 1),
  });
  const [lib, mm] = [el(PLAY_IDS.romLibrary), el(PLAY_IDS.romMismatch)];
  const base = { isHost: true, activeHash: null, hostHash: null };
  const r = (xs: romLib.StoredRomMeta[], o = {}) => binder.render(xs, { ...base, ...o });
  r([]);
  const hEmpty = lib.hidden;
  r([], { persistWarning: w });
  const warnEl = lib.find('rom-library-warning')[0];
  eq(`true|false|false|${w}`, hEmpty, lib.hidden, warnEl?.hidden, warnEl?.textContent);
  r([mk('h1', 10)], { isHost: false, isSpectator: true });
  const hSpec = lib.hidden;
  r([mk('h1', 20), mk('h2', 10, { verified: true, gameName: 'Remix' })], { activeHash: 'h1' });
  const rows = lib.find('rom-library-item');
  const stopped = { value: false };
  [rows[0], rows[1]].forEach((x) => x?.click());
  rows[1]?.find('rom-delete')[0]?.click(stopped);
  binder.setMismatch({ activeHash: 'h1', hostHash: 'h2', hostGameName: 'Remix' });
  el(PLAY_IDS.romMismatchChoose).click();
  eq('true|false|2|h2|true', hSpec, lib.hidden, rows.length, sel.join(','), stopped.value);
  eq('h2|false|1', del.join(','), mm.hidden, chose);
  binder.dispose();

  const shell = createShellBinder({ doc, localPid: 'p0', soloRequested: false, debugUi: false });
  shell.noteOwnRom(true, null);
  eq('false|true', el(PLAY_IDS.overlay).hidden, el(PLAY_IDS.game).hidden);
  shell.noteOwnRom(true, null);
  eq('false|true', el(PLAY_IDS.overlay).hidden, el(PLAY_IDS.game).hidden);
  shell.dispose();

  const soloShell = createShellBinder({ doc, localPid: 'p0', soloRequested: true, debugUi: false });
  soloShell.noteOwnRom(true, null);
  soloShell.dispatch({ type: 'CORE_READY' });
  eq('true|false', el(PLAY_IDS.overlay).hidden, el(PLAY_IDS.game).hidden);
  soloShell.dispose();

  const loaded: string[] = [];
  const act = () => lib.find('active')[0]?.attrs.get('data-hash');
  let resA = () => {},
    res1 = (_v: romLib.StoredRomMeta[]) => {},
    hostHash: string | null = 'hA';
  const st = { spec: false, calls: 0, delB: false, delOk: false, slowList: false, slowTouch: false, out: 0 };
  const waitMs = (ms: number) => new Promise<void>((x) => setTimeout(x, ms));
  const pair = () => (st.delB ? [mk('hA', 20)] : [mk('hA', 20), mk('hB', 10)]);
  const listCachedRoms = async () =>
    (st.calls += 1) === 1
      ? new Promise<romLib.StoredRomMeta[]>((x) => (res1 = x))
      : (st.slowList && (await waitMs(55)), pair());
  const touchCachedRom = (id: string) =>
    id === 'hA' && !st.slowList ? new Promise<void>((x) => (resA = x)) : st.slowTouch ? waitMs(55) : Promise.resolve();
  const loadCachedRom = async (id: string) => ({ ...mk(id), bytes: new Uint8Array(4) });
  const deleteCachedRom = async () => ((st.delB = st.delOk), st.delOk);
  const loader = bindRomLoader({
    doc,
    romLoadTimeoutMs: 30,
    onStatus: () => {},
    onLoadTimeout: () => (st.out += 1),
    onRom: (r2) => loaded.push(r2.sha256),
    isHost: () => false,
    isSpectator: () => st.spec,
    getHostHash: () => hostHash,
    listCachedRoms,
    loadCachedRom,
    deleteCachedRom,
    touchCachedRom,
  });
  const concurrentRefresh = loader.refreshLibrary();
  assert.equal(st.calls, 1);
  res1(pair());
  await concurrentRefresh;
  const raceRows = lib.find('rom-library-item');
  await clk(raceRows[0]);
  await clk(raceRows[1]);
  resA();
  await tick();
  eq('hB|hB|false|2', loaded.join(','), act(), mm.hidden, st.calls);
  await clk(lib.find('rom-delete')[1]);
  eq('2|false', st.calls, mm.hidden);
  st.delOk = true;
  await clk(lib.find('rom-delete')[1]);
  eq("3|false|Matches host's game", st.calls, mm.hidden, lib.find('rom-meta')[0]?.children[0]?.textContent ?? '');
  hostHash = 'hB';
  await loader.refreshLibrary();
  eq('3|true', st.calls, mm.hidden);
  [st.delB, st.slowList] = [false, true];
  await clk(lib.find('rom-library-item')[0]);
  await waitMs(60);
  eq('hB,hA|0|hA', loaded.join(','), st.out, act());
  [st.slowList, st.slowTouch] = [false, true];
  await clk(lib.find('rom-library-item')[1]);
  await waitMs(60);
  eq('hB,hA|1|hA', loaded.join(','), st.out, act());
  st.spec = true;
  await loader.refreshLibrary();
  eq('4|true', st.calls, lib.hidden);
  loader.dispose();
});

test('bindRomLoader autoLoadHostMatch loads guest matching cached ROM without clicking Use and skips host/spectator', async () => {
  const { byId, doc } = makeDoc();
  const [lib, mm] = [byId.get(PLAY_IDS.romLibrary)!, byId.get(PLAY_IDS.romMismatch)!];
  const loaded: string[] = [];
  let hostHash: string | null = 'hA';
  let isHost = false;
  let isSpec = false;
  const loader = bindRomLoader({
    doc,
    autoLoadHostMatch: true,
    onStatus: () => {},
    onRom: (rec) => loaded.push(rec.sha256),
    isHost: () => isHost,
    isSpectator: () => isSpec,
    getHostHash: () => hostHash,
    listCachedRoms: async () => [mk('hA', 20), mk('hB', 10)],
    loadCachedRom: async (id) => ({ ...mk(id), bytes: new Uint8Array(4) }),
  });
  await tick();
  const useButtons = () => lib.find('rom-use').length;
  assert.deepEqual(loaded, ['hA']);
  assert.equal(lib.find('active')[0]?.attrs.get('data-hash'), 'hA');
  assert.equal(useButtons(), 1);
  assert.equal(mm.hidden, true);

  hostHash = 'hB';
  await loader.refreshLibrary();
  await tick();
  assert.deepEqual(loaded, ['hA', 'hB']);
  assert.equal(lib.find('active')[0]?.attrs.get('data-hash'), 'hB');
  loader.dispose();

  for (const role of [
    { host: true, spec: false },
    { host: false, spec: true },
  ]) {
    const { doc: rDoc } = makeDoc();
    const roleLoaded: string[] = [];
    [hostHash, isHost, isSpec] = ['hA', role.host, role.spec];
    const roleLoader = bindRomLoader({
      doc: rDoc,
      autoLoadHostMatch: true,
      onStatus: () => {},
      onRom: (rec) => roleLoaded.push(rec.sha256),
      isHost: () => isHost,
      isSpectator: () => isSpec,
      getHostHash: () => hostHash,
      listCachedRoms: async () => [mk('hA', 20)],
      loadCachedRom: async (id) => ({ ...mk(id), bytes: new Uint8Array(4) }),
    });
    await tick();
    assert.deepEqual(roleLoaded, []);
    roleLoader.dispose();
  }
});
