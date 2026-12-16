-- Expand-only subject tracking for training KREC withdrawal purges (ADR v3.1 D4, D15, D16).
-- Strictly portable SQLite/D1/OpenOrange subset (no math functions, no DELETE/UPDATE ... LIMIT).

CREATE TABLE IF NOT EXISTS krec_artifact_subjects (
    artifact_id TEXT NOT NULL,
    contributor_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (artifact_id, contributor_id)
);

CREATE INDEX IF NOT EXISTS idx_krec_subjects_contributor ON krec_artifact_subjects (contributor_id);
