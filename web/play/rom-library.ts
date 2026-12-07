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
  onsuccess: (() => void) | null;
}

export interface RomIdbStore {
  put(value: {
    readonly sha256: string;
    readonly name: string;
    readonly sizeBytes: number;
    readonly savedAtMs: number;
    readonly source?: 'local' | 'p2p' | undefined;
    readonly buffer?: ArrayBuffer | undefined;
  }): RomIdbPutReq;
  delete(key: string): void;
  get(key: string): RomIdbGetReq;
}

export interface RomIdbTx {
  readonly error: { readonly name: string } | null;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  objectStore(name: string): RomIdbStore;
}

export interface RomDbLike {
  transaction(storeNames: string, mode: 'readonly' | 'readwrite'): RomIdbTx;
  close(): void;
}

export interface RomLibraryDeps {
  readonly openDb?: (() => Promise<RomDbLike | null>) | undefined;
  readonly storage?: StorageEstimator | null | undefined;
}

export const STORAGE_FULL_WARNING = 'Storage full — ROM loaded for this session only.';

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256RomBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  return bytesToHex(new Uint8Array(digest));
}

function openRomDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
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
  });
}

function isQuotaName(name: string | undefined): boolean {
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

function isCaughtQuotaError(err: Error | DOMException | null): boolean {
  return err !== null && isQuotaName(err.name);
}

export async function saveRomToLibrary(
  name: string,
  bytes: Uint8Array,
  deps: RomLibraryDeps = {},
): Promise<LoadedRomRecord> {
  const sha256 = await sha256RomBytes(bytes);
  const record: LoadedRomRecord = {
    sha256,
    name: name.slice(0, 120),
    sizeBytes: bytes.byteLength,
    savedAtMs: Date.now(),
    source: 'local',
    bytes,
  };
  const storage = deps.storage === undefined ? globalThis.navigator?.storage : deps.storage;
  try {
    await storage?.persist?.();
  } catch {
    // Storage persistence request is best-effort.
  }
  try {
    const est = await storage?.estimate?.();
    if (
      est &&
      typeof est.quota === 'number' &&
      typeof est.usage === 'number' &&
      est.quota - est.usage < bytes.byteLength
    ) {
      return { ...record, cached: false, cacheWarning: STORAGE_FULL_WARNING };
    }
  } catch {
    // Storage estimate may be unavailable in restricted contexts.
  }

  const db = await (deps.openDb ?? openRomDb)();
  if (!db) return { ...record, cached: false };

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const outcome = await new Promise<'saved' | 'quota' | 'error'>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).put({
        sha256: record.sha256,
        name: record.name,
        sizeBytes: record.sizeBytes,
        savedAtMs: record.savedAtMs,
        source: record.source,
        buffer: copy.buffer,
      });
      tx.oncomplete = () => resolve('saved');
      tx.onerror = () => resolve(isQuotaName(tx.error?.name) || isQuotaName(req.error?.name) ? 'quota' : 'error');
      tx.onabort = () => resolve(isQuotaName(tx.error?.name) || isQuotaName(req.error?.name) ? 'quota' : 'error');
    } catch (err) {
      const domErr = err instanceof Error ? err : null;
      resolve(isCaughtQuotaError(domErr) ? 'quota' : 'error');
    }
  });
  db.close();
  if (outcome === 'saved') return { ...record, cached: true };
  if (outcome === 'quota') return { ...record, cached: false, cacheWarning: STORAGE_FULL_WARNING };
  return { ...record, cached: false };
}

export async function listCachedRoms(): Promise<StoredRomMeta[]> {
  const db = await openRomDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        const metas: StoredRomMeta[] = [];
        for (const row of rows) {
          if (
            row &&
            typeof row === 'object' &&
            typeof row.sha256 === 'string' &&
            typeof row.name === 'string' &&
            typeof row.sizeBytes === 'number'
          ) {
            metas.push({
              sha256: row.sha256,
              name: row.name,
              sizeBytes: row.sizeBytes,
              savedAtMs: typeof row.savedAtMs === 'number' ? row.savedAtMs : 0,
              source: row.source === 'p2p' ? 'p2p' : 'local',
              verified: row.verified === true,
              gameName: typeof row.gameName === 'string' ? row.gameName : null,
            });
          }
        }
        metas.sort((a, b) => b.savedAtMs - a.savedAtMs);
        db.close();
        resolve(metas);
      };
      req.onerror = () => {
        db.close();
        resolve([]);
      };
    } catch {
      db.close();
      resolve([]);
    }
  });
}

export async function loadCachedRom(sha256: string): Promise<LoadedRomRecord | null> {
  const db = await openRomDb();
  if (!db) return null;
  return new Promise((resolve) => {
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
        resolve({
          sha256: shaVal,
          name: nameVal,
          sizeBytes: bufVal.byteLength,
          savedAtMs: typeof savedVal === 'number' ? savedVal : 0,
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
}

export async function deleteCachedRom(sha256: string, deps: RomLibraryDeps = {}): Promise<boolean> {
  const db = await (deps.openDb ?? openRomDb)();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(sha256);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}

export async function touchCachedRom(sha256: string, nowMs = Date.now(), deps: RomLibraryDeps = {}): Promise<void> {
  const db = await (deps.openDb ?? openRomDb)();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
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
          store.put({
            ...raw,
            sha256: raw.sha256,
            name: raw.name,
            sizeBytes: raw.sizeBytes,
            savedAtMs: nowMs,
          });
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
