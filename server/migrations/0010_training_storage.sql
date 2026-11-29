CREATE TABLE IF NOT EXISTS training_storage_usage (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    allocated_bytes INTEGER NOT NULL CHECK (allocated_bytes >= 0)
);

INSERT OR IGNORE INTO training_storage_usage (id, allocated_bytes) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS training_chunks (
    chunk_id TEXT NOT NULL PRIMARY KEY,
    object_key TEXT NOT NULL UNIQUE,
    match_id TEXT NOT NULL,
    segment TEXT NOT NULL,
    slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 3),
    kind TEXT NOT NULL CHECK (kind IN ('owner', 'timing')),
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    first_tag INTEGER NOT NULL CHECK (first_tag >= 0),
    last_tag INTEGER NOT NULL CHECK (last_tag >= first_tag),
    game_id TEXT NOT NULL,
    rom_revision TEXT NOT NULL,
    subjects TEXT NOT NULL CHECK (json_valid(subjects)),
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    captured_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    reserved_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('reserved', 'ready', 'removing'))
);

CREATE INDEX IF NOT EXISTS idx_training_chunks_state_expiry ON training_chunks (state, expires_at, chunk_id);
CREATE INDEX IF NOT EXISTS idx_training_chunks_segment ON training_chunks (match_id, segment);

CREATE TRIGGER IF NOT EXISTS training_chunks_charge
AFTER INSERT ON training_chunks
BEGIN
    UPDATE training_storage_usage SET allocated_bytes = allocated_bytes + NEW.size_bytes WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS training_chunks_release
AFTER DELETE ON training_chunks
BEGIN
    UPDATE training_storage_usage SET allocated_bytes = allocated_bytes - OLD.size_bytes WHERE id = 1;
END;

CREATE TABLE IF NOT EXISTS training_segment_cuts (
    match_id TEXT NOT NULL,
    segment TEXT NOT NULL,
    trusted_through INTEGER NOT NULL CHECK (trusted_through >= -1),
    PRIMARY KEY (match_id, segment)
);
