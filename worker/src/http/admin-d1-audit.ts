import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SqlRow } from '../do/do-schema.ts';
import {
  ArchiveUnreadableError,
  queryChunkEntries,
  queryEvictionPoint,
  resolveArchivedJsonl,
  resolveSessionContext,
  slotName,
} from './admin-d1-session-detail.ts';
import {
  ADMIN_MAX_LIMIT,
  asInt,
  asNullableString,
  escapeLikePattern,
  isSafeR2Segment,
  queryKrecArtifactsForMatch,
  type AdminKrecArtifactRow,
  type JsonObject,
  type JsonValue,
} from './admin-d1-shared.ts';

const AUDIT_VALUE_KEYS = ['b', 'lx', 'ly', 'cx', 'cy'] as const;

export interface MatchesListResult {
  readonly matches: readonly JsonObject[];
  readonly count: number;
}
export type AuditEntry = { readonly [K in 'f' | 'b' | 'lx' | 'ly' | 'cx' | 'cy']: JsonValue };
export interface PeerAuditStream {
  readonly local: readonly AuditEntry[];
  readonly remote: { readonly [slotKey: string]: readonly AuditEntry[] };
}
export interface AuditMismatchItem {
  readonly index: number;
  readonly sender: AuditEntry;
  readonly receiver: AuditEntry;
}
export interface AuditPairDiff {
  readonly sender_slot: number | null;
  readonly receiver_slot: number | null;
  readonly sender_entries: number;
  readonly receiver_entries: number;
  readonly from_frame: number;
  readonly compared: number;
  readonly mismatch_count: number;
  readonly late_matches: number;
  readonly first_mismatches: readonly AuditMismatchItem[];
  readonly verdict: 'IDENTICAL' | 'MISMATCH' | 'PARTIAL';
}
export interface InputAuditPeerSummary {
  readonly player_name: string | null;
  readonly local_entries: number;
  readonly remote_entries: { readonly [slotKey: string]: number };
}
export interface InputAuditReport {
  readonly match_id: string;
  readonly peer_count: number;
  readonly peers: { readonly [slotKey: string]: InputAuditPeerSummary };
  readonly diffs: readonly AuditPairDiff[];
}

function rowToJsonObject(row: SqlRow): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'string' || typeof v === 'number' || v === null) out[k] = v;
  }
  return out;
}

export async function queryMatchesList(
  db: D1DatabaseLike,
  days: number,
  limit: number,
  nowMs: number,
): Promise<MatchesListResult> {
  const cutoffSec = Math.floor(nowMs / 1000) - days * 86_400;
  const boundedLimit = Math.max(1, Math.min(limit, ADMIN_MAX_LIMIT));
  const { results } = await db
    .prepare(
      "SELECT * FROM match_metrics WHERE datetime(created_at) > datetime(?, 'unixepoch') ORDER BY created_at DESC LIMIT ?",
    )
    .bind(cutoffSec, boundedLimit)
    .all();
  const matches = results.map(rowToJsonObject);
  return { matches, count: matches.length };
}

function krecArtifactToJson(art: AdminKrecArtifactRow): JsonObject {
  return {
    artifact_id: art.artifact_id,
    match_id: art.match_id,
    attempt_id: art.attempt_id,
    lifecycle: art.lifecycle,
    object_key: art.object_key,
    session_save_key: art.session_save_key,
    core_build_id: art.core_build_id,
    rom_sha256: art.rom_sha256,
    size_bytes: art.size_bytes,
    cold_boot: art.cold_boot,
    all_players_consented: art.all_players_consented,
    created_at: art.created_at,
    expires_at: art.expires_at,
  };
}

export async function queryMatchDetail(db: D1DatabaseLike, matchId: string): Promise<JsonObject | null> {
  const exact = await db.prepare('SELECT * FROM match_metrics WHERE match_id = ?').bind(matchId).all();
  let row = exact.results[0];
  if (!row) {
    const prefix = await db
      .prepare("SELECT * FROM match_metrics WHERE match_id LIKE ? ESCAPE '\\' LIMIT 1")
      .bind(`${escapeLikePattern(matchId)}%`)
      .all();
    row = prefix.results[0];
  }
  if (!row) return null;
  const resolvedMatchId = asNullableString(row['match_id']) ?? matchId;
  const krecArtifacts = await queryKrecArtifactsForMatch(db, resolvedMatchId);
  return {
    ...rowToJsonObject(row),
    krec_artifacts: krecArtifacts.map(krecArtifactToJson),
  };
}

export async function queryScreenshotsList(db: D1DatabaseLike, matchId: string): Promise<readonly JsonObject[]> {
  const { results } = await db
    .prepare(
      'SELECT id, match_id, slot, frame, COALESCE(size, length(data)) AS size, created_at FROM screenshots WHERE match_id = ? ORDER BY slot ASC, frame ASC LIMIT ?',
    )
    .bind(matchId, ADMIN_MAX_LIMIT)
    .all();
  return results.map(rowToJsonObject);
}

const isJsonRecord = (val: JsonValue | undefined): val is JsonObject =>
  typeof val === 'object' && val !== null && !Array.isArray(val);

function toAuditEntry(raw: JsonValue): AuditEntry | null {
  if (!isJsonRecord(raw)) return null;
  return {
    f: raw['f'] ?? null,
    b: raw['b'] ?? null,
    lx: raw['lx'] ?? null,
    ly: raw['ly'] ?? null,
    cx: raw['cx'] ?? null,
    cy: raw['cy'] ?? null,
  };
}

function parseEntryList(raw: JsonValue | undefined): AuditEntry[] {
  const out: AuditEntry[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    const e = toAuditEntry(item);
    if (e) out.push(e);
  }
  return out;
}

const FORBIDDEN_STREAM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function auditFromRecords(records: readonly JsonValue[]): PeerAuditStream | null {
  if (records.length === 0) return null;
  const local: AuditEntry[] = [];
  const remoteMap = new Map<string, AuditEntry[]>();
  for (const r of records) {
    const entry = toAuditEntry(r);
    if (!entry || !isJsonRecord(r)) continue;
    if (r['s'] === 'L') {
      local.push(entry);
    } else {
      const key = String(r['s']);
      if (FORBIDDEN_STREAM_KEYS.has(key)) continue;
      const list = remoteMap.get(key) ?? [];
      list.push(entry);
      remoteMap.set(key, list);
    }
  }
  return { local, remote: Object.fromEntries(remoteMap) };
}

const frameOf = (entry: AuditEntry): number =>
  typeof entry['f'] === 'number' && Number.isInteger(entry['f']) ? entry['f'] : 0;

function normalizeAuditStream(entries: readonly AuditEntry[]): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (const e of [...entries].sort((a, b) => frameOf(a) - frameOf(b))) {
    const prev = out[out.length - 1];
    if (prev && AUDIT_VALUE_KEYS.every((k) => prev[k] === e[k])) continue;
    out.push(e);
  }
  return out;
}

function diffPeerStreams(
  senderSlot: number | null,
  receiverSlot: number | null,
  senderLocal: readonly AuditEntry[],
  receiverRemote: readonly AuditEntry[],
): AuditPairDiff {
  const firsts: number[] = [];
  if (senderLocal[0]) firsts.push(frameOf(senderLocal[0]));
  if (receiverRemote[0]) firsts.push(frameOf(receiverRemote[0]));
  const fromFrame = firsts.length > 0 ? Math.max(...firsts) : 0;
  let runStart = fromFrame;
  let foundLe = false;
  for (const e of senderLocal) {
    const f = frameOf(e);
    if (f <= fromFrame && (!foundLe || f > runStart)) {
      runStart = f;
      foundLe = true;
    }
  }
  const senderCmp = senderLocal.filter((e) => frameOf(e) >= runStart);
  const receiverCmp = receiverRemote.filter((e) => frameOf(e) >= fromFrame);
  const minLen = Math.min(senderCmp.length, receiverCmp.length);
  const mismatches: AuditMismatchItem[] = [];
  let lateMatches = 0;

  for (let i = 0; i < minLen; i += 1) {
    const sent = senderCmp[i]!;
    const got = receiverCmp[i]!;
    const runEnd = i + 1 < senderCmp.length ? frameOf(senderCmp[i + 1]!) : null;
    if (
      frameOf(sent) <= frameOf(got) &&
      (runEnd === null || frameOf(got) < runEnd) &&
      AUDIT_VALUE_KEYS.every((k) => sent[k] === got[k])
    ) {
      if (frameOf(got) > frameOf(sent)) lateMatches += 1;
      continue;
    }
    mismatches.push({ index: i, sender: sent, receiver: got });
    if (mismatches.length >= 20) break;
  }

  const verdict: AuditPairDiff['verdict'] =
    mismatches.length > 0 ? 'MISMATCH' : senderCmp.length !== receiverCmp.length ? 'PARTIAL' : 'IDENTICAL';
  return {
    sender_slot: senderSlot,
    receiver_slot: receiverSlot,
    sender_entries: senderLocal.length,
    receiver_entries: receiverRemote.length,
    from_frame: fromFrame,
    compared: minLen,
    mismatch_count: mismatches.length,
    late_matches: lateMatches,
    first_mismatches: mismatches,
    verdict,
  };
}

export async function queryInputAudit(
  db: D1DatabaseLike,
  matchId: string,
  krecBucket?: R2BucketLike,
): Promise<InputAuditReport | null> {
  const { results } = await db
    .prepare('SELECT slot, player_name, context, created_at FROM session_logs WHERE match_id = ? ORDER BY slot ASC')
    .bind(matchId)
    .all();
  if (results.length === 0) return null;

  const point = await queryEvictionPoint(db, matchId);
  const peers: Array<{
    slot: number | null;
    slotKey: string;
    playerName: string | null;
    audit: PeerAuditStream | null;
  }> = [];

  for (const row of results) {
    const slot = asInt(row['slot']);
    const createdAt = asNullableString(row['created_at']);
    const ctx = await resolveSessionContext(matchId, slot, row['context'], point, krecBucket, createdAt);
    const records: JsonValue[] = [];
    if (point) {
      const preArchive = createdAt !== null && point.archivedAt !== '' && createdAt < point.archivedAt;
      if (point.archiveToken && isSafeR2Segment(matchId) && isSafeR2Segment(point.archiveToken)) {
        if (!krecBucket) {
          if (preArchive) throw new ArchiveUnreadableError('archived audit missing: archive bucket unavailable');
        } else {
          const key = `matches/${matchId}/sessions/${point.archiveToken}/${slotName(slot)}.audit.jsonl.gz`;
          for (const item of await resolveArchivedJsonl(krecBucket, key, preArchive)) records.push(item);
        }
      }
    }
    for (const item of await queryChunkEntries(db, matchId, slot, ['audit'], point)) records.push(item);
    let audit = auditFromRecords(records);
    if (!audit && isJsonRecord(ctx) && isJsonRecord(ctx['inputAudit'])) {
      const remoteMap = new Map<string, AuditEntry[]>();
      if (isJsonRecord(ctx['inputAudit']['remote'])) {
        for (const [k, v] of Object.entries(ctx['inputAudit']['remote'])) {
          if (!FORBIDDEN_STREAM_KEYS.has(k) && Array.isArray(v)) remoteMap.set(k, parseEntryList(v));
        }
      }
      audit = { local: parseEntryList(ctx['inputAudit']['local']), remote: Object.fromEntries(remoteMap) };
    }
    peers.push({
      slot,
      slotKey: slot === null ? 'null' : String(slot),
      playerName: asNullableString(row['player_name']),
      audit,
    });
  }

  const diffs: AuditPairDiff[] = [];
  const peersSummary: Record<string, InputAuditPeerSummary> = {};
  for (const sender of peers) {
    const remoteEntries = new Map<string, number>();
    if (sender.audit) {
      for (const [k, v] of Object.entries(sender.audit.remote)) {
        if (!FORBIDDEN_STREAM_KEYS.has(k)) remoteEntries.set(k, v.length);
      }
    }
    peersSummary[sender.slotKey] = {
      player_name: sender.playerName,
      local_entries: sender.audit?.local.length ?? 0,
      remote_entries: Object.fromEntries(remoteEntries),
    };
    const senderLocal = normalizeAuditStream(sender.audit?.local ?? []);
    for (const receiver of peers) {
      if (receiver.slot === sender.slot) continue;
      const remoteStream =
        receiver.audit && Object.prototype.hasOwnProperty.call(receiver.audit.remote, sender.slotKey)
          ? (receiver.audit.remote[sender.slotKey] ?? [])
          : [];
      diffs.push(diffPeerStreams(sender.slot, receiver.slot, senderLocal, normalizeAuditStream(remoteStream)));
    }
  }
  return { match_id: matchId, peer_count: peers.length, peers: peersSummary, diffs };
}
