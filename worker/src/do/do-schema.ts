/**
 * Portable SQLite storage contract shared by Cloudflare Durable Object `ctx.storage.sql`
 * and Node `node:sqlite` unit tests (ADR v3.1 D4, D10).
 */
export type SqlValue = string | number | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface SqlCursor {
  toArray(): SqlRow[];
}

export interface PortableSqlStorage {
  exec(query: string, ...bindings: SqlValue[]): SqlCursor;
}

export const DO_SCHEMA_VERSION = 5;

export const DO_V1_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS schema_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS room_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    room_id TEXT NOT NULL,
    room_version INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'rollback',
    listed INTEGER NOT NULL DEFAULT 1,
    has_password INTEGER NOT NULL DEFAULT 0,
    capture_allowed INTEGER NOT NULL DEFAULT 0,
    room_owner_id TEXT,
    match_host_slot INTEGER,
    attempt_id INTEGER NOT NULL DEFAULT 0,
    delay INTEGER NOT NULL DEFAULT 2,
    game_id TEXT,
    rom_sha256 TEXT,
    session_save_hash TEXT,
    state TEXT NOT NULL DEFAULT 'lobby',
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS room_seats (
    slot INTEGER PRIMARY KEY CHECK (slot >= 0 AND slot <= 3),
    pid TEXT,
    name TEXT,
    seat_generation INTEGER NOT NULL DEFAULT 0,
    connected INTEGER NOT NULL DEFAULT 0,
    disconnected_at_ms INTEGER,
    sfu_only_preferred INTEGER NOT NULL DEFAULT 0,
    rom_ready INTEGER NOT NULL DEFAULT 0,
    sealed_at_frame INTEGER
  )`,
];

/**
 * V1 -> V2 strictly additive migration (V and V+1 coexist safely during rolling deploy).
 */
export const DO_V2_STATEMENTS: readonly string[] = [
  `ALTER TABLE room_meta ADD COLUMN engine_version TEXT NOT NULL DEFAULT 'v2'`,
  `CREATE TABLE IF NOT EXISTS seal_reports (
    attempt_id INTEGER NOT NULL,
    departed_slot INTEGER NOT NULL,
    reporter_slot INTEGER NOT NULL,
    highest_contiguous_frame INTEGER NOT NULL,
    reported_at_ms INTEGER NOT NULL,
    PRIMARY KEY (attempt_id, departed_slot, reporter_slot)
  )`,
  `CREATE TABLE IF NOT EXISTS active_seals (
    attempt_id INTEGER NOT NULL,
    departed_slot INTEGER NOT NULL,
    expected_reporters_json TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    deadline_at_ms INTEGER NOT NULL,
    finalized_seal_frame INTEGER,
    PRIMARY KEY (attempt_id, departed_slot)
  )`,
  `CREATE TABLE IF NOT EXISTS room_runtime_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    room_name TEXT NOT NULL,
    game_title TEXT NOT NULL,
    owner_disconnected_at_ms INTEGER
  )`,
];

/**
 * V2 -> V3 strictly additive migration (V and V+1 coexist safely during rolling deploy).
 */
export const DO_V3_STATEMENTS: readonly string[] = [
  `ALTER TABLE room_meta ADD COLUMN attempt_slots_json TEXT`,
  `ALTER TABLE room_meta ADD COLUMN sfu_provider TEXT DEFAULT NULL`,
  `CREATE TABLE IF NOT EXISTS sfu_sessions (
    session_id TEXT PRIMARY KEY,
    slot INTEGER NOT NULL,
    pid TEXT NOT NULL,
    seat_generation INTEGER NOT NULL,
    attempt_id INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`,
];

/**
 * V3 -> V4 strictly additive migration (V and V+1 coexist safely during rolling deploy).
 */
export const DO_V4_STATEMENTS: readonly string[] = [
  `ALTER TABLE room_meta ADD COLUMN rom_name TEXT`,
  `ALTER TABLE room_meta ADD COLUMN rom_size INTEGER`,
  `ALTER TABLE room_meta ADD COLUMN rom_sharing INTEGER NOT NULL DEFAULT 0`,
];

/**
 * V4 -> V5 strictly additive migration (V and V+1 coexist safely during rolling deploy).
 */
export const DO_V5_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS room_matches (
    attempt_id INTEGER PRIMARY KEY,
    match_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    delay INTEGER NOT NULL,
    game_id TEXT,
    game_title TEXT,
    rom_sha256 TEXT,
    rom_name TEXT,
    players_json TEXT NOT NULL DEFAULT '[]',
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    status TEXT NOT NULL DEFAULT 'playing',
    winner_slot INTEGER,
    final_frame INTEGER,
    krec_object_key TEXT,
    krec_ready INTEGER NOT NULL DEFAULT 0,
    krec_reason TEXT,
    all_players_consented INTEGER NOT NULL DEFAULT 0,
    cold_boot INTEGER NOT NULL DEFAULT 1,
    upload_claim_id TEXT,
    upload_claim_expires_at_ms INTEGER
  )`,
];
