-- Index client_events for admin room timeline lookups and listing/retention sorts.
CREATE INDEX IF NOT EXISTS idx_client_events_room_created_at
    ON client_events (room, created_at);

CREATE INDEX IF NOT EXISTS idx_client_events_created_at
    ON client_events (created_at);
