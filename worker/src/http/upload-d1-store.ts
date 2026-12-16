import type { UploadClaims } from '../auth/tokens.ts';
import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import { isMissingTableMessage } from './observability-schemas.ts';
import { hashTrainingReceipt } from './training-routes.ts';

const ZERO_SHA = '0'.repeat(64);
const FLAGGED_DIAGNOSTICS_RETENTION_MS = 180 * 86_400_000;
const DEFAULT_RETENTION_MS = 7 * 86_400_000;

export type TrainingReceiptResolution =
  | { readonly ok: true; readonly contributorId: string }
  | { readonly ok: false; readonly status: 403 | 503; readonly error: string };

export type PersistUploadResult =
  | { readonly persisted: true }
  | { readonly persisted: false; readonly status: 403 | 503; readonly error: string };

/** Verifies a 64-hex training receipt hash resolves to an active D1 contributor row. */
export async function resolveActiveTrainingContributor(
  db: D1DatabaseLike,
  rawReceipt: string,
): Promise<TrainingReceiptResolution> {
  const receiptHash = await hashTrainingReceipt(rawReceipt);
  try {
    const consentRes = await db
      .prepare('SELECT contributor_id, notice_version FROM training_consent WHERE receipt_hash = ?')
      .bind(receiptHash)
      .all();
    const consentRow = consentRes.results[0];
    if (
      !consentRow ||
      typeof consentRow['contributor_id'] !== 'string' ||
      typeof consentRow['notice_version'] !== 'number'
    ) {
      return { ok: false, status: 403, error: 'Training consent is not active or has been withdrawn' };
    }
    return { ok: true, contributorId: consentRow['contributor_id'] };
  } catch (err) {
    if (isMissingTableMessage(err instanceof Error ? err.message : String(err))) {
      return { ok: false, status: 503, error: 'Training consent storage unavailable' };
    }
    throw err;
  }
}

/** Returns true when `match_retention` has already flagged `matchId` and deletion has not begun. */
export async function isMatchRetentionFlagged(db: D1DatabaseLike, matchId: string): Promise<boolean> {
  try {
    const res = await db
      .prepare('SELECT tier, deleting_at FROM match_retention WHERE match_id = ?')
      .bind(matchId)
      .all();
    const row = res.results[0];
    if (!row || row['tier'] !== 'flagged') return false;
    const deletingAt = row['deleting_at'];
    return deletingAt === null || deletingAt === undefined || deletingAt === '';
  } catch (err) {
    if (isMissingTableMessage(err instanceof Error ? err.message : String(err))) return false;
    throw err;
  }
}

/** Deletes a rejected R2 upload, falling back to `r2_delete_queue` if immediate deletion fails. */
export async function cleanupRejectedR2Object(
  db: D1DatabaseLike,
  bucket: R2BucketLike,
  r2Key: string,
  nowIso: string,
): Promise<void> {
  try {
    await bucket.delete(r2Key);
  } catch {
    try {
      await db
        .prepare(
          `INSERT INTO r2_delete_queue (object_key, match_id, last_error, attempts, next_retry_at)
           VALUES (?, 'withdrawal', 'withdrawal-race-r2-delete-pending', 1, ?)
           ON CONFLICT(object_key) DO UPDATE SET
             last_error = excluded.last_error,
             attempts = r2_delete_queue.attempts + 1,
             next_retry_at = excluded.next_retry_at`,
        )
        .bind(r2Key, nowIso)
        .run();
    } catch (queueErr) {
      if (!(queueErr instanceof Error && isMissingTableMessage(queueErr.message))) throw queueErr;
    }
  }
}

async function persistTrainingArtifactAtomically(opts: {
  readonly db: D1DatabaseLike;
  readonly bucket: R2BucketLike;
  readonly claims: UploadClaims;
  readonly sizeBytes: number;
  readonly nowIso: string;
  readonly expiresAt: string;
}): Promise<PersistUploadResult> {
  const { db, bucket, claims, sizeBytes, nowIso, expiresAt } = opts;
  if (!claims.contributorId || !claims.r2Key) {
    if (claims.r2Key) await cleanupRejectedR2Object(db, bucket, claims.r2Key, nowIso);
    return { persisted: false, status: 403, error: 'Training upload token missing verified contributor scope' };
  }
  const r2Key = claims.r2Key;

  const stmtArtifact = db
    .prepare(
      `INSERT INTO krec_artifacts (
         artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key,
         core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM training_consent WHERE contributor_id = ? AND notice_version IS NOT NULL
       )
       ON CONFLICT(object_key) DO UPDATE SET
         size_bytes = excluded.size_bytes,
         session_save_key = COALESCE(excluded.session_save_key, krec_artifacts.session_save_key),
         expires_at = CASE
           WHEN excluded.expires_at > krec_artifacts.expires_at THEN excluded.expires_at
           ELSE krec_artifacts.expires_at
         END
       RETURNING artifact_id`,
    )
    .bind(
      crypto.randomUUID(),
      claims.matchId,
      claims.attemptId,
      claims.lifecycle ?? 'training',
      r2Key,
      claims.sessionSaveKey ?? null,
      claims.coreBuildId ?? ZERO_SHA,
      claims.romSha256 ?? ZERO_SHA,
      sizeBytes,
      claims.coldBoot ? 1 : 0,
      claims.allPlayersConsented ? 1 : 0,
      nowIso,
      expiresAt,
      claims.contributorId,
    );

  const stmtSubject = db
    .prepare(
      `INSERT INTO krec_artifact_subjects (artifact_id, contributor_id)
       SELECT a.artifact_id, ?
       FROM krec_artifacts a
       WHERE a.object_key = ?
         AND EXISTS (
           SELECT 1 FROM training_consent WHERE contributor_id = ? AND notice_version IS NOT NULL
         )
       ON CONFLICT(artifact_id, contributor_id) DO UPDATE SET
         contributor_id = excluded.contributor_id
       RETURNING artifact_id`,
    )
    .bind(claims.contributorId, r2Key, claims.contributorId);

  try {
    let subjectInserted = false;
    if (db.batch) {
      const [, subjectRes] = await db.batch([stmtArtifact, stmtSubject]);
      subjectInserted = (subjectRes?.results.length ?? 0) > 0;
    } else {
      const artRes = await stmtArtifact.all();
      const subjectRes = await stmtSubject.all();
      subjectInserted = subjectRes.results.length > 0;
      if (!subjectInserted && artRes.results.length > 0) {
        await db
          .prepare(
            `DELETE FROM krec_artifacts
             WHERE object_key = ?
               AND NOT EXISTS (SELECT 1 FROM krec_artifact_subjects WHERE artifact_id = krec_artifacts.artifact_id)`,
          )
          .bind(r2Key)
          .run();
      }
    }
    if (!subjectInserted) {
      await cleanupRejectedR2Object(db, bucket, r2Key, nowIso);
      return { persisted: false, status: 403, error: 'Player consent withdrawn during upload' };
    }
    return { persisted: true };
  } catch (err) {
    await cleanupRejectedR2Object(db, bucket, r2Key, nowIso);
    if (err instanceof Error && isMissingTableMessage(err.message)) {
      return { persisted: false, status: 503, error: 'Training consent storage unavailable' };
    }
    throw err;
  }
}

/**
 * Indexes an uploaded `.krec` artifact in D1, enforcing transactional consent gating for
 * `training/` uploads and 180-day flagged retention for `diagnostics/` uploads.
 */
export async function persistUploadedArtifact(opts: {
  readonly db: D1DatabaseLike;
  readonly bucket: R2BucketLike;
  readonly claims: UploadClaims;
  readonly sizeBytes: number;
  readonly nowMs: number;
}): Promise<PersistUploadResult> {
  const { db, bucket, claims, sizeBytes, nowMs } = opts;
  const nowIso = new Date(nowMs).toISOString();
  let expiresAt = claims.expiresAtIso ?? new Date(nowMs + DEFAULT_RETENTION_MS).toISOString();

  if (claims.lifecycle === 'training') {
    return persistTrainingArtifactAtomically({ db, bucket, claims, sizeBytes, nowIso, expiresAt });
  }

  if (claims.lifecycle === 'diagnostics') {
    const flaggedExpiresAt = new Date(nowMs + FLAGGED_DIAGNOSTICS_RETENTION_MS).toISOString();
    if (flaggedExpiresAt > expiresAt && (await isMatchRetentionFlagged(db, claims.matchId))) {
      expiresAt = flaggedExpiresAt;
    }
  }

  try {
    await db
      .prepare(
        `INSERT INTO krec_artifacts (
           artifact_id, match_id, attempt_id, lifecycle, object_key, session_save_key,
           core_build_id, rom_sha256, size_bytes, cold_boot, all_players_consented, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(object_key) DO UPDATE SET
           size_bytes = excluded.size_bytes,
           session_save_key = COALESCE(excluded.session_save_key, krec_artifacts.session_save_key),
           expires_at = CASE
             WHEN excluded.expires_at > krec_artifacts.expires_at THEN excluded.expires_at
             ELSE krec_artifacts.expires_at
           END`,
      )
      .bind(
        crypto.randomUUID(),
        claims.matchId,
        claims.attemptId,
        claims.lifecycle ?? 'diagnostics',
        claims.r2Key ?? '',
        claims.sessionSaveKey ?? null,
        claims.coreBuildId ?? ZERO_SHA,
        claims.romSha256 ?? ZERO_SHA,
        sizeBytes,
        claims.coldBoot ? 1 : 0,
        claims.allPlayersConsented ? 1 : 0,
        nowIso,
        expiresAt,
      )
      .run();
  } catch (err) {
    if (err instanceof Error && isMissingTableMessage(err.message)) return { persisted: true };
    if (claims.r2Key) await cleanupRejectedR2Object(db, bucket, claims.r2Key, nowIso);
    throw err;
  }

  if (claims.lifecycle === 'diagnostics') {
    const flaggedExpiresAt = new Date(nowMs + FLAGGED_DIAGNOSTICS_RETENTION_MS).toISOString();
    try {
      await db
        .prepare(
          `UPDATE krec_artifacts
           SET expires_at = ?
           WHERE object_key = ?
             AND lifecycle = 'diagnostics'
             AND expires_at < ?
             AND EXISTS (
               SELECT 1 FROM match_retention
               WHERE match_id = ? AND tier = 'flagged' AND (deleting_at IS NULL OR deleting_at = '')
             )`,
        )
        .bind(flaggedExpiresAt, claims.r2Key ?? '', flaggedExpiresAt, claims.matchId)
        .run();
    } catch (err) {
      if (!(err instanceof Error && isMissingTableMessage(err.message))) throw err;
    }
  }

  return { persisted: true };
}
