import type { Context, Hono } from 'hono';
import { z } from '../../../shared/zod-jitless.ts';
import { extractClientIp } from '../auth/client-ip.ts';
import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlValue } from '../do/do-schema.ts';
import { isMissingTableMessage } from './observability-schemas.ts';
import { SlidingWindowLimiter, TRAINING_CONSENT_MAX_PER_MINUTE } from './rate-limit.ts';

export const TRAINING_NOTICE_VERSION = 1;
export const TRAINING_CONSENT_MAX_BODY_BYTES = 512;
export const TRAINING_CONSENT_READ_DEADLINE_MS = 5_000;
export const TRAINING_TOMBSTONE_MAX_PER_MINUTE = 10;

export const RECEIPT_RE = /^[a-f0-9]{64}$/;

const TrainingConsentChoiceSchema = z
  .object({
    noticeVersion: z.number().int().min(1),
    expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export interface TrainingRouteDeps {
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
  readonly ipHashSalt?: string;
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly inputTrainingEnabled?: boolean;
  readonly trainingConsentLimiter?: SlidingWindowLimiter;
  readonly trainingConsentReadDeadlineMs?: number;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type BodyRead =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'timeout' };

async function purgeWithdrawnTrainingArtifacts(
  db: D1DatabaseLike,
  bucket: R2BucketLike | undefined,
  contributorId: string,
  nowIso: string,
): Promise<void> {
  let rows: readonly Record<string, SqlValue>[] = [];
  try {
    const res = await db
      .prepare(
        `SELECT a.artifact_id, a.object_key, a.session_save_key
         FROM krec_artifact_subjects s
         JOIN krec_artifacts a ON a.artifact_id = s.artifact_id
         WHERE s.contributor_id = ? AND a.lifecycle = 'training'`,
      )
      .bind(contributorId)
      .all();
    rows = res.results;
  } catch (err) {
    if (err instanceof Error && isMissingTableMessage(err.message)) return;
    throw err;
  }
  for (const row of rows) {
    const artifactId = typeof row['artifact_id'] === 'string' ? row['artifact_id'] : '';
    const objectKey = typeof row['object_key'] === 'string' ? row['object_key'] : '';
    const saveKey = typeof row['session_save_key'] === 'string' ? row['session_save_key'] : '';
    if (!artifactId || !objectKey) continue;
    const r2Keys = [objectKey];
    if (saveKey && saveKey.startsWith('training/')) r2Keys.push(saveKey);
    const failedKeys: string[] = [];
    for (const k of r2Keys) {
      if (!bucket) {
        failedKeys.push(k);
        continue;
      }
      try {
        await bucket.delete(k);
      } catch {
        failedKeys.push(k);
      }
    }
    if (failedKeys.length === 0) {
      await db.prepare('DELETE FROM krec_artifact_subjects WHERE artifact_id = ?').bind(artifactId).run();
      await db.prepare('DELETE FROM krec_artifacts WHERE artifact_id = ?').bind(artifactId).run();
    } else {
      try {
        for (const fk of failedKeys) {
          await db
            .prepare(
              `INSERT INTO r2_delete_queue (object_key, match_id, last_error, attempts, next_retry_at)
               VALUES (?, 'withdrawal', 'withdrawal-r2-delete-pending', 1, ?)
               ON CONFLICT(object_key) DO UPDATE SET
                 last_error = excluded.last_error,
                 attempts = r2_delete_queue.attempts + 1,
                 next_retry_at = excluded.next_retry_at`,
            )
            .bind(fk, nowIso)
            .run();
        }
      } catch (err) {
        if (!/no such table/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
      await db.prepare('UPDATE krec_artifacts SET expires_at = ? WHERE artifact_id = ?').bind(nowIso, artifactId).run();
    }
  }
}

type ReceiptResult =
  | { readonly ok: true; readonly receiptHash: string }
  | { readonly ok: false; readonly message: string };

type RateLimitVerdict = { readonly allowed: true; readonly ipHash: string } | { readonly allowed: false };

/** Converts a validated 64-character lowercase hex string into 32 raw bytes. */
export function bytesFromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Computes lowercase SHA-256 hex digest of the raw 32-byte receipt (matching Python `bytes.fromhex`). */
export async function hashTrainingReceipt(receipt: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytesFromHex(receipt)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function resolveReceiptHash(c: Context): Promise<ReceiptResult> {
  const auth = c.req.header('authorization') ?? '';
  const spaceIdx = auth.indexOf(' ');
  if (spaceIdx === -1) return { ok: false, message: 'Training consent receipt required' };
  const scheme = auth.slice(0, spaceIdx);
  const receipt = auth.slice(spaceIdx + 1);
  if (scheme.toLowerCase() !== 'bearer' || receipt.length === 0) {
    return { ok: false, message: 'Training consent receipt required' };
  }
  if (!RECEIPT_RE.test(receipt)) {
    return { ok: false, message: 'Invalid training consent receipt' };
  }
  return { ok: true, receiptHash: await hashTrainingReceipt(receipt) };
}

async function readLimitedText(req: Request, maxBytes: number, deadlineMs: number): Promise<BodyRead> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) return { kind: 'too-large' };
  if (!req.body) return { kind: 'ok', text: '' };
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = globalThis.setTimeout(() => resolve('timeout'), deadlineMs);
  });
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === 'timeout') {
        void reader.cancel().catch(() => {});
        return { kind: 'timeout' };
      }
      if (next.done) return { kind: 'ok', text: text + decoder.decode() };
      total += next.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { kind: 'too-large' };
      }
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function asIntOrNull(val: SqlValue | undefined): number | null {
  if (typeof val === 'number' && Number.isInteger(val)) return val;
  if (typeof val === 'string' && /^\d+$/.test(val)) return Number.parseInt(val, 10);
  return null;
}

async function incrementD1Bucket(
  db: D1DatabaseLike,
  bucketKey: string,
  windowId: number,
  maxHits: number,
): Promise<boolean> {
  const { results } = await db
    .prepare(
      `INSERT INTO training_rate_limits (ip_hash, window_id, hit_count)
       VALUES (?, ?, 1)
       ON CONFLICT(ip_hash) DO UPDATE SET
         hit_count = CASE
           WHEN training_rate_limits.window_id = excluded.window_id THEN training_rate_limits.hit_count + 1
           ELSE 1
         END,
         window_id = excluded.window_id
       RETURNING hit_count`,
    )
    .bind(bucketKey, windowId)
    .all();
  const hitCount = asIntOrNull(results[0]?.['hit_count']) ?? 0;
  if (hitCount === 1) {
    await db
      .prepare('DELETE FROM training_rate_limits WHERE window_id < ?')
      .bind(windowId - 1)
      .run();
  }
  return hitCount > 0 && hitCount <= maxHits;
}

/**
 * Enforces fast isolate-local limit followed by cross-isolate D1 rate-limit tracking.
 */
export async function enforceTrainingRateLimit(
  ip: string,
  limiter: SlidingWindowLimiter,
  deps: TrainingRouteDeps,
  now: number,
): Promise<RateLimitVerdict> {
  if (!limiter.allow(ip, now)) return { allowed: false };
  const ipHash = (await sha256Hex(`${deps.ipHashSalt ?? ''}:training:${ip}`)).slice(0, 32);
  if (!deps.db) return { allowed: true, ipHash };
  const windowId = Math.floor(now / 60_000);
  const ok = await incrementD1Bucket(deps.db, ipHash, windowId, TRAINING_CONSENT_MAX_PER_MINUTE);
  return ok ? { allowed: true, ipHash } : { allowed: false };
}

/**
 * Registers D1-backed `/api/input-training/consent` and `/api/input-training/withdraw` routes.
 */
export function registerTrainingRoutes(app: Hono, deps: TrainingRouteDeps, nowMs: () => number): void {
  const limiter = deps.trainingConsentLimiter ?? new SlidingWindowLimiter(TRAINING_CONSENT_MAX_PER_MINUTE, 60_000);
  const readDeadlineMs = deps.trainingConsentReadDeadlineMs ?? TRAINING_CONSENT_READ_DEADLINE_MS;

  app.get('/api/input-training/consent', async (c) => {
    const rate = await enforceTrainingRateLimit(
      extractClientIp(c.req.raw.headers, Boolean(deps.isProd), deps.trustedClientIpHeader),
      limiter,
      deps,
      nowMs(),
    );
    if (!rate.allowed) return c.json({ error: 'Rate limited' }, 429);
    const receipt = await resolveReceiptHash(c);
    if (!receipt.ok) return c.json({ error: receipt.message }, 401);
    if (!deps.db) return c.json({ error: 'D1 database not configured' }, 503);

    const { results } = await deps.db
      .prepare('SELECT contributor_id, revision, notice_version FROM training_consent WHERE receipt_hash = ?')
      .bind(receipt.receiptHash)
      .all();
    const row = results[0];
    const revision = row ? (asIntOrNull(row['revision']) ?? 0) : 0;
    const acceptedNoticeVersion = row ? asIntOrNull(row['notice_version']) : null;

    return c.json(
      {
        enabled: Boolean(deps.inputTrainingEnabled),
        noticeVersion: TRAINING_NOTICE_VERSION,
        acceptedNoticeVersion,
        revision,
      },
      200,
      { 'Cache-Control': 'no-store' },
    );
  });

  app.post('/api/input-training/consent', async (c) => {
    const now = nowMs();
    const rate = await enforceTrainingRateLimit(
      extractClientIp(c.req.raw.headers, Boolean(deps.isProd), deps.trustedClientIpHeader),
      limiter,
      deps,
      now,
    );
    if (!rate.allowed) return c.json({ error: 'Rate limited' }, 429);
    const receipt = await resolveReceiptHash(c);
    if (!receipt.ok) return c.json({ error: receipt.message }, 401);
    if (!deps.inputTrainingEnabled) return c.json({ error: 'Input training is unavailable' }, 404);

    const read = await readLimitedText(c.req.raw, TRAINING_CONSENT_MAX_BODY_BYTES, readDeadlineMs);
    if (read.kind === 'timeout') return c.json({ error: 'Request body read timed out' }, 408);
    if (read.kind === 'too-large') return c.json({ error: 'Invalid training consent choice' }, 400);

    let parsedJson: JsonValue;
    try {
      parsedJson = JSON.parse(read.text);
    } catch {
      return c.json({ error: 'Invalid training consent choice' }, 400);
    }
    const parsed = TrainingConsentChoiceSchema.safeParse(parsedJson);
    if (!parsed.success) return c.json({ error: 'Invalid training consent choice' }, 400);

    const choice = parsed.data;
    if (choice.noticeVersion !== TRAINING_NOTICE_VERSION) {
      return c.json({ error: 'Training consent notice has changed' }, 409);
    }
    if (!deps.db) return c.json({ error: 'D1 database not configured' }, 503);

    const updatedAt = new Date(now).toISOString();
    if (choice.expectedRevision === 0) {
      const contributorId = crypto.randomUUID().replaceAll('-', '');
      const { results } = await deps.db
        .prepare(
          `INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(receipt_hash) DO NOTHING
           RETURNING revision`,
        )
        .bind(receipt.receiptHash, contributorId, choice.noticeVersion, updatedAt)
        .all();
      if (results.length !== 1) return c.json({ error: 'Training consent has changed' }, 409);
      return c.body(null, 204);
    }

    const { results } = await deps.db
      .prepare(
        `UPDATE training_consent
         SET revision = ?, notice_version = ?, updated_at = ?
         WHERE receipt_hash = ? AND revision = ?
         RETURNING revision`,
      )
      .bind(choice.expectedRevision + 1, choice.noticeVersion, updatedAt, receipt.receiptHash, choice.expectedRevision)
      .all();
    if (results.length !== 1) return c.json({ error: 'Training consent has changed' }, 409);
    return c.body(null, 204);
  });

  app.post('/api/input-training/withdraw', async (c) => {
    const now = nowMs();
    const rate = await enforceTrainingRateLimit(
      extractClientIp(c.req.raw.headers, Boolean(deps.isProd), deps.trustedClientIpHeader),
      limiter,
      deps,
      now,
    );
    if (!rate.allowed) return c.json({ error: 'Rate limited' }, 429);
    const receipt = await resolveReceiptHash(c);
    if (!receipt.ok) return c.json({ error: receipt.message }, 401);
    if (!deps.db) return c.json({ error: 'D1 database not configured' }, 503);

    const updatedAt = new Date(now).toISOString();
    if (deps.inputTrainingEnabled) {
      const existing = await deps.db
        .prepare('SELECT 1 AS present FROM training_consent WHERE receipt_hash = ?')
        .bind(receipt.receiptHash)
        .all();
      if (existing.results.length > 0) {
        await deps.db
          .prepare(
            'UPDATE training_consent SET revision = revision + 1, notice_version = NULL, updated_at = ? WHERE receipt_hash = ?',
          )
          .bind(updatedAt, receipt.receiptHash)
          .run();
      } else {
        const windowId = Math.floor(now / 60_000);
        const canTombstone = await incrementD1Bucket(
          deps.db,
          `tombstone:${rate.ipHash}`,
          windowId,
          TRAINING_TOMBSTONE_MAX_PER_MINUTE,
        );
        if (!canTombstone) return c.json({ error: 'Rate limited' }, 429);
        const contributorId = crypto.randomUUID().replaceAll('-', '');
        await deps.db
          .prepare(
            `INSERT INTO training_consent (receipt_hash, contributor_id, revision, notice_version, updated_at)
             VALUES (?, ?, 1, NULL, ?)
             ON CONFLICT(receipt_hash) DO UPDATE SET
               revision = training_consent.revision + 1,
               notice_version = NULL,
               updated_at = excluded.updated_at`,
          )
          .bind(receipt.receiptHash, contributorId, updatedAt)
          .run();
      }
    } else {
      await deps.db
        .prepare(
          'UPDATE training_consent SET revision = revision + 1, notice_version = NULL, updated_at = ? WHERE receipt_hash = ?',
        )
        .bind(updatedAt, receipt.receiptHash)
        .run();
    }
    const contribRes = await deps.db
      .prepare('SELECT contributor_id FROM training_consent WHERE receipt_hash = ?')
      .bind(receipt.receiptHash)
      .all();
    const contributorId =
      typeof contribRes.results[0]?.['contributor_id'] === 'string' ? contribRes.results[0]['contributor_id'] : null;
    if (contributorId) {
      await purgeWithdrawnTrainingArtifacts(deps.db, deps.krecBucket, contributorId, updatedAt);
    }
    return c.body(null, 204);
  });
}
