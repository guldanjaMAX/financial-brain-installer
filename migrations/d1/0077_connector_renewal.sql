-- Connection revocation is an epoch change, including for pending approvals.
-- Legacy unbound tokens/codes intentionally require a new approval.
ALTER TABLE oauth_clients ADD COLUMN authorization_epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE oauth_clients ADD COLUMN renewal_required INTEGER NOT NULL DEFAULT 0 CHECK (renewal_required IN (0, 1));
ALTER TABLE oauth_codes ADD COLUMN resource TEXT;
ALTER TABLE oauth_codes ADD COLUMN authorization_epoch INTEGER;
ALTER TABLE oauth_codes ADD COLUMN session_generation INTEGER;
ALTER TABLE oauth_codes ADD COLUMN exchange_id TEXT;
ALTER TABLE oauth_tokens ADD COLUMN resource TEXT;
ALTER TABLE oauth_tokens ADD COLUMN authorization_epoch INTEGER;
ALTER TABLE oauth_tokens ADD COLUMN family_id TEXT;

CREATE TABLE IF NOT EXISTS oauth_consents (
  consent_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  authorization_epoch INTEGER NOT NULL,
  session_generation INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_refresh_families (
  family_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  authorization_epoch INTEGER NOT NULL,
  session_generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK (expires_at > created_at)
);

-- Consumed hashes remain until the family expires so replay can end the family.
CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES oauth_refresh_families(family_id),
  created_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_consents_client ON oauth_consents(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_codes_client ON oauth_codes(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_oauth_families_client ON oauth_refresh_families(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh_tokens(family_id);

-- Keep the original owner-generation binding and snapshot per-client epochs
-- separately. Disconnect of one client cannot invalidate an unrelated client.
ALTER TABLE connector_consent_intents ADD COLUMN client_authorization_epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE connector_grants ADD COLUMN client_authorization_epoch INTEGER NOT NULL DEFAULT 1;
ALTER TABLE oauth_refresh_families ADD COLUMN grant_id TEXT REFERENCES connector_grants(grant_id);
CREATE TRIGGER IF NOT EXISTS connector_intent_client_epoch_immutable
BEFORE UPDATE OF client_authorization_epoch ON connector_consent_intents
BEGIN SELECT RAISE(ABORT, 'connector intent is immutable'); END;
CREATE TRIGGER IF NOT EXISTS connector_grant_client_epoch_immutable
BEFORE UPDATE OF client_authorization_epoch ON connector_grants
BEGIN SELECT RAISE(ABORT, 'connector grant is immutable'); END;
