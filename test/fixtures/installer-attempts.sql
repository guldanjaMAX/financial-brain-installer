CREATE TABLE IF NOT EXISTS installer_auth_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL CHECK (length(attempt_id) = 24),
  account_id TEXT NOT NULL CHECK (length(account_id) = 32),
  rp_id TEXT NOT NULL CHECK (length(rp_id) BETWEEN 1 AND 253),
  invite_hash TEXT NOT NULL UNIQUE CHECK (length(invite_hash) = 64),
  credential_hash TEXT CHECK (length(credential_hash) = 64),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  enrolled_at INTEGER,
  test_signed_in_at INTEGER,
  CHECK ((credential_hash IS NULL) = (enrolled_at IS NULL)),
  CHECK (enrolled_at IS NULL OR (enrolled_at >= created_at AND enrolled_at < expires_at)),
  CHECK (test_signed_in_at IS NULL OR
    (enrolled_at IS NOT NULL AND test_signed_in_at >= enrolled_at AND test_signed_in_at < expires_at))
);
