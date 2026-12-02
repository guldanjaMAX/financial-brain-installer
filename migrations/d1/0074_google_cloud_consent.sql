-- One owner-account connection; a new start invalidates the previous pending flow.
-- No provider code, raw state, browser nonce or plaintext credential is durable.
CREATE TABLE IF NOT EXISTS google_cloud_connections (
  tenant_id TEXT PRIMARY KEY CHECK (tenant_id = 'primary'),
  state_hash TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  verifier_sealed TEXT,
  expires_at INTEGER NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0, 1)),
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  token_sealed TEXT,
  scopes TEXT,
  connected_at INTEGER
);
