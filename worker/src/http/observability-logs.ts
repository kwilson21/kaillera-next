import type { D1DatabaseLike, D1PreparedStatementLike } from '../cron/cf-adapters.ts';
import { isMissingTableMessage, SESSION_LOG_MATCH_CAP_BYTES, sqlInt, sqlStr } from './observability-schemas.ts';

export interface SerializedSessionLogChunk {
  readonly kind: 'log' | 'clog' | 'audit';
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly json: string;
  readonly size: number;
}

export interface AtomicSessionLogIngestParams {
  readonly db: D1DatabaseLike;
  readonly matchId: string;
  readonly roomId: string;
  readonly slot: number;
  readonly playerName: string;
  readonly mode: string;
  readonly summaryJson: string;
  readonly contextJson: string | null;
  readonly endedBy: string;
  readonly ipHash: string;
  readonly nowSql: string;
  readonly logEpoch: string;
  readonly auditEpoch: string;
  readonly chunks: readonly SerializedSessionLogChunk[];
}

export interface AtomicSessionLogIngestResult {
  readonly status: 200 | 413;
  readonly lastSeq: number;
  readonly auditLastSeq: number;
  readonly chunksWritten: number;
  readonly capped: boolean;
  readonly evictedChunks: number;
}

interface StoredChunkMeta {
  readonly id: number;
  readonly kind: 'log' | 'clog' | 'audit';
  readonly lastSeq: number;
  readonly size: number;
  readonly entryCount: number;
}

function countJsonArrayEntries(raw: string): number {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

async function runAtomicBatch(db: D1DatabaseLike, stmts: readonly D1PreparedStatementLike[]): Promise<void> {
  if (stmts.length === 0) return;
  if (typeof db.batch === 'function') {
    await db.batch(stmts);
    return;
  }
  for (const stmt of stmts) await stmt.run();
}

/**
 * Atomically ingests deduped session-log chunks in a batch/transaction,
 * evicting the oldest stored chunks cleanly within the 12 MiB cap so the
 * latest crash/desync frames survive in long matches.
 */
export async function ingestSessionLogsAtomic(
  params: AtomicSessionLogIngestParams,
): Promise<AtomicSessionLogIngestResult> {
  const { db, matchId, roomId, slot, nowSql, logEpoch, auditEpoch } = params;

  const existingRes = await db
    .prepare(
      'SELECT player_name, mode, summary, ended_by, last_seq, log_epoch, audit_last_seq, audit_epoch FROM session_logs WHERE match_id = ? AND slot = ?',
    )
    .bind(matchId, slot)
    .all();
  const existing = existingRes.results[0];
  const storedLogEpoch = existing ? sqlStr(existing['log_epoch']) : '';
  const storedAuditEpoch = existing ? sqlStr(existing['audit_epoch']) : '';
  const preSeqLog = existing && (!logEpoch || logEpoch === storedLogEpoch) ? (sqlInt(existing['last_seq']) ?? -1) : -1;
  const preSeqAudit =
    existing && (!auditEpoch || auditEpoch === storedAuditEpoch) ? (sqlInt(existing['audit_last_seq']) ?? -1) : -1;

  // Filter obvious duplicates early before planning byte cap eviction, while enforcing atomicity in SQL below.
  let simLogSeq = preSeqLog;
  let simAuditSeq = preSeqAudit;
  const candidateChunks: SerializedSessionLogChunk[] = [];
  let candidateBytes = 0;
  for (const ch of params.chunks) {
    const cur = ch.kind === 'audit' ? simAuditSeq : simLogSeq;
    if (ch.lastSeq <= cur) continue;
    candidateChunks.push(ch);
    candidateBytes += ch.size;
    if (ch.kind === 'audit') simAuditSeq = ch.lastSeq;
    else simLogSeq = ch.lastSeq;
  }
  if (candidateBytes > SESSION_LOG_MATCH_CAP_BYTES) {
    return {
      status: 413,
      lastSeq: Math.max(-1, preSeqLog),
      auditLastSeq: Math.max(-1, preSeqAudit),
      chunksWritten: 0,
      capped: true,
      evictedChunks: 0,
    };
  }

  const storedRes = await db
    .prepare(
      'SELECT id, kind, last_seq, size, entries FROM session_log_chunks WHERE match_id = ? AND slot = ? ORDER BY id ASC',
    )
    .bind(matchId, slot)
    .all();
  const storedChunks: StoredChunkMeta[] = [];
  let storedBytes = 0;
  for (const r of storedRes.results) {
    const id = sqlInt(r['id']);
    const size = sqlInt(r['size']) ?? 0;
    const rawKind = sqlStr(r['kind']);
    const kind: 'log' | 'clog' | 'audit' = rawKind === 'audit' || rawKind === 'clog' ? rawKind : 'log';
    const lastSeq = sqlInt(r['last_seq']) ?? -1;
    if (id === null) continue;
    storedChunks.push({ id, kind, lastSeq, size, entryCount: countJsonArrayEntries(sqlStr(r['entries'])) });
    storedBytes += size;
  }

  const evictedIds: number[] = [];
  const evictedByKind = new Map<'log' | 'clog' | 'audit', { entries: number; throughSeq: number }>();
  let remainingBytes = storedBytes;
  for (const old of storedChunks) {
    if (remainingBytes + candidateBytes <= SESSION_LOG_MATCH_CAP_BYTES) break;
    evictedIds.push(old.id);
    remainingBytes -= old.size;
    const prev = evictedByKind.get(old.kind);
    if (!prev) evictedByKind.set(old.kind, { entries: old.entryCount, throughSeq: old.lastSeq });
    else {
      prev.entries += old.entryCount;
      prev.throughSeq = Math.max(prev.throughSeq, old.lastSeq);
    }
  }

  const stmts: D1PreparedStatementLike[] = [
    db
      .prepare(
        `INSERT OR IGNORE INTO session_logs (
          match_id, room, slot, player_name, mode, log_data, summary, context, ended_by,
          ip_hash, created_at, updated_at, last_seq, log_epoch, audit_last_seq, audit_epoch
        ) VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, -1, ?, -1, ?)`,
      )
      .bind(
        matchId,
        roomId,
        slot,
        params.playerName,
        params.mode,
        params.summaryJson,
        params.contextJson,
        params.endedBy,
        params.ipHash,
        nowSql,
        nowSql,
        logEpoch,
        auditEpoch,
      ),
  ];

  if (logEpoch) {
    stmts.push(
      db
        .prepare(
          `UPDATE session_logs SET last_seq = -1, log_epoch = ? WHERE match_id = ? AND slot = ? AND log_epoch != ?`,
        )
        .bind(logEpoch, matchId, slot, logEpoch),
    );
  }
  if (auditEpoch) {
    stmts.push(
      db
        .prepare(
          `UPDATE session_logs SET audit_last_seq = -1, audit_epoch = ? WHERE match_id = ? AND slot = ? AND audit_epoch != ?`,
        )
        .bind(auditEpoch, matchId, slot, auditEpoch),
    );
  }

  for (const oldId of evictedIds) {
    stmts.push(
      db
        .prepare('DELETE FROM session_log_chunks WHERE id = ? AND match_id = ? AND slot = ?')
        .bind(oldId, matchId, slot),
    );
  }

  for (const ch of candidateChunks) {
    const isAudit = ch.kind === 'audit';
    const seqCol = isAudit ? 'audit_last_seq' : 'last_seq';
    stmts.push(
      db
        .prepare(
          `INSERT INTO session_log_chunks (match_id, slot, first_seq, last_seq, entries, size, created_at, kind)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM session_logs WHERE match_id = ? AND slot = ? AND ${seqCol} < ?
           )`,
        )
        .bind(matchId, slot, ch.firstSeq, ch.lastSeq, ch.json, ch.size, nowSql, ch.kind, matchId, slot, ch.lastSeq),
      db
        .prepare(
          `UPDATE session_logs
           SET ${seqCol} = CASE WHEN ${seqCol} < ? THEN ? ELSE ${seqCol} END
           WHERE match_id = ? AND slot = ?`,
        )
        .bind(ch.lastSeq, ch.lastSeq, matchId, slot),
    );
  }

  stmts.push(
    db
      .prepare(
        `UPDATE session_logs
         SET room = ?, player_name = ?, mode = ?, summary = ?,
             context = COALESCE(?, context), ended_by = ?, ip_hash = ?, updated_at = ?
         WHERE match_id = ? AND slot = ?`,
      )
      .bind(
        roomId,
        params.playerName,
        params.mode,
        params.summaryJson,
        params.contextJson,
        params.endedBy,
        params.ipHash,
        nowSql,
        matchId,
        slot,
      ),
    db
      .prepare(
        `INSERT INTO match_retention (match_id, room, created_at, tier, last_touched_at)
         VALUES (?, ?, ?, 'normal', ?)
         ON CONFLICT(match_id) DO UPDATE SET last_touched_at = excluded.last_touched_at`,
      )
      .bind(matchId, roomId, nowSql, nowSql),
  );

  await runAtomicBatch(db, stmts);

  if (evictedByKind.size > 0) {
    for (const [kind, info] of evictedByKind.entries()) {
      try {
        const curEv = await db
          .prepare('SELECT id FROM session_log_evictions WHERE match_id = ? AND slot = ? AND kind = ?')
          .bind(matchId, slot, kind)
          .all();
        if (curEv.results.length > 0) {
          await db
            .prepare(
              `UPDATE session_log_evictions
               SET entries = entries + ?,
                   through_seq = CASE WHEN through_seq < ? THEN ? ELSE through_seq END,
                   updated_at = ?
               WHERE match_id = ? AND slot = ? AND kind = ?`,
            )
            .bind(info.entries, info.throughSeq, info.throughSeq, nowSql, matchId, slot, kind)
            .run();
        } else {
          await db
            .prepare(
              `INSERT INTO session_log_evictions (match_id, slot, kind, entries, through_seq, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(matchId, slot, kind, info.entries, info.throughSeq, nowSql, nowSql)
            .run();
        }
      } catch (err) {
        if (!(err instanceof Error && isMissingTableMessage(err.message))) throw err;
      }
    }
  }

  const finalRes = await db
    .prepare('SELECT last_seq, audit_last_seq FROM session_logs WHERE match_id = ? AND slot = ?')
    .bind(matchId, slot)
    .all();
  const finalRow = finalRes.results[0];
  const lastSeq = sqlInt(finalRow?.['last_seq']) ?? -1;
  const auditLastSeq = sqlInt(finalRow?.['audit_last_seq']) ?? -1;
  const actualNewChunks = candidateChunks.filter((ch) =>
    ch.kind === 'audit'
      ? ch.lastSeq > preSeqAudit && ch.lastSeq <= auditLastSeq
      : ch.lastSeq > preSeqLog && ch.lastSeq <= lastSeq,
  ).length;

  return {
    status: 200,
    lastSeq,
    auditLastSeq,
    chunksWritten: actualNewChunks,
    capped: evictedIds.length > 0,
    evictedChunks: evictedIds.length,
  };
}
