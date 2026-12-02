-- One refresh exchange per owner connection across Worker isolates.
-- Credentials remain exclusively in the consent row's authenticated ciphertext.
CREATE TABLE IF NOT EXISTS google_cloud_refresh_leases (
  tenant_id TEXT PRIMARY KEY REFERENCES google_cloud_connections(tenant_id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
