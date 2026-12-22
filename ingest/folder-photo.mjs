import { ocrSpendHoldError } from "./ocr-spend.mjs";
import { createHash } from "node:crypto";
import { FOLDER_PHOTO_MAX_BYTES, FOLDER_SCAN_MAX_BYTES, photoMatchesType } from "../worker/src/lib/folder-photo-format.js";
// The owner-save extractor owns signature validation, the transcription prompt,
// replay identity and OCR provenance. Its private request is sent to this
// owner's Worker using the same authenticated transport as a scanned PDF.
export function folderPhotoReader({ base, adminKey, model, httpImpl, assertOwned, maxPages = 40 }) {
  async function transcribe(extractOwnerUpload, bytes, mediaType, identity) {
    let result;
    try {
      result = await extractOwnerUpload({ OCR_MODEL: model }, {
        bytes, mediaType, ...identity,
        handleOcrImpl: async (_env, request) => {
          assertOwned?.();
          return httpImpl(base + "/api/admin/brain/ocr", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
            body: await request.text(),
          }, { timeoutMs: 60_000, what: "the private photo scan" });
        },
      });
    } catch (error) {
      if (["upload_media_mismatch", "unreadable_upload", "upload_too_large"].includes(error.code)) {
        return { error: "The photo could not be read (" + error.code + ")", code: "photo_unreadable" };
      }
      if (error.code === "owner_upload_ocr_spend_cap") {
        throw ocrSpendHoldError();
      }
      // A provider or transport failure must never settle the file or cursor.
      // Only a scan that gave no answer in its time says so by name: Drive keeps
      // that photo as a retry and goes on. A lost connection still stops the run.
      throw Object.assign(error, { fatal: true, retryable: true, system_evidence: true,
        ...(error.transport === "timeout" ? { photo_scan_timeout: true } : {}) });
    }
    return result;
  }
  return async (input, mediaType, identity = {}) => {
    if (input.byteLength > FOLDER_SCAN_MAX_BYTES) return {error:"Photo exceeds the 40 MiB folder download limit",code:"photo_too_large"};
    if (!photoMatchesType(input,mediaType)) return {error:"The photo does not match its file type",code:"photo_unreadable"};
    const byReference = input.byteLength > FOLDER_PHOTO_MAX_BYTES;
    if (byReference && !identity.sourceItemId?.trim()) return {error:"Photo has no source locator",code:"photo_unreadable"};
    const {extractOwnerUpload,OWNER_IMAGE_UPLOAD_MAX_BYTES} = await import("../worker/src/lib/upload-extract.js");
    const direct = ["image/png","image/jpeg"].includes(mediaType) && input.byteLength <= OWNER_IMAGE_UPLOAD_MAX_BYTES;
    const converted = direct ? {pages:[input]} : await (await import("./photo-pages.mjs"))
      .photoPages(input,mediaType,maxPages,OWNER_IMAGE_UPLOAD_MAX_BYTES);
    if (converted.error) return converted;
    const sha256 = createHash("sha256").update(input).digest("hex");
    const texts = [], ids = [];
    for (const [index,page] of converted.pages.entries()) {
      const pageIdentity = direct ? identity : {...identity,sourceItemId:JSON.stringify([identity.sourceItemId,sha256,index+1])};
      const result = await transcribe(extractOwnerUpload,page,direct ? mediaType : "image/jpeg",pageIdentity);
      if (result.error) return result;
      texts.push(result.content);
      ids.push(result.ocrRequestId);
    }
    return {
      text:texts.join("\n\n"),
      provenance:{text_source:"ocr",text_reliable:false,pages_read:texts.length,pages_total:texts.length,original_binary_sha256:sha256,
        ...(byReference ? {original_byte_count:input.byteLength,original_media_type:mediaType} : {})},
      ocr_page_request_ids:ids,
      photo_original:{media_type:mediaType,sha256,...(byReference
        ? {reference:{source_id:identity.sourceItemId,size_bytes:input.byteLength}}
        : {content_base64:Buffer.from(input).toString("base64")})},
    };
  };
}
