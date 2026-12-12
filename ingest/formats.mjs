/**
 * PDF, Word, Excel and PowerPoint.
 *
 * Kept out of extract.mjs so the zero-dependency core stays honest: importing
 * THIS module is what pulls in unpdf, fflate and the spreadsheet reader.
 *
 * THE FAILURE THIS MODULE EXISTS TO PREVENT
 *
 * A scanned PDF has no text layer. Every extractor "succeeds" on one and returns
 * an empty string. Indexed as-is, the brain then holds a document it can say
 * nothing about, and reports a corpus count that includes it. The client asks
 * about their contract, gets nothing, and concludes the brain is broken — when
 * in fact it was never given the contract at all.
 *
 * Measured on a random sample of 70 PDFs from a real 4,458-file corpus:
 *   79%  usable text layer
 *    7%  under 100 chars per page (scans with stray OCR or form labels)
 *   14%  zero text (pure scans)
 * Text-bearing PDFs averaged 1,600 to 2,000 characters per page, so the gap
 * between the two populations is an order of magnitude, not a judgement call.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { strFromU8 } from "fflate";
import * as XLSX from "@e965/xlsx";
import PostalMime from "postal-mime";
import { extractZipEntries, validateZipArchive } from "./archive.mjs";
import { photoMime, folderPhotoExtensions } from "../worker/src/lib/folder-photo-format.js";
import { leadingReportCompany, register, renderTableResult } from "./extract.mjs";
import { splitMbox } from "./mbox.mjs";
import { isPptxSemanticEntry, renderPptxEntries } from "./pptx.mjs";
import { stripMarkup, textQuality } from "./quality.mjs";

/**
 * Below this many characters per page, a PDF is a scan rather than a document.
 * Set an order of magnitude under the observed text-PDF floor so a genuinely
 * sparse document (a signature page, a cover sheet) is not misjudged.
 */
export const MIN_CHARS_PER_PAGE = 100;
export const PDF_PROCESS_TIMEOUT_MS = 120_000;
export const PDF_PROCESS_MAX_OUTPUT_BYTES = 96 * 1024 * 1024;

const PDF_CHILD_PATH = fileURLToPath(new URL("./pdf-child.mjs", import.meta.url));
const PDF_HANDSHAKE_MAX_BYTES = 4_096;

/**
 * A content-free observation of what the PDF parser directly established.
 *
 * This deliberately travels beside the legacy text/error result. Retrospective
 * assessment must not recover a page count or password state by parsing prose,
 * and callers must be able to discard extracted text without discarding those
 * facts. `page_count` is present only when the PDF parser itself returned it.
 */
function pdfOriginalObservation(state, {
  totalPages,
  reasonCode = null,
  textReliable = null,
  extractionComplete = null,
} = {}) {
  return {
    state,
    format: "pdf",
    ...(Number.isInteger(totalPages) && totalPages >= 1 && totalPages <= 10_000
      ? { page_count: totalPages, page_count_authoritative: true }
      : {}),
    ...(typeof textReliable === "boolean" ? { text_reliable: textReliable } : {}),
    ...(typeof extractionComplete === "boolean" ? { extraction_complete: extractionComplete } : {}),
    ...(reasonCode ? { reason_code: reasonCode } : {}),
  };
}

function pdfFailure(name = "unreadable") {
  const safeName = typeof name === "string" && name ? name.slice(0, 80) : "unreadable";
  if (/Password/i.test(safeName)) {
    return {
      text: null,
      error: "the PDF is password protected",
      observation: pdfOriginalObservation("password_protected", {
        reasonCode: "password_protected",
        extractionComplete: false,
      }),
    };
  }
  return {
    text: null,
    error: `the PDF could not be opened (${safeName})`,
    observation: pdfOriginalObservation("extraction_failed", {
      reasonCode: "extraction_failed",
      extractionComplete: false,
    }),
  };
}

function pdfResult(text, totalPages) {
  const body = text.trim();
  const perPage = totalPages ? body.length / totalPages : 0;
  return { body, totalPages, perPage };
}

function pdfSystemFailure(reason) {
  const error = new Error(`PDF parser is unavailable (${reason})`);
  error.name = "ExtractorSystemError";
  error.fatal = true;
  return error;
}

function pdfChildEnvironment(source = process.env) {
  const allowed = new Set([
    "path", "systemroot", "windir", "comspec", "pathext",
    "temp", "tmp", "tmpdir", "lang", "lc_all", "lc_ctype", "tz",
  ]);
  const clean = {};
  for (const [key, value] of Object.entries(source)) {
    if (value != null && allowed.has(key.toLowerCase())) clean[key] = value;
  }
  return clean;
}

/**
 * Parse one PDF outside the ingest process.
 *
 * A process is created per document on purpose. Reuse would let leaked PDF.js
 * tasks accumulate again, and one malformed file could poison a later file.
 * Bytes travel over stdin, parser output is bounded, and the child receives a
 * small environment allowlist with no brain, Google, or Cloudflare credential.
 */
export async function pdfPassIsolated(buf, {
  childPath = PDF_CHILD_PATH,
  timeoutMs = PDF_PROCESS_TIMEOUT_MS,
  maxOutputBytes = PDF_PROCESS_MAX_OUTPUT_BYTES,
  // Page images are asked for, never assumed. The child only renders when the
  // document turns out to have no text layer, so the 79% of PDFs that read
  // normally pay nothing for a feature they do not use.
  withPageImages = 0,
  withPageText = false,
} = {}) {
  const bytes = Buffer.from(buf);
  const scriptPath = childPath instanceof URL ? fileURLToPath(childPath) : childPath;
  const args = [scriptPath];
  if (withPageImages) args.push(`--images=${withPageImages}`);
  if (withPageText) args.push('--page-text');

  return await new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer;
    let ready = false;
    let handshake = Buffer.alloc(0);
    let outputBytes = 0;
    const output = [];

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const finish = (result) => settle(resolve, result);
    const failSystem = (reason) => {
      child?.kill("SIGKILL");
      settle(reject, pdfSystemFailure(reason));
    };

    const appendResult = (chunk) => {
      if (!chunk.length || settled) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        child.kill("SIGKILL");
        finish({ text: null, error: "the PDF parser produced more text than the safe output limit" });
        return;
      }
      output.push(chunk);
    };

    try {
      child = spawn(process.execPath, args, {
        env: pdfChildEnvironment(),
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch (error) {
      failSystem(error?.name || "could not start");
      return;
    }

    child.once("error", (error) => {
      if (ready) finish(pdfFailure(error?.name || "parser process failed"));
      else failSystem(error?.name || "could not start");
    });
    child.stdin.on("error", () => {
      // A parser that exits early closes stdin. Its exit and JSON result carry
      // the useful classification; EPIPE must not become an installer crash.
    });
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      if (ready) {
        appendResult(chunk);
        return;
      }

      handshake = Buffer.concat([handshake, chunk]);
      const newline = handshake.indexOf(0x0a);
      if (newline < 0) {
        if (handshake.length > PDF_HANDSHAKE_MAX_BYTES) failSystem("invalid startup handshake");
        return;
      }

      let hello;
      try {
        hello = JSON.parse(handshake.subarray(0, newline).toString("utf8"));
      } catch {
        failSystem("invalid startup handshake");
        return;
      }
      if (hello?.type !== "ready" || hello?.version !== 1) {
        failSystem("invalid startup handshake");
        return;
      }

      ready = true;
      const remainder = handshake.subarray(newline + 1);
      handshake = Buffer.alloc(0);
      appendResult(remainder);
    });
    child.once("close", (code) => {
      if (settled) return;
      if (!ready) {
        failSystem("startup did not complete");
        return;
      }
      let message;
      try {
        message = JSON.parse(Buffer.concat(output).toString("utf8"));
      } catch {
        if (code === 0) failSystem("invalid result protocol");
        else finish(pdfFailure("parser process failed"));
        return;
      }
      if (code !== 0 || message?.ok === false) {
        finish(pdfFailure(message?.error_name || "parser process failed"));
      } else if (message?.ok === true) {
        if (typeof message.text !== "string" || !Number.isInteger(message.totalPages) || message.totalPages < 0) {
          failSystem("invalid result protocol");
        } else finish({
          ...pdfResult(message.text, message.totalPages),
          ...(withPageText ? { pages: message.pages } : {}),
          pageImages: Array.isArray(message.pageImages) ? message.pageImages : null,
          imageError: typeof message.imageError === "string" ? message.imageError : null,
        });
      } else failSystem("invalid result protocol");
    });

    timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (!ready) failSystem("startup timed out");
      else finish({
        text: null,
        error: `the PDF parser timed out after ${Math.ceil(timeoutMs / 1000)} seconds`,
        code: "pdf_timeout", retryable: true,
      });
    }, timeoutMs);
    timer.unref?.();
    child.stdin.end(bytes);
  });
}

/**
 * Read a scanned PDF page by page, then judge the result.
 *
 * `ocr(image, { page, totalPages })` returns `{ text }` for a page it read, or
 * `{ error }` for one it could not. A `fatal` error such as the spend cap, a
 * missing AI binding, or a failed Brain health probe is rethrown untouched.
 * An exhausted page timeout from a healthy Brain marks the document retryable
 * after the remaining rendered pages have been assessed. None of those is
 * evidence about this document and recording them as "unreadable" would write
 * a permanently wrong reason into the corpus.
 *
 * Returns null when OCR had nothing to work with, so the caller falls back to
 * the original refusal rather than to a new one that overstates what was tried.
 */
async function ocrPdf(ocr, r, scanned, ocrDocument) {
  const { assembleOcr } = await import("./ocr.mjs");
  const images = Array.isArray(r.pageImages) ? r.pageImages : [];
  const usable = images.filter(Boolean);
  if (!usable.length) {
    const why = r.imageError
      ? `its pages could not be rendered (${r.imageError})`
      : "its pages hold no image this can read, so there was nothing to send to OCR";
    return { text: null, error: `${scanned} OCR was attempted and ${why}.` };
  }

  const pages = [];
  let retryablePageFailures = 0;
  for (const image of images) {
    if (!image) {
      pages.push({ page: pages.length + 1, error: "this page holds no image, so there was nothing to read" });
      continue;
    }
    let got;
    try {
      got = await ocr(image, { page: image.page, totalPages: r.totalPages, ...ocrDocument });
    } catch (e) {
      if (e?.fatal === true) throw e;
      got = { error: String(e?.message || e).slice(0, 160) };
    }
    if (got?.retry_document === true) retryablePageFailures++;
    pages.push({
      page: image.page,
      text: got?.text,
      error: got?.error,
      reason_code: got?.reason_code,
      retry_document: got?.retry_document === true,
      ...(typeof got?.ocr_request_id === "string" ? { ocr_request_id: got.ocr_request_id } : {}),
    });
  }

  const verdict = assembleOcr(pages, { totalPages: r.totalPages, model: ocr.model });
  if (retryablePageFailures) {
    return {
      text: null,
      error: `${scanned} ${retryablePageFailures} page${retryablePageFailures === 1 ? " was" : "s were"} ` +
        "still slow after bounded retries. This document was skipped and will be checked again on the next pass.",
      code: "ocr_page_timeout",
      retryable: true,
    };
  }
  if (!verdict.ok) return { text: null, error: `${scanned} ${verdict.refusal}.` };
  // A configured OCR page ceiling is a cost boundary, not evidence that the
  // unrendered tail was blank. Keep the usable prefix, but name it as partial
  // in both the structured result and OCR provenance.
  const omittedPages = Math.max(0, r.totalPages - images.length);
  const incomplete = verdict.incomplete === true || omittedPages > 0;
  return {
    text: verdict.text,
    ocr_page_request_ids: pages
      .map((page) => page.ocr_request_id)
      .filter((requestId) => typeof requestId === "string"),
    note: omittedPages
      ? `${verdict.note}; ${omittedPages} page${omittedPages === 1 ? " was" : "s were"} not read because this document exceeds the configured OCR page limit`
      : verdict.note,
    provenance: omittedPages
      ? { ...verdict.provenance, text_source: "ocr_partial", pages_omitted: omittedPages }
      : verdict.provenance,
    ...(incomplete ? { incomplete: true } : {}),
  };
}

/**
 * PDF, with one retry on an empty result.
 *
 * WHY THE RETRY IS NOT PARANOIA
 *
 * Measured on this machine, 2026-08-17: a Google Drive folder streams files on
 * demand. A file not yet materialized locally took 1,183ms on first read and
 * 1ms on the second. During a bulk walk, PDFs in that state parsed as
 * structurally valid — correct page count, no error — and yielded ZERO text.
 * Read again moments later, byte-for-byte identical, the same file yielded
 * 4,372 characters.
 *
 * That is indistinguishable from a scanned document, and it is the difference
 * between "this needs OCR" and "your cloud drive had not downloaded it yet".
 * Getting it wrong at corpus scale means thousands of real documents recorded as
 * unreadable scans. One retry costs milliseconds on a file that is genuinely
 * empty and rescues one that was merely cold.
 */
export async function extractPdf(
  buf,
  { reread, onRereadAccepted, ocr, ocrDocument } = {},
  { pdfPassImpl = pdfPassIsolated } = {},
) {
  // Rendering is requested up front only when there is somewhere to send the
  // pixels. Without an OCR callback this is byte-for-byte the old behaviour,
  // which is the point: a PDF with a text layer must never pay for a feature
  // aimed at the ones without.
  const wantImages = typeof ocr === "function" ? (ocr.maxPages || 0) || 1_000_000 : 0;
  let r;
  try {
    r = await pdfPassImpl(buf, wantImages ? { withPageImages: wantImages } : undefined);
  } catch (e) {
    if (e?.fatal === true) throw e;
    const name = e?.name || "";
    return pdfFailure(name || "unreadable");
  }
  if (r.text === null && r.error) {
    return r.observation
      ? r
      : {
          ...r,
          observation: pdfOriginalObservation("extraction_failed", {
            reasonCode: "extraction_failed",
            extractionComplete: false,
          }),
        };
  }

  if (!r.body.length && typeof reread === "function") {
    const fresh = await reread();
    if (fresh) {
      try {
        const again = await pdfPassImpl(fresh, wantImages ? { withPageImages: wantImages } : undefined);
        if (again.body && again.body.length) {
          // The caller's byte receipt must change only when this parse becomes
          // the result we actually retain. A changed reread that is empty or
          // throws is discarded, and OCR still consumes the first pass's page
          // images; binding that outcome to the discarded bytes would make the
          // raw-original receipt false.
          if (typeof onRereadAccepted === "function") onRereadAccepted(fresh);
          r = again;
        }
      } catch (e) {
        if (e?.fatal === true) throw e;
        // Keep the first result; a retry that throws proves nothing new.
      }
    }
  }

  if (!r.body.length) {
    // The refusal below is what this product said for its whole life, and it
    // stays the last word. OCR is an attempt to earn a better answer, never a
    // licence to invent one: if it produces nothing trustworthy, the document
    // is still reported rather than indexed with a guessed reading.
    const scanned = `no text layer: this is a scanned PDF (${r.totalPages} page${r.totalPages === 1 ? "" : "s"} of images).`;
    if (typeof ocr === "function") {
      const got = await ocrPdf(ocr, r, scanned, ocrDocument);
      if (got) {
        const hasOcrText = typeof got.text === "string" && got.text.trim().length > 0;
        // OCR is reliable only when the OCR result says that explicitly. Text
        // without that positive assertion is still useful evidence, but it is
        // partial evidence and must never be upgraded by mere presence.
        const state = hasOcrText && got.provenance?.text_reliable === true &&
            got.provenance?.text_source !== "ocr_partial"
          ? "ocr_reliable"
          : hasOcrText
            ? "ocr_partial"
            : "scan_only_ocr_needed";
        return {
          ...got,
          observation: pdfOriginalObservation(state, {
            totalPages: r.totalPages,
            reasonCode: state === "ocr_partial"
              ? "ocr_partial_review"
              : state === "scan_only_ocr_needed"
                ? got.code || "scan_only_ocr_needed"
                : "provenance_unassessed",
            textReliable: got.provenance?.text_reliable === true,
            extractionComplete: state === "ocr_reliable",
          }),
        };
      }
    }
    return {
      text: null,
      error: `${scanned} It needs OCR before it can be indexed.`,
      observation: pdfOriginalObservation("scan_only_ocr_needed", {
        totalPages: r.totalPages,
        reasonCode: "scan_only_ocr_needed",
        textReliable: false,
        extractionComplete: false,
      }),
    };
  }
  if (r.perPage < MIN_CHARS_PER_PAGE) {
    // Returned rather than refused. There IS text; there is just not much, and
    // saying so beats either silently indexing it or silently dropping it.
    return {
      text: r.body,
      note: `only ${Math.round(r.perPage)} characters per page, so this PDF is probably a scan and most of its content is not searchable`,
      incomplete: true,
      observation: pdfOriginalObservation("native_readable", {
        totalPages: r.totalPages,
        reasonCode: "provenance_unassessed",
        textReliable: false,
        extractionComplete: false,
      }),
    };
  }
  return {
    text: r.body,
    observation: pdfOriginalObservation("native_readable", {
      totalPages: r.totalPages,
      reasonCode: "provenance_unassessed",
      textReliable: true,
      extractionComplete: true,
    }),
  };
}

register(".pdf", extractPdf, "pdf", { binary: true });

/* -------------------------------------------------------- ooxml (zip based) */

function unzipText(buf, pick) {
  const { entries } = extractZipEntries(buf, {
    label: "Office archive",
    select: (name) => pick(name),
  });
  const out = [];
  for (const name of [...entries.keys()].sort()) out.push(strFromU8(entries.get(name)));
  return out;
}

/** OOXML is XML; the text lives in runs. Paragraph ends become newlines. */
function ooxmlToText(xml) {
  return stripMarkup(
    String(xml)
      .replace(/<\/w:p>/g, "\n")
      .replace(/<\/a:p>/g, "\n")
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br\/>/g, "\n")
  );
}

register(".docx", (buf) => {
  // Headers, footers, footnotes and endnotes are included deliberately: a
  // contract's effective date and its parties are very often in a header.
  const parts = unzipText(buf, (n) =>
    /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(n)
  );
  if (!parts.length) return { text: null, error: "no document body found inside the .docx" };
  return { text: parts.map(ooxmlToText).join("\n\n").replace(/\n{3,}/g, "\n\n").trim() };
}, "word", { binary: true });

register(".pptx", (buf) => {
  const { entries } = extractZipEntries(buf, {
    label: "Office archive",
    select: isPptxSemanticEntry,
  });
  const rendered = renderPptxEntries(entries, ooxmlToText);
  if (!rendered.slideCount) return { text: null, error: "no slides found inside the .pptx" };
  if (!rendered.text) return { text: null, error: "the .pptx has no readable slide text" };
  return { text: rendered.text };
}, "powerpoint", { binary: true });

/* ------------------------------------------------------------- spreadsheets */

/**
 * A spreadsheet is many tables, and a grid of bare numbers is unretrievable.
 * Each sheet is named and each row rendered as "Header: value", the same shape
 * the CSV path uses, so "what was the checking balance in March" can actually
 * match a row.
 */
function printedWorkbookCompany(sheet) {
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const headerRange = { s: range.s, e: { ...range.e, r: Math.min(range.e.r, range.s.r + 63) } };
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: true, range: headerRange });
  const header = leadingReportCompany(rows);
  if (!header) return null;
  const cell = sheet[XLSX.utils.encode_cell({ r: range.s.r + header.row, c: range.s.c + header.column })];
  return cell?.t === "s" && cell.f === undefined && cell.F === undefined ? header.name : null;
}

function readSpreadsheet(buf, { zipped = false, cellFormula = false, cellStyles = false } = {}) {
  // The spreadsheet reader owns workbook semantics, but its ZIP expansion is
  // not a safety boundary. Stream and account for the complete OOXML package
  // first so a workbook cannot allocate beyond the common archive limits.
  if (zipped) validateZipArchive(buf, { label: "Spreadsheet archive" });
  return XLSX.read(buf, { type: 'buffer', cellDates: true, cellFormula, cellStyles, cellHTML: false });
}

export function readReportSheet(buf) {
  const wb = readSpreadsheet(buf, { zipped: true, cellFormula: true, cellStyles: true });
  const [sheet] = wb.SheetNames;
  const ws = wb.Sheets[sheet];
  if (wb.SheetNames.length !== 1 || !ws?.['!ref'] || wb.Workbook?.Sheets?.[0]?.Hidden || ws['!merges']?.length ||
      ws['!rows']?.some(row => row?.hidden) || ws['!cols']?.some(column => column?.hidden) ||
      Object.values(ws).some(cell => cell && (cell.f !== undefined || cell.F !== undefined || cell.t === 'e'))) {
    throw new Error('the workbook must contain one visible sheet with verified values');
  }
  const { s, e } = XLSX.utils.decode_range(ws['!ref']);
  if (s.r !== 0 || s.c !== 0 || e.r >= 5000 || e.c > 2) throw new Error('unsupported report sheet range');
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true });
  return { sheet, rows };
}

function sheetsToText(buf, name, { zipped = false, readReportCompany = false } = {}) {
  const wb = readSpreadsheet(buf, { zipped, cellFormula: readReportCompany });
  const out = [];
  const companies = new Set();
  let truncated = 0;
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "", blankrows: false });
    if (!rows.length) continue;
    if (readReportCompany) companies.add(printedWorkbookCompany(ws));
    const rendered = renderTableResult(rows, {
      label: `Sheet: ${sheetName}${name ? ` (${name})` : ""}`,
    });
    if (rendered.text) out.push(rendered.text);
    truncated += rendered.omittedRows;
  }
  if (!out.length) return { text: null, error: "the workbook has no readable rows" };
  return {
    text: out.join("\n\n"),
    note: truncated ? `${truncated} row(s) beyond the per-sheet limit were not indexed` : undefined,
    ...(truncated ? { incomplete: true } : {}),
    ...(companies.size === 1 && !companies.has(null) ? { reportCompany: companies.values().next().value } : {}),
  };
}

for (const ext of [".xlsx", ".xlsm"]) {
  register(ext, (buf, { name, readReportCompany } = {}) =>
    sheetsToText(buf, name, { zipped: true, readReportCompany }), "spreadsheet", { binary: true });
}
register(".xls", (buf, { name } = {}) => sheetsToText(buf, name), "spreadsheet", { binary: true });

/* -------------------------------------------------------------------- email */

// Gmail already bounds the raw MIME message. Bound the extra PDF work as well:
// the owner-upload byte/text ceilings, shared isolated native parser, no OCR.
const EMAIL_PDF_MAX_BYTES = 8 * 1024 * 1024;
const EMAIL_PDF_MAX_TEXT_BYTES = 1_000_000;
const EMAIL_PDF_MAX_PARTS = 8;

async function emailPdfAttachments(parts) {
  const rendered = [], observations = [];
  let inputBytes = 0, textBytes = 0, pdfParts = 0, fullyRead = 0, incomplete = false;
  for (const [index, part] of parts.entries()) {
    if (part.mimeType?.toLowerCase() !== "application/pdf" && !/\.pdf$/i.test(part.filename || "")) continue;
    const observation = { part: index + 1, bytes: part.content?.byteLength || 0 };
    const label = `PDF attachment ${index + 1}: ${JSON.stringify((part.filename || "unnamed PDF").slice(0, 200))}`;
    const missing = (state, message) => {
      observation.state = state;
      incomplete = true;
      rendered.push(`[${label}: ${message}]`);
    };
    if (++pdfParts > EMAIL_PDF_MAX_PARTS) {
      missing("extraction_limit", "not read: the message reached the PDF attachment extraction limit. Upload this PDF separately.");
    } else if (observation.bytes > EMAIL_PDF_MAX_BYTES - inputBytes) {
      missing("size_limit", "not read: the message reached the PDF attachment size limit. Upload this PDF separately.");
    } else {
      inputBytes += observation.bytes;
      // PostalMime returns an ArrayBuffer for a PDF. Hash a view of its bytes.
      observation.sha256 = createHash("sha256").update(Buffer.from(part.content)).digest("hex");
      // Never forward the message's OCR options or recurse into attached mail.
      // The parser's fatal/system errors must still hold the Gmail retry open.
      const got = await extractPdf(part.content, {}, {
        pdfPassImpl: bytes => pdfPassIsolated(bytes, { timeoutMs: 15_000, maxOutputBytes: 2 * EMAIL_PDF_MAX_TEXT_BYTES }),
      });
      if (got.observation?.page_count) observation.page_count = got.observation.page_count;
      if (got.observation?.state === "scan_only_ocr_needed") {
        missing("no_text_layer", "no readable text layer. Upload a readable original; OCR was not run.");
      } else if (got.error || !got.text) {
        // Raw parser errors can carry private content. Persist only closed
        // states and fixed recovery wording, alongside the readable message.
        missing("unreadable", "could not be read. Upload a readable original; OCR was not run.");
      } else if (Buffer.byteLength(got.text, "utf8") > EMAIL_PDF_MAX_TEXT_BYTES - textBytes) {
        // Keep whole admitted attachment texts: truncating one before the
        // complete-document credential gate could hide a sensitive suffix.
        missing("extraction_limit", "not read: the message reached the PDF attachment extraction limit. Upload this PDF separately.");
      } else if (!textQuality(got.text).ok) {
        missing("unreadable", "the extracted text was not readable enough. Upload a readable original.");
      } else {
        textBytes += Buffer.byteLength(got.text, "utf8");
        observation.state = "native_readable";
        const partial = got.incomplete === true || got.observation?.text_reliable === false;
        incomplete ||= partial;
        if (!partial) fullyRead++;
        rendered.push(`[${label}: native text${partial ? "; sparse text, some content may be missing" : ""}]\n${got.text}`);
      }
    }
    observations.push(observation);
  }
  return { rendered, observations, incomplete, fullyRead };
}

/**
 * One RFC 822 message, read once, in one place.
 *
 * Replaces the hand-rolled .eml reader. Correspondence is where intent lives,
 * and the hand-rolled version could not decode RFC 2047 encoded subjects,
 * which is exactly where names and clients appear.
 *
 * Returns the rendered text AND the few headers a caller needs to give the
 * message an identity and a date of its own. The mbox path needs those, and a
 * second mail parser next to this one is how two parts of the product start
 * disagreeing about what a message says.
 */
export async function parseEmailMessage(buf, { checkAttachments = false } = {}) {
  const mail = await new PostalMime({ maxHeadersSize: 256 * 1024 }).parse(buf);
  if (checkAttachments && mail.attachments?.some(part =>
    part.rfc822DepthExceeded || (part.filename && part.content?.byteLength === 0))) {
    return { text: null, error: "the message had an unreadable attachment", code: "email_attachment_unreadable" };
  }
  if (checkAttachments && !mail.text && !mail.html && !mail.attachments?.length &&
      mail.headers?.some(header => header.key === "content-type" && /^multipart\//i.test(header.value))) {
    return { text: null, error: "the message had no readable MIME parts" };
  }
  const head = [
    mail.from ? `From: ${mail.from.name || ""} <${mail.from.address || ""}>`.trim() : null,
    mail.to?.length ? `To: ${mail.to.map((a) => a.address).join(", ")}` : null,
    mail.cc?.length ? `Cc: ${mail.cc.map((a) => a.address).join(", ")}` : null,
    mail.date ? `Date: ${mail.date}` : null,
    mail.subject ? `Subject: ${mail.subject}` : null,
  ].filter(Boolean);
  const body = (mail.text || (mail.html ? stripMarkup(mail.html) : "") || "").trim();
  if (!head.length && !body) return { text: null, error: "the message had no readable headers or body" };
  const names = (mail.attachments || []).map((a) => a.filename).filter(Boolean);
  if (names.length) head.push(`Attachments: ${names.join(", ")}`);
  // Only Gmail opts in through checkAttachments. Other email/archive readers
  // keep their existing behavior. Parts share their parent message's citation
  // and privacy gate; ordinal plus byte hash identifies the exact PDF evidence.
  const pdfs = checkAttachments ? await emailPdfAttachments(mail.attachments || []) : null;
  const unreadAttachments = (mail.attachments?.length || 0) - (pdfs?.fullyRead || 0);
  const date = mail.date ? new Date(mail.date) : null;
  return {
    text: [...head, "", body, ...(pdfs?.rendered.length ? ["", ...pdfs.rendered] : [])].join("\n"),
    ...(pdfs?.observations.length ? { attachment_extraction: pdfs.observations } : {}),
    ...(pdfs?.incomplete ? {
      incomplete: true,
      note: "Some PDF attachment content is missing; see the attachment markers and provide readable originals.",
    } : {}),
    ...(unreadAttachments > 0 ? { unread: { reason: "attachment", attachments: unreadAttachments } } : {}),
    subject: mail.subject || null,
    from: mail.from?.name || mail.from?.address || null,
    messageId: mail.messageId || null,
    occurredAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : null,
  };
}

register(".eml", async (buf, { checkAttachments = false } = {}) => {
  try {
    const parsed = await parseEmailMessage(buf, { checkAttachments });
    return parsed.error ? { text: null, error: parsed.error, code: parsed.code || "email_unreadable" } : {
      text: parsed.text,
      ...(parsed.unread ? { unread: parsed.unread, incomplete: true } : {}),
      ...(parsed.attachment_extraction ? { attachment_extraction: parsed.attachment_extraction } : {}),
      ...(parsed.incomplete ? { incomplete: true, note: parsed.note } : {}),
    };
  } catch (error) {
    // The parser's content limits are deterministic. Other extractor failures
    // remain recoverable and must not settle an unread Gmail identity.
    if (!["EMAXHEADERSIZE", "EMAXPARTCOUNT", "EMAXNESTINGDEPTH", "EMAXFORWARDEDADDRESSES"].includes(error?.code)) throw error;
    if (error.code === "EMAXHEADERSIZE") {
      return { text: null, error: "the message exceeded the email header size limit",
        code: checkAttachments ? "email_oversize" : "email_unreadable" };
    }
    return { text: null, error: "the message exceeded an email parser limit", code: "email_unreadable" };
  }
}, "email");

for (const ext of folderPhotoExtensions) {
  register(ext, (bytes, { ocr, ocrDocument }) => ocr?.photo
    ? ocr.photo(bytes, photoMime(ext), ocrDocument)
    : { error: "Photo needs the scan reader", code: "photo_ocr_off" }, "photo", { binary: true });
}

/* ---------------------------------------------------------- mail archives */

/**
 * A mail archive, for a caller that can only hold one document per file.
 *
 * The local folder walk does NOT come through here: it splits the archive and
 * loads each message as its own document, which is the only way a citation
 * points at something a person can act on. This registration exists so that a
 * `.mbox` sitting in a synced Drive folder is READ rather than skipped for
 * having no extractor, and it renders every message through the same reader
 * the split path uses. Coarser, never different.
 */
register(".mbox", async (buf) => {
  const raw = Buffer.from(buf).toString("utf-8");
  const messages = splitMbox(raw);
  if (!messages.length) {
    return { text: null, error: "this .mbox file has no message separator line in it, so it is not a mail archive" };
  }
  const rendered = [];
  let unreadAttachments = 0;
  let unreadable = 0;
  for (const message of messages) {
    let parsed;
    try {
      parsed = await parseEmailMessage(Buffer.from(message, "utf-8"));
    } catch {
      unreadable++;
      continue;
    }
    unreadAttachments += parsed.unread?.attachments || 0;
    if (parsed.error || !parsed.text?.trim()) unreadable++;
    else rendered.push(parsed.text.trim());
  }
  if (!rendered.length) {
    return { text: null, error: `none of the ${messages.length} message(s) in this archive could be read` };
  }
  return {
    text: rendered.join("\n\n----\n\n"),
    note: `${rendered.length} message(s) from one mail archive` +
      (unreadable ? `; ${unreadable} could not be read` : "") +
      "; loaded through a local folder they would each become their own document",
    ...(unreadable || unreadAttachments ? { incomplete: true } : {}),
    ...(unreadAttachments ? { unread: { reason: "attachment", attachments: unreadAttachments } } : {}),
  };
}, "mail archive");
