CREATE TABLE IF NOT EXISTS training_jobs (
    milestone INTEGER PRIMARY KEY CHECK (milestone > 0),
    attempt TEXT NOT NULL UNIQUE,
    manifest TEXT NOT NULL,
    match_count INTEGER NOT NULL CHECK (match_count >= milestone),
    state TEXT NOT NULL CHECK (state IN ('running', 'evaluated', 'invalid')),
    lease_until INTEGER NOT NULL,
    report TEXT CHECK (report IS NULL OR json_valid(report)),
    evaluated_at INTEGER
);

CREATE TABLE IF NOT EXISTS training_job_matches (
    attempt TEXT NOT NULL,
    match_id TEXT NOT NULL,
    partition TEXT NOT NULL CHECK (partition IN ('train', 'test')),
    sources TEXT NOT NULL CHECK (json_valid(sources) AND json_array_length(sources) > 0),
    PRIMARY KEY (attempt, match_id)
);
