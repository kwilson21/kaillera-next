import { KNOWN_ROMS } from '../../shared/roms/known-roms.ts';

export const LEGACY_V1_ROM_DB_NAME = 'kaillera-rom-cache';
export const LEGACY_V1_MIGRATION_DONE_KEY = 'kn_v2_legacy_rom_migrated_v1';
const LEGACY_STORE_NAME = 'roms';
const V2_STORE_NAME = 'roms';
const DEFAULT_MIGRATION_TIMEOUT_MS = 5_000;
const HEX_64_RE = /^[a-f0-9]{64}$/i;

export interface LegacyRomRecord {
  readonly sha256?: string | undefined;
  readonly blob?: ArrayBuffer | ArrayBufferView | undefined;
  readonly buffer?: ArrayBuffer | ArrayBufferView | undefined;
  readonly name?: string | undefined;
  readonly size?: number | undefined;
  readonly sizeBytes?: number | undefined;
  readonly source?: string | undefined;
  readonly verified?: boolean | undefined;
  readonly gameName?: string | null | undefined;
  readonly addedAt?: number | undefined;
  readonly savedAtMs?: number | undefined;
}

export type LegacyCursorValue = LegacyRomRecord | ArrayBuffer | ArrayBufferView | null | undefined;

export interface MigrationCursor {
  readonly key?: IDBValidKey | undefined;
  readonly value?: LegacyCursorValue;
  continue(): void;
}

export interface MigrationReq<T> {
  readonly result?: T | undefined;
  onsuccess: ((ev: Event) => void) | null;
  onerror?: ((ev: Event) => void) | null;
}

export interface MigratedRomEntry {
  readonly sha256: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly savedAtMs: number;
  readonly source?: 'local' | 'p2p' | undefined;
  readonly verified?: boolean | undefined;
  readonly gameName?: string | null | undefined;
  readonly buffer?: ArrayBuffer | undefined;
}

export interface MigrationStore {
  get?(key: string): MigrationReq<LegacyRomRecord | null>;
  put?(value: MigratedRomEntry): void;
  openCursor?(): MigrationReq<MigrationCursor | null>;
}

export interface MigrationTx {
  oncomplete: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onabort: ((ev: Event) => void) | null;
  objectStore(name: string): MigrationStore;
}

export interface MigrationDbLike {
  readonly objectStoreNames?: { contains(name: string): boolean } | undefined;
  transaction(storeName: string, mode: 'readonly' | 'readwrite'): MigrationTx;
  close(): void;
}

export interface MigrationStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface LegacyMigrationDeps {
  readonly openLegacyDb?: (() => Promise<MigrationDbLike | null>) | undefined;
  readonly openTargetDb?: (() => Promise<MigrationDbLike | null>) | undefined;
  readonly storage?: MigrationStorageLike | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly withDeadline?: (<T>(work: Promise<T>, fallback: T, timeoutMs: number) => Promise<T>) | undefined;
}

function resolveMigrationStorage(deps: LegacyMigrationDeps): MigrationStorageLike | null {
  if (deps.storage !== undefined) return deps.storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readDoneFlag(storage: MigrationStorageLike | null): boolean {
  try {
    return storage?.getItem(LEGACY_V1_MIGRATION_DONE_KEY) === '1';
  } catch {
    return false;
  }
}

function markDoneFlag(storage: MigrationStorageLike | null): void {
  try {
    storage?.setItem(LEGACY_V1_MIGRATION_DONE_KEY, '1');
  } catch {
    /* ignore */
  }
}

function coerceLegacyBuffer(val: LegacyCursorValue): ArrayBuffer | null {
  if (val instanceof ArrayBuffer) return val;
  if (ArrayBuffer.isView(val)) {
    const view = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    return view.slice().buffer;
  }
  return null;
}

let sessionMigrationPromise: Promise<number> | null = null;

export function resetLegacyMigrationState(): void {
  sessionMigrationPromise = null;
}

type OpenLegacyResult =
  | { readonly status: 'open'; readonly db: MigrationDbLike }
  | { readonly status: 'absent' }
  | { readonly status: 'error' };

type ReadLegacyResult =
  | { readonly status: 'ok'; readonly items: Array<{ key: string | null; row: LegacyRomRecord }> }
  | { readonly status: 'error' };

async function openExistingLegacyDb(
  timeoutMs: number,
  runTimed: <T>(work: Promise<T>, fallback: T, ms: number) => Promise<T>,
): Promise<OpenLegacyResult> {
  if (typeof indexedDB === 'undefined') return { status: 'error' };
  if (typeof indexedDB.databases === 'function') {
    const dbs = await runTimed(indexedDB.databases(), null, timeoutMs);
    if (!dbs) return { status: 'error' };
    if (!dbs.some((d) => d.name === LEGACY_V1_ROM_DB_NAME)) return { status: 'absent' };
  }
  return runTimed<OpenLegacyResult>(
    new Promise<OpenLegacyResult>((resolve) => {
      let abortedNew = false;
      try {
        const req = indexedDB.open(LEGACY_V1_ROM_DB_NAME);
        req.onupgradeneeded = () => {
          abortedNew = true;
          try {
            req.transaction?.abort();
          } catch {
            /* ignore */
          }
          resolve({ status: 'absent' });
        };
        req.onsuccess = () => {
          const db = req.result;
          if (abortedNew || (db.objectStoreNames && !db.objectStoreNames.contains(LEGACY_STORE_NAME))) {
            db.close();
            resolve({ status: 'absent' });
            return;
          }
          resolve({ status: 'open', db });
        };
        req.onerror = () => resolve({ status: 'error' });
      } catch {
        resolve({ status: 'error' });
      }
    }),
    { status: 'error' },
    timeoutMs,
  );
}

async function digestSha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buf));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function readLegacyEntries(
  legacyDb: MigrationDbLike,
  timeoutMs: number,
  runTimed: <T>(work: Promise<T>, fallback: T, ms: number) => Promise<T>,
): Promise<ReadLegacyResult> {
  return runTimed<ReadLegacyResult>(
    new Promise<ReadLegacyResult>((resolve) => {
      const items: Array<{ key: string | null; row: LegacyRomRecord }> = [];
      try {
        const tx = legacyDb.transaction(LEGACY_STORE_NAME, 'readonly');
        const store = tx.objectStore(LEGACY_STORE_NAME);
        const cur = store.openCursor?.();
        if (!cur) return resolve({ status: 'error' });
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return resolve({ status: 'ok', items });
          const key = typeof c.key === 'string' || typeof c.key === 'number' ? String(c.key) : null;
          const directBuf = coerceLegacyBuffer(c.value);
          if (directBuf) {
            items.push({ key, row: { blob: directBuf } });
          } else if (
            c.value &&
            typeof c.value === 'object' &&
            !(c.value instanceof ArrayBuffer) &&
            !ArrayBuffer.isView(c.value)
          ) {
            items.push({ key, row: c.value });
          }
          c.continue();
        };
        cur.onerror = () => resolve({ status: 'error' });
        tx.onerror = () => resolve({ status: 'error' });
        tx.onabort = () => resolve({ status: 'error' });
      } catch {
        resolve({ status: 'error' });
      }
    }),
    { status: 'error' },
    timeoutMs,
  );
}

async function writeMissingToV2(
  targetDb: MigrationDbLike,
  items: ReadonlyArray<{ key: string | null; row: LegacyRomRecord }>,
  timeoutMs: number,
  runTimed: <T>(work: Promise<T>, fallback: T, ms: number) => Promise<T>,
): Promise<{ migrated: number; allCompleted: boolean }> {
  let migrated = 0;
  let allCompleted = true;
  for (const item of items) {
    const buf = coerceLegacyBuffer(item.row.blob) ?? coerceLegacyBuffer(item.row.buffer);
    if (!buf || buf.byteLength === 0) continue;
    const rawCandidate = item.row.sha256?.trim() || (item.key?.trim() ?? '');
    const sha256 = (HEX_64_RE.test(rawCandidate) ? rawCandidate : await digestSha256Hex(buf)).toLowerCase();
    if (!sha256) continue;

    const status = await runTimed<'inserted' | 'exists' | 'error'>(
      new Promise<'inserted' | 'exists' | 'error'>((resolve) => {
        let alreadyPresent = false;
        try {
          const tx = targetDb.transaction(V2_STORE_NAME, 'readwrite');
          const store = tx.objectStore(V2_STORE_NAME);
          const putEntry = (): void => {
            const known = KNOWN_ROMS.find((r) => r.sha256 === sha256);
            store.put?.({
              sha256,
              name: (typeof item.row.name === 'string' && item.row.name
                ? item.row.name
                : known?.game
                  ? `${known.game}.z64`
                  : `${sha256.slice(0, 8)}.z64`
              ).slice(0, 120),
              sizeBytes: buf.byteLength,
              savedAtMs:
                typeof item.row.savedAtMs === 'number'
                  ? item.row.savedAtMs
                  : typeof item.row.addedAt === 'number'
                    ? item.row.addedAt
                    : Date.now(),
              source: item.row.source === 'p2p' ? 'p2p' : 'local',
              verified: Boolean(known) || item.row.verified === true,
              gameName: known?.game ?? (typeof item.row.gameName === 'string' ? item.row.gameName : null),
              buffer: buf,
            });
          };
          const getReq = store.get?.(sha256);
          if (getReq) {
            getReq.onsuccess = () => {
              if (getReq.result) {
                alreadyPresent = true;
                resolve('exists');
                return;
              }
              putEntry();
            };
            getReq.onerror = () => resolve('error');
          } else {
            putEntry();
          }
          tx.oncomplete = () => resolve(alreadyPresent ? 'exists' : 'inserted');
          tx.onerror = () => resolve('error');
          tx.onabort = () => resolve('error');
        } catch {
          resolve('error');
        }
      }),
      'error',
      timeoutMs,
    );
    if (status === 'inserted') migrated += 1;
    else if (status === 'error') allCompleted = false;
  }
  return { migrated, allCompleted };
}

async function resolveLegacyOpen(
  deps: LegacyMigrationDeps,
  timeoutMs: number,
  runTimed: <T>(work: Promise<T>, fallback: T, ms: number) => Promise<T>,
): Promise<OpenLegacyResult> {
  if (!deps.openLegacyDb) return openExistingLegacyDb(timeoutMs, runTimed);
  try {
    const db = await deps.openLegacyDb();
    return db ? { status: 'open', db } : { status: 'absent' };
  } catch {
    return { status: 'error' };
  }
}

/**
 * Lazily copies ROM entries from v1 IndexedDB `'kaillera-rom-cache'` into v2 `'kaillera-next-v2-roms'`
 * once across reloads without creating an empty legacy DB or re-importing deleted ROMs.
 */
export async function migrateLegacyV1RomCache(deps: LegacyMigrationDeps): Promise<number> {
  const storage = resolveMigrationStorage(deps);
  if (readDoneFlag(storage)) return 0;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_MIGRATION_TIMEOUT_MS;
  const runTimed = deps.withDeadline ?? (<T>(work: Promise<T>, fallback: T): Promise<T> => work.catch(() => fallback));
  const opened = await resolveLegacyOpen(deps, timeoutMs, runTimed);
  if (opened.status === 'error') return 0;
  if (opened.status === 'absent') {
    markDoneFlag(storage);
    return 0;
  }
  let read: ReadLegacyResult;
  try {
    read = await readLegacyEntries(opened.db, timeoutMs, runTimed);
  } finally {
    opened.db.close();
  }
  if (read.status === 'error') return 0;
  if (read.items.length === 0) {
    markDoneFlag(storage);
    return 0;
  }
  const targetDb = await deps.openTargetDb?.();
  if (!targetDb) return 0;
  try {
    const result = await writeMissingToV2(targetDb, read.items, timeoutMs, runTimed);
    if (result.allCompleted) markDoneFlag(storage);
    return result.migrated;
  } finally {
    targetDb.close();
  }
}

export function ensureLegacyMigrationOnce(deps: LegacyMigrationDeps): Promise<number> {
  sessionMigrationPromise ??= migrateLegacyV1RomCache(deps).catch(() => 0);
  return sessionMigrationPromise;
}
