CREATE INDEX IF NOT EXISTS idx_training_chunks_candidate_matches
ON training_chunks (kind, state, match_id, chunk_id);

CREATE INDEX IF NOT EXISTS idx_training_chunks_match_ready
ON training_chunks (match_id, state, chunk_id);
