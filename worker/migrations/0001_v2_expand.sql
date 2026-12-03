-- Expand-before-contract v2 tables safe to apply alongside running v1 writers (ADR v3.1 D4, D13, D15, D16).
-- Strictly portable SQLite/D1/OpenOrange subset (no math functions, no DELETE/UPDATE ... LIMIT).

CREATE TABLE IF NOT EXISTS core_builds (
    core_build_id TEXT PRIMARY KEY,
    mupen_sha TEXT NOT NULL,
    abi_version INTEGER NOT NULL,
    r2_key_webgl2 TEXT NOT NULL,
    r2_key_null_video TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    retain_until TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS krec_artifacts (
    artifact_id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    attempt_id INTEGER NOT NULL,
    lifecycle TEXT NOT NULL CHECK (lifecycle IN ('diagnostics', 'training', 'shared')),
    object_key TEXT NOT NULL UNIQUE,
    session_save_key TEXT,
    core_build_id TEXT NOT NULL,
    rom_sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    cold_boot INTEGER NOT NULL CHECK (cold_boot IN (0, 1)),
    all_players_consented INTEGER NOT NULL CHECK (all_players_consented IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_krec_artifacts_match ON krec_artifacts (match_id, attempt_id);
CREATE INDEX IF NOT EXISTS idx_krec_artifacts_lifecycle_expiry ON krec_artifacts (lifecycle, expires_at);

CREATE TABLE IF NOT EXISTS r2_delete_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    object_key TEXT NOT NULL UNIQUE,
    match_id TEXT NOT NULL,
    last_error TEXT,
    attempts INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    next_retry_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_r2_delete_queue_retry ON r2_delete_queue (next_retry_at);

CREATE TABLE IF NOT EXISTS og_previews (
    room_id TEXT PRIMARY KEY,
    object_key TEXT NOT NULL,
    listed INTEGER NOT NULL CHECK (listed IN (0, 1)),
    has_password INTEGER NOT NULL CHECK (has_password IN (0, 1)),
    capture_allowed INTEGER NOT NULL CHECK (capture_allowed IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
