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
import PostalMime from "postal-mime";
import { extractZipEntries, validateZipArchive } from "./archive.mjs";
import { photoMime, folderPhotoExtensions } from "../worker/src/lib/folder-photo-format.js";
import { readWord, ooxmlToText, sheetsToText } from "./office-readers.mjs";
export { readReportSheet } from "./office-readers.mjs";
import { leadingReportCompany, register, renderTableResult } from "./extract.mjs";
import { splitMbox } from "./mbox.mjs";
import { isPptxSemanticEntry, renderPptxEntries } from "./pptx.mjs";
import { stripMarkup, textQuality } from "./quality.mjs";

/**
 * Below this many characters per page, a PDF is a scan rather than a document.
 * Set an order of magnitude under the observed text-PDF floor so a genuinely
 * sparse document (a signature page, a cover sheet) is not misjudged.
 */
import { MIN_CHARS_PER_PAGE, pdfOriginalObservation, pdfFailure, pdfResult, labelPdfPages, nativePdfReading } from "./pdf-result.mjs";
export { MIN_CHARS_PER_PAGE } from "./pdf-result.mjs";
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
  pageLabels = false,
} = {}) {
  const bytes = Buffer.from(buf);
  const scriptPath = childPath instanceof URL ? fileURLToPath(childPath) : childPath;
  const args = [scriptPath];
  if (withPageImages) args.push(`--images=${withPageImages}`);
  if (withPageText) args.push('--page-text');
  if (pageLabels) args.push('--page-labels');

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
        if (typeof message.text !== "string" || !Number.isInteger(message.totalPages) || message.totalPages < 0 ||
            (pageLabels && (!Array.isArray(message.page_text) || message.page_text.length !== message.totalPages ||
              message.page_text.some(text => typeof text !== "string")))) {
          failSystem("invalid result protocol");
        } else finish({
          ...pdfResult(message.text, message.totalPages),
          ...(withPageText ? { pages: message.pages } : {}),
          ...(pageLabels && message.text.trim() && Array.isArray(message.page_text)
            ? labelPdfPages(message.page_text) : {}),
          pageImages: Array.isArray(message.pageImages) ? message.pageImages : null,
          imageError: typeof message.imageError === "string" ? message.imageError : null,
          ...(Array.isArray(message.scans) && Array.isArray(message.typed_pages)
            ? { scans: message.scans, typedPages: message.typed_pages } : {}),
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
async function ocrPdf(ocr, r, scanned, ocrDocument, pictureReview) {
  const { assembleOcr } = await import("./ocr.mjs");
  const images = Array.isArray(r.pageImages) ? r.pageImages : [];
  const usable = images.filter((image) => image && !image.typed_only && !image.error);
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
    if (image.typed_only || image.error) {
      pages.push(image);
      continue;
    }
    let got;
    try {
      const context = { page: image.page, totalPages: r.totalPages, ...ocrDocument };
      got = pictureReview ? await pictureReview.page(ocr, image, context) : await ocr(image, context);
    } catch (e) {
      if (e?.fatal === true) throw e;
      got = { error: String(e?.message || e).slice(0, 160) };
    }
    if (got?.retry_document === true) retryablePageFailures++;
    pages.push({
      page: image.page,
      ...(image.typed ? { typed: image.typed } : {}),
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
  if (!verdict.ok) return { text: null, error: `${scanned} ${verdict.refusal}.`,
    ...(r.scans ? { scans: r.scans.filter((s) => verdict.diagnostics.pages.some((p) => p.page === s.page && p.status === "unreadable")) } : {}) };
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

/** Every page of a mixed PDF, in order, for the reading loop above. */
function mixedPages(r) {
  const scans = new Map(r.scans.map((scan) => [scan.page, scan]));
  return r.typedPages.map((text, i) => {
    const scan = scans.get(i + 1), typed = text.trim();
    if (!scan) return { page: i + 1, typed, typed_only: true };
    if (scan.png_base64) return { ...scan, typed };
    return { page: i + 1, typed, omitted: scan.omitted === true, error: scan.omitted
      ? "this document exceeds the configured OCR page limit"
      : "this page holds no image this can read, so there was nothing to send to OCR" };
  });
}

const scannedPageNames = (r) => {
  const pages = r.scans.map((scan) => scan.page), more = pages.length - 20;
  return `page${pages.length === 1 ? "" : "s"} ${pages.slice(0, 20).join(", ")}${more > 0 ? ` and ${more} more` : ""} of ${r.totalPages} ${pages.length === 1 ? "is a scanned picture" : "are scanned pictures"}`;
};

/**
 * The typed text of a mixed PDF, with every scanned page named where it stands.
 * The typed text is as reliable as it ever was; what is new is saying what is
 * not in it.
 */
async function nameScannedPages(r, refusal) {
  const { unreadablePageMarker } = await import("./ocr.mjs");
  const scans = new Set(r.scans.map((scan) => scan.page));
  return {
    ...nativePdfReading(r),
    text: r.typedPages.map((text, i) => scans.has(i + 1)
      ? `${unreadablePageMarker(i + 1, "it is a scanned picture")}\n${text}`.trim() : text).join("\n").trim(),
    note: refusal ? `${refusal} Only the typed text is stored`
      : `${scannedPageNames(r)} and ${r.scans.length === 1 ? "was" : "were"} not read; only the typed text is stored. To have a scanned page read, save it as its own PDF`,
    incomplete: true,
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
  { reread, onRereadAccepted, ocr, ocrDocument, pictureReview, pageLabels = false } = {},
  { pdfPassImpl = pdfPassIsolated } = {},
) {
  // Rendering is requested up front only when there is somewhere to send the
  // pixels. Without an OCR callback this is byte-for-byte the old behaviour,
  // which is the point: a PDF with a text layer must never pay for a feature
  // aimed at the ones without.
  const wantImages = typeof ocr === "function" ? (ocr.maxPages || 0) || 1_000_000 : 0;
  let r;
  try {
    r = await pdfPassImpl(buf, wantImages || pageLabels
      ? { ...(wantImages ? { withPageImages: wantImages } : {}), ...(pageLabels ? { pageLabels: true } : {}) } : undefined);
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

  // Scanned pages beside typed ones. When they make up at least half of the
  // file they are read like any other scan. In a mostly typed file they are
  // named instead: one bad signature page must not turn a whole typed contract
  // into a machine's reading of a picture.
  let mixed = r.body.length > 0 && !pageLabels && r.scans?.length > 0;
  const readScans = mixed && typeof ocr === "function" && r.scans.length * 2 >= r.totalPages;
  let refusal = null;
  if (!r.body.length || readScans) {
    // The refusal below is what this product said for its whole life, and it
    // stays the last word. OCR is an attempt to earn a better answer, never a
    // licence to invent one: if it produces nothing trustworthy, the document
    // is still reported rather than indexed with a guessed reading.
    const scanned = readScans ? `${scannedPageNames(r)}.`
      : `no text layer: this is a scanned PDF (${r.totalPages} page${r.totalPages === 1 ? "" : "s"} of images).`;
    if (typeof ocr === "function") {
      if (!readScans && pictureReview && !await pictureReview.admit(r))
        return { text: null, code: "picture_unchanged" };
      const got = await ocrPdf(ocr, readScans ? { ...r, pageImages: mixedPages(r) } : r, scanned, ocrDocument,
        readScans ? null : pictureReview);
      if (readScans && !got.text && !got.retryable) {
        // Scanned sides that turned out to be empty paper are not missing.
        r = { ...r, scans: got.scans || r.scans };
        mixed = r.scans.length > 0;
        refusal = got.error;
      } else if (got) {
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
    if (!readScans) return {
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
  return mixed ? nameScannedPages(r, refusal) : nativePdfReading(r, { pageLabels });
}

register(".pdf", extractPdf, "pdf", { binary: true });

/* -------------------------------------------------------- ooxml (zip based) */

const xmlAttribute = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
const entryText = (entries, name) => new TextDecoder().decode(entries.get(name));

/** The picture files that a part shows on at least half of its page. One of no stated size counts as large. */
function largePictures(xml, rels, media, page) {
  const files = new Map((rels.match(/<Relationship\b[^>]*>/g) || [])
    .filter((tag) => xmlAttribute(tag, "Type")?.endsWith("/image") && !/\.(?:emf|wmf|svg)"/i.test(tag))
    .map((tag) => [xmlAttribute(tag, "Id"), media + xmlAttribute(tag, "Target")?.split("/").at(-1)]));
  const found = new Set();
  for (const [block] of xml.matchAll(/<(w:drawing|w:pict|p:pic)\b[\s\S]*?<\/\1>/g)) {
    const emu = block.match(/\bcx="(\d+)" cy="(\d+)"/), points = block.match(/\bwidth:([\d.]+)pt;height:([\d.]+)pt/);
    const area = emu ? emu[1] * emu[2] : points ? points[1] * points[2] * 12_700 ** 2 : page;
    if (area * 2 < page) continue;
    for (const [, id] of block.matchAll(/\br:(?:embed|id)="([^"]+)"/g)) if (files.has(id)) found.add(files.get(id));
  }
  return found;
}

/** Those of the named pictures that show print. A photograph or a cover has next to no lines of letters, a page of figures hundreds. */
async function printedPictures(buf, names) {
  if (!names.size) return names;
  const PRINTED = 50;
  const { simpleGrayPng, lettersOn } = await import("./page-image.mjs");
  let decoder;
  const { entries } = extractZipEntries(buf, { label: "Office archive", select: (name) => names.has(name) });
  const started = Date.now(), printed = new Set();
  for (const [name, bytes] of entries) {
    let seen = null;
    if (Date.now() - started < 20_000) {
      if (/\.png$/i.test(name)) seen = simpleGrayPng(bytes, 1000);
      if (!seen) {
        // Failure to load the decoder must not erase the typed text.
        decoder ??= import("./photo-pages.mjs").catch(() => null);
        seen = await (await decoder)?.greyPicture(bytes, name, 1000);
      }
    }
    // What cannot be looked at is named too: that is cheaper than losing it.
    if (!seen || lettersOn(seen.gray, seen.width, seen.height) >= PRINTED ||
        lettersOn(seen.gray.map((shade) => 255 - shade), seen.width, seen.height) >= PRINTED) printed.add(name);
  }
  return printed;
}

/**
 * A scan pasted into a Word file or onto a slide is a picture, and only typed
 * text is read here. Every such picture leaves a mark in the text, so what is
 * on it is never missing without a word. The typed text is as reliable as ever.
 */
function withUnreadPictures(text, count, format) {
  return {
    text,
    note: `${count} picture${count === 1 ? "" : "s"} with print, as large as a page, ${count === 1 ? "was" : "were"} not read; ` +
      "only the typed text is stored. To have a scan read, save it as its own PDF",
    incomplete: true,
    observation: { state: "native_readable", format, reason_code: "provenance_unassessed", text_reliable: true, extraction_complete: false },
  };
}
const UNREAD_PICTURE = "[[UNREADABLE]]\n";
const holdsMedia = (buf, folder) => Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).includes(folder);

register(".docx", async (buf, options) => {
  const got = readWord(buf, options);
  if (got.incomplete || !textQuality(got.text || "").ok || !holdsMedia(buf, "word/media/")) return got;
  const { entries } = extractZipEntries(buf, { label: "Office archive",
    select: (name) => ["word/document.xml", "word/_rels/document.xml.rels"].includes(name) });
  const xml = entryText(entries, "word/document.xml");
  const [, width, height] = xml.match(/<w:pgSz\b[^>]*\bw:w="(\d+)"[^>]*\bw:h="(\d+)"/) || [0, 12_240, 15_840];
  const scans = await printedPictures(buf, largePictures(xml, entryText(entries, "word/_rels/document.xml.rels"), "word/media/", width * height * 635 ** 2));
  return scans.size ? withUnreadPictures(`${got.text}\n\n${UNREAD_PICTURE.repeat(scans.size).trim()}`, scans.size, "docx") : got;
}, "word", { binary: true });

register(".pptx", async (buf) => {
  const { entries } = extractZipEntries(buf, {
    label: "Office archive",
    select: (name) => isPptxSemanticEntry(name) || name === "ppt/presentation.xml",
  });
  const rendered = renderPptxEntries(entries, ooxmlToText);
  if (!rendered.slideCount) return { text: null, error: "no slides found inside the .pptx" };
  if (!rendered.text) return { text: null, error: "the .pptx has no readable slide text" };
  if (!textQuality(rendered.text).ok || !holdsMedia(buf, "ppt/media/")) return { text: rendered.text };
  const [, width, height] = entryText(entries, "ppt/presentation.xml").match(/<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/) || [0, 9_144_000, 6_858_000];
  const slides = [...entries.keys()].filter((name) => /^ppt\/slides\/[^/]+$/.test(name)).map((name) => [name,
    largePictures(entryText(entries, name), entryText(entries, name.replace("slides/", "slides/_rels/") + ".rels"), "ppt/media/", width * height)]);
  const scans = await printedPictures(buf, new Set(slides.flatMap(([, pictures]) => [...pictures])));
  let count = 0;
  for (const [name, pictures] of slides) {
    const here = [...pictures].filter((picture) => scans.has(picture)).length;
    if (here) entries.set(name, Buffer.from(`${entryText(entries, name)}<a:p>${UNREAD_PICTURE.repeat(here)}</a:p>`));
    count += here;
  }
  return count ? withUnreadPictures(renderPptxEntries(entries, ooxmlToText).text, count, "pptx") : { text: rendered.text };
}, "powerpoint", { binary: true });

/* ------------------------------------------------------------- spreadsheets */

/**
 * A spreadsheet is many tables, and a grid of bare numbers is unretrievable.
 * Each sheet is named and each row rendered as "Header: value", the same shape
 * the CSV path uses, so "what was the checking balance in March" can actually
 * match a row.
 */

for (const ext of [".xlsx", ".xlsm"]) {
  register(ext, (buf, { name, readReportCompany, attachmentLocations = false, preserveNumericValues = false, onTable } = {}) =>
    sheetsToText(buf, name, { zipped: true, readReportCompany, attachmentLocations, preserveNumericValues, onTable }), "spreadsheet", { binary: true });
}
register(".xls", (buf, { name, onTable } = {}) => sheetsToText(buf, name, { onTable }), "spreadsheet", { binary: true });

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
export async function parseEmailMessage(buf, { checkAttachments = false, includeAttachments = false } = {}) {
  // PostalMime 4.2.1 exposes the parsed node tree to collectAttachment. Keep
  // its decoding, but bind each attachment to its actual tree position rather
  // than its filename or its position in the filtered attachment list. The
  // pinned dependency and nested/duplicate-name fixtures guard this boundary.
  class AttachmentMime extends PostalMime {
    collectAttachment(node, ...args) {
      super.collectAttachment(node, ...args);
      const indices = [];
      for (let child = node; child.parentNode; child = child.parentNode) {
        indices.unshift(child.parentNode.childNodes.indexOf(child) + 1);
      }
      this.attachments.at(-1).mimePartPath = [1, ...indices].join('.');
    }
  }
  const Parser = includeAttachments ? AttachmentMime : PostalMime;
  const mail = await new Parser({ maxHeadersSize: 256 * 1024,
    ...(includeAttachments ? { forceRfc822Attachments: true } : {}) }).parse(buf);
  if (checkAttachments && !includeAttachments && mail.attachments?.some(part =>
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
  const pdfs = checkAttachments && !includeAttachments ? await emailPdfAttachments(mail.attachments || []) : null;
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
    ...(includeAttachments ? { attachments: mail.attachments || [] } : {}),
  };
}

register(".eml", async (buf, { checkAttachments = false, includeAttachments = false } = {}) => {
  try {
    const parsed = await parseEmailMessage(buf, { checkAttachments, includeAttachments });
    return parsed.error ? { text: null, error: parsed.error, code: parsed.code || "email_unreadable" } : {
      text: parsed.text,
      ...(includeAttachments ? { email: parsed } : {}),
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
