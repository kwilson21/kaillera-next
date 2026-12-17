import { MAX_DELAY, MAX_PLAYERS } from '../../../shared/constants.ts';
import { AttemptIdSchema, FrameSchema, Sha256HexSchema, SlotSchema } from '../../../shared/protocol/control-schemas.ts';
import {
  RoomMatchPlayerSchema,
  RoomMatchStatusSchema,
  RoomMatchSummarySchema,
  type RoomMatchPlayer,
  type RoomMatchStatus,
  type RoomMatchSummary,
} from '../../../shared/protocol/match-schemas.ts';
import { GameModeSchema, type GameMode, type TrainingConsentStatus } from '../../../shared/protocol/room-schemas.ts';
import { z } from '../../../shared/zod-jitless.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import type { RoomDomain } from '../domain/room-state.ts';
import { parseStrictJson, validationErrorResponse } from '../http/zod-middleware.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from './do-schema.ts';
import type { VerifyMemberInput, VerifyMemberResult } from './room-do-types.ts';

const MAX_CACHED_MATCHES = 200;
const MATCH_LIST_LIMIT = 100;
const PlayersListSchema = z.array(RoomMatchPlayerSchema).max(MAX_PLAYERS);

export const StoredRoomMatchSchema = z
  .object({
    attemptId: AttemptIdSchema,
    matchId: z.string().min(1).max(128),
    mode: GameModeSchema,
    delay: z.number().int().min(0).max(MAX_DELAY),
    gameId: z.string().max(64).nullable(),
    gameTitle: z.string().max(64).nullable(),
    romSha256: Sha256HexSchema.nullable(),
    romName: z.string().max(128).nullable(),
    players: PlayersListSchema,
    startedAtMs: z.number().int().min(0),
    endedAtMs: z.number().int().min(0).nullable(),
    status: RoomMatchStatusSchema,
    winnerSlot: SlotSchema.nullable(),
    finalFrame: FrameSchema.nullable(),
    krecObjectKey: z.string().max(256).nullable(),
    krecReady: z.boolean(),
    krecReason: z.string().max(160).nullable(),
    allPlayersConsented: z.boolean(),
    coldBoot: z.boolean(),
  })
  .strict();

export type StoredRoomMatch = z.infer<typeof StoredRoomMatchSchema>;

export const DoMatchesListResponseSchema = z
  .object({
    matches: z.array(RoomMatchSummarySchema),
  })
  .strict();

export const MarkKrecUploadedRequestSchema = z
  .object({
    objectKey: z.string().min(1).max(256),
  })
  .strict();

export const MarkKrecUploadedResponseSchema = z
  .object({
    ok: z.boolean(),
    objectKey: z.string(),
    deduplicated: z.boolean(),
    rejected: z.enum(['consent', 'cold-boot', 'not-found']).optional(),
  })
  .strict();

export type MarkKrecUploadedResult = z.infer<typeof MarkKrecUploadedResponseSchema>;

const VerifyMatchMemberBodySchema = z
  .object({
    pid: z.string().min(1).max(64).optional(),
    seatGeneration: z.number().int().min(1).optional(),
    tokenAttemptId: z.number().int().min(0).optional(),
    spectatorPid: z.string().min(1).max(64).optional(),
  })
  .strict();

export interface RoomMatchHttpController {
  getMatches(): Promise<readonly RoomMatchSummary[] | null>;
  getMatchDetail(attemptId: number): Promise<StoredRoomMatch | null>;
  markMatchKrecUploaded(attemptId: number, objectKey: string): Promise<MarkKrecUploadedResult>;
  verifyMatchMember(input: VerifyMemberInput): Promise<VerifyMemberResult>;
}

type MutableStoredRoomMatch = { -readonly [K in keyof StoredRoomMatch]: StoredRoomMatch[K] };

function asStr(val: SqlValue | undefined): string | null {
  return typeof val === 'string' ? val : null;
}

function asNum(val: SqlValue | undefined): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function asGameMode(val: SqlValue | undefined): GameMode {
  if (val === 'lockstep' || val === 'streaming') return val;
  return 'rollback';
}

function asMatchStatus(val: SqlValue | undefined): RoomMatchStatus {
  if (val === 'settled' || val === 'ended') return val;
  return 'playing';
}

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
  return {
    attemptId,
    matchId,
    mode: asGameMode(row.mode),
    delay: asNum(row.delay) ?? 0,
    gameId: asStr(row.game_id),
    gameTitle: asStr(row.game_title),
    romSha256: asStr(row.rom_sha256),
    romName: asStr(row.rom_name),
    players: parsePlayersJson(row.players_json),
    startedAtMs,
    endedAtMs: asNum(row.ended_at_ms),
    status: asMatchStatus(row.status),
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

function resolveUnavailableReason(m: MutableStoredRoomMatch): string | null {
  if (m.krecReady && m.krecObjectKey !== null) return null;
  if (m.krecReason !== null) return m.krecReason;
  if (m.mode === 'streaming') return 'Replay export is unavailable for streaming matches';
  if (!m.allPlayersConsented) return 'Requires all-player consent';
  if (!m.coldBoot) return 'Replay export requires a cold-boot match';
  return null;
}

function toSummary(m: MutableStoredRoomMatch): RoomMatchSummary {
  const krecAvailable = m.krecReady && m.krecObjectKey !== null;
  const reason = resolveUnavailableReason(m);
  const base: RoomMatchSummary = {
    attemptId: m.attemptId,
    matchId: m.matchId,
    mode: m.mode,
    delay: m.delay,
    gameId: m.gameId,
    gameTitle: m.gameTitle,
    romSha256: m.romSha256,
    romName: m.romName,
    players: m.players.map((p) => ({ slot: p.slot, name: p.name })),
    startedAtMs: m.startedAtMs,
    endedAtMs: m.endedAtMs,
    status: m.status,
    winnerSlot: m.winnerSlot,
    finalFrame: m.finalFrame,
    krecAvailable,
  };
  return reason !== null ? { ...base, krecUnavailableReason: reason } : base;
}

/**
 * Authoritative RoomDO per-match history store backed by DO SQLite (`room_matches` in schema v5)
 * with in-memory fallback for SQL-less test harnesses.
 */
export class RoomMatchHistoryStore {
  private sql: PortableSqlStorage | null = null;
  private hasTable = false;
  private readonly matches = new Map<number, MutableStoredRoomMatch>();

  hydrate(sql: PortableSqlStorage | null): void {
    this.sql = sql;
    this.hasTable = sql !== null && tableExists(sql, 'room_matches');
    if (!sql || !this.hasTable) return;
    this.matches.clear();
    const rows = sql.exec(`SELECT * FROM room_matches ORDER BY attempt_id DESC LIMIT ${MATCH_LIST_LIMIT}`).toArray();
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const parsed = rowToStoredMatch(rows[i]!);
      if (parsed) this.matches.set(parsed.attemptId, parsed);
    }
  }

  clear(): void {
    this.matches.clear();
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
    const krecReason =
      room.mode === 'streaming'
        ? 'Replay export is unavailable for streaming matches'
        : !allPlayersConsented
          ? 'Requires all-player consent'
          : !coldBoot
            ? 'Replay export requires a cold-boot match'
            : null;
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
      if (!m.krecReady) m.krecReason = reason;
    }
    if (this.sql && this.hasTable) {
      const whereClause = consent === 'withdrawn' ? '' : ` WHERE status = 'playing' OR ended_at_ms IS NULL`;
      this.sql.exec(
        `UPDATE room_matches SET all_players_consented = 0, krec_reason = CASE WHEN krec_ready = 0 THEN ? ELSE krec_reason END${whereClause}`,
        reason,
      );
    }
  }

  markKrecUploaded(attemptId: number, objectKey: string): MarkKrecUploadedResult {
    const entry = this.getMutableMatch(attemptId);
    if (!entry) return { ok: false, objectKey: '', deduplicated: false, rejected: 'not-found' };
    if (!entry.allPlayersConsented || !entry.coldBoot) {
      return {
        ok: false,
        objectKey: '',
        deduplicated: false,
        rejected: entry.allPlayersConsented ? 'cold-boot' : 'consent',
      };
    }
    if (entry.krecReady && entry.krecObjectKey !== null) {
      return { ok: true, objectKey: entry.krecObjectKey, deduplicated: true };
    }
    entry.krecObjectKey = objectKey;
    entry.krecReady = true;
    entry.krecReason = null;
    if (this.sql && this.hasTable) {
      this.sql.exec(
        `UPDATE room_matches SET krec_object_key = ?, krec_ready = 1, krec_reason = NULL WHERE attempt_id = ?`,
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
    const ordered = Array.from(this.matches.values()).sort((a, b) => b.attemptId - a.attemptId);
    const out: RoomMatchSummary[] = [];
    const cap = Math.min(MATCH_LIST_LIMIT, ordered.length);
    for (let i = 0; i < cap; i += 1) {
      out.push(toSummary(ordered[i]!));
    }
    return out;
  }

  private getMutableMatch(attemptId: number): MutableStoredRoomMatch | null {
    const cached = this.matches.get(attemptId);
    if (cached) return cached;
    if (!this.sql || !this.hasTable) return null;
    const rows = this.sql.exec(`SELECT * FROM room_matches WHERE attempt_id = ?`, attemptId).toArray();
    const row = rows[0];
    if (!row) return null;
    const parsed = rowToStoredMatch(row);
    if (!parsed) return null;
    this.matches.set(attemptId, parsed);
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
    const attemptId = Number.parseInt(matchDetailMatch[1]!, 10);
    const match = await controller.getMatchDetail(attemptId);
    return match ? Response.json(match) : Response.json({ error: 'Match not found' }, { status: 404 });
  }

  const markKrecMatch = /^\/matches\/([1-9]\d*)\/krec$/.exec(url.pathname);
  if (request.method === 'POST' && markKrecMatch) {
    const attemptId = Number.parseInt(markKrecMatch[1]!, 10);
    const parsed = await parseStrictJson(request, MarkKrecUploadedRequestSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const res = await controller.markMatchKrecUploaded(attemptId, parsed.data.objectKey);
    if (res.ok) return Response.json(res, { status: 200 });
    if (res.rejected === 'consent' || res.rejected === 'cold-boot') {
      const msg = res.rejected === 'consent' ? 'Player consent withdrawn or missing (D15)' : 'Cold-boot required (D15)';
      return Response.json({ error: msg }, { status: 403 });
    }
    return Response.json({ error: 'Match not found' }, { status: 404 });
  }

  if (request.method === 'POST' && url.pathname === '/verify-match-member') {
    const parsed = await parseStrictJson(request, VerifyMatchMemberBodySchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const d = parsed.data;
    type MutableVerifyMemberInput = { -readonly [K in keyof VerifyMemberInput]: VerifyMemberInput[K] };
    const input: MutableVerifyMemberInput = {};
    if (d.pid !== undefined) input.pid = d.pid;
    if (d.seatGeneration !== undefined) input.seatGeneration = d.seatGeneration;
    if (d.tokenAttemptId !== undefined) input.tokenAttemptId = d.tokenAttemptId;
    if (d.spectatorPid !== undefined) input.spectatorPid = d.spectatorPid;
    const res = await controller.verifyMatchMember(input);
    return Response.json(res, { status: res.ok ? 200 : 403 });
  }

  return null;
}
