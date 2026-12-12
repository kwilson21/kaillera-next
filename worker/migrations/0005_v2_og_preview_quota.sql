-- Stage 7/9 (#699): Durable cross-isolate D1 quota & rate-limit buckets for OG preview uploads.
-- Strictly portable SQLite/D1/OpenOrange subset (no math functions, no DELETE/UPDATE ... LIMIT).

CREATE TABLE IF NOT EXISTS og_preview_rate_limits (
    bucket_key TEXT NOT NULL PRIMARY KEY,
    window_id INTEGER NOT NULL,
    hit_count INTEGER NOT NULL CHECK (hit_count > 0)
);

CREATE INDEX IF NOT EXISTS idx_og_preview_rate_limits_window ON og_preview_rate_limits (window_id);
