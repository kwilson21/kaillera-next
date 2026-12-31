import { MAX_PLAYERS } from '../../../shared/constants.ts';
import type { GameMode, SfuProvider, TrainingConsentStatus } from '../../../shared/protocol/room-schemas.ts';
import { RoomDomain } from '../domain/room-state.ts';
import type { SealCollection } from '../domain/seal-frame.ts';
import type { PortableSqlStorage, SqlRow, SqlValue } from './do-schema.ts';
import type { SfuSessionRecord } from './room-do-types.ts';
import { loadSfuSessionMidsSql, loadSfuSessionsSql } from './room-sfu-sessions.ts';

export interface HydratedRoomState {
  readonly room: RoomDomain;
  readonly roomName: string;
  readonly gameTitle: string;
  readonly lastLobbyPublishMs: number;
  readonly sfuSessions: Map<string, SfuSessionRecord>;
  readonly sfuSessionMids: Map<string, string[]>;
  readonly passwordHash: string | null;
  readonly passwordSalt: string | null;
}

function asString(value: SqlValue | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: SqlValue | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBool(value: SqlValue | undefined): boolean {
  return value === 1;
}

function asGameMode(value: SqlValue | undefined): GameMode {
  if (value === 'lockstep' || value === 'streaming') return value;
  return 'rollback';
}

function asRoomState(value: SqlValue | undefined): 'lobby' | 'playing' | 'closed' {
  if (value === 'playing' || value === 'closed') return value;
  return 'lobby';
}

function asSfuProvider(value: SqlValue | undefined): SfuProvider | null {
  return value === 'livekit' || value === 'cloudflare-realtime' ? value : null;
}

function tableExists(sql: PortableSqlStorage, tableName: string): boolean {
  const rows = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, tableName).toArray();
  return rows.length > 0;
}

function parseAttemptContributors(raw: SqlValue | undefined): Map<string, TrainingConsentStatus> {
  const out = new Map<string, TrainingConsentStatus>();
  if (typeof raw !== 'string') return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out;
    for (const [pid, v] of Object.entries(parsed)) {
      if (v === 'unknown' || v === 'consented' || v === 'declined' || v === 'withdrawn') out.set(pid, v);
    }
  } catch {
    return out;
  }
  return out;
}

function tableHasColumn(sql: PortableSqlStorage, tableName: string, columnName: string): boolean {
  const cols = sql.exec(`PRAGMA table_info(${tableName})`).toArray();
  return cols.some((r) => r['name'] === columnName);
}

function parseSeatConsents(raw: SqlValue | undefined): Array<TrainingConsentStatus | undefined> {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Array<TrainingConsentStatus | undefined> = [];
    for (const item of parsed) {
      out.push(
        item === 'unknown' || item === 'consented' || item === 'declined' || item === 'withdrawn' ? item : undefined,
      );
    }
    return out;
  } catch {
    return [];
  }
}

function parseNullableSlotArray(raw: SqlValue | undefined): number[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const out: number[] = [];
    for (const item of parsed) {
      if (typeof item === 'number' && Number.isInteger(item) && item >= 0 && item < MAX_PLAYERS) {
        out.push(item);
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function persistRoomState(
  sql: PortableSqlStorage,
  room: RoomDomain,
  nowMs: number,
  roomName = room.roomId,
  gameTitle = '',
  passwordHash: string | null = null,
  passwordSalt: string | null = null,
): void {
  const cols = sql.exec(`PRAGMA table_info(room_meta)`).toArray();
  if (!cols.some((r) => r['name'] === 'started_at_ms'))
    sql.exec(`ALTER TABLE room_meta ADD COLUMN started_at_ms INTEGER`);
  if (!cols.some((r) => r['name'] === 'moderated_in_play_pids_json')) {
    sql.exec(`ALTER TABLE room_meta ADD COLUMN moderated_in_play_pids_json TEXT NOT NULL DEFAULT '[]'`);
  }
  sql.exec(
    `INSERT INTO room_meta (
      id, room_id, room_version, mode, listed, has_password, capture_allowed, room_owner_id, match_host_slot,
      attempt_id, delay, game_id, rom_sha256, rom_name, rom_size, rom_sharing, session_save_hash, state,
      updated_at_ms, engine_version, attempt_slots_json, sfu_provider, started_at_ms, moderated_in_play_pids_json
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'v2', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      room_id = excluded.room_id, room_version = excluded.room_version, mode = excluded.mode,
      listed = excluded.listed, has_password = excluded.has_password, capture_allowed = excluded.capture_allowed,
      room_owner_id = excluded.room_owner_id, match_host_slot = excluded.match_host_slot,
      attempt_id = excluded.attempt_id, delay = excluded.delay, game_id = excluded.game_id,
      rom_sha256 = excluded.rom_sha256, rom_name = excluded.rom_name, rom_size = excluded.rom_size,
      rom_sharing = excluded.rom_sharing, session_save_hash = excluded.session_save_hash,
      state = excluded.state, updated_at_ms = excluded.updated_at_ms,
      attempt_slots_json = excluded.attempt_slots_json, sfu_provider = excluded.sfu_provider,
      started_at_ms = excluded.started_at_ms, moderated_in_play_pids_json = excluded.moderated_in_play_pids_json`,
    room.roomId,
    room.roomVersion,
    room.mode,
    room.listed ? 1 : 0,
    room.hasPassword ? 1 : 0,
    room.captureAllowed ? 1 : 0,
    room.roomOwnerId,
    room.matchHostSlot,
    room.attemptId,
    room.delay,
    room.gameId,
    room.romSha256,
    room.romName,
    room.romSize,
    room.romSharing ? 1 : 0,
    room.sessionSaveHash,
    room.state,
    nowMs,
    room.attemptSlots !== null ? JSON.stringify(room.attemptSlots) : null,
    room.sfuProvider,
    room.startedAtMs,
    JSON.stringify(Array.from(room.moderatedInPlayPids)),
  );

  if (tableExists(sql, 'room_runtime_meta')) {
    sql.exec(
      `INSERT INTO room_runtime_meta (id, room_name, game_title, owner_disconnected_at_ms)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         room_name = excluded.room_name,
         game_title = excluded.game_title,
         owner_disconnected_at_ms = excluded.owner_disconnected_at_ms`,
      roomName,
      gameTitle,
      room.ownerDisconnectedAtMs,
    );
  }

  for (const s of room.seats) {
    sql.exec(
      `INSERT INTO room_seats (
        slot, pid, name, seat_generation, connected, disconnected_at_ms,
        sfu_only_preferred, rom_ready, sealed_at_frame
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot) DO UPDATE SET
        pid = excluded.pid,
        name = excluded.name,
        seat_generation = excluded.seat_generation,
        connected = excluded.connected,
        disconnected_at_ms = excluded.disconnected_at_ms,
        sfu_only_preferred = excluded.sfu_only_preferred,
        rom_ready = excluded.rom_ready,
        sealed_at_frame = excluded.sealed_at_frame`,
      s.slot,
      s.pid,
      s.name,
      s.seatGeneration,
      s.connected ? 1 : 0,
      s.disconnectedAtMs,
      s.sfuOnlyPreferred ? 1 : 0,
      s.romReady ? 1 : 0,
      s.sealedAtFrame,
    );
  }

  if (tableExists(sql, 'active_seals')) {
    sql.exec(`DELETE FROM active_seals`);
    for (const [departedSlot, col] of room.activeSeals.entries()) {
      sql.exec(
        `INSERT INTO active_seals (
          attempt_id, departed_slot, expected_reporters_json, started_at_ms, deadline_at_ms, finalized_seal_frame
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(attempt_id, departed_slot) DO UPDATE SET
          expected_reporters_json = excluded.expected_reporters_json,
          started_at_ms = excluded.started_at_ms,
          deadline_at_ms = excluded.deadline_at_ms,
          finalized_seal_frame = excluded.finalized_seal_frame`,
        col.attemptId,
        departedSlot,
        JSON.stringify(col.expectedReporters),
        col.startedAtMs,
        col.deadlineAtMs,
        col.finalizedSealFrame,
      );
    }
  }

  sql.exec(
    `CREATE TABLE IF NOT EXISTS room_consent_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      attempt_contributor_withdrawn INTEGER NOT NULL DEFAULT 0,
      seat_consents_json TEXT NOT NULL DEFAULT '[]',
      attempt_contributors_json TEXT NOT NULL DEFAULT '{}'
    )`,
  );
  if (!tableHasColumn(sql, 'room_consent_meta', 'attempt_contributors_json')) {
    sql.exec(`ALTER TABLE room_consent_meta ADD COLUMN attempt_contributors_json TEXT NOT NULL DEFAULT '{}'`);
  }
  sql.exec(
    `INSERT INTO room_consent_meta (id, attempt_contributor_withdrawn, seat_consents_json, attempt_contributors_json)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       attempt_contributor_withdrawn = excluded.attempt_contributor_withdrawn,
       seat_consents_json = excluded.seat_consents_json,
       attempt_contributors_json = excluded.attempt_contributors_json`,
    room.attemptContributorWithdrawn ? 1 : 0,
    JSON.stringify(room.seats.map((s) => s.trainingConsent ?? null)),
    JSON.stringify(Object.fromEntries(room.attemptContributors)),
  );
  if (room.hasPassword || passwordHash !== null || tableExists(sql, 'room_password_meta')) {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS room_password_meta (id INTEGER PRIMARY KEY CHECK (id = 1), password_hash TEXT, password_salt TEXT)`,
    );
    sql.exec(
      `INSERT INTO room_password_meta (id, password_hash, password_salt) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, password_salt = excluded.password_salt`,
      passwordHash,
      passwordSalt,
    );
  }
  if (room.bannedPids.size > 0 || tableExists(sql, 'room_bans')) {
    sql.exec(`CREATE TABLE IF NOT EXISTS room_bans (pid TEXT PRIMARY KEY, banned_at_ms INTEGER NOT NULL)`);
    sql.exec(`DELETE FROM room_bans`);
    for (const pid of room.bannedPids) {
      sql.exec(
        `INSERT INTO room_bans (pid, banned_at_ms) VALUES (?, ?) ON CONFLICT(pid) DO UPDATE SET banned_at_ms = excluded.banned_at_ms`,
        pid,
        nowMs,
      );
    }
  }
}

export function persistSealReportRow(
  sql: PortableSqlStorage,
  attemptId: number,
  departedSlot: number,
  reporterSlot: number,
  highestContiguousFrame: number,
  nowMs: number,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO seal_reports (
      attempt_id, departed_slot, reporter_slot, highest_contiguous_frame, reported_at_ms
    ) VALUES (?, ?, ?, ?, ?)`,
    attemptId,
    departedSlot,
    reporterSlot,
    highestContiguousFrame,
    nowMs,
  );
}

/**
 * Cold-start hydration from DO SQLite (`room_meta`, `room_seats`, `active_seals`, `seal_reports`,
 * and `room_runtime_meta`) so a recreated RoomDO after eviction restores full authoritative state.
 */
export function loadPersistedRoomState(
  sql: PortableSqlStorage,
  opts: { readonly mutantIgnoreConnectionId?: boolean } = {},
): HydratedRoomState | null {
  if (!tableExists(sql, 'room_meta')) return null;

  const hasStartedAt = tableHasColumn(sql, 'room_meta', 'started_at_ms');
  const hasModerated = tableHasColumn(sql, 'room_meta', 'moderated_in_play_pids_json');
  const extraCols = (hasStartedAt ? ', started_at_ms' : '') + (hasModerated ? ', moderated_in_play_pids_json' : '');
  const metaRows = sql
    .exec(
      `SELECT room_id, room_version, mode, listed, has_password, capture_allowed,
              room_owner_id, match_host_slot, attempt_id, delay, game_id, rom_sha256,
              rom_name, rom_size, rom_sharing,
              session_save_hash, state, updated_at_ms, attempt_slots_json, sfu_provider${extraCols}
         FROM room_meta
        WHERE id = 1`,
    )
    .toArray();
  const meta: SqlRow | undefined = metaRows[0];
  if (!meta) return null;

  const roomId = asString(meta.room_id);
  if (!roomId) return null;

  const updatedAtMs = asNumber(meta.updated_at_ms) ?? 0;
  const domain = new RoomDomain({
    roomId,
    mode: asGameMode(meta.mode),
    listed: asBool(meta.listed),
    hasPassword: asBool(meta.has_password),
    captureAllowed: asBool(meta.capture_allowed),
    sfuProvider: asSfuProvider(meta.sfu_provider),
    nowMs: updatedAtMs,
    mutantIgnoreConnectionId: opts.mutantIgnoreConnectionId ?? false,
  });

  domain.roomVersion = asNumber(meta.room_version) ?? 1;
  domain.roomOwnerId = asString(meta.room_owner_id);
  domain.matchHostSlot = asNumber(meta.match_host_slot);
  domain.attemptId = asNumber(meta.attempt_id) ?? 0;
  domain.delay = asNumber(meta.delay) ?? 2;
  domain.gameId = asString(meta.game_id);
  domain.romSha256 = asString(meta.rom_sha256);
  domain.romName = asString(meta.rom_name);
  domain.romSize = asNumber(meta.rom_size);
  domain.romSharing = asBool(meta.rom_sharing);
  domain.sessionSaveHash = asString(meta.session_save_hash);
  domain.state = asRoomState(meta.state);
  domain.attemptSlots = parseNullableSlotArray(meta.attempt_slots_json);
  domain.startedAtMs = hasStartedAt ? asNumber(meta.started_at_ms) : null;
  if (hasModerated && typeof meta.moderated_in_play_pids_json === 'string') {
    try {
      const p: unknown = JSON.parse(meta.moderated_in_play_pids_json);
      if (Array.isArray(p)) for (const v of p) if (typeof v === 'string' && v) domain.moderatedInPlayPids.add(v);
    } catch {}
  }
  domain.lastActivityMs = updatedAtMs;
  if (domain.state === 'lobby' && domain.attemptId > 0) domain.markAttemptEnded(domain.attemptId);

  if (tableExists(sql, 'room_seats')) {
    const seatRows = sql
      .exec(
        `SELECT slot, pid, name, seat_generation, connected, disconnected_at_ms,
                sfu_only_preferred, rom_ready, sealed_at_frame
           FROM room_seats
          ORDER BY slot ASC`,
      )
      .toArray();
    for (const row of seatRows) {
      const slot = asNumber(row.slot);
      if (slot === null || slot < 0 || slot >= MAX_PLAYERS) continue;
      const seat = domain.seats[slot];
      if (!seat) continue;
      seat.pid = asString(row.pid);
      seat.name = asString(row.name);
      seat.seatGeneration = asNumber(row.seat_generation) ?? 0;
      seat.connected = asBool(row.connected);
      seat.disconnectedAtMs = asNumber(row.disconnected_at_ms);
      seat.sfuOnlyPreferred = asBool(row.sfu_only_preferred);
      seat.romReady = asBool(row.rom_ready);
      seat.sealedAtFrame = asNumber(row.sealed_at_frame);
    }
  }

  let roomName = roomId;
  let gameTitle = '';
  if (tableExists(sql, 'room_runtime_meta')) {
    const rtRows = sql
      .exec(`SELECT room_name, game_title, owner_disconnected_at_ms FROM room_runtime_meta WHERE id = 1`)
      .toArray();
    const rt = rtRows[0];
    if (rt) {
      roomName = asString(rt.room_name) || roomId;
      gameTitle = asString(rt.game_title) ?? '';
      domain.ownerDisconnectedAtMs = asNumber(rt.owner_disconnected_at_ms);
    }
  } else if (domain.roomOwnerId !== null) {
    const ownerSeat = domain.seats.find((s) => s.pid === domain.roomOwnerId);
    if (ownerSeat && !ownerSeat.connected) {
      domain.ownerDisconnectedAtMs = ownerSeat.disconnectedAtMs;
    }
  }

  const reportsBySlot = new Map<number, Map<number, number>>();
  if (tableExists(sql, 'seal_reports')) {
    const reportRows = sql
      .exec(
        `SELECT departed_slot, reporter_slot, highest_contiguous_frame
           FROM seal_reports
          WHERE attempt_id = ?`,
        domain.attemptId,
      )
      .toArray();
    for (const row of reportRows) {
      const departedSlot = asNumber(row.departed_slot);
      const reporterSlot = asNumber(row.reporter_slot);
      const frame = asNumber(row.highest_contiguous_frame);
      if (departedSlot === null || reporterSlot === null || frame === null) continue;
      let slotReports = reportsBySlot.get(departedSlot);
      if (!slotReports) {
        slotReports = new Map<number, number>();
        reportsBySlot.set(departedSlot, slotReports);
      }
      slotReports.set(reporterSlot, frame);
    }
  }

  if (tableExists(sql, 'active_seals')) {
    const sealRows = sql
      .exec(
        `SELECT departed_slot, expected_reporters_json, started_at_ms, deadline_at_ms, finalized_seal_frame
           FROM active_seals
          WHERE attempt_id = ?`,
        domain.attemptId,
      )
      .toArray();
    for (const row of sealRows) {
      const departedSlot = asNumber(row.departed_slot);
      const startedAtMs = asNumber(row.started_at_ms);
      const deadlineAtMs = asNumber(row.deadline_at_ms);
      if (departedSlot === null || startedAtMs === null || deadlineAtMs === null) continue;
      const collection: SealCollection = {
        attemptId: domain.attemptId,
        departedSlot,
        expectedReporters: parseNullableSlotArray(row.expected_reporters_json) ?? [],
        startedAtMs,
        deadlineAtMs,
        reports: reportsBySlot.get(departedSlot) ?? new Map<number, number>(),
        finalizedSealFrame: asNumber(row.finalized_seal_frame),
      };
      domain.activeSeals.set(departedSlot, collection);
    }
  }

  if (tableExists(sql, 'room_consent_meta')) {
    const hasContrib = tableHasColumn(sql, 'room_consent_meta', 'attempt_contributors_json');
    const consentCols = hasContrib
      ? 'attempt_contributor_withdrawn, seat_consents_json, attempt_contributors_json'
      : 'attempt_contributor_withdrawn, seat_consents_json';
    const consentRows = sql.exec(`SELECT ${consentCols} FROM room_consent_meta WHERE id = 1`).toArray();
    const cRow = consentRows[0];
    if (cRow) {
      domain.attemptContributorWithdrawn = asBool(cRow.attempt_contributor_withdrawn);
      const seatConsents = parseSeatConsents(cRow.seat_consents_json);
      for (let i = 0; i < MAX_PLAYERS; i += 1) {
        const seat = domain.seats[i];
        const consent = seatConsents[i];
        if (seat && seat.pid !== null && consent !== undefined) seat.trainingConsent = consent;
      }
      if (hasContrib) {
        for (const [pid, consent] of parseAttemptContributors(cRow.attempt_contributors_json)) {
          domain.attemptContributors.set(pid, consent);
        }
      }
    }
  }

  let passwordHash: string | null = null;
  let passwordSalt: string | null = null;
  if (tableExists(sql, 'room_password_meta')) {
    const pwRow = sql.exec(`SELECT password_hash, password_salt FROM room_password_meta WHERE id = 1`).toArray()[0];
    if (pwRow) {
      passwordHash = asString(pwRow.password_hash);
      passwordSalt = asString(pwRow.password_salt);
    }
  }

  if (tableExists(sql, 'room_bans')) {
    for (const row of sql.exec(`SELECT pid FROM room_bans`).toArray()) {
      const pid = asString(row.pid);
      if (pid) domain.bannedPids.add(pid);
    }
  }

  return {
    room: domain,
    roomName,
    gameTitle,
    lastLobbyPublishMs: updatedAtMs,
    sfuSessions: loadSfuSessionsSql(sql),
    sfuSessionMids: loadSfuSessionMidsSql(sql),
    passwordHash,
    passwordSalt,
  };
}
