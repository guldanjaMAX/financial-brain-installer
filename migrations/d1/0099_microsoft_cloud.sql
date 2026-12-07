-- Independent owner Microsoft grant, using the Google sealed-token custody model.
CREATE TABLE IF NOT EXISTS microsoft_cloud_connections (
 tenant_id TEXT PRIMARY KEY CHECK(tenant_id='primary'),
 state_hash TEXT NOT NULL, browser_hash TEXT NOT NULL, verifier_sealed TEXT,
 expires_at INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0 CHECK(claimed IN(0,1)),
 redirect_uri TEXT NOT NULL, client_id TEXT NOT NULL, token_sealed TEXT, scopes TEXT,
 connected_at INTEGER, account_id TEXT, last_error TEXT
);
CREATE TABLE IF NOT EXISTS microsoft_cloud_refresh_leases (
 tenant_id TEXT PRIMARY KEY CHECK(tenant_id='primary'), lease_id TEXT NOT NULL, expires_at INTEGER NOT NULL
);
