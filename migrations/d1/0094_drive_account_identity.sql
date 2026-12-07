-- Identity comes from the granting user's Drive about.user.permissionId, never an email.
-- Leave legacy identities unknown; neither migration nor a new grant proves old ownership.
ALTER TABLE google_cloud_connections ADD COLUMN drive_account_id TEXT;
ALTER TABLE google_cloud_connections ADD COLUMN grant_generation INTEGER NOT NULL DEFAULT 0 CHECK(grant_generation >= 0);
ALTER TABLE google_cloud_connections ADD COLUMN connection_issue TEXT CHECK(connection_issue IN ('drive_account_mismatch','drive_identity_unverified'));
CREATE TABLE IF NOT EXISTS drive_source_accounts (
  source TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL CHECK(length(account_id) BETWEEN 1 AND 256),
  grant_generation INTEGER NOT NULL CHECK(grant_generation > 0)
);
-- Disconnecting or re-enrolling must never relabel retained Drive checkpoints.
CREATE TRIGGER IF NOT EXISTS drive_source_account_immutable BEFORE UPDATE OF source,account_id ON drive_source_accounts
WHEN OLD.source <> NEW.source OR OLD.account_id <> NEW.account_id
BEGIN
  SELECT RAISE(ABORT,'DRIVE_ACCOUNT_IMMUTABLE');
END;
