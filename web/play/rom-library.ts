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
}

export interface LoadedRomRecord extends StoredRomMeta {
  readonly bytes: Uint8Array;
}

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

export async function saveRomToLibrary(name: string, bytes: Uint8Array): Promise<LoadedRomRecord> {
  const sha256 = await sha256RomBytes(bytes);
  const record: LoadedRomRecord = {
    sha256,
    name: name.slice(0, 120),
    sizeBytes: bytes.byteLength,
    savedAtMs: Date.now(),
    bytes,
  };
  const db = await openRomDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put({
          sha256: record.sha256,
          name: record.name,
          sizeBytes: record.sizeBytes,
          savedAtMs: record.savedAtMs,
          buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
    db.close();
  }
  return record;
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
