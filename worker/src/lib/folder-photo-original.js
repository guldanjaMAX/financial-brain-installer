import { decodeUploadBase64 } from "./upload-extract.js";
import { FOLDER_PHOTO_MAX_BYTES, photoMatchesType } from "./folder-photo-format.js";

const PART_CHARS = 512 * 1024;

export async function validateFolderPhoto(original, envelope) {
  if (envelope.text_source !== "ocr" || envelope.text_reliable !== false ||
      !/^[a-f0-9]{64}$/.test(original?.sha256) || envelope.metadata?.ocr?.original_binary_sha256 !== original.sha256) return false;
  const encoded=original.content_base64;
  if (typeof encoded !== "string" || !encoded.length || encoded.length > 4*Math.ceil(FOLDER_PHOTO_MAX_BYTES/3) ||
      encoded.length % 4 || encoded.slice(0,-2).includes("=")) return false;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array(encoded.length/4*3-padding);
  if (bytes.length > FOLDER_PHOTO_MAX_BYTES) return false;
  for (let start=0; start<encoded.length; start+=PART_CHARS) {
    bytes.set(decodeUploadBase64(encoded.slice(start,start+PART_CHARS),{maxBytes:PART_CHARS}),start/4*3);
  }
  if (!photoMatchesType(bytes,original.media_type)) return false;
  const digest = await crypto.subtle.digest("SHA-256",bytes);
  return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2,"0")).join("") === original.sha256;
}

// All parts and their readback share a D1 transaction. A competing revision,
// tombstone or interrupted request cannot publish a mixture of two originals.
export async function retainFolderPhoto(db, uid, original) {
  const {sha256,media_type,content_base64} = original;
  const live = "doc_uid=? AND deleted_at IS NULL AND content_hash NOT LIKE 'pending:%' AND json_extract(meta,'$.ocr.original_binary_sha256')=?";
  const insert = db.prepare(`INSERT OR REPLACE INTO folder_photo_originals(doc_uid,sha256,media_type,part,content_base64)
    SELECT doc_uid,?,?,?,? FROM documents WHERE ${live}`);
  const statements = [];
  for (let start=0; start<content_base64.length; start+=PART_CHARS) {
    statements.push(insert.bind(sha256,media_type,statements.length,content_base64.slice(start,start+PART_CHARS),uid,sha256));
  }
  const parts = statements.length;
  statements.push(db.prepare(`SELECT 1 AS confirmed FROM folder_photo_originals WHERE doc_uid=? AND sha256=? AND media_type=?
    AND EXISTS(SELECT 1 FROM documents WHERE ${live}) GROUP BY doc_uid
    HAVING COUNT(*)=? AND MIN(part)=0 AND MAX(part)=? AND SUM(length(content_base64))=?`)
    .bind(uid,sha256,media_type,uid,sha256,parts,parts-1,content_base64.length));
  const result = await db.batch(statements);
  return result.at(-1)?.results?.[0]?.confirmed === 1;
}
