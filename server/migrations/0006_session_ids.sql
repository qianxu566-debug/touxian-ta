ALTER TABLE sessions ADD COLUMN session_id TEXT;
UPDATE sessions SET session_id = lower(hex(randomblob(16))) WHERE session_id IS NULL;
CREATE UNIQUE INDEX sessions_public_id ON sessions(session_id);

-- Assign an ID to sessions issued by the previous Worker during deployment.
CREATE TRIGGER sessions_fill_public_id
AFTER INSERT ON sessions WHEN NEW.session_id IS NULL
BEGIN
    UPDATE sessions SET session_id = lower(hex(randomblob(16))) WHERE token_digest = NEW.token_digest;
END;
