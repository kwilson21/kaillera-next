import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  deleteCachedRom,
  saveRomToLibrary,
  STORAGE_FULL_WARNING,
  touchCachedRom,
  type RomDbLike,
  type RomIdbGetReq,
  type RomIdbTx,
} from '../../web/play/rom-library.ts';
import { bindRomLibraryDom } from '../../web/play/rom-library-binder.ts';
import {
  buildRomLibraryView,
  buildRomMismatchView,
  formatRomSize,
  isSupportedRomFileName,
  sortRomsByRecency,
} from '../../web/play/rom-library-view.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';

class FakeLibEl {
  hidden = false;
  textContent = '';
  className = '';
  type = '';
  title = '';
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  readonly children: FakeLibEl[] = [];
  readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  readonly classList = {
    toggle: (t: string, f?: boolean): boolean => {
      const next = f ?? !this.classes.has(t);
      if (next) this.classes.add(t);
      else this.classes.delete(t);
      return next;
    },
  };
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  append(...nodes: FakeLibEl[]): void {
    this.children.push(...nodes);
  }
  appendChild(node: FakeLibEl): FakeLibEl {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: FakeLibEl[]): void {
    this.children.splice(0, this.children.length, ...nodes);
  }
  addEventListener(type: string, fn: (ev: Event) => void): void {
    const s = this.listeners.get(type) ?? new Set<(ev: Event) => void>();
    s.add(fn);
    this.listeners.set(type, s);
  }
  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchClick(stopped = { value: false }): void {
    // SAFETY: synthetic click Event for unit-test ROM item/delete dispatch.
    const ev = Object.assign(Object.create(null), {
      type: 'click',
      target: this,
      stopPropagation() {
        stopped.value = true;
      },
    }) satisfies object as Event;
    for (const fn of this.listeners.get('click') ?? []) fn(ev);
  }
  findByClass(cls: string): FakeLibEl[] {
    const out: FakeLibEl[] = [];
    if (this.className.split(/\s+/).includes(cls)) out.push(this);
    for (const c of this.children) out.push(...c.findByClass(cls));
    return out;
  }
}

function makeLibDoc() {
  const byId = new Map<string, FakeLibEl>();
  for (const id of Object.values(PLAY_IDS)) byId.set(id, new FakeLibEl());
  // SAFETY: minimal Document implementing getElementById and createElement for rom-library-binder tests.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: () => new FakeLibEl(),
  }) satisfies object as Document;
  return { doc, byId };
}

test('rom-library-view formats sizes, sorts by recency, validates filenames, and derives mismatch/items', () => {
  assert.equal(formatRomSize(512), '512 B');
  assert.equal(formatRomSize(2048), '2 KB');
  assert.equal(formatRomSize(16 * 1024 * 1024), '16 MB');
  assert.equal(isSupportedRomFileName('Smash.Z64'), true);
  assert.equal(isSupportedRomFileName('remix.v64'), true);
  assert.equal(isSupportedRomFileName('hack.n64'), true);
  assert.equal(isSupportedRomFileName('rom.zip'), true);
  assert.equal(isSupportedRomFileName('readme.txt'), false);

  const sorted = sortRomsByRecency([
    { sha256: 'a', name: 'Old', sizeBytes: 1024, savedAtMs: 10 },
    { sha256: 'b', name: 'New', sizeBytes: 12 * 1024 * 1024, savedAtMs: 50, verified: true, gameName: 'Smash 64' },
  ]);
  assert.deepEqual(
    sorted.map((e) => e.sha256),
    ['b', 'a'],
  );

  const guestView = buildRomLibraryView(
    [...sorted, { sha256: 'c', name: 'Peer.z64', sizeBytes: 4096, savedAtMs: 30, source: 'p2p' }],
    { isHost: false, activeHash: 'a', hostHash: 'c' },
  );
  assert.equal(guestView.visible, true);
  assert.equal(guestView.headerLabel, 'Your ROMs on this device');
  assert.equal(guestView.countText, '3 ROMs');
  assert.equal(guestView.items[0]?.badgeText, 'Verified — Smash 64');
  assert.equal(guestView.items[1]?.badgeText, "Matches host's game");
  assert.equal(guestView.items[1]?.fromHost, true);
  assert.equal(guestView.items[2]?.active, true);
  assert.equal(guestView.items[2]?.showUseButton, false);

  assert.equal(
    buildRomLibraryView(sorted, { isHost: true, isSpectator: true, activeHash: null, hostHash: null }).visible,
    false,
  );
  assert.equal(buildRomLibraryView([], { isHost: true, activeHash: null, hostHash: null }).visible, false);
  assert.equal(
    buildRomLibraryView([sorted[0]!], { isHost: true, activeHash: null, hostHash: null }).headerLabel,
    'ROM Library',
  );
  assert.equal(
    buildRomLibraryView([sorted[0]!], { isHost: true, activeHash: null, hostHash: null }).countText,
    '1 ROM',
  );

  assert.equal(buildRomMismatchView({ activeHash: 'a', hostHash: 'a' }).mismatch, false);
  assert.match(buildRomMismatchView({ activeHash: 'a', hostHash: 'b', hostGameName: 'Smash' }).message, /Smash/);
});

test('saveRomToLibrary handles persist, quota preflight, IDB QuotaExceededError fallback, delete, and touch', async () => {
  let persisted = false;
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const quotaPreflight = await saveRomToLibrary('ssb.z64', bytes, {
    storage: {
      persist: async () => {
        persisted = true;
        return true;
      },
      estimate: async () => ({ quota: 100, usage: 99 }),
    },
    openDb: async () => null,
  });
  assert.equal(persisted, true);
  assert.equal(quotaPreflight.cached, false);
  assert.equal(quotaPreflight.cacheWarning, STORAGE_FULL_WARNING);

  type FakeEntry = { sha256: string; name: string; sizeBytes: number; savedAtMs: number };
  const makeFakeDb = (opts: { quotaErr?: boolean; existing?: FakeEntry }) => {
    let closed = false;
    const tx: RomIdbTx = {
      error: opts.quotaErr ? { name: 'QuotaExceededError' } : null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      objectStore: () => ({
        put: (val) => {
          if (opts.existing) Object.assign(opts.existing, val);
          queueMicrotask(() => {
            if (opts.quotaErr) tx.onerror?.();
            else tx.oncomplete?.();
          });
          return { error: tx.error };
        },
        delete: () => {
          queueMicrotask(() => tx.oncomplete?.());
        },
        get: () => {
          const req: RomIdbGetReq = {
            result: opts.existing ?? null,
            onsuccess: null,
          };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
      }),
    };
    const db: RomDbLike = {
      transaction: () => tx,
      close: () => {
        closed = true;
      },
    };
    return { isClosed: () => closed, db };
  };

  const quotaDb = makeFakeDb({ quotaErr: true });
  const quotaFallback = await saveRomToLibrary('remix.z64', bytes, {
    storage: null,
    openDb: async () => quotaDb.db,
  });
  assert.equal(quotaFallback.cached, false);
  assert.equal(quotaFallback.cacheWarning, STORAGE_FULL_WARNING);
  assert.equal(quotaDb.isClosed(), true);

  const stored = { sha256: 'abc', name: 'ssb.z64', sizeBytes: 4, savedAtMs: 10 };
  const touchDb = makeFakeDb({ existing: stored });
  await touchCachedRom('abc', 999, { openDb: async () => touchDb.db });
  assert.equal(stored.savedAtMs, 999);
  const delDb = makeFakeDb({});
  assert.equal(await deleteCachedRom('abc', { openDb: async () => delDb.db }), true);
  assert.equal(await deleteCachedRom('abc', { openDb: async () => null }), false);
});

test('rom-library-binder renders via createElement/setShown, hides for spectators/empty, wires actions, and fixes #590', () => {
  const { doc, byId } = makeLibDoc();
  const selected: string[] = [];
  const deleted: string[] = [];
  let chose = 0;
  const binder = bindRomLibraryDom({
    doc,
    onSelectRom: (s) => selected.push(s),
    onDeleteRom: (s) => deleted.push(s),
    onChooseAnother: () => {
      chose += 1;
    },
  });

  binder.render([], { isHost: true, activeHash: null, hostHash: null });
  assert.equal(byId.get(PLAY_IDS.romLibrary)?.hidden, true);
  binder.render([{ sha256: 'h1', name: 'a.z64', sizeBytes: 2048, savedAtMs: 10 }], {
    isHost: false,
    isSpectator: true,
    activeHash: null,
    hostHash: null,
  });
  assert.equal(byId.get(PLAY_IDS.romLibrary)?.hidden, true);

  binder.render(
    [
      { sha256: 'h1', name: 'Active.z64', sizeBytes: 4096, savedAtMs: 20 },
      { sha256: 'h2', name: 'Other.z64', sizeBytes: 4096, savedAtMs: 10, verified: true, gameName: 'Remix' },
    ],
    { isHost: true, activeHash: 'h1', hostHash: null },
  );
  const container = byId.get(PLAY_IDS.romLibrary)!;
  assert.equal(container.hidden, false);
  const rows = container.findByClass('rom-library-item');
  assert.equal(rows.length, 2);
  rows[0]?.dispatchClick();
  rows[1]?.dispatchClick();
  assert.deepEqual(selected, ['h2']);
  const delStopped = { value: false };
  rows[1]?.findByClass('rom-delete')[0]?.dispatchClick(delStopped);
  assert.equal(delStopped.value, true);
  assert.deepEqual(deleted, ['h2']);

  binder.setMismatch({ activeHash: 'h1', hostHash: 'h2', hostGameName: 'Remix' });
  assert.equal(byId.get(PLAY_IDS.romMismatch)?.hidden, false);
  byId.get(PLAY_IDS.romMismatchChoose)?.dispatchClick();
  assert.equal(chose, 1);
  binder.dispose();

  // Issue #590 regression: choosing a replacement ROM resets previewOverlayOpen = false so #overlay cannot trap preview.
  const shellBinder = createShellBinder({ doc, localPid: 'p0', soloRequested: false, debugUi: false });
  const lobbyView: RoomView = {
    roomId: 'RM01',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 0,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    spectatorCount: 0,
    state: 'lobby',
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot === 0 ? 'p0' : null,
      name: null,
      seatGeneration: 1,
      connected: slot === 0,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: false,
      sealedAtFrame: null,
    })),
  };
  shellBinder.noteOwnRom(true, lobbyView);
  shellBinder.dispatch({ type: 'CORE_READY' });
  shellBinder.setPreviewOverlayOpen(true);
  assert.deepEqual([byId.get(PLAY_IDS.overlay)?.hidden, byId.get(PLAY_IDS.game)?.hidden], [false, true]);
  shellBinder.noteOwnRom(true, lobbyView);
  assert.deepEqual([byId.get(PLAY_IDS.overlay)?.hidden, byId.get(PLAY_IDS.game)?.hidden], [true, false]);
  shellBinder.dispose();
});
