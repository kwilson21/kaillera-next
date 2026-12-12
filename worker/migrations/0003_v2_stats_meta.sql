-- Stage 9 (#689): Persistent recording-start marker for matches_this_week surviving SessionLog retention

CREATE TABLE IF NOT EXISTS v2_stats_meta (
    key TEXT PRIMARY KEY,
    value_ms INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
