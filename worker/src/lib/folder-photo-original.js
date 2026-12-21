import { decodeUploadBase64 } from "./upload-extract.js";
import { FOLDER_PHOTO_MAX_BYTES, FOLDER_SCAN_MAX_BYTES, photoExtension, photoMime, photoMatchesType } from "./folder-photo-format.js";

const PART_CHARS = 512 * 1024;

// Decode in aligned blocks so the canonical base64 check never allocates
// a full phone photo's worth of intermediate JS characters or numbers.
export function decodePhoto(encoded, maxBytes) {
  if (typeof encoded !== "string" || !encoded.length || encoded.length % 4 ||
      encoded !== encoded.trim() || encoded.slice(0,-2).includes("=")) return null;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const size = encoded.length/4*3-padding;
  if (size > maxBytes) throw Object.assign(new Error("Photo too large"), { too_large: true });
  const bytes = new Uint8Array(size);
  const block = 32 * 1024;
  for (let start=0; start<encoded.length; start+=block) {
    const part = encoded.slice(start,start+block);
    if (part !== part.trim()) return null;
    bytes.set(decodeUploadBase64(part,{maxBytes:block}),start/4*3);
  }
  return bytes;
}

export async function validateFolderPhoto(original, envelope) {
  if (envelope.text_source !== "ocr" || envelope.text_reliable !== false ||
      !/^[a-f0-9]{64}$/.test(original?.sha256) || envelope.metadata?.ocr?.original_binary_sha256 !== original.sha256) return false;
  if (Object.hasOwn(original,"reference")) {
    // Only the authenticated source reader saw these bytes. Bind its
    // attestation to this exact document, never a path supplied separately.
    const {source_id,size_bytes} = original.reference || {};
    const {metadata:meta,source_original_receipt:receipt} = envelope;
    if (Object.hasOwn(original,"content_base64") || typeof source_id !== "string" || !source_id.trim() ||
        source_id !== (meta.part_of ?? envelope.source_id) || meta.extracted_as !== "photo" ||
        !Number.isSafeInteger(size_bytes) || size_bytes <= FOLDER_PHOTO_MAX_BYTES || size_bytes > FOLDER_SCAN_MAX_BYTES ||
        size_bytes !== meta.ocr.original_byte_count || original.media_type !== meta.ocr.original_media_type ||
        !photoExtension(original.media_type)) return false;
    if (meta.part_of != null && (!Number.isSafeInteger(meta.part) || !Number.isSafeInteger(meta.part_count) ||
        meta.part_count < 2 || meta.part < 1 || meta.part > meta.part_count ||
        envelope.source_id !== `${source_id}#part${meta.part}of${meta.part_count}`)) return false;
    if (meta.platform === "drive") {
      const ext = photoExtension(meta.mime) || sourceExtension(envelope.title);
      return meta.drive_id === source_id && photoMime(ext) === original.media_type;
    }
    return envelope.uri === source_id && meta.bytes === size_bytes && photoMime(sourceExtension(source_id)) === original.media_type &&
      (receipt ? receipt.original_content_sha256 === original.sha256 && receipt.original_byte_count === size_bytes
        : meta.source_original_binding_reason === "source_locator_not_nfc" && source_id !== source_id.normalize("NFC"));
  }
  let bytes;
  try { bytes = decodePhoto(original.content_base64,FOLDER_PHOTO_MAX_BYTES); }
  catch { return false; }
  if (!bytes || !photoMatchesType(bytes,original.media_type)) return false;
  const digest = await crypto.subtle.digest("SHA-256",bytes);
  return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2,"0")).join("") === original.sha256;
}

const sourceExtension = name => String(name).slice(String(name).lastIndexOf(".")).toLowerCase();

// All parts and their readback share a D1 transaction. A competing revision,
// tombstone or interrupted request cannot publish a mixture of two originals.
export async function retainFolderPhoto(db, uid, original, { verifyBytes = false } = {}) {
  const {sha256,media_type,content_base64} = original;
  const live = "doc_uid=? AND deleted_at IS NULL AND content_hash NOT LIKE 'pending:%' AND json_extract(meta,'$.ocr.original_binary_sha256')=?";
  if (original.reference) {
    // The document already stores the locator and OCR receipt together.
    // Confirm the live revision before acknowledging it to the connector.
    const row = await db.prepare(`SELECT 1 AS confirmed FROM documents WHERE ${live}
      AND COALESCE(json_extract(meta,'$.part_of'),source_id)=?
      AND json_extract(meta,'$.ocr.original_byte_count')=?
      AND json_extract(meta,'$.ocr.original_media_type')=?`)
      .bind(uid,sha256,original.reference.source_id,original.reference.size_bytes,media_type).first();
    return row?.confirmed === 1;
  }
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
  if (result.at(-1)?.results?.[0]?.confirmed !== 1) return false;
  if (!verifyBytes) return true;
  // Keep owner-save readback exact without loading a second full-size image.
  // Up to three 512 KiB rows per read, in the same live revision.
  for (let i=0; i<parts; i+=3) {
    const page = await db.prepare(`SELECT part,content_base64 FROM folder_photo_originals
      WHERE doc_uid=? AND sha256=? AND media_type=? AND part>=? AND part<?
      AND EXISTS(SELECT 1 FROM documents WHERE ${live}) ORDER BY part`)
      .bind(uid,sha256,media_type,i,i+3,uid,sha256).all();
    if (page?.success === false || page?.results?.length !== Math.min(3,parts-i)) return false;
    for (const [index,row] of page.results.entries()) {
      const start = (i+index)*PART_CHARS;
      if (row.part !== i+index || row.content_base64 !== content_base64.slice(start,start+PART_CHARS)) return false;
    }
  }
  return true;
}
