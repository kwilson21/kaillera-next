import type { D1DatabaseLike } from '../cron/cf-adapters.ts';
import type { SqlValue } from '../do/do-schema.ts';
import type { FeedbackSubmission, SiteRouteDeps } from './site-routes.ts';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const FEEDBACK_RETENTION_MS = 180 * 86_400_000;
const STATS_SINCE_KEY = 'matches_since_ms';
const MAX_FLAG_REASON_CAS_ATTEMPTS = 8;

type FlagReasonValue =
  | string
  | number
  | boolean
  | null
  | readonly FlagReasonValue[]
  | { readonly [key: string]: FlagReasonValue };
type FlagReasonEntry = { readonly [key: string]: FlagReasonValue };

function formatSqliteUtcDatetime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function isPlainObject(value: unknown): value is FlagReasonEntry {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFlagReasons(raw: SqlValue | undefined): FlagReasonEntry[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: FlagReasonEntry[] = [];
    for (const item of parsed) {
      if (isPlainObject(item)) out.push(item);
    }
    return out;
  } catch {
    return [];
  }
}

function mergeFeedbackFlagReason(raw: SqlValue | undefined, feedbackId: string): FlagReasonEntry[] {
  const reasons = parseFlagReasons(raw);
  const alreadyPresent = reasons.some((entry) => entry['signal'] === 'feedback' && entry['feedback_id'] === feedbackId);
  if (!alreadyPresent) {
    reasons.push({ signal: 'feedback', count: 1, feedback_id: feedbackId });
  }
  return reasons;
}

function readIntCol(row: Record<string, SqlValue> | undefined, col: string): number | null {
  if (!row) return null;
  const raw = row[col];
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return null;
}

function parseSqliteUtcMs(value: SqlValue | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value) return null;
  const iso = value.includes('T') || value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readEarliestSessionMs(db: D1DatabaseLike): Promise<number | null> {
  try {
    const res = await db.prepare('SELECT MIN(datetime(created_at)) AS earliest FROM session_logs').all();
    return parseSqliteUtcMs(res.results[0]?.['earliest']);
  } catch {
    return null;
  }
}

async function resolveStatsSinceMs(db: D1DatabaseLike, now: number): Promise<number | null> {
  try {
    const existing = await db.prepare('SELECT value_ms FROM v2_stats_meta WHERE key = ?').bind(STATS_SINCE_KEY).all();
    const storedMs = readIntCol(existing.results[0], 'value_ms');
    if (storedMs !== null) return storedMs;

    const earliestMs = await readEarliestSessionMs(db);
    const candidateMs = earliestMs !== null ? Math.min(earliestMs, now) : now;
    await db
      .prepare('INSERT OR IGNORE INTO v2_stats_meta (key, value_ms) VALUES (?, ?)')
      .bind(STATS_SINCE_KEY, candidateMs)
      .run();
    const reread = await db.prepare('SELECT value_ms FROM v2_stats_meta WHERE key = ?').bind(STATS_SINCE_KEY).all();
    return readIntCol(reread.results[0], 'value_ms') ?? candidateMs;
  } catch {
    // Graceful fallback if v2_stats_meta is not migrated yet.
    return readEarliestSessionMs(db);
  }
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

    let targetMatchId: string | null = submission.matchId;
    if (!targetMatchId && submission.category === 'bug' && submission.roomCode) {
      try {
        const recent = await db
          .prepare(
            'SELECT match_id FROM match_retention WHERE room = ? AND deleting_at IS NULL ORDER BY created_at DESC LIMIT 1',
          )
          .bind(submission.roomCode)
          .all();
        const found = recent.results[0]?.['match_id'];
        if (typeof found === 'string' && found.length > 0) {
          targetMatchId = found;
        }
      } catch {
        // Best-effort lookup: match_retention may not exist in isolated D1 databases.
      }
    }
    if (!targetMatchId) return;

    const retainedUntilIso = new Date(submission.receivedAtMs + FEEDBACK_RETENTION_MS).toISOString();
    try {
      await db
        .prepare(
          "UPDATE krec_artifacts SET expires_at = ? WHERE match_id = ? AND lifecycle = 'diagnostics' AND (expires_at IS NULL OR expires_at < ?)",
        )
        .bind(retainedUntilIso, targetMatchId, retainedUntilIso)
        .run();
    } catch {
      // Best-effort extension: krec_artifacts may not exist in isolated D1 databases.
    }

    try {
      const lastTouchedAt = formatSqliteUtcDatetime(submission.receivedAtMs);
      for (let attempt = 0; attempt < MAX_FLAG_REASON_CAS_ATTEMPTS; attempt += 1) {
        const existing = await db
          .prepare('SELECT flag_reasons, deleting_at FROM match_retention WHERE match_id = ?')
          .bind(targetMatchId)
          .all();
        const row = existing.results[0];
        if (!row || (row['deleting_at'] !== null && row['deleting_at'] !== undefined && row['deleting_at'] !== '')) {
          break;
        }
        const expectedRaw = typeof row['flag_reasons'] === 'string' ? row['flag_reasons'] : '';
        const mergedReasons = mergeFeedbackFlagReason(row['flag_reasons'], submission.id);
        const updated = await db
          .prepare(
            "UPDATE match_retention SET tier = 'flagged', flag_reasons = ?, last_touched_at = ? WHERE match_id = ? AND deleting_at IS NULL AND COALESCE(flag_reasons, '') = ? RETURNING match_id",
          )
          .bind(JSON.stringify(mergedReasons), lastTouchedAt, targetMatchId, expectedRaw)
          .all();
        if (updated.results.length > 0) break;
      }
    } catch {
      // Best-effort flagging: match_retention may not exist in isolated D1 databases.
    }
  };
}

/**
 * D1-backed `SiteRouteDeps['statsProvider']` computing `matches_this_week` over a UTC 7-day window.
 * Matches v1 `server/src/stats.py` semantics using a persistent `v2_stats_meta` recording-start
 * marker (`matches_since_ms`) so 7-day maturity survives `session_logs` retention pruning.
 */
export function createD1StatsProvider(
  db: D1DatabaseLike,
  nowMs: () => number = () => Date.now(),
): NonNullable<SiteRouteDeps['statsProvider']> {
  return async () => {
    try {
      const now = nowMs();
      const sinceMs = await resolveStatsSinceMs(db, now);
      if (sinceMs === null || now - sinceMs < WEEK_MS) {
        return { matches_this_week: null };
      }
      const cutoffSec = Math.floor((now - WEEK_MS) / 1000);
      const { results } = await db
        .prepare(
          "SELECT COUNT(DISTINCT match_id) AS cnt FROM session_logs WHERE match_id IS NOT NULL AND datetime(created_at) >= datetime(?, 'unixepoch')",
        )
        .bind(cutoffSec)
        .all();
      return { matches_this_week: readIntCol(results[0], 'cnt') };
    } catch {
      return { matches_this_week: null };
    }
  };
}
