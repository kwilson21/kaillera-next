import { MAX_PLAYERS } from '../../../shared/constants.ts';
import {
  ClaimKrecUploadRequestSchema,
  MarkKrecUploadedRequestSchema,
  RoomMatchPlayerSchema,
  StoredRoomMatchSchema,
  VerifyMatchMemberBodySchema,
  initialKrecReason,
  toRoomMatchSummary,
  type MarkKrecUploadedResult,
  type RoomMatchPlayer,
  type RoomMatchSummary,
  type StoredRoomMatch,
} from '../../../shared/protocol/match-schemas.ts';
import { type GameMode, type TrainingConsentStatus } from '../../../shared/protocol/room-schemas.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import type { RoomDomain } from '../domain/room-state.ts';
import { parseStrictJson, validationErrorResponse } from '../http/zod-middleware.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from './do-schema.ts';
import type { VerifyMemberInput, VerifyMemberResult } from './room-do-types.ts';

export { StoredRoomMatchSchema, type MarkKrecUploadedResult, type StoredRoomMatch };

const MAX_CACHED_MATCHES = 200;
const MATCH_LIST_LIMIT = 100;
const PlayersListSchema = z.array(RoomMatchPlayerSchema).max(MAX_PLAYERS);

export interface RoomMatchHttpController {
  getMatches(): Promise<readonly RoomMatchSummary[] | null>;
  getMatchDetail(attemptId: number): Promise<StoredRoomMatch | null>;
  claimMatchKrecUpload(attemptId: number, claimId: string): Promise<MarkKrecUploadedResult>;
  releaseMatchKrecUpload(attemptId: number, claimId: string): Promise<void>;
  markMatchKrecUploaded(attemptId: number, objectKey: string, claimId?: string): Promise<MarkKrecUploadedResult>;
  verifyMatchMember(input: VerifyMemberInput): Promise<VerifyMemberResult>;
}

type MutableStoredRoomMatch = { -readonly [K in keyof StoredRoomMatch]: StoredRoomMatch[K] };

const asStr = (val: SqlValue | undefined): string | null => (typeof val === 'string' ? val : null);
const asNum = (val: SqlValue | undefined): number | null =>
  typeof val === 'number' && Number.isFinite(val) ? val : null;

function parsePlayersJson(raw: SqlValue | undefined): RoomMatchPlayer[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = PlayersListSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function tableExists(sql: PortableSqlStorage, name: string): boolean {
  return sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, name).toArray().length > 0;
}

function rowToStoredMatch(row: SqlRow): MutableStoredRoomMatch | null {
  const attemptId = asNum(row.attempt_id);
  const matchId = asStr(row.match_id);
  const startedAtMs = asNum(row.started_at_ms);
  if (attemptId === null || !matchId || startedAtMs === null) return null;
  const mode: GameMode = row.mode === 'lockstep' || row.mode === 'streaming' ? row.mode : 'rollback';
  const status = row.status === 'settled' || row.status === 'ended' ? row.status : 'playing';
  return {
    attemptId,
    matchId,
    mode,
    delay: asNum(row.delay) ?? 0,
    gameId: asStr(row.game_id),
    gameTitle: asStr(row.game_title),
    romSha256: asStr(row.rom_sha256),
    romName: asStr(row.rom_name),
    players: parsePlayersJson(row.players_json),
    startedAtMs,
    endedAtMs: asNum(row.ended_at_ms),
    status,
    winnerSlot: asNum(row.winner_slot),
    finalFrame: asNum(row.final_frame),
    krecObjectKey: asStr(row.krec_object_key),
    krecReady: row.krec_ready === 1,
    krecReason: asStr(row.krec_reason),
    allPlayersConsented: row.all_players_consented === 1,
    coldBoot: row.cold_boot === 1,
  };
}

function cloneStoredMatch(m: MutableStoredRoomMatch): StoredRoomMatch {
  return { ...m, players: m.players.map((p) => ({ slot: p.slot, name: p.name })) };
}

/**
 * Authoritative RoomDO per-match history store backed by DO SQLite (`room_matches` in schema v5)
 * with in-memory fallback for SQL-less test harnesses.
 */
const UPLOAD_CLAIM_TTL_MS = 120_000;

export class RoomMatchHistoryStore {
  private sql: PortableSqlStorage | null = null;
  private hasTable = false;
  private readonly matches = new Map<number, MutableStoredRoomMatch>();
  private readonly uploadClaims = new Map<number, { readonly claimId: string; readonly expiresAtMs: number }>();

  private writeClaim(attemptId: number, claimId: string | null, expiresAtMs: number | null): void {
    if (claimId && expiresAtMs !== null) this.uploadClaims.set(attemptId, { claimId, expiresAtMs });
    else this.uploadClaims.delete(attemptId);
    if (this.sql && this.hasTable) {
      this.sql.exec(
        `UPDATE room_matches SET upload_claim_id = ?, upload_claim_expires_at_ms = ? WHERE attempt_id = ?`,
        claimId,
        expiresAtMs,
        attemptId,
      );
    }
  }

  hydrate(sql: PortableSqlStorage | null): void {
    this.sql = sql;
    this.hasTable = sql !== null && tableExists(sql, 'room_matches');
    if (!sql || !this.hasTable) return;
    this.matches.clear();
    this.uploadClaims.clear();
    const rows = sql.exec(`SELECT * FROM room_matches ORDER BY attempt_id DESC LIMIT ${MATCH_LIST_LIMIT}`).toArray();
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]!;
      const parsed = rowToStoredMatch(row);
      if (!parsed) continue;
      this.matches.set(parsed.attemptId, parsed);
      const cid = asStr(row.upload_claim_id);
      const exp = asNum(row.upload_claim_expires_at_ms);
      if (cid && exp !== null) this.uploadClaims.set(parsed.attemptId, { claimId: cid, expiresAtMs: exp });
    }
  }

  clear(): void {
    this.matches.clear();
    this.uploadClaims.clear();
    if (this.sql && this.hasTable) {
      this.sql.exec('DELETE FROM room_matches');
    }
  }

  recordStarted(room: RoomDomain, gameTitle: string, startedAtMs: number): void {
    if (room.attemptId <= 0) return;
    const slotSet = room.attemptSlots !== null ? new Set(room.attemptSlots) : null;
    const players: RoomMatchPlayer[] = [];
    let allOccupiedConsented = true;
    for (const seat of room.seats) {
      const participating =
        slotSet !== null
          ? slotSet.has(seat.slot) && seat.pid !== null
          : seat.pid !== null && seat.connected && seat.sealedAtFrame === null;
      if (!participating) continue;
      players.push({ slot: seat.slot, name: seat.name });
      if (seat.trainingConsent !== 'consented') allOccupiedConsented = false;
    }
    const allPlayersConsented =
      room.captureAllowed && !room.attemptContributorWithdrawn && players.length > 0 && allOccupiedConsented;
    const coldBoot = room.sessionSaveHash === null;
    const krecReason = initialKrecReason(room.mode, allPlayersConsented, coldBoot);
    const entry: MutableStoredRoomMatch = {
      attemptId: room.attemptId,
      matchId: `${room.roomId}-${room.attemptId}`,
      mode: room.mode,
      delay: room.delay,
      gameId: room.gameId,
      gameTitle: gameTitle || null,
      romSha256: room.romSha256,
      romName: room.romName,
      players,
      startedAtMs,
      endedAtMs: null,
      status: 'playing',
      winnerSlot: null,
      finalFrame: null,
      krecObjectKey: null,
      krecReady: false,
      krecReason,
      allPlayersConsented,
      coldBoot,
    };
    this.matches.set(entry.attemptId, entry);
    if (this.matches.size > MAX_CACHED_MATCHES) {
      const oldestKey = this.matches.keys().next().value;
      if (oldestKey !== undefined) this.matches.delete(oldestKey);
    }
    if (this.sql && this.hasTable) {
      const args: SqlValue[] = [
        entry.attemptId,
        entry.matchId,
        entry.mode,
        entry.delay,
        entry.gameId,
        entry.gameTitle,
        entry.romSha256,
        entry.romName,
        JSON.stringify(entry.players),
        entry.startedAtMs,
        entry.krecReason,
        entry.allPlayersConsented ? 1 : 0,
        entry.coldBoot ? 1 : 0,
      ];
      this.sql.exec(
        `INSERT INTO room_matches (
          attempt_id, match_id, mode, delay, game_id, game_title, rom_sha256, rom_name,
          players_json, started_at_ms, ended_at_ms, status, winner_slot, final_frame,
          krec_object_key, krec_ready, krec_reason, all_players_consented, cold_boot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'playing', NULL, NULL, NULL, 0, ?, ?, ?)
        ON CONFLICT(attempt_id) DO UPDATE SET
          match_id = excluded.match_id, mode = excluded.mode, delay = excluded.delay,
          game_id = excluded.game_id, game_title = excluded.game_title, rom_sha256 = excluded.rom_sha256,
          rom_name = excluded.rom_name, players_json = excluded.players_json,
          started_at_ms = excluded.started_at_ms, krec_reason = excluded.krec_reason,
          all_players_consented = excluded.all_players_consented, cold_boot = excluded.cold_boot`,
        ...args,
      );
    }
  }

  recordSettled(attemptId: number, winnerSlot: number | null, finalFrame: number): void {
    const entry = this.getMutableMatch(attemptId);
    if (entry) {
      entry.status = 'settled';
      entry.winnerSlot = winnerSlot;
      entry.finalFrame = finalFrame;
    }
    if (this.sql && this.hasTable) {
      this.sql.exec(
        `UPDATE room_matches SET status = 'settled', winner_slot = ?, final_frame = ? WHERE attempt_id = ?`,
        winnerSlot,
        finalFrame,
        attemptId,
      );
    }
  }

  syncJoinConsent(room: RoomDomain, pid: string): void {
    const seat = room.seats.find((s) => s.pid === pid);
    if (seat?.trainingConsent === 'withdrawn') this.onConsentChanged(room.attemptId, 'withdrawn');
    else if (seat && seat.trainingConsent !== 'consented' && room.state === 'playing') {
      this.onConsentChanged(room.attemptId, 'declined');
    }
  }

  recordMatchResultBroadcasts(
    attemptId: number,
    finalFrame: number,
    broadcasts: readonly { type: string; status?: string; winnerSlot?: number | null }[],
  ): void {
    for (const b of broadcasts) {
      if (b.type !== 'match-result-settled') continue;
      if (b.status === 'settled') this.recordSettled(attemptId, b.winnerSlot ?? null, finalFrame);
      else this.recordConflict(attemptId);
    }
  }

  recordConflict(attemptId: number): void {
    const entry = this.getMutableMatch(attemptId);
    if (entry) {
      entry.status = entry.endedAtMs === null ? 'playing' : 'ended';
      entry.winnerSlot = null;
      entry.finalFrame = null;
    }
    if (this.sql && this.hasTable) {
      this.sql.exec(
        `UPDATE room_matches
            SET status = CASE WHEN ended_at_ms IS NULL THEN 'playing' ELSE 'ended' END,
                winner_slot = NULL, final_frame = NULL
          WHERE attempt_id = ?`,
        attemptId,
      );
    }
  }

  recordEnded(attemptId: number, endedAtMs: number): void {
    if (attemptId <= 0) return;
    const entry = this.getMutableMatch(attemptId);
    if (entry) {
      if (entry.endedAtMs === null) entry.endedAtMs = endedAtMs;
      if (entry.status !== 'settled') entry.status = 'ended';
    }
    if (this.sql && this.hasTable) {
      this.sql.exec(
        `UPDATE room_matches
            SET ended_at_ms = COALESCE(ended_at_ms, ?),
                status = CASE WHEN status = 'settled' THEN 'settled' ELSE 'ended' END
          WHERE attempt_id = ?`,
        endedAtMs,
        attemptId,
      );
    }
  }

  onConsentChanged(_activeAttemptId: number, consent: TrainingConsentStatus): void {
    if (consent !== 'withdrawn' && consent !== 'declined') return;
    const reason = consent === 'withdrawn' ? 'Consent withdrawn' : 'Requires all-player consent';
    for (const m of this.matches.values()) {
      const target = consent === 'withdrawn' || m.status === 'playing' || m.endedAtMs === null;
      if (!target) continue;
      m.allPlayersConsented = false;
      if (consent === 'withdrawn' || !m.krecReady) m.krecReason = reason;
    }
    if (this.sql && this.hasTable) {
      if (consent === 'withdrawn') {
        this.sql.exec(`UPDATE room_matches SET all_players_consented = 0, krec_reason = ?`, reason);
      } else {
        this.sql.exec(
          `UPDATE room_matches SET all_players_consented = 0, krec_reason = CASE WHEN krec_ready = 0 THEN ? ELSE krec_reason END WHERE status = 'playing' OR ended_at_ms IS NULL`,
          reason,
        );
      }
    }
  }

  private checkKrecGate(
    entry: MutableStoredRoomMatch | null,
    claimId?: string,
    nowMs = 0,
  ): MarkKrecUploadedResult | null {
    if (!entry) return { ok: false, objectKey: '', deduplicated: false, rejected: 'not-found' };
    const active = this.uploadClaims.get(entry.attemptId);
    const maybeClear = () => {
      if (claimId === undefined || active?.claimId === claimId) this.writeClaim(entry.attemptId, null, null);
    };
    if (!entry.allPlayersConsented || !entry.coldBoot) {
      maybeClear();
      return {
        ok: false,
        objectKey: '',
        deduplicated: false,
        rejected: entry.allPlayersConsented ? 'cold-boot' : 'consent',
      };
    }
    if (entry.krecReady && entry.krecObjectKey !== null) {
      maybeClear();
      return { ok: true, objectKey: entry.krecObjectKey, deduplicated: true };
    }
    if (claimId !== undefined && active && active.expiresAtMs > nowMs && active.claimId !== claimId) {
      return { ok: false, objectKey: '', deduplicated: false, rejected: 'in-progress' };
    }
    return null;
  }

  claimKrecUpload(attemptId: number, claimId: string, nowMs: number): MarkKrecUploadedResult {
    const entry = this.getMutableMatch(attemptId);
    const gate = this.checkKrecGate(entry, claimId, nowMs);
    if (gate) return gate;
    this.writeClaim(attemptId, claimId, nowMs + UPLOAD_CLAIM_TTL_MS);
    return { ok: true, objectKey: '', deduplicated: false };
  }

  releaseKrecUpload(attemptId: number, claimId: string): void {
    if (this.uploadClaims.get(attemptId)?.claimId === claimId) this.writeClaim(attemptId, null, null);
  }

  markKrecUploaded(attemptId: number, objectKey: string, claimId?: string, nowMs = Date.now()): MarkKrecUploadedResult {
    const entry = this.getMutableMatch(attemptId);
    const gate = this.checkKrecGate(entry, claimId, nowMs);
    if (gate) return gate;
    this.uploadClaims.delete(attemptId);
    entry!.krecObjectKey = objectKey;
    entry!.krecReady = true;
    entry!.krecReason = null;
    if (this.sql && this.hasTable) {
      this.sql.exec(
        `UPDATE room_matches SET krec_object_key = ?, krec_ready = 1, krec_reason = NULL, upload_claim_id = NULL, upload_claim_expires_at_ms = NULL WHERE attempt_id = ?`,
        objectKey,
        attemptId,
      );
    }
    return { ok: true, objectKey, deduplicated: false };
  }

  getMatch(attemptId: number): StoredRoomMatch | null {
    const entry = this.getMutableMatch(attemptId);
    return entry ? cloneStoredMatch(entry) : null;
  }

  listSummaries(): RoomMatchSummary[] {
    return Array.from(this.matches.values())
      .sort((a, b) => b.attemptId - a.attemptId)
      .slice(0, MATCH_LIST_LIMIT)
      .map(toRoomMatchSummary);
  }

  private getMutableMatch(attemptId: number): MutableStoredRoomMatch | null {
    const cached = this.matches.get(attemptId);
    if (cached) return cached;
    if (!this.sql || !this.hasTable) return null;
    const row = this.sql.exec(`SELECT * FROM room_matches WHERE attempt_id = ?`, attemptId).toArray()[0];
    const parsed = row ? rowToStoredMatch(row) : null;
    if (!parsed) return null;
    this.matches.set(attemptId, parsed);
    const cid = asStr(row!.upload_claim_id);
    const exp = asNum(row!.upload_claim_expires_at_ms);
    if (cid && exp !== null) this.uploadClaims.set(attemptId, { claimId: cid, expiresAtMs: exp });
    return parsed;
  }
}

export function resolveAttemptGameTitle(romSha256: string, romName: string | null, current: string): string {
  const known = findKnownRom(romSha256);
  if (known) return known.game;
  return romName ? sanitizeUserText(romName, 64) : current;
}

export function evaluateMatchMember(room: RoomDomain, input: VerifyMemberInput): VerifyMemberResult {
  if (room.state === 'closed') return { ok: false, reason: 'Room is closed' };
  if (input.pid !== undefined && input.seatGeneration !== undefined) {
    if (room.bannedPids.has(input.pid)) return { ok: false, reason: 'Player is banned' };
    if (input.tokenAttemptId !== undefined && input.tokenAttemptId !== 0 && input.tokenAttemptId > room.attemptId) {
      return { ok: false, reason: 'Stale attempt token' };
    }
    const seat = room.seats.find((s) => s.pid === input.pid && s.seatGeneration === input.seatGeneration);
    if (!seat) return { ok: false, reason: 'Authenticated player does not hold a seat in this room' };
    return {
      ok: true,
      reason: null,
      role: seat.slot === room.matchHostSlot ? 'host' : 'player',
      slot: seat.slot,
      attemptId: room.attemptId,
    };
  }
  if (input.spectatorPid !== undefined) {
    if (room.bannedPids.has(input.spectatorPid)) return { ok: false, reason: 'Spectator is banned' };
    if (input.tokenAttemptId !== undefined && input.tokenAttemptId !== 0 && input.tokenAttemptId > room.attemptId) {
      return { ok: false, reason: 'Stale attempt token' };
    }
    if (!room.spectators.has(input.spectatorPid)) {
      return { ok: false, reason: 'Not a member of this room' };
    }
    return { ok: true, reason: null, role: 'spectator', slot: 0, attemptId: room.attemptId };
  }
  return { ok: false, reason: 'Membership credentials required' };
}

function krecJsonResponse(res: MarkKrecUploadedResult): Response {
  const status = res.ok ? 200 : res.rejected === 'in-progress' ? 409 : res.rejected === 'not-found' ? 404 : 403;
  return Response.json(res, { status });
}

export async function handleRoomMatchHttpFetch(
  controller: RoomMatchHttpController,
  url: URL,
  request: Request,
): Promise<Response | null> {
  if (request.method === 'GET' && url.pathname === '/matches') {
    const matches = await controller.getMatches();
    return matches ? Response.json({ matches }) : Response.json({ error: 'Room not found' }, { status: 404 });
  }

  const matchDetailMatch = /^\/matches\/([1-9]\d*)$/.exec(url.pathname);
  if (request.method === 'GET' && matchDetailMatch) {
    const match = await controller.getMatchDetail(Number.parseInt(matchDetailMatch[1]!, 10));
    return match ? Response.json(match) : Response.json({ error: 'Match not found' }, { status: 404 });
  }

  const claimKrecMatch = /^\/matches\/([1-9]\d*)\/krec\/claim$/.exec(url.pathname);
  if (request.method === 'POST' && claimKrecMatch) {
    const attemptId = Number.parseInt(claimKrecMatch[1]!, 10);
    const parsed = await parseStrictJson(request, ClaimKrecUploadRequestSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    if (!parsed.data.release)
      return krecJsonResponse(await controller.claimMatchKrecUpload(attemptId, parsed.data.claimId));
    await controller.releaseMatchKrecUpload(attemptId, parsed.data.claimId);
    return Response.json({ ok: true });
  }

  const markKrecMatch = /^\/matches\/([1-9]\d*)\/krec$/.exec(url.pathname);
  if (request.method === 'POST' && markKrecMatch) {
    const parsed = await parseStrictJson(request, MarkKrecUploadedRequestSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    return krecJsonResponse(
      await controller.markMatchKrecUploaded(
        Number.parseInt(markKrecMatch[1]!, 10),
        parsed.data.objectKey,
        parsed.data.claimId,
      ),
    );
  }

  if (request.method === 'POST' && url.pathname === '/verify-match-member') {
    const parsed = await parseStrictJson(request, VerifyMatchMemberBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const d = parsed.data;
    const input: { -readonly [K in keyof VerifyMemberInput]: VerifyMemberInput[K] } = {};
    if (d.pid !== undefined) input.pid = d.pid;
    if (d.seatGeneration !== undefined) input.seatGeneration = d.seatGeneration;
    if (d.tokenAttemptId !== undefined) input.tokenAttemptId = d.tokenAttemptId;
    if (d.spectatorPid !== undefined) input.spectatorPid = d.spectatorPid;
    const res = await controller.verifyMatchMember(input);
    return Response.json(res, { status: res.ok ? 200 : 403 });
  }

  return null;
}
