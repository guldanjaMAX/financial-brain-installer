-- Original files for explicitly requested owner saves. No ledger schema changes.
-- Each image is bounded to 512 KiB decoded by the shared save contract.
CREATE TABLE IF NOT EXISTS owner_saved_images (
 doc_uid TEXT PRIMARY KEY,
 media_type TEXT NOT NULL CHECK(media_type IN ('image/png','image/jpeg')),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),
 content_base64 TEXT NOT NULL CHECK(length(content_base64)<=699052),
 recorded_at TEXT NOT NULL
);

-- An owner deletion removes the retained original in the same transaction.
CREATE TRIGGER IF NOT EXISTS owner_saved_image_delete
AFTER DELETE ON documents BEGIN
 DELETE FROM owner_saved_images WHERE doc_uid=OLD.doc_uid;
END;
CREATE TRIGGER IF NOT EXISTS owner_saved_image_tombstone
AFTER UPDATE OF deleted_at ON documents WHEN NEW.deleted_at IS NOT NULL BEGIN
 DELETE FROM owner_saved_images WHERE doc_uid=NEW.doc_uid;
END;
