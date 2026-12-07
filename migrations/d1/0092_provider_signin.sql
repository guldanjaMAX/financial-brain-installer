-- Sign-in evidence is control metadata, never import or answer coverage proof.
-- 0089 is reserved by the build line. Attempt identity makes retries idempotent.
CREATE TABLE IF NOT EXISTS provider_signin_attempts (
  source TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('google','microsoft')),
  code TEXT,
  category TEXT NOT NULL CHECK(category IN ('sign_in_required','success','other')),
  started_at INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL,
  PRIMARY KEY(source,attempt_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_signin_latest
  ON provider_signin_attempts(source,started_at DESC,attempt_id DESC);
CREATE INDEX IF NOT EXISTS idx_provider_signin_success
  ON provider_signin_attempts(source,started_at DESC) WHERE category='success';
ALTER TABLE google_cloud_connections ADD COLUMN last_auth_code TEXT;
