/** Shared bounded body download and extraction for document providers. */

import "../ingest/formats.mjs";
import { canExtract, extract, extensionOf } from "../ingest/extract.mjs";
import { photoExtension, photoMime } from "../worker/src/lib/folder-photo-format.js";
import { textQuality } from "../ingest/quality.mjs";
import { providerBytes } from "./provider-sync.mjs";

export const PROVIDER_FILE_MAX_BYTES = 8 * 1024 * 1024;
export const PROVIDER_EXTRACTED_TEXT_MAX_BYTES = 8 * 1024 * 1024;

const safeName = (value) => {
  const last = String(value || "document").replace(/\\/g, "/").split("/").at(-1) || "document";
  return last.replace(/[\0\r\n]/g, " ").slice(0, 240);
};

export function canExtractProviderFile(name, { photos = false } = {}) {
  const file = safeName(name);
  return canExtract(file) && (photos || !photoMime(extensionOf(file)));
}

export async function extractProviderFile(bytes, name, { provider, mime, ocr, ocrDocument } = {}) {
  const fileName = safeName(name) + photoExtension(mime);
  if (!canExtractProviderFile(fileName, { photos: provider === "microsoft" && Boolean(ocrDocument) })) {
    return { ok: false, permanent: true, code: "unsupported_file_type", reason: `${fileName} has no installed extractor` };
  }
  const got = await extract(Buffer.from(bytes), fileName, { ocr, ocrDocument });
  if (!got?.text?.trim()) {
    return {
      ok: false, permanent: true,
      code: got.code?.startsWith("photo_") ? got.code : got?.unsupported ? "unsupported_file_type" : "unreadable_file",
      reason: String(got?.error || `${fileName} contains no readable text`).slice(0, 240),
    };
  }
  const content = got.text.trim();
  const extractedBytes = Buffer.byteLength(content, "utf8");
  if (extractedBytes > PROVIDER_EXTRACTED_TEXT_MAX_BYTES) {
    return {
      ok: false, permanent: true, code: "extracted_text_too_large",
      reason: `${fileName} expands beyond the ${PROVIDER_EXTRACTED_TEXT_MAX_BYTES} byte extracted-text limit`,
    };
  }
  // Container extractors name truncation and unreadable members explicitly.
  // Dropping this bit here let OneDrive and Dropbox advance their cursors after
  // indexing only the first 5,000 spreadsheet rows. A provider file is either
  // complete or a retryable, owner-visible coverage gap.
  // A PDF whose scanned pages are named in its text is not such a silent cut.
  if (got.incomplete === true && got.observation?.text_reliable !== true) {
    return {
      ok: false, permanent: true, code: "incomplete_extraction",
      reason: String(got.note || `${fileName} could only be extracted partially`).slice(0, 240),
    };
  }
  const quality = textQuality(content);
  if (!quality.ok) {
    return {
      ok: false, permanent: true, code: "low_quality_text",
      reason: String(quality.reason || `${fileName} did not contain useful text`).slice(0, 240),
      metrics: quality.metrics,
    };
  }
  return {
    ok: true,
    content,
    ...(got.photo_original ? { photo_original: got.photo_original, ocrPageRequestIds:got.ocr_page_request_ids } : {}),
    provenance: {
      extraction_method: got.how || "native",
      text_source: got.provenance?.text_source || "native",
      text_reliable: got.provenance?.text_reliable !== false,
      ...(got.photo_original ? { ocr: got.provenance } : {}),
      original_bytes: bytes.byteLength,
      extracted_text_bytes: extractedBytes,
      ...(got.note ? { extraction_note: String(got.note).slice(0, 500) } : {}),
      provider,
    },
  };
}

export async function downloadProviderFile({
  provider,
  url,
  accessToken,
  fetchImpl = fetch,
  name,
  mime, ocr, ocrDocument,
  method = "GET",
  headers = {},
  body = undefined,
  maxAttempts,
} = {}) {
  const { data, response } = await providerBytes(provider, url, {
    accessToken, fetchImpl, method, headers, body, maxAttempts,
    maxResponseBytes: PROVIDER_FILE_MAX_BYTES,
  });
  return {
    ...await extractProviderFile(data, name, { provider, mime, ocr, ocrDocument }),
    response_media_type: response.headers?.get?.("content-type") || null,
  };
}
