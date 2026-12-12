-- Keep each D1 row well below the per-row limit, including large phone photos.
CREATE TABLE IF NOT EXISTS folder_photo_originals (
  doc_uid TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  media_type TEXT NOT NULL CHECK(media_type IN ('image/jpeg','image/png','image/heic','image/tiff')),
  part INTEGER NOT NULL CHECK(part>=0),
  content_base64 TEXT NOT NULL CHECK(length(content_base64) BETWEEN 1 AND 524288),
  PRIMARY KEY(doc_uid,part)
);

CREATE TRIGGER IF NOT EXISTS folder_photo_original_delete AFTER DELETE ON documents BEGIN
  DELETE FROM folder_photo_originals WHERE doc_uid=OLD.doc_uid;
END;
CREATE TRIGGER IF NOT EXISTS folder_photo_original_revision AFTER UPDATE OF content_hash,meta,deleted_at ON documents
WHEN NEW.deleted_at IS NOT NULL OR NEW.content_hash NOT LIKE 'pending:%' BEGIN
  DELETE FROM folder_photo_originals WHERE doc_uid=NEW.doc_uid AND
    (NEW.deleted_at IS NOT NULL OR sha256 IS NOT json_extract(NEW.meta,'$.ocr.original_binary_sha256'));
END;
