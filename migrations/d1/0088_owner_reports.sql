-- Owner report recipes are control-plane records, never corpus documents.
-- No ingest, retrieval, model, cron or source-agent path writes this table.
CREATE TABLE IF NOT EXISTS owner_report_versions (
  tenant_id TEXT NOT NULL DEFAULT 'primary' CHECK (tenant_id = 'primary'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  version INTEGER NOT NULL CHECK (version > 0),
  action TEXT NOT NULL CHECK (action IN ('save', 'update', 'delete')),
  recipe_json TEXT CHECK (recipe_json IS NULL OR (json_valid(recipe_json) AND length(CAST(recipe_json AS BLOB)) <= 24000)),
  request_id TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, name, version),
  CHECK ((action = 'delete' AND recipe_json IS NULL) OR (action <> 'delete' AND recipe_json IS NOT NULL))
);
CREATE TRIGGER IF NOT EXISTS owner_report_versions_no_update
BEFORE UPDATE ON owner_report_versions BEGIN
  SELECT RAISE(ABORT, 'owner reports are append-only');
END;
CREATE TRIGGER IF NOT EXISTS owner_report_versions_no_delete
BEFORE DELETE ON owner_report_versions BEGIN
  SELECT RAISE(ABORT, 'owner reports are append-only');
END;
