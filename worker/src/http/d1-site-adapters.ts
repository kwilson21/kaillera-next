import type { D1DatabaseLike } from '../cron/cf-adapters.ts';
import type { SqlValue } from '../do/do-schema.ts';
import type { SiteRouteDeps } from './site-routes.ts';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function parseSqliteUtcMs(value: SqlValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value) return null;
  const iso = value.includes('T') || value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

export function createD1FeedbackSink(db: D1DatabaseLike): NonNullable<SiteRouteDeps['feedbackSink']> {
  return async (submission) => {
    const contextJson = submission.context === null ? null : JSON.stringify(submission.context);
    await db
      .prepare(
        'INSERT INTO v2_feedback (id, category, message, email, page, context_json, room_code, match_id, user_agent, ip_hash, received_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
  };
}

export function createD1StatsProvider(db: D1DatabaseLike, now = Date.now): NonNullable<SiteRouteDeps['statsProvider']> {
  return async () => {
    try {
      const nowMs = now();
      const firstRes = await db.prepare('SELECT MIN(datetime(created_at)) AS earliest FROM session_logs').all();
      const earliestMs = parseSqliteUtcMs(firstRes.results[0]?.['earliest']);
      if (earliestMs === null || nowMs - earliestMs < SEVEN_DAYS_MS) {
        return { matches_this_week: null };
      }
      const cutoffSec = Math.floor((nowMs - SEVEN_DAYS_MS) / 1000);
      const countRes = await db
        .prepare(
          "SELECT COUNT(DISTINCT match_id) AS cnt FROM session_logs WHERE match_id IS NOT NULL AND datetime(created_at) >= datetime(?, 'unixepoch')",
        )
        .bind(cutoffSec)
        .all();
      const raw = countRes.results[0]?.['cnt'];
      const count = typeof raw === 'number' ? raw : Number(raw ?? 0);
      return { matches_this_week: Number.isFinite(count) ? count : null };
    } catch {
      return null;
    }
  };
}
