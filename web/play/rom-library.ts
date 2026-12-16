import { KNOWN_ROMS, type KnownRomEntry } from '../../shared/roms/known-roms.ts';
import { ensureLegacyMigrationOnce, type MigrationDbLike, type MigrationStorageLike } from './rom-library-migration.ts';

/**
 * Local IndexedDB ROM Library for v2 Play (ADR v3.1 D14).
 * ROM bytes stay strictly local on the player's device (never uploaded to the server).
 */
const DB_NAME = 'kaillera-next-v2-roms';
const DB_VERSION = 1;
const STORE_NAME = 'roms';

export interface StoredRomMeta {
  readonly sha256: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly savedAtMs: number;
  readonly source?: 'local' | 'p2p' | undefined;
  readonly verified?: boolean | undefined;
  readonly gameName?: string | null | undefined;
}

export interface LoadedRomRecord extends StoredRomMeta {
  readonly bytes: Uint8Array;
  readonly cached?: boolean | undefined;
  readonly cacheWarning?: string | undefined;
}

export interface StorageEstimator {
  estimate?: (() => Promise<{ readonly quota?: number | undefined; readonly usage?: number | undefined }>) | undefined;
  persist?: (() => Promise<boolean>) | undefined;
}

export interface KnownRomMatch {
  readonly verified: boolean;
  readonly gameName: string | null;
  readonly gameId: KnownRomEntry['gameId'] | null;
}

export function resolveKnownRom(sha256: string): KnownRomMatch {
  const clean = sha256.trim().toLowerCase().replace(/^s/, '');
  const entry = KNOWN_ROMS.find((r) => r.sha256 === clean);
  return entry
    ? { verified: true, gameName: entry.game, gameId: entry.gameId }
    : { verified: false, gameName: null, gameId: null };
}

export interface RomIdbPutReq {
  readonly error: { readonly name: string } | null;
}

export interface RomIdbGetReq {
  readonly result: {
    readonly sha256?: string;
    readonly name?: string;
    readonly sizeBytes?: number;
    readonly savedAtMs?: number;
    readonly source?: 'local' | 'p2p' | undefined;
    readonly buffer?: ArrayBuffer | undefined;
  } | null;
  onsuccess: ((ev: Event) => void) | null;
}

export interface RomIdbCursor {
  readonly value?: Partial<StoredRomMeta> | undefined;
  continue(): void;
}

export interface RomIdbListReq<T> {
  readonly result?: T | undefined;
  onsuccess: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
}

export interface RomIdbStore {
  put(value: {
    readonly sha256: string;
    readonly name: string;
    readonly sizeBytes: number;
    readonly savedAtMs: number;
    readonly source?: 'local' | 'p2p' | undefined;
    readonly verified?: boolean | undefined;
    readonly gameName?: string | null | undefined;
    readonly buffer?: ArrayBuffer | undefined;
  }): RomIdbPutReq;
  delete(key: string): void;
  get(key: string): RomIdbGetReq;
  openCursor?(): RomIdbListReq<RomIdbCursor | null>;
  getAll?(): RomIdbListReq<readonly Partial<StoredRomMeta>[]>;
}

export interface RomIdbTx {
  readonly error: { readonly name: string } | null;
  oncomplete: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onabort: ((ev: Event) => void) | null;
  objectStore(name: string): RomIdbStore;
}

export interface RomDbLike {
  transaction(storeNames: string, mode: 'readonly' | 'readwrite'): RomIdbTx;
  close(): void;
}

export const DEFAULT_IDB_OP_TIMEOUT_MS = 5_000;
export const DEFAULT_STORAGE_CHECK_TIMEOUT_MS = 1_500;

export interface RomLibraryDeps {
  readonly openDb?: (() => Promise<RomDbLike | null>) | undefined;
  readonly openLegacyDb?: (() => Promise<MigrationDbLike | null>) | undefined;
  readonly skipLegacyMigration?: boolean | undefined;
  readonly storage?: StorageEstimator | null | undefined;
  readonly migrationStorage?: MigrationStorageLike | null | undefined;
  readonly idbTimeoutMs?: number | undefined;
  readonly storageTimeoutMs?: number | undefined;
}

export function withIdbDeadline<T>(work: Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const expired = new Promise<T>((resolve) => {
    timer = globalThis.setTimeout(() => resolve(fallback), timeoutMs);
  });
  return Promise.race([work.catch(() => fallback), expired]).finally(() => globalThis.clearTimeout(timer ?? undefined));
}

export const STORAGE_FULL_WARNING = 'Storage full — ROM loaded for this session only.';

export async function sha256RomBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', copy));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

function openRomDb(timeoutMs = DEFAULT_IDB_OP_TIMEOUT_MS): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return withIdbDeadline(
    new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'sha256' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    }),
    null,
    timeoutMs,
  );
}

function openLibDb(deps: RomLibraryDeps, timeoutMs: number): Promise<RomDbLike | null> {
  return withIdbDeadline<RomDbLike | null>(deps.openDb ? deps.openDb() : openRomDb(timeoutMs), null, timeoutMs);
}

function isQuotaName(name: string | undefined): boolean {
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

export async function saveRomToLibrary(
  name: string,
  bytes: Uint8Array,
  deps: RomLibraryDeps = {},
): Promise<LoadedRomRecord> {
  const sha256 = await sha256RomBytes(bytes);
  const known = resolveKnownRom(sha256);
  const record: LoadedRomRecord = {
    sha256,
    name: name.slice(0, 120),
    sizeBytes: bytes.byteLength,
    savedAtMs: Date.now(),
    source: 'local',
    verified: known.verified,
    gameName: known.gameName,
    bytes,
  };
  const storage = deps.storage === undefined ? globalThis.navigator?.storage : deps.storage;
  const storageTimeoutMs = deps.storageTimeoutMs ?? DEFAULT_STORAGE_CHECK_TIMEOUT_MS;
  const callStorage = <T>(fn: (() => Promise<T>) | undefined, fallback: T): Promise<T> =>
    typeof fn === 'function'
      ? withIdbDeadline(
          Promise.resolve().then(() => fn.call(storage)),
          fallback,
          storageTimeoutMs,
        )
      : Promise.resolve(fallback);
  await callStorage(storage?.persist, false);
  const est = await callStorage(storage?.estimate, null);
  if (
    est &&
    typeof est.quota === 'number' &&
    typeof est.usage === 'number' &&
    est.quota - est.usage < bytes.byteLength
  ) {
    return { ...record, cached: false, cacheWarning: STORAGE_FULL_WARNING };
  }

  const timeoutMs = deps.idbTimeoutMs ?? DEFAULT_IDB_OP_TIMEOUT_MS;
  const db = await openLibDb(deps, timeoutMs);
  if (!db) return { ...record, cached: false };

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const outcome = await withIdbDeadline<'saved' | 'quota' | 'error'>(
    new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const req = tx.objectStore(STORE_NAME).put({
          sha256: record.sha256,
          name: record.name,
          sizeBytes: record.sizeBytes,
          savedAtMs: record.savedAtMs,
          source: record.source,
          verified: record.verified,
          gameName: record.gameName,
          buffer: copy.buffer,
        });
        tx.oncomplete = () => resolve('saved');
        tx.onerror = () => resolve(isQuotaName(tx.error?.name) || isQuotaName(req.error?.name) ? 'quota' : 'error');
        tx.onabort = () => resolve(isQuotaName(tx.error?.name) || isQuotaName(req.error?.name) ? 'quota' : 'error');
      } catch (err) {
        resolve(err instanceof Error && isQuotaName(err.name) ? 'quota' : 'error');
      }
    }),
    'error',
    timeoutMs,
  ).finally(() => db.close());
  if (outcome === 'saved') return { ...record, cached: true };
  if (outcome === 'quota') return { ...record, cached: false, cacheWarning: STORAGE_FULL_WARNING };
  return { ...record, cached: false };
}

function projectRomMeta(row: Partial<StoredRomMeta> | null | undefined): StoredRomMeta | null {
  if (!row || typeof row !== 'object') return null;
  if (typeof row.sha256 !== 'string' || typeof row.name !== 'string' || typeof row.sizeBytes !== 'number') return null;
  const known = resolveKnownRom(row.sha256);
  return {
    sha256: row.sha256,
    name: row.name,
    sizeBytes: row.sizeBytes,
    savedAtMs: typeof row.savedAtMs === 'number' ? row.savedAtMs : 0,
    source: row.source === 'p2p' ? 'p2p' : 'local',
    verified: known.verified || row.verified === true,
    gameName: known.gameName ?? (typeof row.gameName === 'string' ? row.gameName : null),
  };
}

async function runLibTx<T>(
  deps: RomLibraryDeps,
  mode: 'readonly' | 'readwrite',
  fallback: T,
  fn: (store: RomIdbStore, tx: RomIdbTx, done: (val: T) => void) => void,
): Promise<T> {
  const timeoutMs = deps.idbTimeoutMs ?? DEFAULT_IDB_OP_TIMEOUT_MS;
  const db = await openLibDb(deps, timeoutMs);
  if (!db) return fallback;
  const work = new Promise<T>((resolve) => {
    const done = (val: T) => {
      db.close();
      resolve(val);
    };
    try {
      const tx = db.transaction(STORE_NAME, mode);
      tx.onerror = () => done(fallback);
      tx.onabort = () => done(fallback);
      fn(tx.objectStore(STORE_NAME), tx, done);
    } catch {
      done(fallback);
    }
  });
  return withIdbDeadline(work, fallback, timeoutMs).finally(() => db.close());
}

function maybeMigrateLegacy(deps: RomLibraryDeps): Promise<number> {
  if (deps.skipLegacyMigration) return Promise.resolve(0);
  if (deps.openDb && !deps.openLegacyDb) return Promise.resolve(0);
  const timeoutMs = deps.idbTimeoutMs ?? DEFAULT_IDB_OP_TIMEOUT_MS;
  return ensureLegacyMigrationOnce({
    openLegacyDb: deps.openLegacyDb,
    openTargetDb: () => openLibDb(deps, timeoutMs),
    storage: deps.migrationStorage,
    timeoutMs,
    withDeadline: withIdbDeadline,
  });
}

export async function listCachedRoms(deps: RomLibraryDeps = {}): Promise<StoredRomMeta[]> {
  await maybeMigrateLegacy(deps);
  return runLibTx<StoredRomMeta[]>(deps, 'readonly', [], (store, _tx, done) => {
    const metas: StoredRomMeta[] = [];
    const finish = (out: StoredRomMeta[]) => done(out.sort((a, b) => b.savedAtMs - a.savedAtMs));
    const push = (row: Partial<StoredRomMeta> | null | undefined) => {
      const m = projectRomMeta(row);
      if (m) metas.push(m);
    };
    const cur = store.openCursor?.();
    if (cur) {
      cur.onsuccess = () => (cur.result ? (push(cur.result.value), cur.result.continue()) : finish(metas));
      cur.onerror = () => done([]);
      return;
    }
    const all = store.getAll?.();
    if (!all) return done([]);
    all.onsuccess = () => {
      if (Array.isArray(all.result)) all.result.forEach(push);
      finish(metas);
    };
    all.onerror = () => done([]);
  });
}

export async function loadCachedRom(sha256: string, deps: RomLibraryDeps = {}): Promise<LoadedRomRecord | null> {
  await maybeMigrateLegacy(deps);
  const timeoutMs = deps.idbTimeoutMs ?? DEFAULT_IDB_OP_TIMEOUT_MS;
  const db = await openRomDb(timeoutMs);
  if (!db) return null;
  const work = new Promise<LoadedRomRecord | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(sha256);
      req.onsuccess = () => {
        const raw: unknown = req.result;
        db.close();
        if (!raw || typeof raw !== 'object') {
          resolve(null);
          return;
        }
        const shaVal = 'sha256' in raw ? raw.sha256 : null;
        const nameVal = 'name' in raw ? raw.name : null;
        const bufVal = 'buffer' in raw ? raw.buffer : null;
        const savedVal = 'savedAtMs' in raw ? raw.savedAtMs : 0;
        if (typeof shaVal !== 'string' || typeof nameVal !== 'string' || !(bufVal instanceof ArrayBuffer)) {
          resolve(null);
          return;
        }
        const known = resolveKnownRom(shaVal);
        resolve({
          sha256: shaVal,
          name: nameVal,
          sizeBytes: bufVal.byteLength,
          savedAtMs: typeof savedVal === 'number' ? savedVal : 0,
          verified: known.verified,
          gameName: known.gameName,
          bytes: new Uint8Array(bufVal),
        });
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
  return withIdbDeadline(work, null, timeoutMs).finally(() => db.close());
}

export function deleteCachedRom(sha256: string, deps: RomLibraryDeps = {}): Promise<boolean> {
  return runLibTx(deps, 'readwrite', false, (store, tx, done) => {
    store.delete(sha256);
    tx.oncomplete = () => done(true);
  });
}

export async function touchCachedRom(sha256: string, nowMs = Date.now(), deps: RomLibraryDeps = {}): Promise<void> {
  await runLibTx<void>(deps, 'readwrite', undefined, (store, tx, done) => {
    const req = store.get(sha256);
    req.onsuccess = () => {
      const raw = req.result;
      if (
        raw &&
        typeof raw === 'object' &&
        typeof raw.sha256 === 'string' &&
        typeof raw.name === 'string' &&
        typeof raw.sizeBytes === 'number'
      ) {
        store.put({ ...raw, sha256: raw.sha256, name: raw.name, sizeBytes: raw.sizeBytes, savedAtMs: nowMs });
      }
    };
    tx.oncomplete = () => done(undefined);
  });
}
