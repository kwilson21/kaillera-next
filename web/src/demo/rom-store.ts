/**
 * The demo's ROM cache: the last ROM dropped on the demo page, kept in
 * IndexedDB so that Reset (a page reload) comes back into a running engine
 * instead of the drop-ROM screen. Stop clears it, so the next visit starts
 * from the drop screen.
 */

const DB_NAME = 'kn-demo-rom';
const STORE = 'rom';
const KEY = 'current';

/** What is stored: the ROM's bytes and the name of the file it came from. */
export interface DemoRom {
  readonly bytes: Uint8Array;
  readonly name: string;
}

/** The record read back, if it holds bytes and a name (as the page checked before restoring). */
const demoRomOf = (record: IDBRequest['result']): DemoRom | null => {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return null;
  if (!(record.bytes instanceof Uint8Array)) return null;
  if (typeof record.name !== 'string' || record.name === '') return null;
  return { bytes: record.bytes, name: record.name };
};

/**
 * Open the database and run `use` on it, settling with what `use` settles
 * with, or `fallback` if the database cannot be opened or `use` throws.
 * `upgrade` creates the store when the database is new.
 */
const withDb = <A>(
  indexedDb: () => IDBFactory | undefined,
  upgrade: boolean,
  fallback: A,
  use: (db: IDBDatabase, settle: (value: A) => void) => void,
): Promise<A> =>
  new Promise((resolve) => {
    try {
      const factory = indexedDb();
      if (factory === undefined) {
        resolve(fallback);
        return;
      }
      const request = factory.open(DB_NAME, 1);
      if (upgrade) request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => {
        const db = request.result;
        const settle = (value: A): void => {
          db.close();
          resolve(value);
        };
        try {
          use(db, settle);
        } catch {
          settle(fallback);
        }
      };
      request.onerror = () => resolve(fallback);
    } catch {
      resolve(fallback);
    }
  });

/** The demo's ROM cache, on the page's IndexedDB unless another is given. */
export const demoRomStore = (indexedDb: () => IDBFactory | undefined = () => globalThis.indexedDB) => ({
  /** Keep this ROM in place of any other. */
  save: (bytes: Uint8Array, name: string): Promise<void> =>
    withDb(indexedDb, true, undefined, (db, settle) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ bytes, name }, KEY);
      tx.oncomplete = () => settle(undefined);
      tx.onerror = () => settle(undefined);
    }),
  /** The ROM kept, or null if there is none. */
  load: (): Promise<DemoRom | null> =>
    withDb<DemoRom | null>(indexedDb, true, null, (db, settle) => {
      const tx = db.transaction(STORE, 'readonly');
      const get = tx.objectStore(STORE).get(KEY);
      get.onsuccess = () => settle(demoRomOf(get.result));
      get.onerror = () => settle(null);
    }),
  /** Forget the ROM kept. */
  clear: (): Promise<void> =>
    withDb(indexedDb, false, undefined, (db, settle) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(KEY);
      tx.oncomplete = () => settle(undefined);
      tx.onerror = () => settle(undefined);
    }),
});

export type DemoRomStore = ReturnType<typeof demoRomStore>;
