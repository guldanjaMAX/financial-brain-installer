-- A bounded Gmail proof can carry a prefix across additive writes only when
-- its exact prior cut survived in D1. A consistent restore rolls the witness
-- back with the rows. Writes that can change an accepted proof erase it.
CREATE TABLE IF NOT EXISTS gmail_saved_proof_witness (
  source TEXT PRIMARY KEY,
  nonce TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS gmail_saved_proof_documents_bi BEFORE INSERT ON documents
WHEN EXISTS (SELECT 1 FROM documents d WHERE d.doc_uid=NEW.doc_uid AND length(d.content_hash)=64)
BEGIN
  DELETE FROM gmail_saved_proof_witness WHERE source IN (
    SELECT source FROM documents WHERE doc_uid=NEW.doc_uid
  );
END;

CREATE TRIGGER IF NOT EXISTS gmail_saved_proof_documents_au AFTER UPDATE ON documents
WHEN length(OLD.content_hash)=64 AND
  (OLD.content_hash IS NOT NEW.content_hash OR OLD.deleted_at IS NOT NEW.deleted_at OR
   OLD.meta IS NOT NEW.meta OR OLD.source IS NOT NEW.source OR
   OLD.source_id IS NOT NEW.source_id OR OLD.doc_uid IS NOT NEW.doc_uid)
BEGIN
  DELETE FROM gmail_saved_proof_witness WHERE source=OLD.source;
END;

CREATE TRIGGER IF NOT EXISTS gmail_saved_proof_documents_bd BEFORE DELETE ON documents
WHEN length(OLD.content_hash)=64
BEGIN
  DELETE FROM gmail_saved_proof_witness WHERE source=OLD.source;
END;

CREATE TRIGGER IF NOT EXISTS gmail_saved_proof_chunks_bi BEFORE INSERT ON chunks BEGIN
  DELETE FROM gmail_saved_proof_witness WHERE source IN (
    SELECT source FROM documents WHERE doc_uid=NEW.doc_uid AND length(content_hash)=64
  );
END;

CREATE TRIGGER IF NOT EXISTS gmail_saved_proof_chunks_au AFTER UPDATE OF doc_uid, chunk_ix, text ON chunks
WHEN OLD.doc_uid IS NOT NEW.doc_uid OR OLD.chunk_ix IS NOT NEW.chunk_ix OR OLD.text IS NOT NEW.text
BEGIN
  DELETE FROM gmail_saved_proof_witness WHERE source IN (
    SELECT source FROM documents WHERE doc_uid IN (OLD.doc_uid,NEW.doc_uid) AND length(content_hash)=64
  );
END;

CREATE TRIGGER IF NOT EXISTS gmail_saved_proof_chunks_bd BEFORE DELETE ON chunks BEGIN
  DELETE FROM gmail_saved_proof_witness WHERE source IN (
    SELECT source FROM documents WHERE doc_uid=OLD.doc_uid AND length(content_hash)=64
  );
END;

-- Key Gmail acceptance events by their receipt ID. Anonymous R2 events still
-- participate in the chronological read and are promoted only with exact proof.
CREATE INDEX IF NOT EXISTS idx_source_events_receipt_run
ON source_events(source_name, event, (
  CASE WHEN event = 'ingest'
    THEN substr(detail, instr(detail, ' run_id=') + length(' run_id='))
    WHEN instr(detail, ':') > 0 THEN substr(detail, 1, instr(detail, ':') - 1)
    ELSE detail END
))
WHERE event IN ('ingest', 'gmail_omissions');
