import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import * as romLib from '../../web/play/rom-library.ts';
import { bindRomLibraryDom } from '../../web/play/rom-library-binder.ts';
import * as romView from '../../web/play/rom-library-view.ts';
import { bindRomLoader } from '../../web/play/rom-loader.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';

class LibEl {
  hidden = false;
  textContent = '';
  className = '';
  attrs = new Map<string, string>();
  cls = new Set<string>();
  children: LibEl[] = [];
  ls = new Map<string, Set<(e: Event) => void>>();
  classList = {
    toggle: (t: string, f?: boolean) =>
      (f ?? !this.cls.has(t)) ? (this.cls.add(t), true) : (this.cls.delete(t), false),
  };
  setAttribute = (k: string, v: string) => this.attrs.set(k, v);
  append = (...n: LibEl[]) => this.children.push(...n);
  replaceChildren = (...n: LibEl[]) => this.children.splice(0, this.children.length, ...n);
  addEventListener = (t: string, fn: (e: Event) => void) => this.ls.set(t, (this.ls.get(t) ?? new Set()).add(fn));
  removeEventListener = (t: string, fn: (e: Event) => void) => this.ls.get(t)?.delete(fn);
  click(stopped = { value: false }) {
    // SAFETY: synthetic click Event for unit-test ROM item/delete dispatch.
    const ev = Object.assign(Object.create(null), {
      type: 'click',
      target: this,
      stopPropagation: () => (stopped.value = true),
    }) satisfies object as Event;
    for (const fn of this.ls.get('click') ?? []) fn(ev);
  }
  find = (c: string): LibEl[] => [
    ...(this.className.split(/\s+/).includes(c) ? [this] : []),
    ...this.children.flatMap((x) => x.find(c)),
  ];
}
const makeDoc = () => {
  const byId = new Map<string, LibEl>();
  for (const id of Object.values(PLAY_IDS)) byId.set(id, new LibEl());
  // SAFETY: minimal Document implementing getElementById and createElement for rom-library tests.
  return {
    byId,
    doc: Object.assign(Object.create(null), {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: () => new LibEl(),
    }) satisfies object as Document,
  };
};
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test('rom-library-view formats sizes, sorts by recency, validates filenames, and derives mismatch/items', () => {
  assert.equal([512, 2048, 16 << 20].map(romView.formatRomSize).join('|'), '512 B|2 KB|16 MB');
  assert.equal(
    ['Smash.Z64', 'r.v64', 'h.n64', 'r.zip', 'r.txt'].map(romView.isSupportedRomFileName).join(','),
    'true,true,true,true,false',
  );
  const sorted = romView.sortRomsByRecency([
    { sha256: 'a', name: 'Old', sizeBytes: 1024, savedAtMs: 10 },
    { sha256: 'b', name: 'New', sizeBytes: 12 << 20, savedAtMs: 50, verified: true, gameName: 'Smash 64' },
  ]);
  assert.equal(sorted.map((e) => e.sha256).join(','), 'b,a');
  const gv = romView.buildRomLibraryView(
    [...sorted, { sha256: 'c', name: 'Peer.z64', sizeBytes: 4096, savedAtMs: 30, source: 'p2p' }],
    { isHost: false, activeHash: 'a', hostHash: 'c' },
  );
  assert.equal(`${gv.visible}|${gv.headerLabel}|${gv.countText}`, 'true|Your ROMs on this device|3 ROMs');
  assert.equal(
    gv.items.map((x) => `${x.badgeText}:${x.fromHost}:${x.active}:${x.showUseButton}`).join(','),
    "Verified — Smash 64:false:false:true,Matches host's game:true:false:true,Unverified:false:true:false",
  );
  assert.equal(
    romView.buildRomLibraryView(sorted, { isHost: true, isSpectator: true, activeHash: null, hostHash: null }).visible,
    false,
  );
  assert.equal(romView.buildRomLibraryView([], { isHost: true, activeHash: null, hostHash: null }).visible, false);
  const h1 = romView.buildRomLibraryView([sorted[0]!], { isHost: true, activeHash: null, hostHash: null });
  assert.equal(`${h1.headerLabel}|${h1.countText}`, 'ROM Library|1 ROM');
  assert.equal(romView.buildRomMismatchView({ activeHash: 'a', hostHash: 'a' }).mismatch, false);
  assert.match(
    romView.buildRomMismatchView({ activeHash: 'a', hostHash: 'b', hostGameName: 'Smash' }).message,
    /Smash/,
  );
});

test('saveRomToLibrary handles persist, hung storage, quota preflight, IDB fallback, delete, and touch', async () => {
  let persisted = false;
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const qPre = await romLib.saveRomToLibrary('ssb.z64', bytes, {
    storage: { persist: async () => ((persisted = true), true), estimate: async () => ({ quota: 100, usage: 99 }) },
    openDb: async () => null,
  });
  assert.equal(`${persisted}|${qPre.cached}|${qPre.cacheWarning}`, `true|false|${romLib.STORAGE_FULL_WARNING}`);
  const hung = await romLib.saveRomToLibrary('hung.z64', bytes, {
    storageTimeoutMs: 15,
    storage: { persist: () => new Promise<boolean>(() => {}), estimate: () => new Promise(() => {}) },
    openDb: async () => null,
  });
  assert.equal(`${hung.name}|${hung.bytes.byteLength}|${hung.cached}`, 'hung.z64|4|false');

  type Entry = { sha256: string; name: string; sizeBytes: number; savedAtMs: number };
  const mkDb = (o: { quota?: boolean; row?: Entry; stall?: boolean }) => {
    const closed = { v: false };
    const ev = new Event('ok');
    const tx: romLib.RomIdbTx = {
      error: o.quota ? { name: 'QuotaExceededError' } : null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      objectStore: () => ({
        put: (v) => {
          if (o.row) Object.assign(o.row, v);
          if (!o.stall) queueMicrotask(() => (o.quota ? tx.onerror?.(ev) : tx.oncomplete?.(ev)));
          return { error: tx.error };
        },
        delete: () => {
          if (!o.stall) queueMicrotask(() => tx.oncomplete?.(ev));
        },
        get: () => {
          const req: romLib.RomIdbGetReq = { result: o.row ?? null, onsuccess: null };
          if (!o.stall) queueMicrotask(() => req.onsuccess?.(ev));
          return req;
        },
      }),
    };
    const db: romLib.RomDbLike = { transaction: () => tx, close: () => (closed.v = true) };
    return { closed, db };
  };
  const qDb = mkDb({ quota: true });
  const qRes = await romLib.saveRomToLibrary('r.z64', bytes, { storage: null, openDb: async () => qDb.db });
  assert.equal(`${qRes.cached}|${qRes.cacheWarning}|${qDb.closed.v}`, `false|${romLib.STORAGE_FULL_WARNING}|true`);
  const row = { sha256: 'abc', name: 'ssb.z64', sizeBytes: 4, savedAtMs: 10 };
  await romLib.touchCachedRom('abc', 999, { openDb: async () => mkDb({ row }).db });
  assert.equal(row.savedAtMs, 999);
  assert.equal(await romLib.deleteCachedRom('abc', { openDb: async () => mkDb({}).db }), true);
  assert.equal(await romLib.deleteCachedRom('abc', { openDb: async () => null }), false);
  const neverDb = () => new Promise<romLib.RomDbLike | null>(() => {});
  const stallOpen = await romLib.saveRomToLibrary('s.z64', bytes, { storage: null, idbTimeoutMs: 15, openDb: neverDb });
  assert.equal(stallOpen.cached, false);
  const stallDb = mkDb({ stall: true });
  const delStall = await romLib.deleteCachedRom('abc', { idbTimeoutMs: 15, openDb: async () => stallDb.db });
  assert.equal(`${delStall}|${stallDb.closed.v}`, 'false|true');
});

test('rom-library-binder & loader handle DOM actions, #590, touchRom race, and dynamic role/mismatch refresh', async () => {
  const { doc, byId } = makeDoc();
  const sel: string[] = [];
  const del: string[] = [];
  let chose = 0;
  const binder = bindRomLibraryDom({
    doc,
    onSelectRom: (s) => sel.push(s),
    onDeleteRom: (s) => del.push(s),
    onChooseAnother: () => (chose += 1),
  });
  const lib = byId.get(PLAY_IDS.romLibrary)!;
  const baseOpts = { isHost: true, activeHash: null, hostHash: null };
  binder.render([], baseOpts);
  assert.equal(lib.hidden, true);
  binder.render([], { ...baseOpts, persistWarning: romLib.STORAGE_FULL_WARNING });
  const warnEl = lib.find('rom-library-warning')[0];
  assert.equal(`${lib.hidden}|${warnEl?.hidden}|${warnEl?.textContent}`, `false|false|${romLib.STORAGE_FULL_WARNING}`);
  binder.render([{ sha256: 'h1', name: 'a.z64', sizeBytes: 2048, savedAtMs: 10 }], {
    ...baseOpts,
    isHost: false,
    isSpectator: true,
  });
  assert.equal(lib.hidden, true);
  const two = [
    { sha256: 'h1', name: 'A.z64', sizeBytes: 4096, savedAtMs: 20 },
    { sha256: 'h2', name: 'O.z64', sizeBytes: 4096, savedAtMs: 10, verified: true, gameName: 'Remix' },
  ];
  binder.render(two, { isHost: true, activeHash: 'h1', hostHash: null });
  const rows = lib.find('rom-library-item');
  assert.equal(`${lib.hidden}|${rows.length}`, 'false|2');
  rows[0]?.click();
  rows[1]?.click();
  const stopped = { value: false };
  rows[1]?.find('rom-delete')[0]?.click(stopped);
  assert.equal(`${sel.join(',')}|${stopped.value}|${del.join(',')}`, 'h2|true|h2');
  binder.setMismatch({ activeHash: 'h1', hostHash: 'h2', hostGameName: 'Remix' });
  assert.equal(byId.get(PLAY_IDS.romMismatch)?.hidden, false);
  byId.get(PLAY_IDS.romMismatchChoose)?.click();
  assert.equal(chose, 1);
  binder.dispose();

  const shell = createShellBinder({ doc, localPid: 'p0', soloRequested: false, debugUi: false });
  shell.noteOwnRom(true, null);
  shell.dispatch({ type: 'CORE_READY' });
  shell.setPreviewOverlayOpen(true);
  assert.equal(`${byId.get(PLAY_IDS.overlay)?.hidden}|${byId.get(PLAY_IDS.game)?.hidden}`, 'false|true');
  shell.noteOwnRom(true, null);
  assert.equal(`${byId.get(PLAY_IDS.overlay)?.hidden}|${byId.get(PLAY_IDS.game)?.hidden}`, 'true|false');
  shell.dispose();

  const race = makeDoc();
  const rLib = race.byId.get(PLAY_IDS.romLibrary)!;
  const loaded: string[] = [];
  const touchA = { resolve: () => {} };
  let isSpectator = false;
  let hostHash: string | null = 'hA';
  const mk = (sha: string) => ({ sha256: sha, name: `${sha}.z64`, sizeBytes: 4, savedAtMs: sha === 'hA' ? 20 : 10 });
  const loader = bindRomLoader({
    doc: race.doc,
    onStatus: () => {},
    onRom: (r) => loaded.push(r.sha256),
    isHost: () => false,
    isSpectator: () => isSpectator,
    getHostHash: () => hostHash,
    listCachedRoms: async () => [mk('hA'), mk('hB')],
    loadCachedRom: async (s) => ({ ...mk(s), bytes: new Uint8Array(4) }),
    touchCachedRom: (s) =>
      s === 'hA'
        ? new Promise<void>((r) => {
            touchA.resolve = r;
          })
        : Promise.resolve(),
  });
  await tick();
  const raceRows = rLib.find('rom-library-item');
  raceRows[0]?.click();
  await tick();
  raceRows[1]?.click();
  await tick();
  touchA.resolve();
  await tick();
  const activeHash = rLib.find('active')[0]?.attrs.get('data-hash');
  assert.equal(`${loaded.join(',')}|${activeHash}|${race.byId.get(PLAY_IDS.romMismatch)!.hidden}`, 'hB|hB|false');
  hostHash = 'hB';
  await loader.refreshLibrary();
  const badge = rLib.find('rom-meta')[1]?.children[0]?.textContent ?? '';
  assert.equal(`${race.byId.get(PLAY_IDS.romMismatch)!.hidden}|${badge}`, "true|Matches host's game");
  isSpectator = true;
  await loader.refreshLibrary();
  assert.equal(rLib.hidden, true);
  loader.dispose();
});
