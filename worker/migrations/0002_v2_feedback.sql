-- Expand-only v2 feedback table matching SiteRouteDeps FeedbackSubmission (ADR v3.1 D4).
-- Strictly portable SQLite/D1/OpenOrange subset (no math functions, no DELETE/UPDATE ... LIMIT).

CREATE TABLE IF NOT EXISTS v2_feedback (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('bug', 'feature', 'general')),
    message TEXT NOT NULL,
    email TEXT,
    page TEXT,
    context_json TEXT,
    room_code TEXT,
    match_id TEXT,
    user_agent TEXT,
    ip_hash TEXT NOT NULL,
    received_at_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_v2_feedback_received_at ON v2_feedback (received_at_ms);
CREATE INDEX IF NOT EXISTS idx_v2_feedback_category_received_at ON v2_feedback (category, received_at_ms);
