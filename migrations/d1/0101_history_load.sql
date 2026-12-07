-- Managed laptop baseline obligations survive process death, lease expiry and
-- history expiry. No token or message content belongs in this ledger.
CREATE TABLE IF NOT EXISTS refresh_history_loads (
  source TEXT PRIMARY KEY NOT NULL REFERENCES refresh_sources(source),
  job_id TEXT NOT NULL UNIQUE,
  started_at INTEGER NOT NULL,
  binding TEXT NOT NULL,
  baseline_done INTEGER NOT NULL DEFAULT 0 CHECK(baseline_done IN (0,1)),
  catchup_done INTEGER NOT NULL DEFAULT 0 CHECK(catchup_done IN (0,1)),
  promote_cursor TEXT,
  promote_from_generation INTEGER,
  promoted_generation INTEGER,
  cloud_cursor TEXT
);
CREATE TABLE IF NOT EXISTS refresh_history_items (
  source TEXT NOT NULL REFERENCES refresh_sources(source),
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','loaded','excluded','blocked')),
  content_hash TEXT,
  expected_chunks INTEGER,
  obligation TEXT,
  PRIMARY KEY(source,item_id)
);
CREATE INDEX IF NOT EXISTS refresh_history_pending ON refresh_history_items(source,state,epoch);
CREATE TABLE IF NOT EXISTS refresh_history_pages (
  source TEXT NOT NULL REFERENCES refresh_sources(source),
  epoch INTEGER NOT NULL,
  phase TEXT NOT NULL,
  page_key TEXT NOT NULL,
  PRIMARY KEY(source,epoch,phase,page_key)
);
