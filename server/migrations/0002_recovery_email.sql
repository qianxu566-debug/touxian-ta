ALTER TABLE accounts ADD COLUMN recovery_email TEXT;

CREATE TABLE email_challenges (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK(purpose IN ('bind', 'reset')),
  email TEXT NOT NULL,
  verifier TEXT NOT NULL,
  session_digest TEXT,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, purpose)
);

CREATE TABLE email_reservations (
  id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  address_key TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
CREATE INDEX email_reservations_time ON email_reservations(sent_at);
CREATE INDEX email_reservations_account ON email_reservations(account_key, sent_at);
CREATE INDEX email_reservations_address ON email_reservations(address_key, sent_at);
