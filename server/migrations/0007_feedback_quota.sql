CREATE TABLE feedback_reservations (
    id TEXT PRIMARY KEY,
    client_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX feedback_reservations_time ON feedback_reservations(created_at);
CREATE INDEX feedback_reservations_client ON feedback_reservations(client_key, created_at);
