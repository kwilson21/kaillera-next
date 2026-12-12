import type { D1DatabaseLike } from '../cron/cf-adapters.ts';
import type { SqlValue } from '../do/do-schema.ts';
import type { FeedbackSubmission, SiteRouteDeps } from './site-routes.ts';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function readNumericCount(row: Record<string, string | number | null | Uint8Array> | undefined): number | null {
  if (!row) return null;
  const raw = row['cnt'];
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return null;
}

function parseSqliteUtcMs(value: SqlValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value) return null;
  const iso = value.includes('T') || value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * D1-backed `SiteRouteDeps['feedbackSink']` writing sanitized `FeedbackSubmission` rows into `v2_feedback`.
 */
export function createD1FeedbackSink(db: D1DatabaseLike): NonNullable<SiteRouteDeps['feedbackSink']> {
  return async (submission: FeedbackSubmission): Promise<void> => {
    const contextJson = submission.context !== null ? JSON.stringify(submission.context) : null;
    const res = await db
      .prepare(
        `INSERT INTO v2_feedback (
          id, category, message, email, page, context_json,
          room_code, match_id, user_agent, ip_hash, received_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        submission.id,
        submission.category,
        submission.message,
        submission.email,
        submission.page,
        contextJson,
        submission.roomCode,
        submission.matchId,
        submission.userAgent,
        submission.ipHash,
        submission.receivedAtMs,
      )
      .run();
    if (!res.success) {
      throw new Error('Failed to persist feedback submission to D1');
    }
  };
}

/**
 * D1-backed `SiteRouteDeps['statsProvider']` computing `matches_this_week` over a UTC 7-day window.
 * Matches v1 `server/src/stats.py` semantics: returns `{ matches_this_week: null }` until 7 days of
 * `session_logs` history exist or if D1/table is unavailable.
 */
export function createD1StatsProvider(
  db: D1DatabaseLike,
  nowMs: () => number = () => Date.now(),
): NonNullable<SiteRouteDeps['statsProvider']> {
  return async () => {
    try {
      const now = nowMs();
      const firstRes = await db.prepare('SELECT MIN(datetime(created_at)) AS earliest FROM session_logs').all();
      const earliestMs = parseSqliteUtcMs(firstRes.results[0]?.['earliest']);
      if (earliestMs === null || now - earliestMs < WEEK_MS) {
        return { matches_this_week: null };
      }
      const cutoffSec = Math.floor((now - WEEK_MS) / 1000);
      const { results } = await db
        .prepare(
          "SELECT COUNT(DISTINCT match_id) AS cnt FROM session_logs WHERE match_id IS NOT NULL AND datetime(created_at) >= datetime(?, 'unixepoch')",
        )
        .bind(cutoffSec)
        .all();
      return { matches_this_week: readNumericCount(results[0]) };
    } catch {
      return { matches_this_week: null };
    }
  };
}
