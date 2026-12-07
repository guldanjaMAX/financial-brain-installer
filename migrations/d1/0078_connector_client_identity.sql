-- The displayed identity is immutable for this consent, including cached public
-- metadata. OAuth renewal is separate from the fixed reader capability profile.
ALTER TABLE connector_consent_intents ADD COLUMN client_identity_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE connector_grants ADD COLUMN client_identity_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE oauth_codes ADD COLUMN oauth_scope TEXT;
ALTER TABLE oauth_refresh_families ADD COLUMN oauth_scope TEXT;
CREATE TRIGGER IF NOT EXISTS connector_intent_identity_immutable
BEFORE UPDATE OF client_identity_json ON connector_consent_intents
BEGIN SELECT RAISE(ABORT, 'connector intent is immutable'); END;
CREATE TRIGGER IF NOT EXISTS connector_grant_identity_immutable
BEFORE UPDATE OF client_identity_json ON connector_grants
BEGIN SELECT RAISE(ABORT, 'connector grant is immutable'); END;
