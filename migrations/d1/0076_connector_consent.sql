-- Opt-in cloud connector consent. Existing OAuth rows retain their authority.
-- Intents and grants keep exactly the displayed permission snapshot.
CREATE TABLE IF NOT EXISTS connector_consent_intents (
  intent_id TEXT PRIMARY KEY,
  intent_hash TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL CHECK (owner_id = 'primary'),
  request_json TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope = 'librarian'),
  tools_json TEXT NOT NULL,
  boundaries_json TEXT NOT NULL,
  authorization_epoch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  grant_expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'cancelled')),
  grant_id TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS connector_grants (
  grant_id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL UNIQUE REFERENCES connector_consent_intents(intent_id),
  owner_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope = 'librarian'),
  tools_json TEXT NOT NULL,
  boundaries_json TEXT NOT NULL,
  authorization_epoch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS connector_code_grants (
  -- Retain the binding across the single-use code's atomic deletion.
  code_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES connector_grants(grant_id)
);
CREATE TABLE IF NOT EXISTS connector_token_grants (
  token_hash TEXT PRIMARY KEY REFERENCES oauth_tokens(token_hash) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES connector_grants(grant_id)
);

CREATE TRIGGER IF NOT EXISTS connector_intent_immutable
BEFORE UPDATE OF intent_id, intent_hash, owner_id, request_json, client_id,
  redirect_uri, resource, scope, tools_json, boundaries_json, authorization_epoch,
  created_at, expires_at, grant_expires_at ON connector_consent_intents
BEGIN SELECT RAISE(ABORT, 'connector intent is immutable'); END;

CREATE TRIGGER IF NOT EXISTS connector_grant_immutable
BEFORE UPDATE OF grant_id, intent_id, owner_id, client_id, redirect_uri, resource,
  scope, tools_json, boundaries_json, authorization_epoch, created_at, expires_at
  ON connector_grants
BEGIN SELECT RAISE(ABORT, 'connector grant is immutable'); END;
