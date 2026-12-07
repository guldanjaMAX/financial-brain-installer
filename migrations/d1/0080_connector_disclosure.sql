-- Offline connector candidate. One immutable boundary/allowance per grant epoch.
-- The owner consent lifecycle must supply the grant and epoch before activation.
CREATE TABLE IF NOT EXISTS connector_disclosure_usage (
  grant_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch > 0),
  boundary_digest TEXT NOT NULL CHECK(length(boundary_digest) = 64),
  max_chars INTEGER NOT NULL CHECK(max_chars BETWEEN 1 AND 1000000),
  used_chars INTEGER NOT NULL DEFAULT 0 CHECK(used_chars BETWEEN 0 AND max_chars),
  PRIMARY KEY(grant_id, epoch)
);
