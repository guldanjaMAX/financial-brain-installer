-- Apply to the primary D1 and, separately, the protected audit spool D1.
-- No owner content or credentials belong in either database's audit tables.
CREATE TABLE IF NOT EXISTS security_audit_head (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  sequence INTEGER NOT NULL,
  event_hash TEXT NOT NULL,
  log_id TEXT,
  stream TEXT
);
INSERT OR IGNORE INTO security_audit_head VALUES (1, 0, printf('%064d', 0), NULL, NULL);

CREATE TABLE IF NOT EXISTS security_audit_events (
  sequence INTEGER PRIMARY KEY CHECK (sequence > 0),
  event_id TEXT NOT NULL UNIQUE,
  log_id TEXT NOT NULL,
  stream TEXT NOT NULL CHECK (stream IN ('primary', 'spool')),
  previous_hash TEXT NOT NULL CHECK (length(previous_hash) = 64),
  event_hash TEXT NOT NULL CHECK (length(event_hash) = 64),
  event_json TEXT NOT NULL CHECK (json_valid(event_json) AND length(event_json) <= 2048)
);

CREATE TABLE IF NOT EXISTS security_audit_checkpoints (
  sequence INTEGER PRIMARY KEY REFERENCES security_audit_events(sequence),
  checkpoint_json TEXT NOT NULL CHECK (json_valid(checkpoint_json))
);

-- Optimistic appenders compute a candidate hash outside the transaction.
-- A stale head aborts the ENTIRE batch, including every security mutation.
-- This transaction-local claim guards LIVE appends. Historical event INSERTs
-- during recovery must not advance or conflict with the restored signed head.
CREATE TABLE IF NOT EXISTS security_audit_append_guard (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  sequence INTEGER NOT NULL,
  previous_hash TEXT NOT NULL,
  log_id TEXT NOT NULL,
  stream TEXT NOT NULL
);
-- Keep this guard free of CASE/END: the installer splitter must retain the
-- complete trigger as one restartable statement. The WHERE guard still aborts
-- the entire D1 batch when the authenticated head has changed.
CREATE TRIGGER IF NOT EXISTS security_audit_order BEFORE INSERT ON security_audit_append_guard
BEGIN
  SELECT RAISE(ABORT, 'audit_chain_conflict') WHERE NOT EXISTS (
    SELECT 1 FROM security_audit_head
     WHERE singleton = 1 AND sequence = NEW.sequence - 1
       AND event_hash = NEW.previous_hash
       AND (log_id IS NULL OR log_id = NEW.log_id)
       AND (stream IS NULL OR stream = NEW.stream)
  );
END;

-- Acknowledgements never remove the original authenticated spool records.
CREATE TABLE IF NOT EXISTS security_audit_spool_deliveries (
  event_id TEXT PRIMARY KEY REFERENCES security_audit_events(event_id),
  primary_sequence INTEGER NOT NULL,
  primary_hash TEXT NOT NULL
);
