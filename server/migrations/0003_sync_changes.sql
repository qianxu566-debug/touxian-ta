CREATE TABLE sync_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  record_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  op_id TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  value_json TEXT,
  UNIQUE(account_id, op_id)
);
CREATE INDEX sync_changes_account_seq ON sync_changes(account_id, seq);
CREATE INDEX sync_changes_account_key ON sync_changes(account_id, record_key, seq DESC);
CREATE INDEX sync_changes_account_kind ON sync_changes(account_id, kind);
