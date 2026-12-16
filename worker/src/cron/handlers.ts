import { z } from '../../../shared/zod-jitless.ts';
import { deleteMatchArtifactsSafely, type RetentionStorageAdapter } from '../r2/lifecycles.ts';

/**
 * K6 Scheduled Job Health Stamp schema (matches `scripts/governance-schemas.ts#JobHealthSchema`).
 */
export const JobHealthStampSchema = z
  .object({
    job: z.string().min(1),
    workflowFile: z.string().min(1),
    lastConclusion: z.enum(['success', 'failure', 'cancelled', 'timed_out']),
    lastSuccessAt: z.string().datetime(),
    runId: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();

export type JobHealthStamp = z.infer<typeof JobHealthStampSchema>;

export const NeuralPredictorWeightsSchema = z
  .object({
    schemaVersion: z.number().int().min(1),
    modelVersion: z.string().min(1).max(64),
    trainedAtIso: z.string().datetime(),
    featureDim: z.number().int().min(1),
    weightsSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type NeuralPredictorWeights = z.infer<typeof NeuralPredictorWeightsSchema>;

export interface RefreshNeuralPredictorDeps {
  readonly runId: string;
  readonly nowIso?: () => string;
  readonly previousLastSuccessAt?: string;
  readonly fetchCandidateWeights: () => Promise<NeuralPredictorWeights | null>;
  readonly getPublishedVersion: () => Promise<string | null>;
  readonly publishWeights: (weights: NeuralPredictorWeights) => Promise<void>;
  readonly writeHealthStamp?: (stamp: JobHealthStamp) => Promise<void>;
}

export interface RefreshNeuralPredictorResult {
  readonly ok: boolean;
  readonly updated: boolean;
  readonly weightsVersion: string | null;
  readonly healthStamp: JobHealthStamp;
}

/**
 * Monday neural-predictor weights refresh cron (ADR v3.1 D15, K6).
 * Runs off legacy `server/` — pulls validated weights artifact from offline training output
 * and publishes to R2/static serving key, returning a K6-compliant job-health stamp.
 */
export async function runRefreshNeuralPredictor(
  deps: RefreshNeuralPredictorDeps,
): Promise<RefreshNeuralPredictorResult> {
  const nowIso = deps.nowIso ? deps.nowIso() : new Date().toISOString();
  try {
    const candidate = await deps.fetchCandidateWeights();
    if (!candidate) {
      const stamp = JobHealthStampSchema.parse({
        job: 'refresh-neural-predictor',
        workflowFile: '.github/workflows/refresh-neural-predictor.yml',
        lastConclusion: 'success',
        lastSuccessAt: nowIso,
        runId: deps.runId,
        note: 'No new weights artifact available; existing published weights retained.',
      });
      if (deps.writeHealthStamp) await deps.writeHealthStamp(stamp);
      return { ok: true, updated: false, weightsVersion: null, healthStamp: stamp };
    }

    const validated = NeuralPredictorWeightsSchema.parse(candidate);
    const currentVersion = await deps.getPublishedVersion();
    const updated = currentVersion !== validated.modelVersion;
    if (updated) {
      await deps.publishWeights(validated);
    }

    const stamp = JobHealthStampSchema.parse({
      job: 'refresh-neural-predictor',
      workflowFile: '.github/workflows/refresh-neural-predictor.yml',
      lastConclusion: 'success',
      lastSuccessAt: nowIso,
      runId: deps.runId,
      note: updated
        ? `Published neural predictor weights ${validated.modelVersion} (${validated.weightsSha256.slice(0, 12)}).`
        : `Neural predictor weights ${validated.modelVersion} already current.`,
    });
    if (deps.writeHealthStamp) await deps.writeHealthStamp(stamp);
    return { ok: true, updated, weightsVersion: validated.modelVersion, healthStamp: stamp };
  } catch (err) {
    const stamp = JobHealthStampSchema.parse({
      job: 'refresh-neural-predictor',
      workflowFile: '.github/workflows/refresh-neural-predictor.yml',
      lastConclusion: 'failure',
      lastSuccessAt: deps.previousLastSuccessAt ?? nowIso,
      runId: deps.runId,
      note: `Refresh failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    if (deps.writeHealthStamp) await deps.writeHealthStamp(stamp);
    return { ok: false, updated: false, weightsVersion: null, healthStamp: stamp };
  }
}

export interface ExpiredMatchBatch {
  readonly matchId: string;
  readonly objectKeys: readonly string[];
}

export interface RetryDeleteItem {
  readonly objectKey: string;
  readonly matchId: string;
}

export interface R2ObjectSummary {
  readonly key: string;
  readonly uploadedAtMs: number;
}

export const OG_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
export const OG_PREVIEW_PREFIX = 'og-previews/';

export interface ExpiredOgPreviewRow {
  readonly roomId: string;
  readonly objectKey: string;
}

export interface OgPreviewCleanupDeps {
  readonly ttlMs?: number;
  readonly listExpiredRows: (cutoffMs: number) => Promise<readonly ExpiredOgPreviewRow[]>;
  readonly deleteD1Row: (roomId: string) => Promise<void>;
  readonly listKnownD1Keys: () => Promise<ReadonlySet<string>>;
  readonly listR2Objects: (prefix: string) => Promise<readonly R2ObjectSummary[]>;
  readonly deleteR2Object: (key: string) => Promise<void>;
}

export interface R2OrphanSweepDeps {
  readonly runId: string;
  readonly nowMs?: () => number;
  readonly previousLastSuccessAt?: string;
  /** Minimum age in ms before an unreferenced R2 key is considered an orphan (default 1 hour). */
  readonly orphanGraceMs?: number;
  readonly listExpiredMatches: (nowIso: string) => Promise<readonly ExpiredMatchBatch[]>;
  readonly listRetryDeletes: (nowIso: string) => Promise<readonly RetryDeleteItem[]>;
  readonly markRetrySucceeded: (objectKey: string) => Promise<void>;
  readonly listR2PrefixObjects: (prefix: string) => Promise<readonly R2ObjectSummary[]>;
  readonly listKnownD1Keys: (prefix: string) => Promise<ReadonlySet<string>>;
  readonly retentionStorage: RetentionStorageAdapter;
  readonly feedbackTtlDays?: number;
  readonly pruneExpiredFeedback?: (cutoffSql: string) => Promise<number>;
  readonly ogPreviewCleanup?: OgPreviewCleanupDeps;
  readonly writeHealthStamp?: (stamp: JobHealthStamp) => Promise<void>;
}

export interface R2OrphanSweepResult {
  readonly ok: boolean;
  readonly expiredMatchesProcessed: number;
  readonly retriedDeleted: number;
  readonly retriedFailed: number;
  readonly orphansDeleted: number;
  readonly orphansFailed: number;
  readonly ogPreviewsDeleted: number;
  readonly ogPreviewsFailed: number;
  readonly healthStamp: JobHealthStamp;
}

const SWEEP_PREFIXES = ['diagnostics/', 'training/', 'shared/', 'matches/'] as const;

async function sweepOgPreviews(
  cleanup: OgPreviewCleanupDeps,
  nowMs: number,
): Promise<{ readonly deleted: number; readonly failed: number }> {
  const ttlMs = cleanup.ttlMs ?? OG_PREVIEW_TTL_MS;
  const cutoffMs = nowMs - ttlMs;
  let deleted = 0;
  let failed = 0;

  const expired = await cleanup.listExpiredRows(cutoffMs);
  for (const row of expired) {
    try {
      await cleanup.deleteR2Object(row.objectKey);
      await cleanup.deleteD1Row(row.roomId);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }

  const [objects, knownKeys] = await Promise.all([cleanup.listR2Objects(OG_PREVIEW_PREFIX), cleanup.listKnownD1Keys()]);
  for (const obj of objects) {
    if (knownKeys.has(obj.key)) continue;
    if (nowMs - obj.uploadedAtMs < ttlMs) continue;
    try {
      await cleanup.deleteR2Object(obj.key);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }
  return { deleted, failed };
}

/**
 * Daily R2 retention + retry-queue + prefix-orphan sweep cron (ADR v3.1 D15, D16, K6).
 * Enforces strict Delete-R2-Before-D1 ordering via `deleteMatchArtifactsSafely`.
 */
export async function runR2OrphanSweep(deps: R2OrphanSweepDeps): Promise<R2OrphanSweepResult> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const orphanGraceMs = deps.orphanGraceMs ?? 60 * 60 * 1000;

  let expiredMatchesProcessed = 0;
  let retriedDeleted = 0;
  let retriedFailed = 0;
  let orphansDeleted = 0;
  let orphansFailed = 0;
  let ogPreviewsDeleted = 0;
  let ogPreviewsFailed = 0;

  try {
    // 1. Delete expired match artifacts strictly R2-before-D1
    const expired = await deps.listExpiredMatches(nowIso);
    for (const batch of expired) {
      await deleteMatchArtifactsSafely(batch.matchId, batch.objectKeys, deps.retentionStorage);
      expiredMatchesProcessed += 1;
    }

    // 2. Drain retryable R2 delete queue
    const retries = await deps.listRetryDeletes(nowIso);
    for (const item of retries) {
      try {
        await deps.retentionStorage.deleteR2Object(item.objectKey);
        await deps.markRetrySucceeded(item.objectKey);
        retriedDeleted += 1;
      } catch (err) {
        retriedFailed += 1;
        await deps.retentionStorage.enqueueRetryDelete(
          item.objectKey,
          item.matchId,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // 3. Prefix orphan sweep across all 3 KREC lifecycles
    for (const prefix of SWEEP_PREFIXES) {
      const [objects, knownKeys] = await Promise.all([deps.listR2PrefixObjects(prefix), deps.listKnownD1Keys(prefix)]);
      for (const obj of objects) {
        if (knownKeys.has(obj.key)) continue;
        if (nowMs - obj.uploadedAtMs < orphanGraceMs) continue;
        try {
          await deps.retentionStorage.deleteR2Object(obj.key);
          orphansDeleted += 1;
        } catch (err) {
          orphansFailed += 1;
          await deps.retentionStorage.enqueueRetryDelete(
            obj.key,
            'orphan-sweep',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    // 4. Expired & orphaned OG preview R2/D1 cleanup
    if (deps.ogPreviewCleanup) {
      const ogRes = await sweepOgPreviews(deps.ogPreviewCleanup, nowMs);
      ogPreviewsDeleted = ogRes.deleted;
      ogPreviewsFailed = ogRes.failed;
    }

    // 5. Expired v2_feedback retention prune (default 180d)
    if (deps.pruneExpiredFeedback) {
      const ttlDays = deps.feedbackTtlDays ?? 180;
      const cutoffSql = new Date(nowMs - ttlDays * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
      await deps.pruneExpiredFeedback(cutoffSql);
    }

    const ok = retriedFailed === 0 && orphansFailed === 0 && ogPreviewsFailed === 0;
    const stamp = JobHealthStampSchema.parse({
      job: 'r2-orphan-sweep',
      workflowFile: '.github/workflows/r2-orphan-sweep.yml',
      lastConclusion: ok ? 'success' : 'failure',
      lastSuccessAt: ok ? nowIso : (deps.previousLastSuccessAt ?? nowIso),
      runId: deps.runId,
      note: `expired=${expiredMatchesProcessed} retried=${retriedDeleted}/${retriedDeleted + retriedFailed} orphans=${orphansDeleted}/${orphansDeleted + orphansFailed} og=${ogPreviewsDeleted}/${ogPreviewsDeleted + ogPreviewsFailed}`,
    });
    if (deps.writeHealthStamp) await deps.writeHealthStamp(stamp);
    return {
      ok,
      expiredMatchesProcessed,
      retriedDeleted,
      retriedFailed,
      orphansDeleted,
      orphansFailed,
      ogPreviewsDeleted,
      ogPreviewsFailed,
      healthStamp: stamp,
    };
  } catch (err) {
    const stamp = JobHealthStampSchema.parse({
      job: 'r2-orphan-sweep',
      workflowFile: '.github/workflows/r2-orphan-sweep.yml',
      lastConclusion: 'failure',
      lastSuccessAt: deps.previousLastSuccessAt ?? nowIso,
      runId: deps.runId,
      note: `Orphan sweep failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    if (deps.writeHealthStamp) await deps.writeHealthStamp(stamp);
    return {
      ok: false,
      expiredMatchesProcessed,
      retriedDeleted,
      retriedFailed,
      orphansDeleted,
      orphansFailed,
      ogPreviewsDeleted,
      ogPreviewsFailed,
      healthStamp: stamp,
    };
  }
}

export interface CronDispatchDeps {
  readonly refreshNeuralPredictor?: () => Promise<RefreshNeuralPredictorResult>;
  readonly r2OrphanSweep?: () => Promise<R2OrphanSweepResult>;
}

/** Route Cloudflare Worker cron expressions to clean testable handlers. */
export async function dispatchScheduledCron(
  cron: string,
  deps: CronDispatchDeps,
): Promise<RefreshNeuralPredictorResult | R2OrphanSweepResult | null> {
  if (cron === '0 6 * * 1' || cron === 'refresh-neural-predictor') {
    return deps.refreshNeuralPredictor ? deps.refreshNeuralPredictor() : null;
  }
  if (cron === '15 4 * * *' || cron === 'r2-orphan-sweep') {
    return deps.r2OrphanSweep ? deps.r2OrphanSweep() : null;
  }
  return null;
}
