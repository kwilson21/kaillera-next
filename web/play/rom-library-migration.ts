import { KNOWN_ROMS } from '../../shared/roms/known-roms.ts';

export const LEGACY_V1_ROM_DB_NAME = 'kaillera-rom-cache';
const LEGACY_STORE_NAME = 'roms';
const V2_STORE_NAME = 'roms';
const DEFAULT_MIGRATION_TIMEOUT_MS = 5_000;

export interface LegacyRomRecord {
  readonly sha256?: string | undefined;
  readonly blob?: ArrayBuffer | undefined;
  readonly buffer?: ArrayBuffer | undefined;
  readonly name?: string | undefined;
  readonly size?: number | undefined;
  readonly sizeBytes?: number | undefined;
  readonly source?: string | undefined;
  readonly verified?: boolean | undefined;
  readonly gameName?: string | null | undefined;
  readonly addedAt?: number | undefined;
  readonly savedAtMs?: number | undefined;
}

export interface MigrationCursor {
  readonly key?: unknown;
  readonly value?: LegacyRomRecord | undefined;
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

export interface LegacyMigrationDeps {
  readonly openLegacyDb?: (() => Promise<MigrationDbLike | null>) | undefined;
  readonly openTargetDb?: (() => Promise<MigrationDbLike | null>) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly withDeadline?: (<T>(work: Promise<T>, fallback: T, timeoutMs: number) => Promise<T>) | undefined;
}

let sessionMigrationPromise: Promise<number> | null = null;

export function resetLegacyMigrationState(): void {
  sessionMigrationPromise = null;
}

async function openExistingLegacyDb(
  timeoutMs: number,
  runTimed: <T>(work: Promise<T>, fallback: T, ms: number) => Promise<T>,
): Promise<MigrationDbLike | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (typeof indexedDB.databases === 'function') {
    const dbs = await runTimed(indexedDB.databases(), [], timeoutMs);
    if (!dbs.some((d) => d.name === LEGACY_V1_ROM_DB_NAME)) return null;
  }
  return runTimed(
    new Promise<MigrationDbLike | null>((resolve) => {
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
          resolve(null);
        };
        req.onsuccess = () => {
          const db = req.result;
          if (abortedNew || (db.objectStoreNames && !db.objectStoreNames.contains(LEGACY_STORE_NAME))) {
            db.close();
            resolve(null);
            return;
          }
          resolve(db);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    }),
    null,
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
): Promise<Array<{ key: string | null; row: LegacyRomRecord }>> {
  return runTimed(
    new Promise((resolve) => {
      const items: Array<{ key: string | null; row: LegacyRomRecord }> = [];
      try {
        const tx = legacyDb.transaction(LEGACY_STORE_NAME, 'readonly');
        const store = tx.objectStore(LEGACY_STORE_NAME);
        const cur = store.openCursor?.();
        if (!cur) return resolve([]);
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return resolve(items);
          if (c.value && typeof c.value === 'object') {
            items.push({ key: typeof c.key === 'string' ? c.key : null, row: c.value });
          }
          c.continue();
        };
        cur.onerror = () => resolve([]);
        tx.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    }),
    [],
    timeoutMs,
  );
}

async function writeMissingToV2(
  targetDb: MigrationDbLike,
  items: ReadonlyArray<{ key: string | null; row: LegacyRomRecord }>,
  timeoutMs: number,
  runTimed: <T>(work: Promise<T>, fallback: T, ms: number) => Promise<T>,
): Promise<number> {
  let migrated = 0;
  for (const item of items) {
    const buf = item.row.blob instanceof ArrayBuffer ? item.row.blob : item.row.buffer;
    if (!(buf instanceof ArrayBuffer) || buf.byteLength === 0) continue;
    const rawSha = item.row.sha256 ?? item.key ?? (await digestSha256Hex(buf));
    const sha256 = rawSha.trim().toLowerCase();
    if (!sha256) continue;

    const inserted = await runTimed(
      new Promise<boolean>((resolve) => {
        try {
          const tx = targetDb.transaction(V2_STORE_NAME, 'readwrite');
          const store = tx.objectStore(V2_STORE_NAME);
          const putEntry = (): void => {
            const known = KNOWN_ROMS.find((r) => r.sha256 === sha256);
            store.put?.({
              sha256,
              name: (typeof item.row.name === 'string' && item.row.name
                ? item.row.name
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
              if (getReq.result) return resolve(false);
              putEntry();
            };
            getReq.onerror = () => resolve(false);
          } else {
            putEntry();
          }
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      }),
      false,
      timeoutMs,
    );
    if (inserted) migrated += 1;
  }
  return migrated;
}

/**
 * Lazily copies ROM entries from v1 IndexedDB `'kaillera-rom-cache'` into v2 `'kaillera-next-v2-roms'`
 * once per session without creating an empty legacy DB when none exists.
 */
export async function migrateLegacyV1RomCache(deps: LegacyMigrationDeps): Promise<number> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_MIGRATION_TIMEOUT_MS;
  const runTimed = deps.withDeadline ?? (<T>(work: Promise<T>, fallback: T): Promise<T> => work.catch(() => fallback));
  const legacyDb = await (deps.openLegacyDb ? deps.openLegacyDb() : openExistingLegacyDb(timeoutMs, runTimed));
  if (!legacyDb) return 0;
  let items: Array<{ key: string | null; row: LegacyRomRecord }> = [];
  try {
    items = await readLegacyEntries(legacyDb, timeoutMs, runTimed);
  } finally {
    legacyDb.close();
  }
  if (items.length === 0) return 0;
  const targetDb = await deps.openTargetDb?.();
  if (!targetDb) return 0;
  try {
    return await writeMissingToV2(targetDb, items, timeoutMs, runTimed);
  } finally {
    targetDb.close();
  }
}

export function ensureLegacyMigrationOnce(deps: LegacyMigrationDeps): Promise<number> {
  sessionMigrationPromise ??= migrateLegacyV1RomCache(deps).catch(() => 0);
  return sessionMigrationPromise;
}
