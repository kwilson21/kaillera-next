-- Expand-only v2 training consent & cross-isolate rate limit tables (ADR v3.1 D4, D16).
-- Strictly portable SQLite/D1/OpenOrange subset (no math functions, no DELETE/UPDATE ... LIMIT).

CREATE TABLE IF NOT EXISTS training_consent (
    receipt_hash TEXT NOT NULL PRIMARY KEY,
    contributor_id TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL CHECK (revision > 0),
    notice_version INTEGER CHECK (notice_version > 0),
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS training_rate_limits (
    ip_hash TEXT NOT NULL PRIMARY KEY,
    window_id INTEGER NOT NULL,
    hit_count INTEGER NOT NULL CHECK (hit_count > 0)
);

CREATE INDEX IF NOT EXISTS idx_training_rate_limits_window ON training_rate_limits (window_id);
