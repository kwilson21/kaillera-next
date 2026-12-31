import { z } from '../../../shared/zod-jitless.ts';
import type { SqlRow, SqlValue } from '../do/do-schema.ts';
import {
  isRetentionHeldOnKrecDelete,
  NeuralPredictorWeightsSchema,
  OG_PREVIEW_PREFIX,
  queryActiveArchivePrefixes,
  queryClaimedMatchObjects,
  runR2OrphanSweep,
  runRefreshNeuralPredictor,
  type CronDispatchDeps,
  type ExpiredMatchBatch,
  type ExpiredOgPreviewRow,
  type JobHealthStamp,
  type OgPreviewCleanupDeps,
  type R2ObjectSummary,
  type R2OrphanSweepDeps,
  type RefreshNeuralPredictorDeps,
  type RetryDeleteItem,
} from './handlers.ts';

export interface R2ObjectLike {
  readonly key: string;
  readonly uploaded?: Date;
  readonly size?: number;
  text?(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export interface R2ListResultLike {
  readonly objects: readonly R2ObjectLike[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export interface R2PutOptionsLike {
  readonly httpMetadata?: { readonly contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
  put(key: string, value: string | Uint8Array | ArrayBuffer, options?: R2PutOptionsLike): Promise<void>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: {
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<R2ListResultLike>;
}

export interface D1PreparedStatementLike {
  bind(...values: ReadonlyArray<SqlValue>): D1PreparedStatementLike;
  all(): Promise<{ readonly results: readonly SqlRow[] }>;
  run(): Promise<{ readonly success: boolean }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch?(
    statements: ReadonlyArray<D1PreparedStatementLike>,
  ): Promise<ReadonlyArray<{ readonly results: readonly SqlRow[] }>>;
}

export interface CloudflareCronEnvLike {
  readonly DB?: D1DatabaseLike;
  readonly KREC_BUCKET?: R2BucketLike;
  readonly OG_PREVIEWS_BUCKET?: R2BucketLike;
}

const CANDIDATE_WEIGHTS_KEY = 'models/neural-predictor/candidate.json';
const PUBLISHED_WEIGHTS_KEY = 'models/neural-predictor/published.json';
const HEALTH_STAMP_PREFIX = 'health-stamps/';
const MAX_R2_LIST_PAGES = 100;
const R2_LIST_PAGE_SIZE = 1000;

const PublishedVersionSchema = z.object({ modelVersion: z.string().min(1) });

const ALLOWED_KREC_PREFIXES = ['matches/', 'diagnostics/', 'training/', 'shared/'] as const;
const OG_EXP_WHERE = "room_id = ? AND datetime(updated_at) <= datetime(?, 'unixepoch')";

function isSafeOgPreviewKey(key: string): boolean {
  return key.startsWith(OG_PREVIEW_PREFIX) && !key.includes('..') && !key.includes('\\') && !key.includes('\0');
}

function isAllowedKrecR2Key(key: string): boolean {
  if (!key || key.startsWith('/') || key.includes('\\') || key.includes('\0') || key.includes('..')) {
    return false;
  }
  if (!ALLOWED_KREC_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false;
  }
  for (const part of key.split('/')) {
    if (part.length === 0 || part === '.' || part === '..') return false;
  }
  return true;
}

async function writeR2HealthStamp(bucket: R2BucketLike, stamp: JobHealthStamp): Promise<void> {
  await bucket.put(`${HEALTH_STAMP_PREFIX}${stamp.job}.json`, JSON.stringify(stamp), {
    httpMetadata: { contentType: 'application/json' },
  });
}

async function listAllPrefixObjects(bucket: R2BucketLike, prefix: string): Promise<R2ObjectSummary[]> {
  const out: R2ObjectSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_R2_LIST_PAGES; page += 1) {
    const res = await bucket.list(
      cursor ? { prefix, cursor, limit: R2_LIST_PAGE_SIZE } : { prefix, limit: R2_LIST_PAGE_SIZE },
    );
    for (const obj of res.objects) {
      out.push({ key: obj.key, uploadedAtMs: obj.uploaded ? obj.uploaded.getTime() : 0 });
    }
    if (!res.truncated || !res.cursor) break;
    cursor = res.cursor;
  }
  return out;
}

async function readR2ParsedJson<T>(bucket: R2BucketLike, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  let text: string | null = null;
  if (obj.text) {
    text = await obj.text();
  } else if (obj.arrayBuffer) {
    text = new TextDecoder().decode(await obj.arrayBuffer());
  }
  if (text === null) return null;
  return schema.parse(JSON.parse(text));
}

function asNonEmptyString(val: SqlValue | undefined): string | null {
  return typeof val === 'string' && val.length > 0 ? val : null;
}

/**
 * Construct live Cloudflare Worker `CronDispatchDeps` backed by `env.KREC_BUCKET` and `env.DB` (ADR v3.1 D15, D16, K6).
 */
export function createCloudflareCronDeps(env: CloudflareCronEnvLike, scheduledTimeMs: number): CronDispatchDeps {
  const nowMs = scheduledTimeMs > 0 ? scheduledTimeMs : Date.now();
  const nextRetryIso = new Date(nowMs + 60 * 60 * 1000).toISOString();

  return {
    r2OrphanSweep: async () => {
      const bucket = env.KREC_BUCKET;
      const ogBucket = env.OG_PREVIEWS_BUCKET;
      const db = env.DB;
      const ogPreviewCleanup: OgPreviewCleanupDeps | undefined = ogBucket
        ? {
            listExpiredRows: async (cutoffMs: number): Promise<readonly ExpiredOgPreviewRow[]> => {
              if (!db) return [];
              const cutoffSec = Math.floor(cutoffMs / 1000);
              const { results } = await db
                .prepare(
                  "SELECT room_id, object_key FROM og_previews WHERE datetime(updated_at) <= datetime(?, 'unixepoch')",
                )
                .bind(cutoffSec)
                .all();
              const out: ExpiredOgPreviewRow[] = [];
              for (const row of results) {
                const roomId = asNonEmptyString(row['room_id']);
                const objectKey = asNonEmptyString(row['object_key']);
                if (roomId && objectKey) out.push({ roomId, objectKey });
              }
              return out;
            },
            isRowExpired: async (roomId, cutoffMs) => {
              if (!db) return false;
              const res = await db
                .prepare(`SELECT 1 FROM og_previews WHERE ${OG_EXP_WHERE}`)
                .bind(roomId, Math.floor(cutoffMs / 1000))
                .all();
              return res.results.length > 0;
            },
            deleteD1Row: async (roomId, cutoffMs) => {
              if (!db) return;
              const where = cutoffMs === undefined ? 'room_id = ?' : OG_EXP_WHERE;
              const binds = cutoffMs === undefined ? [roomId] : [roomId, Math.floor(cutoffMs / 1000)];
              await db
                .prepare(`DELETE FROM og_previews WHERE ${where}`)
                .bind(...binds)
                .run();
            },
            listKnownD1Keys: async (): Promise<ReadonlySet<string>> => {
              if (!db) return new Set();
              const { results } = await db.prepare('SELECT object_key FROM og_previews').all();
              const keys = new Set<string>();
              for (const row of results) {
                const objectKey = asNonEmptyString(row['object_key']);
                if (objectKey) keys.add(objectKey);
              }
              return keys;
            },
            listR2Objects: (prefix: string) => listAllPrefixObjects(ogBucket, prefix),
            deleteR2Object: async (key: string): Promise<void> => {
              if (!isSafeOgPreviewKey(key)) throw new Error(`Rejected unsafe OG preview R2 key: ${key}`);
              await ogBucket.delete(key);
            },
          }
        : undefined;

      const queryRows = async (sql: string, binds: readonly SqlValue[] = []): Promise<readonly SqlRow[]> => {
        if (!db) return [];
        const stmt = db.prepare(sql);
        return (binds.length > 0 ? await stmt.bind(...binds).all() : await stmt.all()).results;
      };
      const baseDeps: R2OrphanSweepDeps = {
        runId: `cf-r2-orphan-sweep-${nowMs}`,
        nowMs: () => nowMs,
        listExpiredMatches: async (nowIso: string): Promise<readonly ExpiredMatchBatch[]> => {
          if (!bucket && ogBucket) return [];
          if (!db) throw new Error('D1 binding DB is not configured');
          const { results } = await db
            .prepare('SELECT match_id, object_key FROM krec_artifacts WHERE expires_at <= ?')
            .bind(nowIso)
            .all();
          const grouped = new Map<string, string[]>();
          for (const row of results) {
            const matchId = asNonEmptyString(row['match_id']);
            const objectKey = asNonEmptyString(row['object_key']);
            if (!matchId || !objectKey) continue;
            const list = grouped.get(matchId);
            if (list) list.push(objectKey);
            else grouped.set(matchId, [objectKey]);
          }
          const batches: ExpiredMatchBatch[] = [];
          for (const [matchId, objectKeys] of grouped.entries()) batches.push({ matchId, objectKeys });
          const nowSql = nowIso.replace('T', ' ').slice(0, 19);
          try {
            const retRes = await db
              .prepare(
                `SELECT match_id FROM match_retention
                 WHERE deleting_at IS NOT NULL
                    OR (
                      (tier != 'flagged' AND datetime(last_touched_at) <= datetime(?, '-7 days'))
                      OR (tier = 'flagged' AND resolved_at IS NOT NULL AND datetime(last_touched_at) <= datetime(?, '-7 days'))
                      OR (tier = 'flagged' AND datetime(last_touched_at) <= datetime(?, '-180 days'))
                    )`,
              )
              .bind(nowSql, nowSql, nowSql)
              .all();
            for (const row of retRes.results) {
              const matchId = asNonEmptyString(row['match_id']);
              if (!matchId || grouped.has(matchId)) continue;
              const remKrec = await db
                .prepare('SELECT COUNT(*) AS cnt FROM krec_artifacts WHERE match_id = ?')
                .bind(matchId)
                .all();
              if (Number(remKrec.results[0]?.['cnt'] ?? 0) > 0) continue;
              batches.push({ matchId, objectKeys: [] });
            }
          } catch (err) {
            if (!(err instanceof Error && /no such table/i.test(err.message))) throw err;
          }
          return batches;
        },
        listRetryDeletes: async (nowIso: string): Promise<readonly RetryDeleteItem[]> => {
          if (!bucket && ogBucket) return [];
          if (!db) throw new Error('D1 binding DB is not configured');
          const { results } = await db
            .prepare('SELECT object_key, match_id FROM r2_delete_queue WHERE next_retry_at <= ?')
            .bind(nowIso)
            .all();
          const items: RetryDeleteItem[] = [];
          for (const row of results) {
            const objectKey = asNonEmptyString(row['object_key']);
            const matchId = asNonEmptyString(row['match_id']);
            if (objectKey && matchId) items.push({ objectKey, matchId });
          }
          return items;
        },
        markRetrySucceeded: async (objectKey: string): Promise<void> => {
          if (!db) throw new Error('D1 binding DB is not configured');
          await db.prepare('DELETE FROM r2_delete_queue WHERE object_key = ?').bind(objectKey).run();
        },
        listR2PrefixObjects: async (prefix: string): Promise<readonly R2ObjectSummary[]> => {
          if (!bucket && ogBucket) return [];
          if (!bucket) throw new Error('R2 binding KREC_BUCKET is not configured');
          return listAllPrefixObjects(bucket, prefix);
        },
        listKnownD1Keys: async (prefix: string): Promise<ReadonlySet<string>> => {
          if (!bucket && ogBucket) return new Set();
          if (!db) throw new Error('D1 binding DB is not configured');
          const { results } = await db
            .prepare(
              'SELECT object_key, session_save_key FROM krec_artifacts WHERE object_key LIKE ? OR session_save_key LIKE ?',
            )
            .bind(`${prefix}%`, `${prefix}%`)
            .all();
          const keys = new Set<string>();
          for (const row of results) {
            const objectKey = asNonEmptyString(row['object_key']);
            const saveKey = asNonEmptyString(row['session_save_key']);
            if (objectKey && objectKey.startsWith(prefix)) keys.add(objectKey);
            if (saveKey && saveKey.startsWith(prefix)) keys.add(saveKey);
          }
          if (prefix === 'diagnostics/' || prefix === 'matches/') {
            try {
              const shotRes = await db
                .prepare('SELECT blob_key FROM screenshots WHERE blob_key LIKE ?')
                .bind(`${prefix}%`)
                .all();
              for (const row of shotRes.results) {
                const blobKey = asNonEmptyString(row['blob_key']);
                if (blobKey) keys.add(blobKey);
              }
            } catch {
              // Legacy screenshots table may be absent on v2-only unadopted DBs.
            }
          }
          return keys;
        },
        listKnownD1Prefixes: (prefix) =>
          prefix === 'matches/' && db && (bucket || !ogBucket)
            ? queryActiveArchivePrefixes(queryRows)
            : Promise.resolve([]),
        listClaimedMatchObjects: (matchId) =>
          db && (bucket || !ogBucket)
            ? queryClaimedMatchObjects(
                matchId,
                new Date(nowMs).toISOString(),
                queryRows,
                bucket ? (p) => listAllPrefixObjects(bucket, p) : undefined,
              )
            : Promise.resolve([]),
        pruneExpiredFeedback: async (cutoffSql: string): Promise<number> => {
          if (!db) return 0;
          try {
            await db.prepare('DELETE FROM v2_feedback WHERE datetime(created_at) <= datetime(?)').bind(cutoffSql).run();
          } catch (err) {
            if (!(err instanceof Error && /no such table/i.test(err.message))) throw err;
          }
          return 0;
        },
        retentionStorage: {
          async claimMatchForDeletion(matchId: string): Promise<boolean> {
            if (!db) throw new Error('D1 binding DB is not configured');
            const nowIso = new Date(nowMs).toISOString();
            const nowSql = nowIso.replace('T', ' ').slice(0, 19);
            const krecExpRes = await db
              .prepare('SELECT COUNT(*) AS cnt FROM krec_artifacts WHERE match_id = ? AND expires_at <= ?')
              .bind(matchId, nowIso)
              .all();
            const hasExpiredKrec = Number(krecExpRes.results[0]?.['cnt'] ?? 0) > 0;
            let claimedRetention = false;
            try {
              await db
                .prepare(
                  `UPDATE match_retention
                   SET deleting_at = COALESCE(deleting_at, ?)
                   WHERE match_id = ?
                     AND (
                       deleting_at IS NOT NULL
                       OR (
                         (tier != 'flagged' AND datetime(last_touched_at) <= datetime(?, '-7 days'))
                         OR (tier = 'flagged' AND resolved_at IS NOT NULL AND datetime(last_touched_at) <= datetime(?, '-7 days'))
                         OR (tier = 'flagged' AND datetime(last_touched_at) <= datetime(?, '-180 days'))
                       )
                     )`,
                )
                .bind(nowSql, matchId, nowSql, nowSql, nowSql)
                .run();
              const chkRes = await db
                .prepare('SELECT deleting_at FROM match_retention WHERE match_id = ?')
                .bind(matchId)
                .all();
              if (chkRes.results.length === 0) claimedRetention = hasExpiredKrec;
              else claimedRetention = asNonEmptyString(chkRes.results[0]?.['deleting_at']) !== null;
            } catch (err) {
              if (!(err instanceof Error && /no such table/i.test(err.message))) throw err;
              claimedRetention = hasExpiredKrec;
            }
            return hasExpiredKrec || claimedRetention;
          },
          async deleteR2Object(key: string): Promise<void> {
            if (!bucket) throw new Error('R2 binding KREC_BUCKET is not configured');
            if (!isAllowedKrecR2Key(key)) throw new Error(`Rejected unsafe KREC R2 key: ${key}`);
            await bucket.delete(key);
          },
          async enqueueRetryDelete(key: string, matchId: string, reason: string): Promise<void> {
            if (!db) throw new Error('D1 binding DB is not configured');
            await db
              .prepare(
                `INSERT INTO r2_delete_queue (object_key, match_id, last_error, attempts, next_retry_at)
                 VALUES (?, ?, ?, 1, ?)
                 ON CONFLICT(object_key) DO UPDATE SET
                   last_error = excluded.last_error,
                   attempts = r2_delete_queue.attempts + 1,
                   next_retry_at = excluded.next_retry_at`,
              )
              .bind(key, matchId, reason, nextRetryIso)
              .run();
          },
          async deleteD1MatchRows(matchId: string): Promise<void> {
            if (!db) throw new Error('D1 binding DB is not configured');
            const nowIso = new Date(nowMs).toISOString();
            const holdRetention = await isRetentionHeldOnKrecDelete(matchId, nowIso, queryRows);
            try {
              await db
                .prepare(
                  `DELETE FROM krec_artifact_subjects WHERE artifact_id IN (
                     SELECT artifact_id FROM krec_artifacts WHERE match_id = ? AND expires_at <= ?
                   )`,
                )
                .bind(matchId, nowIso)
                .run();
            } catch (err) {
              if (!(err instanceof Error && /no such table/i.test(err.message))) throw err;
            }
            await db
              .prepare('DELETE FROM krec_artifacts WHERE match_id = ? AND expires_at <= ?')
              .bind(matchId, nowIso)
              .run();
            const remRes = await db
              .prepare('SELECT COUNT(*) AS cnt FROM krec_artifacts WHERE match_id = ?')
              .bind(matchId)
              .all();
            if (Number(remRes.results[0]?.['cnt'] ?? 0) > 0) return;
            if (holdRetention) {
              try {
                const retCheck = await db
                  .prepare('SELECT deleting_at FROM match_retention WHERE match_id = ?')
                  .bind(matchId)
                  .all();
                if (retCheck.results.length > 0 && asNonEmptyString(retCheck.results[0]?.['deleting_at']) === null) {
                  return;
                }
              } catch (err) {
                if (!(err instanceof Error && /no such table/i.test(err.message))) throw err;
              }
            }
            for (const sql of [
              'DELETE FROM screenshots WHERE match_id = ?',
              'DELETE FROM desync_events WHERE match_id = ?',
              'DELETE FROM session_log_chunks WHERE match_id = ?',
              'DELETE FROM session_log_evictions WHERE match_id = ?',
              'DELETE FROM session_logs WHERE match_id = ?',
              'DELETE FROM match_metrics WHERE match_id = ?',
              "DELETE FROM client_events WHERE json_valid(meta) AND json_extract(meta, '$.match_id') = ?",
              'DELETE FROM match_retention WHERE match_id = ?',
            ]) {
              try {
                await db.prepare(sql).bind(matchId).run();
              } catch (err) {
                if (!(err instanceof Error && /no such table/i.test(err.message))) throw err;
              }
            }
          },
        },
      };
      const withOg = ogPreviewCleanup ? { ...baseDeps, ogPreviewCleanup } : baseDeps;
      if (bucket) {
        return runR2OrphanSweep({
          ...withOg,
          writeHealthStamp: (stamp: JobHealthStamp) => writeR2HealthStamp(bucket, stamp),
        });
      }
      return runR2OrphanSweep(withOg);
    },

    refreshNeuralPredictor: async () => {
      const bucket = env.KREC_BUCKET;
      const baseDeps: RefreshNeuralPredictorDeps = {
        runId: `cf-refresh-neural-${nowMs}`,
        nowIso: () => new Date(nowMs).toISOString(),
        fetchCandidateWeights: async () => {
          if (!bucket) throw new Error('R2 binding KREC_BUCKET is not configured');
          return readR2ParsedJson(bucket, CANDIDATE_WEIGHTS_KEY, NeuralPredictorWeightsSchema);
        },
        getPublishedVersion: async () => {
          if (!bucket) throw new Error('R2 binding KREC_BUCKET is not configured');
          const parsed = await readR2ParsedJson(bucket, PUBLISHED_WEIGHTS_KEY, PublishedVersionSchema);
          return parsed ? parsed.modelVersion : null;
        },
        publishWeights: async (weights) => {
          if (!bucket) throw new Error('R2 binding KREC_BUCKET is not configured');
          await bucket.put(PUBLISHED_WEIGHTS_KEY, JSON.stringify(weights), {
            httpMetadata: { contentType: 'application/json' },
          });
        },
      };
      if (bucket) {
        return runRefreshNeuralPredictor({
          ...baseDeps,
          writeHealthStamp: (stamp: JobHealthStamp) => writeR2HealthStamp(bucket, stamp),
        });
      }
      return runRefreshNeuralPredictor(baseDeps);
    },
  };
}
