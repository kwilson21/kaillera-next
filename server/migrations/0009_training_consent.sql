CREATE TABLE IF NOT EXISTS training_consent (
    receipt_hash TEXT NOT NULL PRIMARY KEY,
    contributor_id TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL CHECK (revision > 0),
    notice_version INTEGER CHECK (notice_version > 0),
    updated_at TEXT NOT NULL
);
