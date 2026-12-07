-- Enrollment is explicit; no source is enrolled by migration or by consent.
-- Cursor bytes/codec, binding and replay identities survive ownership changes.
CREATE TABLE IF NOT EXISTS refresh_sources (
  source TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  binding TEXT NOT NULL,
  cursor_format TEXT NOT NULL,
  bridge_version TEXT NOT NULL,
  cursor TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('cloud','laptop')),
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation > 0),
  lease_id TEXT,
  lease_actor TEXT CHECK(lease_actor IN ('cloud','laptop')),
  expires_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  next_cloud_at INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_success_at INTEGER,
  outcome TEXT NOT NULL DEFAULT 'enrolled'
);
CREATE TABLE IF NOT EXISTS refresh_items (
  source TEXT NOT NULL REFERENCES refresh_sources(source),
  item_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  revision_order INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  PRIMARY KEY(source,item_id)
);
-- One combined invocation reservation prevents split-isolate budget multiplication.
CREATE TABLE IF NOT EXISTS refresh_run_lock (
  id INTEGER PRIMARY KEY CHECK(id=1),
  lease_id TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO refresh_run_lock(id) VALUES(1);

-- This capability exists only inside a guarded atomic item transaction. It
-- prevents a resumed old laptop (or an old Worker request) bypassing enrollment.
CREATE TABLE IF NOT EXISTS refresh_commit_guard (
  source TEXT PRIMARY KEY REFERENCES refresh_sources(source),
  generation INTEGER NOT NULL,
  lease_id TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS refresh_fence_documents_insert
BEFORE INSERT ON documents
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_documents_update
BEFORE UPDATE ON documents
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER))) OR EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_documents_delete
BEFORE DELETE ON documents
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_chunks_insert
BEFORE INSERT ON chunks
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_chunks_update
BEFORE UPDATE ON chunks
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER))) OR EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_chunks_delete
BEFORE DELETE ON chunks
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.source
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_sources_insert
BEFORE INSERT ON sources
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_sources_update
BEFORE UPDATE ON sources
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER))) OR EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_sources_delete
BEFORE DELETE ON sources
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_source_events_insert
BEFORE INSERT ON source_events
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.source_name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_source_events_update
BEFORE UPDATE ON source_events
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.source_name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER))) OR EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=NEW.source_name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS refresh_fence_source_events_delete
BEFORE DELETE ON source_events
WHEN EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=OLD.source_name
      AND NOT EXISTS(SELECT 1 FROM refresh_commit_guard g WHERE g.source=r.source
        AND g.generation=r.generation AND g.lease_id=r.lease_id
        AND r.mode=r.lease_actor AND r.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT,'REFRESH_LEASE_REQUIRED');
END;
