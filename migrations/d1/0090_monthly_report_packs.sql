-- Pack revisions include the native bytes and locations used to read them.
-- Active scope is an exact registered folder source, one company per source.
CREATE TABLE IF NOT EXISTS qbd_monthly_report_revisions (
  source TEXT NOT NULL REFERENCES sources(name) ON DELETE CASCADE,
  company_id TEXT NOT NULL,
  company_name TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  digest TEXT NOT NULL UNIQUE,
  pack_json TEXT NOT NULL CHECK (json_valid(pack_json)),
  PRIMARY KEY (scope_key, revision)
);
CREATE INDEX IF NOT EXISTS qbd_monthly_report_source ON qbd_monthly_report_revisions(source, company_id);
CREATE INDEX IF NOT EXISTS qbd_monthly_report_company ON qbd_monthly_report_revisions(company_id, source);

-- The current pointer is derived from accepted revision numbers. Inserting a
-- validated successor atomically changes it, including after a restore.
CREATE VIEW IF NOT EXISTS qbd_monthly_report_current AS
SELECT r.scope_key,r.digest FROM qbd_monthly_report_revisions r
 WHERE r.revision=(SELECT MAX(v.revision) FROM qbd_monthly_report_revisions v WHERE v.scope_key=r.scope_key);
