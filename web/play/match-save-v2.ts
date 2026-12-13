import { z } from '../../shared/zod-jitless.ts';
import { MAX_DELAY, SAVED_MATCH_RETURN_S } from '../../shared/constants.ts';
import { AttemptIdSchema, FrameSchema, Sha256HexSchema } from '../../shared/protocol/control-schemas.ts';
import { GameModeSchema, RoomIdSchema, type GameMode } from '../../shared/protocol/room-schemas.ts';

export const MATCH_SAVE_TTL_MS = SAVED_MATCH_RETURN_S * 1000;
export const MATCH_SAVE_CLOCK_SKEW_MS = 1000;
export const MATCH_SAVE_MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const MATCH_SAVE_DB_NAME = 'kn-v2-match-return';
export const MATCH_SAVE_STORE_NAME = 'matches';

export const MatchSaveMetaSchema = z
  .object({
    roomId: RoomIdSchema,
    matchId: z.string().min(1).max(160),
    attemptId: AttemptIdSchema,
    mode: GameModeSchema,
    delay: z.number().int().min(0).max(MAX_DELAY),
    frame: FrameSchema,
    romSha256: Sha256HexSchema,
    coreBuildId: Sha256HexSchema,
    sessionSaveHash: Sha256HexSchema.nullable(),
    capturedAtMs: z.number().int().min(0),
    byteLength: z.number().int().min(1).max(MATCH_SAVE_MAX_SNAPSHOT_BYTES),
  })
  .strict();

export type MatchSaveMeta = z.infer<typeof MatchSaveMetaSchema>;

export interface MatchSaveInput {
  readonly roomId: string;
  readonly matchId: string;
  readonly attemptId: number;
  readonly mode: GameMode;
  readonly delay: number;
  readonly frame: number;
  readonly romSha256: string;
  readonly coreBuildId: string;
  readonly sessionSaveHash: string | null;
  readonly snapshotBytes: Uint8Array;
}

export interface MatchSaveQuery {
  readonly roomId: string;
  readonly matchId?: string;
  readonly romSha256: string;
  readonly coreBuildId: string;
}

export interface StoredMatchSave {
  readonly meta: MatchSaveMeta;
  readonly snapshotBytes: Uint8Array;
  readonly sealSha256: string;
}

export interface VerifiedMatchSave {
  readonly meta: MatchSaveMeta;
  readonly snapshotBytes: Uint8Array;
  readonly remainingTtlMs: number;
}

export interface MatchSaveStorageBackend {
  get(key: string): Promise<StoredMatchSave | null>;
  put(key: string, value: StoredMatchSave): Promise<void>;
  delete(key: string): Promise<void>;
  listKeys(): Promise<string[]>;
  clear(): Promise<void>;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

async function computeMatchSaveSeal(meta: MatchSaveMeta, snapshotBytes: Uint8Array): Promise<string> {
  const metaJson = new TextEncoder().encode(JSON.stringify(meta));
  const combined = new Uint8Array(new ArrayBuffer(metaJson.byteLength + 1 + snapshotBytes.byteLength));
  combined.set(metaJson, 0);
  combined[metaJson.byteLength] = 0x1e;
  combined.set(snapshotBytes, metaJson.byteLength + 1);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', combined);
  return bytesToHex(new Uint8Array(digest));
}

function isStoredRecordValid(candidate: StoredMatchSave | null): candidate is StoredMatchSave {
  if (!candidate) return false;
  const parsed = MatchSaveMetaSchema.safeParse(candidate.meta);
  if (!parsed.success) return false;
  if (!(candidate.snapshotBytes instanceof Uint8Array)) return false;
  if (candidate.snapshotBytes.byteLength !== parsed.data.byteLength) return false;
  return /^[a-f0-9]{64}$/.test(candidate.sealSha256);
}

/**
 * Deterministic in-memory storage backend for unit tests or environments without IndexedDB.
 */
export class MemoryMatchSaveBackend implements MatchSaveStorageBackend {
  private readonly entries = new Map<string, StoredMatchSave>();

  async get(key: string): Promise<StoredMatchSave | null> {
    const found = this.entries.get(key);
    if (!found) return null;
    return {
      meta: { ...found.meta },
      snapshotBytes: new Uint8Array(found.snapshotBytes),
      sealSha256: found.sealSha256,
    };
  }

  async put(key: string, value: StoredMatchSave): Promise<void> {
    this.entries.set(key, {
      meta: { ...value.meta },
      snapshotBytes: new Uint8Array(value.snapshotBytes),
      sealSha256: value.sealSha256,
    });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async listKeys(): Promise<string[]> {
    return [...this.entries.keys()];
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }
}

/**
 * Pure-ESM Browser IndexedDB storage backend (zero `window.*` globals).
 */
export class IndexedDbMatchSaveBackend implements MatchSaveStorageBackend {
  private readonly dbName: string;
  private readonly storeName: string;

  constructor(dbName: string = MATCH_SAVE_DB_NAME, storeName: string = MATCH_SAVE_STORE_NAME) {
    this.dbName = dbName;
    this.storeName = storeName;
  }

  private openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.indexedDB === 'undefined') {
        reject(new Error('IndexedDB is unavailable in this environment'));
        return;
      }
      const req = globalThis.indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(this.storeName)) {
          req.result.createObjectStore(this.storeName);
        }
      };
      req.onsuccess = () => {
        resolve(req.result);
      };
      req.onerror = () => {
        reject(req.error ?? new Error('Failed to open match-save IndexedDB'));
      };
      req.onblocked = () => {
        req.onsuccess = () => {
          req.result.close();
        };
        reject(new Error('Match-save IndexedDB open blocked'));
      };
    });
  }

  private async runTx<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.openDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(this.storeName, mode);
        const store = tx.objectStore(this.storeName);
        const req = op(store);
        let result: T;
        let hasResult = false;
        req.onsuccess = () => {
          result = req.result;
          hasResult = true;
        };
        req.onerror = () => {
          reject(req.error ?? new Error('Match-save IndexedDB request failed'));
        };
        tx.oncomplete = () => {
          if (hasResult) {
            resolve(result);
          } else {
            reject(new Error('Match-save IndexedDB transaction completed without result'));
          }
        };
        tx.onerror = () => {
          reject(tx.error ?? new Error('Match-save IndexedDB transaction error'));
        };
        tx.onabort = () => {
          reject(tx.error ?? new Error('Match-save IndexedDB transaction aborted'));
        };
      });
    } finally {
      db.close();
    }
  }

  async get(key: string): Promise<StoredMatchSave | null> {
    const found = await this.runTx<StoredMatchSave | undefined>('readonly', (store) => store.get(key));
    return found ?? null;
  }

  async put(key: string, value: StoredMatchSave): Promise<void> {
    await this.runTx<IDBValidKey>('readwrite', (store) => store.put(value, key));
  }

  async delete(key: string): Promise<void> {
    await this.runTx<undefined>('readwrite', (store) => store.delete(key));
  }

  async listKeys(): Promise<string[]> {
    const keys = await this.runTx<IDBValidKey[]>('readonly', (store) => store.getAllKeys());
    const out: string[] = [];
    for (const k of keys) {
      if (typeof k === 'string') out.push(k);
    }
    return out;
  }

  async clear(): Promise<void> {
    await this.runTx<undefined>('readwrite', (store) => store.clear());
  }
}

export interface MatchSaveStoreOptions {
  readonly backend?: MatchSaveStorageBackend;
  readonly ttlMs?: number;
}

/**
 * Pure-ESM 2-Minute Saved-Match Return Store (ADR v3.1 D15, D18, `privacy.html` parity).
 * - Bounded 120,000 ms TTL (`SAVED_MATCH_RETURN_S * 1000`)
 * - Enforces exact `romSha256` and `coreBuildId` match plus SHA-256 tamper seal
 * - Explicitly purges expired entries on read/sweep and supports full privacy clear
 */
export class MatchSaveStore {
  private readonly backend: MatchSaveStorageBackend;
  private readonly ttlMs: number;

  constructor(opts: MatchSaveStoreOptions = {}) {
    this.backend = opts.backend ?? new MemoryMatchSaveBackend();
    this.ttlMs = Math.max(1000, Math.min(MATCH_SAVE_TTL_MS, opts.ttlMs ?? MATCH_SAVE_TTL_MS));
  }

  getTtlMs(): number {
    return this.ttlMs;
  }

  private isExpired(capturedAtMs: number, nowMs: number): boolean {
    if (capturedAtMs > nowMs + MATCH_SAVE_CLOCK_SKEW_MS) return true;
    return nowMs - capturedAtMs > this.ttlMs;
  }

  async save(input: MatchSaveInput, nowMs: number = Date.now()): Promise<MatchSaveMeta> {
    const meta = MatchSaveMetaSchema.parse({
      roomId: input.roomId,
      matchId: input.matchId,
      attemptId: input.attemptId,
      mode: input.mode,
      delay: input.delay,
      frame: input.frame,
      romSha256: input.romSha256,
      coreBuildId: input.coreBuildId,
      sessionSaveHash: input.sessionSaveHash,
      capturedAtMs: Math.trunc(nowMs),
      byteLength: input.snapshotBytes.byteLength,
    });

    const snapshotCopy = new Uint8Array(input.snapshotBytes.byteLength);
    snapshotCopy.set(input.snapshotBytes);
    const sealSha256 = await computeMatchSaveSeal(meta, snapshotCopy);

    await this.backend.put(meta.roomId, {
      meta,
      snapshotBytes: snapshotCopy,
      sealSha256,
    });
    await this.purgeExpired(nowMs);
    return meta;
  }

  async peek(query: MatchSaveQuery, nowMs: number = Date.now()): Promise<MatchSaveMeta | null> {
    const verified = await this.load(query, nowMs);
    return verified ? verified.meta : null;
  }

  async peekRoom(roomId: string, nowMs: number = Date.now()): Promise<MatchSaveMeta | null> {
    const stored = await this.backend.get(roomId);
    if (!stored) return null;

    if (!isStoredRecordValid(stored) || this.isExpired(stored.meta.capturedAtMs, nowMs)) {
      await this.backend.delete(roomId);
      return null;
    }

    if (stored.meta.roomId !== roomId) {
      await this.backend.delete(roomId);
      return null;
    }

    const expectedSeal = await computeMatchSaveSeal(stored.meta, stored.snapshotBytes);
    if (expectedSeal !== stored.sealSha256) {
      await this.backend.delete(roomId);
      return null;
    }

    return stored.meta;
  }

  async load(query: MatchSaveQuery, nowMs: number = Date.now()): Promise<VerifiedMatchSave | null> {
    const stored = await this.backend.get(query.roomId);
    if (!stored) return null;

    if (!isStoredRecordValid(stored)) {
      await this.backend.delete(query.roomId);
      return null;
    }

    if (this.isExpired(stored.meta.capturedAtMs, nowMs)) {
      await this.backend.delete(query.roomId);
      return null;
    }

    if (stored.meta.roomId !== query.roomId) {
      await this.backend.delete(query.roomId);
      return null;
    }
    if (query.matchId !== undefined && stored.meta.matchId !== query.matchId) return null;
    if (stored.meta.romSha256 !== query.romSha256) return null;
    if (stored.meta.coreBuildId !== query.coreBuildId) return null;

    const expectedSeal = await computeMatchSaveSeal(stored.meta, stored.snapshotBytes);
    if (expectedSeal !== stored.sealSha256) {
      await this.backend.delete(query.roomId);
      return null;
    }

    const elapsed = Math.max(0, nowMs - stored.meta.capturedAtMs);
    return {
      meta: stored.meta,
      snapshotBytes: stored.snapshotBytes,
      remainingTtlMs: Math.max(0, this.ttlMs - elapsed),
    };
  }

  async purgeExpired(nowMs: number = Date.now()): Promise<number> {
    const keys = await this.backend.listKeys();
    let purged = 0;
    for (const key of keys) {
      const stored = await this.backend.get(key);
      if (!stored || !isStoredRecordValid(stored) || this.isExpired(stored.meta.capturedAtMs, nowMs)) {
        await this.backend.delete(key);
        purged += 1;
      }
    }
    return purged;
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.backend.delete(roomId);
  }

  /** Explicit privacy clear wiping all locally cached saved-match snapshots. */
  async clearAll(): Promise<void> {
    await this.backend.clear();
  }
}
