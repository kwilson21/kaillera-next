import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSafeStorage, type StorageHost, type StoreName } from '../../web/src/site/storage.ts';

/** A Storage that works, or one that throws on every use the way a blocked store does. */
const fakeStore = (blocked: boolean): Storage & { readonly values: Map<string, string> } => {
  const values = new Map<string, string>();
  const refuse = (): never => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };
  return {
    values,
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => (blocked ? refuse() : (values.get(key) ?? null)),
    setItem: (key, value) => {
      if (blocked) refuse();
      values.set(key, value);
    },
    removeItem: (key) => {
      if (blocked) refuse();
      values.delete(key);
    },
  };
};

// ── the code this replaced, kept as an oracle ────────────────────────────────
// web/static/storage.js as of #166, with `window` as a parameter.
const oldStorage = (win: StorageHost) => {
  const mem = new Map<string, string>();
  const canUse = (store: StoreName) => {
    try {
      const k = '__kn__';
      win[store].setItem(k, '1');
      win[store].removeItem(k);
      return true;
    } catch {
      return false;
    }
  };
  const ok = { localStorage: canUse('localStorage'), sessionStorage: canUse('sessionStorage') };
  return {
    get: (store: StoreName, key: string) =>
      ok[store] ? win[store].getItem(key) : (mem.get(`${store}:${key}`) ?? null),
    set: (store: StoreName, key: string, val: string) =>
      ok[store] ? win[store].setItem(key, val) : mem.set(`${store}:${key}`, val),
    remove: (store: StoreName, key: string) => (ok[store] ? win[store].removeItem(key) : mem.delete(`${store}:${key}`)),
  };
};

const STORES: readonly StoreName[] = ['localStorage', 'sessionStorage'];

test('reads, writes and removals match the old script, with either store blocked', () => {
  let compared = 0;
  for (const localBlocked of [false, true]) {
    for (const sessionBlocked of [false, true]) {
      const oldHost = { localStorage: fakeStore(localBlocked), sessionStorage: fakeStore(sessionBlocked) };
      const newHost = { localStorage: fakeStore(localBlocked), sessionStorage: fakeStore(sessionBlocked) };
      const old = oldStorage(oldHost);
      const next = createSafeStorage(newHost);
      const same = (): void => {
        for (const store of STORES) {
          for (const key of ['a', 'b', 'missing']) {
            assert.equal(next.get(store, key), old.get(store, key));
            compared++;
          }
          assert.deepEqual([...newHost[store].values], [...oldHost[store].values]);
        }
      };
      same();
      for (const store of STORES) {
        old.set(store, 'a', `${store}-1`);
        next.set(store, 'a', `${store}-1`);
        old.set(store, 'b', '2');
        next.set(store, 'b', '2');
      }
      same();
      for (const store of STORES) {
        old.remove(store, 'a');
        next.remove(store, 'a');
      }
      same();
    }
  }
  assert.equal(compared, 4 * 3 * 2 * 3);
});

test('listing a prefix sees only keys in the selected store, including when storage is blocked', () => {
  for (const blocked of [true, false]) {
    const storage = createSafeStorage({ localStorage: fakeStore(blocked), sessionStorage: fakeStore(false) });
    storage.set('localStorage', 'return:one', 'a');
    storage.set('localStorage', 'unrelated', 'b');
    storage.set('sessionStorage', 'return:session', 'c');
    assert.deepEqual(storage.keys?.('localStorage', 'return:'), ['return:one']);
  }
});

test('a blocked store keeps what the page saved, in memory, apart from the other store', () => {
  const host = { localStorage: fakeStore(true), sessionStorage: fakeStore(false) };
  const storage = createSafeStorage(host);
  storage.set('localStorage', 'name', 'Fox');
  storage.set('sessionStorage', 'name', 'Falco');
  assert.equal(storage.get('localStorage', 'name'), 'Fox');
  assert.equal(storage.get('sessionStorage', 'name'), 'Falco');
  assert.equal(host.sessionStorage.values.get('name'), 'Falco');
  storage.remove('localStorage', 'name');
  assert.equal(storage.get('localStorage', 'name'), null);
});

test('the probe leaves nothing behind in a store that works', () => {
  const host = { localStorage: fakeStore(false), sessionStorage: fakeStore(false) };
  createSafeStorage(host);
  assert.equal(host.localStorage.values.size, 0);
  assert.equal(host.sessionStorage.values.size, 0);
});

test('a window whose storage property itself throws is treated as blocked', () => {
  const host: StorageHost = {
    get localStorage(): Storage {
      throw new DOMException('denied', 'SecurityError');
    },
    sessionStorage: fakeStore(false),
  };
  const storage = createSafeStorage(host);
  storage.set('localStorage', 'k', 'v');
  assert.equal(storage.get('localStorage', 'k'), 'v');
});

test('QuotaExceededError fallback writes are visible to get() and cleared once real storage succeeds', () => {
  let quotaFull = false;
  const backing = new Map<string, string>();
  const quotaStore: Storage = {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    key: (i) => [...backing.keys()][i] ?? null,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (quotaFull) throw new DOMException('quota exceeded', 'QuotaExceededError');
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
  };
  const storage = createSafeStorage({ localStorage: quotaStore, sessionStorage: fakeStore(false) });
  storage.set('localStorage', 'profile', 'v1');
  assert.equal(storage.get('localStorage', 'profile'), 'v1');

  quotaFull = true;
  storage.set('localStorage', 'profile', 'v2-fallback');
  assert.equal(storage.get('localStorage', 'profile'), 'v2-fallback');

  quotaFull = false;
  storage.set('localStorage', 'profile', 'v3-persisted');
  assert.equal(backing.get('profile'), 'v3-persisted');
  assert.equal(storage.get('localStorage', 'profile'), 'v3-persisted');

  storage.remove('localStorage', 'profile');
  assert.equal(storage.get('localStorage', 'profile'), null);
});

test('a store that is already full on load still serves reads, key listings, and removals', () => {
  let quotaFull = true;
  const backing = new Map<string, string>([
    ['kn:saved', 'existing'],
    ['kn:old', 'stale'],
  ]);
  const fullOnLoadStore: Storage = {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    key: (i) => [...backing.keys()][i] ?? null,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (quotaFull) throw new DOMException('quota exceeded', 'QuotaExceededError');
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
  };
  const storage = createSafeStorage({ localStorage: fullOnLoadStore, sessionStorage: fakeStore(false) });

  assert.equal(storage.get('localStorage', 'kn:saved'), 'existing');
  assert.deepEqual(storage.keys?.('localStorage', 'kn:').sort(), ['kn:old', 'kn:saved']);

  storage.set('localStorage', 'kn:new', 'mem-only');
  assert.equal(storage.get('localStorage', 'kn:new'), 'mem-only');

  storage.remove('localStorage', 'kn:old');
  assert.equal(backing.has('kn:old'), false);
  assert.equal(storage.get('localStorage', 'kn:old'), null);

  quotaFull = false;
  storage.set('localStorage', 'kn:new', 'persisted');
  assert.equal(backing.get('kn:new'), 'persisted');
});
