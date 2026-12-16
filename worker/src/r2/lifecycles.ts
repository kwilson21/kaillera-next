import type { KrecHeader, KrecLifecycle } from '../../../shared/protocol/krec-schemas.ts';

/**
 * D15 & D16: Three R2 KREC Lifecycles + Delete-R2-Before-D1 Retention & Retry Queue.
 *
 *   1. diagnostics/ — mismatch-only, NEVER ML, 7d ordinary / 180d unresolved flagged
 *   2. training/    — all-player consent + withdrawal re-check + per-receiver arrival timestamps
 *   3. shared/      — player-initiated full-run replays, all-player consent, 30-day retention, cold-boot only
 */
export const DIAGNOSTICS_NORMAL_DAYS = 7;
export const DIAGNOSTICS_UNRESOLVED_DAYS = 180;
export const SHARED_REPLAY_DAYS = 30;
export const CORE_BUILD_MIN_RETENTION_DAYS = 180;

export interface LifecycleGateDecision {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly objectKey: string | null;
  readonly retentionDays: number;
}

export interface EvaluateKrecUploadOptions {
  readonly hasMismatch: boolean;
  readonly anyContributorWithdrawn: boolean;
  /** Diagnostics retention class: false/omitted = 7d ordinary; true = 180d unresolved flagged. */
  readonly unresolvedFlagged?: boolean;
  /** Required for `training` lifecycle: receiver slot (0..3) and segment ID prevent key collisions. */
  readonly receiverSlot?: number;
  readonly segment?: string;
}

function isSafeKrecSegment(segment: string): boolean {
  return (
    segment.length > 0 && segment !== '.' && segment !== '..' && !segment.includes('..') && !/[/\\\0]/.test(segment)
  );
}

export function evaluateKrecUpload(header: KrecHeader, opts: EvaluateKrecUploadOptions): LifecycleGateDecision {
  if (!isSafeKrecSegment(header.matchId)) {
    return {
      allowed: false,
      reason: 'Invalid matchId path segment',
      objectKey: null,
      retentionDays: 0,
    };
  }
  if (header.lifecycle === 'diagnostics') {
    if (!opts.hasMismatch) {
      return {
        allowed: false,
        reason: 'diagnostics/ KREC is mismatch-only (D15)',
        objectKey: null,
        retentionDays: 0,
      };
    }
    return {
      allowed: true,
      reason: null,
      objectKey: `diagnostics/${header.matchId}/${header.attemptId}/trace.knrec.gz`,
      retentionDays: opts.unresolvedFlagged ? DIAGNOSTICS_UNRESOLVED_DAYS : DIAGNOSTICS_NORMAL_DAYS,
    };
  }

  if (header.lifecycle === 'training') {
    if (!header.allPlayersConsented || opts.anyContributorWithdrawn) {
      return {
        allowed: false,
        reason: 'training/ requires all-player active consent with zero withdrawals (D15)',
        objectKey: null,
        retentionDays: 0,
      };
    }
    if (
      opts.receiverSlot === undefined ||
      !Number.isInteger(opts.receiverSlot) ||
      opts.receiverSlot < 0 ||
      opts.receiverSlot > 3 ||
      !opts.segment ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(opts.segment)
    ) {
      return {
        allowed: false,
        reason: 'training/ requires receiverSlot (0..3) and safe segment identifier (D15)',
        objectKey: null,
        retentionDays: 0,
      };
    }
    return {
      allowed: true,
      reason: null,
      objectKey: `training/${header.matchId}/${header.attemptId}/slot-${opts.receiverSlot}/${opts.segment}.knrec.gz`,
      retentionDays: 90,
    };
  }

  // shared/ full-run player replays
  if (!header.allPlayersConsented) {
    return {
      allowed: false,
      reason: 'shared/ replay requires all-player consent (D15)',
      objectKey: null,
      retentionDays: 0,
    };
  }
  if (!header.coldBoot) {
    return {
      allowed: false,
      reason: 'shared/ replay is reproducible only for Phase 2/3 cold-boot matches (D15)',
      objectKey: null,
      retentionDays: 0,
    };
  }
  return {
    allowed: true,
    reason: null,
    objectKey: `shared/${header.matchId}/${header.attemptId}/replay.krec.gz`,
    retentionDays: SHARED_REPLAY_DAYS,
  };
}

/** Content-addressed session save key co-uploaded under the same lifecycle (D15). */
export function sessionSaveObjectKey(lifecycle: KrecLifecycle, sessionSaveHash: string): string {
  return `${lifecycle}/session-saves/${sessionSaveHash}.bin.gz`;
}

export interface RetentionStorageAdapter {
  claimMatchForDeletion?(matchId: string): Promise<boolean>;
  deleteR2Object(key: string): Promise<void>;
  enqueueRetryDelete(key: string, matchId: string, reason: string): Promise<void>;
  deleteD1MatchRows(matchId: string): Promise<void>;
}

export interface MatchDeleteReport {
  readonly matchId: string;
  readonly r2Deleted: number;
  readonly r2Failed: number;
  readonly d1Deleted: boolean;
}

/**
 * D16 Strict Delete Ordering:
 * ALWAYS delete R2 objects BEFORE deleting D1 rows. If any R2 delete fails,
 * enqueue it in `r2_delete_queue` and DO NOT delete the D1 rows yet (prevents orphans).
 */
export async function deleteMatchArtifactsSafely(
  matchId: string,
  objectKeys: readonly string[],
  storage: RetentionStorageAdapter,
): Promise<MatchDeleteReport> {
  if (storage.claimMatchForDeletion && !(await storage.claimMatchForDeletion(matchId))) {
    return { matchId, r2Deleted: 0, r2Failed: 0, d1Deleted: false };
  }
  let r2Deleted = 0;
  let r2Failed = 0;

  for (const key of objectKeys) {
    try {
      await storage.deleteR2Object(key);
      r2Deleted += 1;
    } catch (err) {
      r2Failed += 1;
      await storage.enqueueRetryDelete(key, matchId, err instanceof Error ? err.message : String(err));
    }
  }

  if (r2Failed > 0) {
    return { matchId, r2Deleted, r2Failed, d1Deleted: false };
  }

  await storage.deleteD1MatchRows(matchId);
  return { matchId, r2Deleted, r2Failed: 0, d1Deleted: true };
}
