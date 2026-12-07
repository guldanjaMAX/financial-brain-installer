-- Schema 95's marker does not install the optional legacy ordering index.
-- Install it for existing and fresh Brains without changing the exact witness.
-- Match the fallback date, both ties and the live Google-source predicate.
CREATE INDEX IF NOT EXISTS idx_documents_answer_selfcheck_newest
  ON documents (coalesce(document_date,ingested_at) DESC, ingested_at DESC, doc_uid)
  WHERE deleted_at IS NULL AND source IN ('gmail','drive');

-- Each row covers work reserved before the managed Drive feed can pass an
-- event. Provider work, retained-family reviews and delays survive leases.
CREATE TABLE IF NOT EXISTS drive_folder_work (
  source TEXT NOT NULL REFERENCES refresh_sources(source),
  binding TEXT NOT NULL,
  event_position INTEGER NOT NULL,
  event_token TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('folder','history','file')),
  item_id TEXT NOT NULL,
  page TEXT,
  eligible_at INTEGER NOT NULL,
  turn INTEGER NOT NULL,
  issue TEXT,
  PRIMARY KEY(source,binding,kind,item_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS drive_folder_work_due
  ON drive_folder_work(source,binding,eligible_at,turn,kind,item_id);
CREATE INDEX IF NOT EXISTS drive_folder_work_issues
  ON drive_folder_work(source,binding) WHERE issue IS NOT NULL;
