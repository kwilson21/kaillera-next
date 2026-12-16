import type { D1DatabaseLike, D1PreparedStatementLike } from '../cron/cf-adapters.ts';
import type { SqlRow } from '../do/do-schema.ts';
import { SESSION_LOG_KIND_CAPS_BYTES, sqlInt, sqlStr } from './observability-schemas.ts';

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
}

async function runAtomicBatch(
  db: D1DatabaseLike,
  stmts: readonly D1PreparedStatementLike[],
): Promise<ReadonlyArray<{ readonly results: readonly SqlRow[] }>> {
  if (stmts.length === 0) return [];
  if (typeof db.batch === 'function') {
    return db.batch(stmts);
  }
  const out: { readonly results: readonly SqlRow[] }[] = [];
  for (const stmt of stmts) out.push(await stmt.all());
  return out;
}

async function hasEvictionsTable(db: D1DatabaseLike): Promise<boolean> {
  try {
    const res = await db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_log_evictions'")
      .all();
    return res.results.length > 0;
  } catch {
    return false;
  }
}

async function readSessionSeqState(
  db: D1DatabaseLike,
  matchId: string,
  slot: number,
  logEpoch: string,
  auditEpoch: string,
): Promise<{ readonly preSeqLog: number; readonly preSeqAudit: number }> {
  const existingRes = await db
    .prepare(
      'SELECT last_seq, log_epoch, audit_last_seq, audit_epoch FROM session_logs WHERE match_id = ? AND slot = ?',
    )
    .bind(matchId, slot)
    .all();
  const existing = existingRes.results[0];
  const storedLogEpoch = existing ? sqlStr(existing['log_epoch']) : '';
  const storedAuditEpoch = existing ? sqlStr(existing['audit_epoch']) : '';
  const preSeqLog = existing && (!logEpoch || logEpoch === storedLogEpoch) ? (sqlInt(existing['last_seq']) ?? -1) : -1;
  const preSeqAudit =
    existing && (!auditEpoch || auditEpoch === storedAuditEpoch) ? (sqlInt(existing['audit_last_seq']) ?? -1) : -1;
  return { preSeqLog, preSeqAudit };
}

/**
 * Atomically ingests deduped session-log chunks in a batch/transaction,
 * enforcing the 12 MiB cap inside SQL, evicting oldest chunks cleanly,
 * recording exact per-request eviction and insert counts, and skipping full
 * log-body scans when stored chunks fit below the cap.
 */
export async function ingestSessionLogsAtomic(
  params: AtomicSessionLogIngestParams,
): Promise<AtomicSessionLogIngestResult> {
  const { db, matchId, roomId, slot, nowSql, logEpoch, auditEpoch } = params;

  let lastSeq = -1;
  let auditLastSeq = -1;
  let chunksWritten = 0;
  let evictedChunks = 0;
  let capped = false;
  let checkedEvictionsTable: boolean | null = null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { preSeqLog, preSeqAudit } = await readSessionSeqState(db, matchId, slot, logEpoch, auditEpoch);
    let simLogSeq = preSeqLog;
    let simAuditSeq = preSeqAudit;
    const candidates: SerializedSessionLogChunk[] = [];
    const candidateBytesByKind: Record<'log' | 'clog' | 'audit', number> = { log: 0, clog: 0, audit: 0 };
    for (const ch of params.chunks) {
      const cur = ch.kind === 'audit' ? simAuditSeq : simLogSeq;
      if (ch.lastSeq <= cur) continue;
      candidates.push(ch);
      candidateBytesByKind[ch.kind] += ch.size;
      if (ch.kind === 'audit') simAuditSeq = ch.lastSeq;
      else simLogSeq = ch.lastSeq;
    }
    if (
      attempt === 0 &&
      (candidateBytesByKind.log > SESSION_LOG_KIND_CAPS_BYTES.log ||
        candidateBytesByKind.clog > SESSION_LOG_KIND_CAPS_BYTES.clog ||
        candidateBytesByKind.audit > SESSION_LOG_KIND_CAPS_BYTES.audit)
    ) {
      return {
        status: 413,
        lastSeq: Math.max(-1, preSeqLog),
        auditLastSeq: Math.max(-1, preSeqAudit),
        chunksWritten: 0,
        capped: true,
        evictedChunks: 0,
      };
    }

    // Fast scalar byte check per kind (12/8/8 MiB) avoids scanning bodies on normal small uploads.
    const sumRes = await db
      .prepare(
        'SELECT kind, COALESCE(SUM(size), 0) AS total_bytes FROM session_log_chunks WHERE match_id = ? AND slot = ? GROUP BY kind',
      )
      .bind(matchId, slot)
      .all();
    const storedByKind: Record<'log' | 'clog' | 'audit', number> = { log: 0, clog: 0, audit: 0 };
    for (const row of sumRes.results) {
      const k = sqlStr(row['kind']);
      if (k === 'log' || k === 'clog' || k === 'audit') storedByKind[k] = sqlInt(row['total_bytes']) ?? 0;
    }

    const plannedEvictions: StoredChunkMeta[] = [];
    const overflowingKinds = (['log', 'clog', 'audit'] as const).filter(
      (k) => candidateBytesByKind[k] > 0 && storedByKind[k] + candidateBytesByKind[k] > SESSION_LOG_KIND_CAPS_BYTES[k],
    );
    if (overflowingKinds.length > 0) {
      const metaRes = await db
        .prepare(
          'SELECT id, kind, last_seq, size FROM session_log_chunks WHERE match_id = ? AND slot = ? ORDER BY id ASC',
        )
        .bind(matchId, slot)
        .all();
      const rowsByKind: Record<'log' | 'clog' | 'audit', StoredChunkMeta[]> = { log: [], clog: [], audit: [] };
      const remByKind: Record<'log' | 'clog' | 'audit', number> = { log: 0, clog: 0, audit: 0 };
      for (const r of metaRes.results) {
        const id = sqlInt(r['id']);
        const size = sqlInt(r['size']) ?? 0;
        const rawKind = sqlStr(r['kind']);
        const kind: 'log' | 'clog' | 'audit' = rawKind === 'audit' || rawKind === 'clog' ? rawKind : 'log';
        const seq = sqlInt(r['last_seq']) ?? -1;
        if (id === null) continue;
        rowsByKind[kind].push({ id, kind, lastSeq: seq, size });
        remByKind[kind] += size;
      }
      for (const k of overflowingKinds) {
        const cap = SESSION_LOG_KIND_CAPS_BYTES[k];
        for (const old of rowsByKind[k]) {
          if (remByKind[k] + candidateBytesByKind[k] <= cap) break;
          plannedEvictions.push(old);
          remByKind[k] -= old.size;
        }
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

    const deleteIndices: number[] = [];
    if (plannedEvictions.length > 0) {
      if (checkedEvictionsTable === null) checkedEvictionsTable = await hasEvictionsTable(db);
      if (checkedEvictionsTable) {
        const kinds = new Set(plannedEvictions.map((o) => o.kind));
        for (const kind of kinds) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO session_log_evictions (match_id, slot, kind, entries, through_seq, created_at, updated_at)
                 SELECT ?, ?, ?, 0, -1, ?, ?
                 WHERE NOT EXISTS (SELECT 1 FROM session_log_evictions WHERE match_id = ? AND slot = ? AND kind = ?)`,
              )
              .bind(matchId, slot, kind, nowSql, nowSql, matchId, slot, kind),
          );
        }
      }
      for (const old of plannedEvictions) {
        if (checkedEvictionsTable) {
          stmts.push(
            db
              .prepare(
                `UPDATE session_log_evictions
                 SET entries = entries + COALESCE((SELECT json_array_length(entries) FROM session_log_chunks WHERE id = ? AND match_id = ? AND slot = ? AND kind = ?), 0),
                     through_seq = CASE
                       WHEN EXISTS (SELECT 1 FROM session_log_chunks WHERE id = ? AND match_id = ? AND slot = ? AND kind = ?)
                            AND through_seq < ?
                       THEN ?
                       ELSE through_seq
                     END,
                     updated_at = ?
                 WHERE match_id = ? AND slot = ? AND kind = ?`,
              )
              .bind(
                old.id,
                matchId,
                slot,
                old.kind,
                old.id,
                matchId,
                slot,
                old.kind,
                old.lastSeq,
                old.lastSeq,
                nowSql,
                matchId,
                slot,
                old.kind,
              ),
          );
        }
        deleteIndices.push(stmts.length);
        stmts.push(
          db
            .prepare('DELETE FROM session_log_chunks WHERE id = ? AND match_id = ? AND slot = ? RETURNING id')
            .bind(old.id, matchId, slot),
        );
      }
    }

    const insertIndices: number[] = [];
    let prevMainSeq: number | null = null;
    let prevAuditSeq: number | null = null;
    for (const ch of candidates) {
      const isAudit = ch.kind === 'audit';
      const seqCol = isAudit ? 'audit_last_seq' : 'last_seq';
      const prevSeq = isAudit ? prevAuditSeq : prevMainSeq;
      if (isAudit) prevAuditSeq = ch.lastSeq;
      else prevMainSeq = ch.lastSeq;
      const minSeqClause = prevSeq !== null ? ` AND ${seqCol} >= ?` : '';
      const kindCap = SESSION_LOG_KIND_CAPS_BYTES[ch.kind];
      const insertBinds =
        prevSeq !== null
          ? [
              matchId,
              slot,
              ch.firstSeq,
              ch.lastSeq,
              ch.json,
              ch.size,
              nowSql,
              ch.kind,
              matchId,
              slot,
              prevSeq,
              ch.lastSeq,
              matchId,
              slot,
              ch.kind,
              ch.size,
              kindCap,
            ]
          : [
              matchId,
              slot,
              ch.firstSeq,
              ch.lastSeq,
              ch.json,
              ch.size,
              nowSql,
              ch.kind,
              matchId,
              slot,
              ch.lastSeq,
              matchId,
              slot,
              ch.kind,
              ch.size,
              kindCap,
            ];
      insertIndices.push(stmts.length);
      stmts.push(
        db
          .prepare(
            `INSERT INTO session_log_chunks (match_id, slot, first_seq, last_seq, entries, size, created_at, kind)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM session_logs WHERE match_id = ? AND slot = ?${minSeqClause} AND ${seqCol} < ?
             )
             AND (
               SELECT COALESCE(SUM(size), 0) FROM session_log_chunks WHERE match_id = ? AND slot = ? AND kind = ?
             ) + ? <= ?
             RETURNING id`,
          )
          .bind(...insertBinds),
        db
          .prepare(
            `UPDATE session_logs
             SET ${seqCol} = CASE WHEN ${seqCol} < ? THEN ? ELSE ${seqCol} END
             WHERE match_id = ? AND slot = ?
               AND EXISTS (SELECT 1 FROM session_log_chunks WHERE match_id = ? AND slot = ? AND kind = ? AND last_seq = ?)`,
          )
          .bind(ch.lastSeq, ch.lastSeq, matchId, slot, matchId, slot, ch.kind, ch.lastSeq),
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

    const batchRes = await runAtomicBatch(db, stmts);
    for (const idx of insertIndices) {
      if ((batchRes[idx]?.results.length ?? 0) > 0) chunksWritten += 1;
    }
    for (const idx of deleteIndices) {
      if ((batchRes[idx]?.results.length ?? 0) > 0) evictedChunks += 1;
    }
    if (evictedChunks > 0) capped = true;

    const finalRes = await db
      .prepare('SELECT last_seq, audit_last_seq FROM session_logs WHERE match_id = ? AND slot = ?')
      .bind(matchId, slot)
      .all();
    const finalRow = finalRes.results[0];
    lastSeq = sqlInt(finalRow?.['last_seq']) ?? -1;
    auditLastSeq = sqlInt(finalRow?.['audit_last_seq']) ?? -1;

    // If every candidate is now absorbed (by us or a concurrent duplicate), we're done;
    // otherwise retry once a concurrent writer reduced cap headroom between plan and batch commit.
    const anyPendingPastSeq = candidates.some((ch) => ch.lastSeq > (ch.kind === 'audit' ? auditLastSeq : lastSeq));
    if (!anyPendingPastSeq) {
      return {
        status: 200,
        lastSeq,
        auditLastSeq,
        chunksWritten,
        capped,
        evictedChunks,
      };
    }
  }

  return {
    status: 413,
    lastSeq,
    auditLastSeq,
    chunksWritten,
    capped: true,
    evictedChunks,
  };
}
