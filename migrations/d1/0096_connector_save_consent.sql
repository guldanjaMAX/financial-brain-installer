-- 0076 enforced that every existing scope is librarian. Replacing just
-- these columns preserves row identity, foreign keys, and all token bindings.
DROP TRIGGER IF EXISTS connector_intent_immutable;
ALTER TABLE connector_consent_intents DROP COLUMN scope;
ALTER TABLE connector_consent_intents ADD COLUMN scope TEXT NOT NULL DEFAULT 'librarian' CHECK (scope IN ('librarian', 'structured-contributor'));
CREATE TRIGGER IF NOT EXISTS connector_intent_immutable
BEFORE UPDATE OF intent_id, intent_hash, owner_id, request_json, client_id,
  redirect_uri, resource, scope, tools_json, boundaries_json, authorization_epoch,
  created_at, expires_at, grant_expires_at ON connector_consent_intents
FOR EACH ROW
BEGIN SELECT RAISE(ABORT, 'connector intent is immutable'); END;

DROP TRIGGER IF EXISTS connector_grant_immutable;
ALTER TABLE connector_grants DROP COLUMN scope;
ALTER TABLE connector_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'librarian' CHECK (scope IN ('librarian', 'structured-contributor'));
CREATE TRIGGER IF NOT EXISTS connector_grant_immutable
BEFORE UPDATE OF grant_id, intent_id, owner_id, client_id, redirect_uri, resource,
  scope, tools_json, boundaries_json, authorization_epoch, created_at, expires_at
  ON connector_grants
FOR EACH ROW
BEGIN SELECT RAISE(ABORT, 'connector grant is immutable'); END;
