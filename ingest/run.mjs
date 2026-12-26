import { FOLDER_SCAN_MAX_BYTES, photoMatchesType, photoMime, isImageFile, PHOTOS_OFF_LINE } from "../worker/src/lib/folder-photo-format.js";
import { validateUnreadQueue } from "./unread-inputs.mjs";
/**
 * Walk a folder, extract text, and load it into the client's brain.
 *
 * DESIGN NOTES THAT MATTER
 *
 * RESUMABLE BY DEFAULT. A first import is tens of thousands of files and will be
 * interrupted: a laptop sleeps, a token expires, someone closes the lid. State
 * is written after every batch, keyed by content hash, so a re-run skips what
 * already landed and costs one read per file rather than a re-embed. Re-running
 * is the normal way to finish, not a recovery procedure.
 *
 * EVERY SKIP IS RECORDED WITH ITS REASON. A file that silently does not make it
 * in produces a brain that is confidently ignorant of it. The run ends with a
 * breakdown by reason, and the state file keeps it, so "why isn't my contract in
 * there" has an answer.
 *
 * PRIVATE PREFIXES ARE ENFORCED HERE. The manifest has advertised
 * safety.private_path_prefixes since the beginning and nothing honoured it. This
 * is where it becomes true.
 */

import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, writeFileSync, existsSync, mkdirSync, renameSync,
  chmodSync, rmSync, statSync, opendirSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep, basename, dirname } from "node:path";
import { createHash } from "node:crypto";
import { oldWordName, canReadOldWord, readOldWord, OLD_WORD_BYTES, OLD_WORD_UNSUPPORTED } from "./old-word.mjs";
import { extract, canExtract, extensionOf, isBinaryFormat } from "./extract.mjs";
import {
  MAX_DOC_CHARS, batches, envelopeBytes, estimatedStatements, splitOversized,
} from "./envelope-batching.mjs";
// This import registers pdf/docx/xlsx/pptx/eml and pulls in their dependencies.
// Importing it here rather than in extract.mjs keeps the core registry honestly
// dependency-free. The named PDF import is also the structured, content-free
// observation path used by the read-only local-source assessor below.
import { extractPdf, parseEmailMessage } from "./formats.mjs";
import { textQuality, isLikelyBinary, utf16Encoding } from "./quality.mjs";
import { documentDate } from "./doc-date.mjs";
import { restampFirstPartySourceProvenance } from "../worker/src/lib/provenance-receipt.js";
import {
  normalizeSourceOriginalReceipt,
  SOURCE_ORIGINAL_BINDING_CONTRACT_VERSION,
} from "../worker/src/lib/source-original-binding.js";
import { detectWhatsAppExport, parseWhatsAppExport, deriveThreadTitle } from "./whatsapp-export.mjs";
import {
  detectSmsBackupXml, parseSmsBackupXml,
  detectGoogleVoiceTakeout, parseGoogleVoiceTakeout, deriveVoiceThreadTitle,
} from "./sms-backup.mjs";
import {
  detectFacebookMessengerExport, isFacebookMessengerExportFilename,
  parseFacebookMessengerExport,
} from "./facebook-messenger-export.mjs";
import { parseLinkedInArchive } from "./linkedin-export.mjs";
import { MessageSessionizer } from "./message-session.mjs";
import { MboxStreamSplitter, mboxMessageKey } from "./mbox.mjs";
import { validateDriveRepairCheckpoint } from "../operations/drive-repair.mjs";
import { createCloudAvailabilityReader } from "./cloud-availability.mjs";
import { assertChosenRootBinding } from "./chosen-root.mjs";
import { removeStateJournal, replayStateJournal, stateDigest } from "./state-journal.mjs";

const CLOUD_READER = Symbol("cloudAvailabilityReader");
const defaultCloudReader = createCloudAvailabilityReader();
const cloudReaderOf = file => file?.[CLOUD_READER] || defaultCloudReader;

function requireLocalCloudBytes(path, reader = defaultCloudReader) {
  const metadata = reader(path);
  if (metadata.waiting) {
    localFileFail(metadata.metadataUnavailable ? "CLOUD_METADATA_WAITING" : "CLOUD_FILE_WAITING",
      "waiting for the cloud");
  }
  return metadata;
}

function cloudWaitingSkip(error, path, subtree = false) {
  if (!["CLOUD_FILE_WAITING", "CLOUD_METADATA_WAITING"].includes(error?.code)) return null;
  return { path, reason: "waiting for the cloud", waiting: true, coverage_gap: true,
    adjudication: "preserve_cloud_waiting", reason_code: error.code === "CLOUD_FILE_WAITING"
      ? "cloud_file_waiting" : "cloud_metadata_waiting", scope: subtree ? "subtree" : "file",
    ...(subtree ? { subtree: true } : {}), original_state: "unavailable" };
}

// Preserve the original ingest/run.mjs API while letting migration-only code
// import the dependency-free boundary directly.
export { MAX_DOC_CHARS, batches, envelopeBytes, estimatedStatements, splitOversized };

/** Never worth walking into. */
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv",
  ".next", ".cache", "dist", "build", ".Trash", "$RECYCLE.BIN",
  // Where `brain connect` stores the client's Google refresh token. The dot
  // prefix already excludes it and the worker's credential gate would refuse it
  // anyway, but a brain indexing its own credentials is worth two guards.
  ".brain",
  "System Volume Information", ".DS_Store",
]);

/** Filesystem bookkeeping, never content. */
const JUNK_FILES = new Set(["thumbs.db", "desktop.ini", "icon\r", ".ds_store", "$recycle.bin"]);

/** Ordinary documents retain the smaller limit. Photos and PDFs are bounded separately. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * The same in-memory/scan ceiling for a file that is not one document.
 *
 * A mail archive is a folder of hundreds of messages, and a real one is
 * routinely larger than this. Local mbox ingest streams the complete file for
 * a stable content hash and parses only complete messages inside this window;
 * crossing it is reported as incomplete. Buffered archives such as ZIP still
 * use it as a hard file ceiling.
 */
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

/** One malformed or attachment-heavy email cannot own the whole process. */
export const MAX_MBOX_MESSAGE_BYTES = MAX_FILE_BYTES;

/** Retrospective assessment is intentionally a tiny, read-only sample. */
export const MAX_LOCAL_ASSESSMENT_ORIGINALS = 10;

export const FIRST_LOCAL_SCAN_MAX_ENTRIES = 2000;

function isWholeCloudRoot(path) {
  const parts = String(path).replace(/\\/gu, "/").replace(/\/+$/u, "").split("/");
  const leaf = parts.at(-1) || "";
  return /^(?:dropbox(?:[ (\-].*)?|onedrive(?:[ \-].*)?|googledrive(?:[ \-].*)?|google drive|my drive|shared drives|box(?:[ \-].*)?)$/iu.test(leaf);
}


// Kept non-enumerable on walk skips so ordinary ingest reporting never gains a
// raw path, while the read-only assessor can still re-open an empty file using
// the same descriptor identity fence as every non-empty original.
const LOCAL_ASSESSMENT_HANDLE = Symbol("localAssessmentHandle");

/** The complete public state vocabulary for one directly observed original. */
export const ORIGINAL_EXTRACTION_STATES = Object.freeze([
  "native_readable",
  "ocr_reliable",
  "ocr_partial",
  "scan_only_ocr_needed",
  "empty",
  "password_protected",
  "unsupported",
  "extraction_failed",
  "unavailable",
]);

const ORIGINAL_EXTRACTION_STATE_SET = new Set(ORIGINAL_EXTRACTION_STATES);

/** Closed reason vocabulary shared with source_original_observations. */
export const ORIGINAL_REASON_CODE_BY_STATE = Object.freeze({
  native_readable: "provenance_unassessed",
  ocr_reliable: "provenance_unassessed",
  ocr_partial: "ocr_partial_review",
  scan_only_ocr_needed: "scan_only_ocr_needed",
  empty: "empty_original",
  password_protected: "password_protected",
  unsupported: "unsupported_format",
  extraction_failed: "extraction_failed",
  unavailable: "original_unavailable",
});

const ORIGINAL_ALLOWED_REASON_CODES_BY_STATE = Object.freeze({
  ...Object.fromEntries(Object.entries(ORIGINAL_REASON_CODE_BY_STATE)
    .map(([state, reason]) => [state, new Set([reason])])),
  unsupported: new Set(["unsupported_format", "source_policy_excluded"]),
  unavailable: new Set(["original_unavailable", "source_policy_excluded"]),
});

/** Buffered multi-document containers that still get the hard archive ceiling. */
const BUFFERED_ARCHIVE_EXTENSIONS = new Set([".zip"]);

export function fileSizeLimitFor(name, maxBytes, archiveBytes) {
  const ext = extensionOf(name);
  if (ext === ".doc") return Math.min(maxBytes ?? OLD_WORD_BYTES, OLD_WORD_BYTES);
  if (ext === ".mbox") return Number.MAX_SAFE_INTEGER;
  if (BUFFERED_ARCHIVE_EXTENSIONS.has(ext) || isFacebookMessengerExportFilename(name)) return archiveBytes;
  if (ext === ".pdf" || photoMime(ext)) return Math.min(maxBytes ?? FOLDER_SCAN_MAX_BYTES, FOLDER_SCAN_MAX_BYTES);
  return maxBytes ?? MAX_FILE_BYTES;
}

class LocalFileSafetyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LocalFileSafetyError";
    this.code = code;
  }
}

const localFileFail = (code, message) => {
  throw new LocalFileSafetyError(code, message);
};

const nativeRealpath = realpathSync.native || realpathSync;

// On Windows the JavaScript resolver preserves a legitimate 8.3 spelling but
// still resolves linked ancestors. Native realpath remains the canonical
// identity resolver after this direct-path check.
const directRealpath = process.platform === "win32" ? realpathSync : nativeRealpath;

const comparablePath = (value) => {
  const normalized = resolve(String(value));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

function pathIsWithin(root, candidate) {
  const rel = relative(comparablePath(root), comparablePath(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function regularFileSnapshot(st) {
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    nlink: String(st.nlink),
    size: String(st.size),
    mtimeNs: String(st.mtimeNs ?? BigInt(Math.trunc(Number(st.mtimeMs) * 1e6))),
    ctimeNs: String(st.ctimeNs ?? BigInt(Math.trunc(Number(st.ctimeMs) * 1e6))),
  };
}

function directorySnapshot(st) {
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    mtimeNs: String(st.mtimeNs ?? BigInt(Math.trunc(Number(st.mtimeMs) * 1e6))),
    ctimeNs: String(st.ctimeNs ?? BigInt(Math.trunc(Number(st.ctimeMs) * 1e6))),
  };
}

const sameFileIdentity = (left, right) => left.dev === right.dev && left.ino === right.ino;

const sameFileVersion = (left, right) =>
  sameFileIdentity(left, right) && left.size === right.size &&
  left.nlink === right.nlink && left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;

const sameDirectoryVersion = (left, right) =>
  left.dev === right.dev && left.ino === right.ino &&
  left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

function inspectRegularPath(path, reader = defaultCloudReader) {
  const cloud = requireLocalCloudBytes(path, reader);
  let st;
  try {
    st = lstatSync(path, { bigint: true });
  } catch (error) {
    localFileFail("LOCAL_FILE_METADATA_UNAVAILABLE", `file metadata could not be read: ${error.code || "unavailable"}`);
  }
  if (st.isSymbolicLink() && !cloud.cloudPlaceholder) {
    localFileFail("LOCAL_FILE_LINK_REFUSED", "symbolic links and junctions are not ingested");
  }
  if (!st.isFile() && !(cloud.cloudPlaceholder && !cloud.directory)) {
    localFileFail("LOCAL_FILE_NOT_REGULAR", "the path is not a regular file");
  }
  if (st.nlink !== 1n) {
    localFileFail("LOCAL_FILE_LINK_REFUSED", "files with multiple hard links are not ingested");
  }
  return regularFileSnapshot(st);
}

function approveLocalRoot(root, reader = defaultCloudReader, chosenRootBinding = null, chosenReadGuard = null) {
  const rootPath = resolve(String(root));
  if (chosenRootBinding) {
    assertChosenRootBinding(chosenRootBinding);
    if (rootPath !== chosenRootBinding.realpath) {
      localFileFail("CHOSEN_ROOT_IDENTITY_CHANGED", "the chosen folder no longer matches its saved identity");
    }
    chosenReadGuard?.();
  }
  const cloud = requireLocalCloudBytes(rootPath, reader);
  let st;
  try {
    st = lstatSync(rootPath, { bigint: true });
  } catch (error) {
    localFileFail("LOCAL_ROOT_METADATA_UNAVAILABLE", `folder metadata could not be read: ${error.code || "unavailable"}`);
  }
  if (st.isSymbolicLink() && !cloud.cloudPlaceholder) {
    localFileFail("LOCAL_ROOT_LINK_REFUSED", "the ingest root is a symbolic link or junction");
  }
  if (!st.isDirectory() && !(cloud.cloudPlaceholder && cloud.directory)) {
    localFileFail("LOCAL_ROOT_NOT_DIRECTORY", "the ingest root is not a directory");
  }
  let rootReal;
  try {
    rootReal = nativeRealpath(rootPath);
  } catch (error) {
    localFileFail("LOCAL_ROOT_REALPATH_UNAVAILABLE", `folder identity could not be resolved: ${error.code || "unavailable"}`);
  }
  if (chosenRootBinding) assertChosenRootBinding(chosenRootBinding);
  return { rootPath, rootReal, ...(chosenRootBinding ? { chosenRootBinding, chosenReadGuard } : {}) };
}

function assertChosenRead(approval) {
  if (!approval?.chosenRootBinding) return;
  assertChosenRootBinding(approval.chosenRootBinding);
  approval.chosenReadGuard?.();
}

function approveWalkedFile(full, rootApproval, reader = defaultCloudReader) {
  assertChosenRead(rootApproval);
  const fullPath = resolve(String(full));
  const identity = inspectRegularPath(fullPath, reader);
  let fileReal;
  try {
    fileReal = nativeRealpath(fullPath);
  } catch (error) {
    localFileFail("LOCAL_FILE_REALPATH_UNAVAILABLE", `file identity could not be resolved: ${error.code || "unavailable"}`);
  }
  if (!pathIsWithin(rootApproval.rootReal, fileReal)) {
    localFileFail("LOCAL_FILE_OUTSIDE_ROOT", "the file resolves outside the approved ingest root");
  }
  assertChosenRead(rootApproval);
  return { ...rootApproval, identity };
}

function localReadApproval(file) {
  if (file?._localApproval?.rootReal && file?._localApproval?.identity) return file._localApproval;

  // A few format fixtures call prepare() directly. Give those calls the same
  // link-refusing descriptor read, with the containing directory as the narrow
  // root. Production folder ingest always supplies walk()'s earlier identity.
  const fullPath = resolve(String(file?.full || ""));
  const rootPath = resolve(fullPath, "..");
  let rootReal;
  try {
    rootReal = nativeRealpath(rootPath);
  } catch (error) {
    localFileFail("LOCAL_ROOT_REALPATH_UNAVAILABLE", `folder identity could not be resolved: ${error.code || "unavailable"}`);
  }
  return { rootPath, rootReal, identity: inspectRegularPath(fullPath, cloudReaderOf(file)) };
}

function openLocalNoFollow(path) {
  // POSIX exposes O_NOFOLLOW. Windows does not expose the equivalent reparse
  // flag through Node, so descriptor identity is checked before any byte read.
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW || 0);
  try {
    return openSync(path, constants.O_RDONLY | noFollow | (constants.O_CLOEXEC || 0));
  } catch (error) {
    if (error?.code === "ELOOP") {
      localFileFail("LOCAL_FILE_LINK_REFUSED", "symbolic links and junctions are not ingested");
    }
    localFileFail("LOCAL_FILE_OPEN_REFUSED", `the approved file could not be opened: ${error.code || "unavailable"}`);
  }
}

function readBoundedLocalFile(fd, maxBytes) {
  const chunks = [];
  let total = 0;
  while (total <= maxBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
    let count;
    try {
      count = readSync(fd, chunk, 0, chunk.length, total);
    } catch (error) {
      localFileFail("LOCAL_FILE_READ_FAILED", `the approved file could not be read: ${error.code || "unavailable"}`);
    }
    if (count === 0) break;
    chunks.push(chunk.subarray(0, count));
    total += count;
  }
  if (total > maxBytes) {
    localFileFail("LOCAL_FILE_TOO_LARGE", `the file changed and is now over the ${(maxBytes / 1048576).toFixed(0)}MB limit`);
  }
  return Buffer.concat(chunks, total);
}

/** Read only the regular file identity approved by walk(), within its root. */
export function readApprovedLocalFile(file, { maxBytes }) {
  assertChosenRead(file?._localApproval);
  const cloudReader = cloudReaderOf(file);
  requireLocalCloudBytes(file.full, cloudReader);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    localFileFail("LOCAL_FILE_LIMIT_INVALID", "the local file size limit is invalid");
  }
  const fullPath = resolve(String(file?.full || ""));
  const approval = localReadApproval(file);
  const pathBefore = inspectRegularPath(fullPath, cloudReader);
  if (!sameFileIdentity(pathBefore, approval.identity)) {
    localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the file changed after the folder was scanned; retry the ingest");
  }
  let realBefore;
  try {
    realBefore = nativeRealpath(fullPath);
  } catch (error) {
    localFileFail("LOCAL_FILE_REALPATH_UNAVAILABLE", `file identity could not be resolved: ${error.code || "unavailable"}`);
  }
  if (!pathIsWithin(approval.rootReal, realBefore)) {
    localFileFail("LOCAL_FILE_OUTSIDE_ROOT", "the file resolves outside the approved ingest root");
  }

  requireLocalCloudBytes(fullPath, cloudReader);
  const fd = openLocalNoFollow(fullPath);
  try {
    let before;
    try {
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile()) localFileFail("LOCAL_FILE_NOT_REGULAR", "the opened path is not a regular file");
      if (st.nlink !== 1n) {
        localFileFail("LOCAL_FILE_LINK_REFUSED", "files with multiple hard links are not ingested");
      }
      before = regularFileSnapshot(st);
    } catch (error) {
      if (error instanceof LocalFileSafetyError) throw error;
      localFileFail("LOCAL_FILE_METADATA_UNAVAILABLE", `opened-file metadata could not be read: ${error.code || "unavailable"}`);
    }
    if (!sameFileIdentity(before, approval.identity) || !sameFileIdentity(before, pathBefore)) {
      localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the file changed while it was being opened; retry the ingest");
    }
    if (BigInt(before.size) > BigInt(maxBytes)) {
      localFileFail("LOCAL_FILE_TOO_LARGE", `the file changed and is now over the ${(maxBytes / 1048576).toFixed(0)}MB limit`);
    }

    if (approval.chosenRootBinding && !sameFileVersion(before, approval.identity)) {
      localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the chosen file changed after its count was prepared");
    }
    // fstat proves the descriptor before any byte read. Rechecking the saved
    // chain here closes a parent swap between the path check and open().
    assertChosenRead(approval);
    const bytes = readBoundedLocalFile(fd, maxBytes);
    assertChosenRead(approval);
    let after;
    try {
      after = regularFileSnapshot(fstatSync(fd, { bigint: true }));
    } catch (error) {
      localFileFail("LOCAL_FILE_METADATA_UNAVAILABLE", `opened-file metadata could not be rechecked: ${error.code || "unavailable"}`);
    }
    if (after.nlink !== "1") {
      localFileFail("LOCAL_FILE_LINK_REFUSED", "the file gained another hard link while it was being read");
    }
    if (!sameFileVersion(before, after) || BigInt(after.size) !== BigInt(bytes.length)) {
      localFileFail("LOCAL_FILE_CHANGED_DURING_READ", "the file changed while it was being read; retry the ingest");
    }

    const pathAfter = inspectRegularPath(fullPath, cloudReader);
    let realAfter;
    try {
      realAfter = nativeRealpath(fullPath);
    } catch (error) {
      localFileFail("LOCAL_FILE_REALPATH_UNAVAILABLE", `file identity could not be rechecked: ${error.code || "unavailable"}`);
    }
    if (!sameFileIdentity(pathAfter, after) || !pathIsWithin(approval.rootReal, realAfter)) {
      localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the file path changed while it was being read; retry the ingest");
    }
    return bytes;
  } finally {
    try { closeSync(fd); } catch { /* the safety result above is authoritative */ }
  }
}

/**
 * Stream the same approved regular-file identity while retaining the complete
 * post-read stability proof used by the bounded reader above.
 *
 * The consumer must exhaust this iterator before using any derived result. If
 * the path, inode, size, mtime, or ctime changes while bytes are being read,
 * the final iteration throws and the caller discards everything it prepared.
 */
function* streamApprovedLocalFile(file) {
  assertChosenRead(file?._localApproval);
  const cloudReader = cloudReaderOf(file);
  requireLocalCloudBytes(file.full, cloudReader);
  const fullPath = resolve(String(file?.full || ""));
  const approval = localReadApproval(file);
  const pathBefore = inspectRegularPath(fullPath, cloudReader);
  if (!sameFileIdentity(pathBefore, approval.identity)) {
    localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the file changed after the folder was scanned; retry the ingest");
  }
  let realBefore;
  try {
    realBefore = nativeRealpath(fullPath);
  } catch (error) {
    localFileFail("LOCAL_FILE_REALPATH_UNAVAILABLE", `file identity could not be resolved: ${error.code || "unavailable"}`);
  }
  if (!pathIsWithin(approval.rootReal, realBefore)) {
    localFileFail("LOCAL_FILE_OUTSIDE_ROOT", "the file resolves outside the approved ingest root");
  }

  requireLocalCloudBytes(fullPath, cloudReader);
  const fd = openLocalNoFollow(fullPath);
  try {
    let before;
    try {
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile()) localFileFail("LOCAL_FILE_NOT_REGULAR", "the opened path is not a regular file");
      if (st.nlink !== 1n) {
        localFileFail("LOCAL_FILE_LINK_REFUSED", "files with multiple hard links are not ingested");
      }
      before = regularFileSnapshot(st);
    } catch (error) {
      if (error instanceof LocalFileSafetyError) throw error;
      localFileFail("LOCAL_FILE_METADATA_UNAVAILABLE", `opened-file metadata could not be read: ${error.code || "unavailable"}`);
    }
    if (!sameFileIdentity(before, approval.identity) || !sameFileIdentity(before, pathBefore)) {
      localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the file changed while it was being opened; retry the ingest");
    }
    if (BigInt(before.size) > BigInt(Number.MAX_SAFE_INTEGER)) {
      localFileFail("LOCAL_FILE_TOO_LARGE", "the mail archive is too large for this runtime to address safely");
    }

    if (approval.chosenRootBinding && !sameFileVersion(before, approval.identity)) {
      localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the chosen file changed after its count was prepared");
    }
    let total = 0;
    while (true) {
      assertChosenRead(approval);
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let count;
      try {
        count = readSync(fd, chunk, 0, chunk.length, null);
      } catch (error) {
        localFileFail("LOCAL_FILE_READ_FAILED", `the approved file could not be read: ${error.code || "unavailable"}`);
      }
      if (count === 0) break;
      total += count;
      if (!Number.isSafeInteger(total)) {
        localFileFail("LOCAL_FILE_TOO_LARGE", "the mail archive is too large for this runtime to address safely");
      }
      yield chunk.subarray(0, count);
    }

    let after;
    try {
      after = regularFileSnapshot(fstatSync(fd, { bigint: true }));
    } catch (error) {
      localFileFail("LOCAL_FILE_METADATA_UNAVAILABLE", `opened-file metadata could not be rechecked: ${error.code || "unavailable"}`);
    }
    if (after.nlink !== "1") {
      localFileFail("LOCAL_FILE_LINK_REFUSED", "the file gained another hard link while it was being read");
    }
    if (!sameFileVersion(before, after) || BigInt(after.size) !== BigInt(total)) {
      localFileFail("LOCAL_FILE_CHANGED_DURING_READ", "the file changed while it was being read; retry the ingest");
    }

    const pathAfter = inspectRegularPath(fullPath, cloudReader);
    let realAfter;
    try {
      realAfter = nativeRealpath(fullPath);
    } catch (error) {
      localFileFail("LOCAL_FILE_REALPATH_UNAVAILABLE", `file identity could not be rechecked: ${error.code || "unavailable"}`);
    }
    if (!sameFileIdentity(pathAfter, after) || !pathIsWithin(approval.rootReal, realAfter)) {
      localFileFail("LOCAL_FILE_IDENTITY_CHANGED", "the file path changed while it was being read; retry the ingest");
    }
  } finally {
    try { closeSync(fd); } catch { /* the safety result above is authoritative */ }
  }
}

const localFileSafetyReason = (error) => error instanceof LocalFileSafetyError
  ? error.message
  : `could not safely inspect the local file: ${error?.code || "unavailable"}`;

const localFileSafetyCode = (error) => error instanceof LocalFileSafetyError
  ? String(error.code || "LOCAL_FILE_UNAVAILABLE").toLowerCase()
  : "local_file_unavailable";

export class RetiredDirectoryEncounteredError extends Error {
  constructor() {
    super("the walk encountered the retired folder");
    this.name = "RetiredDirectoryEncounteredError";
    this.code = "INPUT_REFUSED";
    this.reason = "LOCAL_FOLDER_RETIRED:contains_retired";
  }
}

function feedExclusionMatcher(patterns = []) {
  const rules = (patterns || []).map((value) => {
    const raw = String(value).trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
    const folderOnly = raw.endsWith("/");
    const pattern = raw.replace(/^\/+|\/+$/gu, "");
    const hasSlash = pattern.includes("/");
    const hasGlob = /[*?]/u.test(pattern);
    if (!pattern || pattern.length > 256) {
      throw new Error("feed exclusions must be non-empty globs or folder names of at most 256 characters");
    }
    let expression = "";
    for (let index = 0; index < pattern.length; index++) {
      const character = pattern[index];
      if (character === "*" && pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          // A globstar directory segment includes zero directories. Without
          // the optional slash, **/*.txt skipped nested files but admitted a
          // root-level .txt file selected by the same owner exclusion.
          expression += "(?:.*/)?";
          index += 2;
        } else {
          expression += ".*";
          index += 1;
        }
      } else if (character === "*") {
        expression += "[^/]*";
      } else if (character === "?") {
        expression += "[^/]";
      } else {
        expression += character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      }
    }
    return {
      folderOnly,
      hasSlash,
      hasGlob,
      plain: pattern,
      regex: new RegExp(`^${expression}${folderOnly ? "(?:/.*)?" : ""}$`, "u"),
    };
  });
  return (relativePath, isDirectory) => {
    const normalized = String(relativePath || "").replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
    const segments = normalized.split("/").filter(Boolean);
    return rules.some((rule) => {
      if (rule.folderOnly && !isDirectory) return false;
      if (!rule.hasSlash && !rule.hasGlob) return segments.includes(rule.plain);
      if (!rule.hasSlash && rule.hasGlob) return segments.some((segment) => rule.regex.test(segment));
      return rule.regex.test(normalized);
    });
  };
}

export function walk(root, {
  photos = true,
  privatePrefixes = [],
  maxBytes,
  archiveBytes = MAX_ARCHIVE_BYTES,
  retiredDirectoryIdentity = null,
  feedMode = false,
  exclude = [],
  cloudMetadata = {},
  firstRun = false,
  maxEntries,
  chosenRootBinding = null,
  chosenReadGuard = null,
  deadlineAt = null,
  now = Date.now,
} = {}) {
  const files = [];
  const skipped = [];
  let complete = true;
  let bounded = false, scannedEntries = 0;
  if (maxEntries !== undefined && (!Number.isSafeInteger(maxEntries) || maxEntries < 1)) {
    throw new TypeError("the local scan ceiling must be a positive safe integer");
  }
  const entryCeiling = Math.min(maxEntries ?? Infinity,
    !chosenRootBinding && (firstRun || isWholeCloudRoot(root)) ? FIRST_LOCAL_SCAN_MAX_ENTRIES : Infinity);
  const prefixes = privatePrefixes.map((p) => p.toLowerCase());
  const isFeedExcluded = feedExclusionMatcher(feedMode ? exclude : []);
  const cloudReader = createCloudAvailabilityReader(cloudMetadata);

  let rootApproval;
  try {
    rootApproval = approveLocalRoot(root, cloudReader, chosenRootBinding, chosenReadGuard);
  } catch (error) {
    const waiting = cloudWaitingSkip(error, ".", true);
    return {
      files,
      skipped: [waiting || {
        path: root,
        reason: error?.code === 'CHOSEN_ROOT_IDENTITY_CHANGED' ? error.message : localFileSafetyReason(error),
        reason_code: error?.code === 'CHOSEN_ROOT_IDENTITY_CHANGED' ? 'chosen_root_identity_changed' : localFileSafetyCode(error),
        scope: "root",
      }],
      complete: !!waiting,
      bounded: false,
      scannedEntries: 0,
    };
  }

  const isPrivate = (rel) =>
    rel.split(/[\\/]/).some((seg) => prefixes.some((p) => seg.toLowerCase().startsWith(p)));

  // Read bounded chunks of namespace metadata, never readdirSync's complete
  // array. Count every directory entry, including exclusions and placeholders,
  // against one shared budget so a wide or deep provider root cannot evade it.
  function* directoryEntries(dir) {
    if (scannedEntries >= entryCeiling || (deadlineAt !== null && now() >= deadlineAt)) { bounded = true; return; }
    let handle;
    try {
      assertChosenRead(rootApproval);
      handle = opendirSync(dir, { bufferSize: 1 });
      assertChosenRead(rootApproval);
      let ended = false;
      while (!ended) {
        const entries = [];
        while (entries.length < 64 && scannedEntries < entryCeiling && (deadlineAt === null || now() < deadlineAt)) {
          const entry = handle.readSync();
          if (!entry) { ended = true; break; }
          scannedEntries++;
          entries.push(entry);
        }
        assertChosenRead(rootApproval);
        const metadata = cloudReader.many(entries.map(entry => join(dir, entry.name)));
        for (let i = 0; i < entries.length; i++) yield { entry: entries[i], cloud: metadata[i] };
        if (!ended && (scannedEntries >= entryCeiling || (deadlineAt !== null && now() >= deadlineAt))) { bounded = true; return; }
      }
    } catch (error) {
      if (error?.code === 'CHOSEN_ROOT_IDENTITY_CHANGED') throw error;
      skipped.push({ path: relative(root, dir) || ".",
        reason: `directory could not be read: ${error.code || "unavailable"}`,
        reason_code: "directory_read_failed", scope: "directory" });
      complete = false;
    } finally {
      if (handle) handle.closeSync();
    }
  }

  const visit = (dir) => {
    if (retiredDirectoryIdentity) {
      let identity;
      try {
        identity = statSync(dir, { bigint: true });
      } catch {
        identity = null;
      }
      if (identity &&
          String(identity.dev) === String(retiredDirectoryIdentity.dev) &&
          String(identity.ino) === String(retiredDirectoryIdentity.ino)) {
        throw new RetiredDirectoryEncounteredError();
      }
    }
    for (const { entry: e, cloud } of directoryEntries(dir)) {
      const full = join(dir, e.name);
      const rel = relative(root, full);
      if (e.isSymbolicLink() && !cloud.cloudPlaceholder) {
        // A link can stand in for one prior file or an entire prior subtree, so
        // its children were never enumerated and must never become deletion
        // evidence. That is a constraint on the REMOVAL path, and until 0.4.5 it
        // was enforced by failing the whole walk, which refused the send too.
        //
        // The cost of that was total. One junction anywhere under the corpus
        // root refused every document, not the link: on 2026-09-08 the same tree
        // sent 3,119 documents on 0.3.5 and INGEST_FAILED on 0.4.0, with nothing
        // on disk changed. The symlink test runs before the directory test, so
        // node_modules is silently skipped as a real folder and fatal as a
        // junction, and pnpm builds node_modules entirely out of links.
        //
        // Marked as a subtree skip instead. The caller shields every previously
        // known key under this path from removal, which keeps the invariant
        // exactly, and the documents that WERE enumerated can still be sent.
        skipped.push({
          path: rel,
          reason: "symbolic links and junctions are not ingested",
          subtree: true,
          coverage_gap: false,
          adjudication: "preserve_external_subtree",
          reason_code: "local_file_link_refused",
          scope: "subtree",
        });
        continue;
      }
      const directory = e.isDirectory() || (cloud.cloudPlaceholder && cloud.directory);
      // Before cloud hydration, size checks and the extractor registry. A
      // present photo protects the old family without authorizing removal.
      if (!photos && !directory && isImageFile(e.name)) {
        skipped.push({ path: rel, reason: PHOTOS_OFF_LINE, reason_code: "photos_off",
          coverage_gap: false, scope: "file" });
        continue;
      }
      if (chosenRootBinding) {
        // A known policy exclusion will never become an eligible original
        // after download. Apply it before availability so waiting counts do
        // not promise hidden, bookkeeping or private-prefix files later.
        if (e.name.startsWith('.') || (directory ? SKIP_DIRS.has(e.name) : JUNK_FILES.has(e.name.toLowerCase()))) continue;
        if (isPrivate(rel)) {
          skipped.push({ path: rel, reason: 'matched a private path prefix from the manifest',
            coverage_gap: false, adjudication: 'source_policy', reason_code: 'source_policy_excluded',
            scope: directory ? 'subtree' : 'file', ...(directory ? { subtree: true } : {}) });
          continue;
        }
      }
      // Unknown extensions need no data-fork open, including online-only
      // originals. The chosen-file count uses the same admission decision.
      if (chosenRootBinding && !directory && !(oldWordName(e.name) && canReadOldWord()) && !canExtract(e.name) && !['.mbox', '.zip'].includes(extensionOf(e.name))) {
        skipped.push({ path: rel, reason: 'this file type is not supported',
          reason_code: 'unsupported_format', scope: 'file', original_state: 'unsupported' });
        continue;
      }
      if (cloud.waiting) {
        const error = { code: cloud.metadataUnavailable ? "CLOUD_METADATA_WAITING" : "CLOUD_FILE_WAITING" };
        skipped.push(cloudWaitingSkip(error, rel, directory));
        continue;
      }
      if (directory) {
        if (feedMode && isFeedExcluded(rel, true)) {
          skipped.push({
            path: rel,
            reason: "matched corpora.upload.exclude",
            subtree: true,
            coverage_gap: false,
            adjudication: "feed_exclusion",
            reason_code: "source_policy_excluded",
            scope: "subtree",
          });
          continue;
        }
        if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        if (isPrivate(rel)) {
          skipped.push({
            path: rel,
            reason: "matched a private path prefix from the manifest",
            coverage_gap: false,
            adjudication: "source_policy",
            reason_code: "source_policy_excluded",
            scope: "subtree",
          });
          continue;
        }
        visit(full);
        continue;
      }
      if (!e.isFile() && !cloud.cloudPlaceholder) continue;
      if (e.name.startsWith(".")) continue;
      // macOS AppleDouble stubs. A Drive- or USB-synced corpus is full of them:
      // "._contract.pdf" sits beside "contract.pdf", carries only resource-fork
      // metadata, and every extractor fails on it. Counting those as errors
      // would bury the real failures in noise.
      if (e.name.startsWith("._")) continue;
      if (JUNK_FILES.has(e.name.toLowerCase())) continue;
      if (feedMode && isFeedExcluded(rel, false)) {
        skipped.push({
          path: rel,
          reason: "matched corpora.upload.exclude",
          coverage_gap: false,
          adjudication: "feed_exclusion",
          reason_code: "source_policy_excluded",
          scope: "file",
        });
        continue;
      }
      if (isPrivate(rel)) {
        skipped.push({
          path: rel,
          reason: "matched a private path prefix from the manifest",
          coverage_gap: false,
          adjudication: "source_policy",
          reason_code: "source_policy_excluded",
          scope: "file",
        });
        continue;
      }
      let approval;
      try {
        approval = approveWalkedFile(full, rootApproval, () => cloud);
      } catch (error) {
        const waiting = cloudWaitingSkip(error, rel);
        skipped.push(waiting || {
          path: rel,
          reason: localFileSafetyReason(error),
          reason_code: localFileSafetyCode(error),
          scope: "file",
          original_state: "unavailable",
        });
        // Any identity or containment failure means the walk did not establish
        // a complete deletion boundary, so no ingest or removal may run.
        if (!waiting) complete = false;
        continue;
      }
      const size = Number(approval.identity.size);
      if (!Number.isSafeInteger(size) || size < 0) {
        skipped.push({
          path: rel,
          reason: "file size could not be represented safely",
          reason_code: "local_file_size_unrepresentable",
          scope: "file",
          original_state: "unavailable",
        });
        complete = false;
        continue;
      }
      if (size === 0) {
        const emptySkip = {
          path: rel,
          reason: feedMode ? "placeholder or empty cloud stub was not loaded" : "file is empty",
          coverage_gap: false,
          adjudication: feedMode ? "preserve_placeholder" : "empty_content",
          reason_code: feedMode ? "local_feed_placeholder" : "empty_file",
          scope: "file",
          original_state: "empty",
        };
        Object.defineProperty(emptySkip, LOCAL_ASSESSMENT_HANDLE, {
          enumerable: false,
          value: {
            full,
            rel,
            name: e.name,
            size,
            sizeLimit: fileSizeLimitFor(e.name, maxBytes, archiveBytes),
            _localApproval: approval,
          },
        });
        skipped.push(emptySkip);
        continue;
      }
      const sizeLimit = fileSizeLimitFor(e.name, maxBytes, archiveBytes);
      if (size > sizeLimit) {
        skipped.push({
          path: rel,
          reason: `file is ${(size / 1048576).toFixed(1)}MB, over the ${(sizeLimit / 1048576).toFixed(0)}MB limit`,
          reason_code: "local_file_too_large",
          scope: "file",
          original_state: "unavailable",
        });
        continue;
      }
      const file = {
        full, rel, name: e.name, size, sizeLimit, _localApproval: approval,
        // Unlike a ZIP, an mbox can be admitted without buffering its complete
        // file. Keep the caller's archive bound as its parsing window instead.
        ...(extensionOf(e.name) === ".mbox" ? { mboxScanBytes: archiveBytes } : {}),
      };
      Object.defineProperty(file, CLOUD_READER, { value: cloudReader });
      files.push(file);
    }
  };

  try {
    visit(root);
    assertChosenRead(rootApproval);
  } catch (error) {
    if (error?.code !== 'CHOSEN_ROOT_IDENTITY_CHANGED') throw error;
    return { files: [], skipped: [{ path: '.', reason: error.message,
      reason_code: 'chosen_root_identity_changed', scope: 'root', subtree: true, coverage_gap: true }],
      complete: false, bounded: false, scannedEntries };
  }
  if (bounded) skipped.push({ path: ".", subtree: true, bounded: true, coverage_gap: true,
    adjudication: "preserve_scan_remainder", reason_code: "local_walk_bounded", scope: "subtree",
    reason: chosenRootBinding ? "remaining chosen files will be checked on a later run" : "remaining files will be checked in a smaller selected folder" });
  return { files, skipped, complete, bounded, scannedEntries };
}

const sha = (b) => createHash("sha256").update(b).digest("hex");

/** Private raw-byte evidence attached only to one-original document families. */
export const SOURCE_ORIGINAL_RECEIPT_VERSION = SOURCE_ORIGINAL_BINDING_CONTRACT_VERSION;

function sourceOriginalReceipt(file, contentSha256, byteCount) {
  // `source_id` carries the locator for an unsplit local document and
  // splitOversized records the same value as `metadata.part_of` for every
  // structural part. Do not duplicate that private path inside the receipt.
  canonicalLocalAssessmentLocator(String(file?.rel || "").split(sep).join("/"));
  return normalizeSourceOriginalReceipt({
    version: SOURCE_ORIGINAL_RECEIPT_VERSION,
    locator_kind: "source_relative_path",
    original_content_sha256: contentSha256,
    original_byte_count: byteCount,
  });
}

/** Same decode the core plain-text extractor uses: real encoding, BOM stripped. */
function decodeText(buf) {
  const enc = utf16Encoding(buf) || "utf-8";
  const text = new TextDecoder(enc, { fatal: false }).decode(buf);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const safeObservationFormat = (value) => {
  const normalized = String(value || "").toLowerCase().replace(/^\./, "");
  return /^[a-z0-9][a-z0-9+_-]{0,31}$/.test(normalized) ? normalized : "unknown";
};

const safeObservationReason = (value, fallback = null) => {
  const normalized = String(value || "").toLowerCase();
  return /^[a-z0-9][a-z0-9_]{0,63}$/.test(normalized) ? normalized : fallback;
};

function contentFreeOriginalObservation(state, {
  format = "unknown",
  reasonCode = null,
  textReliable = null,
  extractionComplete = null,
  pageCount = null,
  pageCountAuthoritative = false,
  multiRecord = false,
  contentSha256 = null,
  byteCount = null,
} = {}) {
  const requestedState = ORIGINAL_EXTRACTION_STATE_SET.has(state) ? state : "extraction_failed";
  // A producer must positively assert OCR reliability. This central guard also
  // protects callers that supply an older structured observation directly.
  const safeState = requestedState === "ocr_reliable" && textReliable !== true
    ? "ocr_partial"
    : requestedState;
  const normalizedFormat = safeObservationFormat(format);
  const expectedReason = ORIGINAL_REASON_CODE_BY_STATE[safeState];
  // Format extractors may carry a narrower internal detail code, but only the
  // storage contract's closed reason vocabulary may leave this boundary.
  const suppliedReason = safeObservationReason(reasonCode);
  const safeReason = ORIGINAL_ALLOWED_REASON_CODES_BY_STATE[safeState].has(suppliedReason)
    ? suppliedReason
    : expectedReason;
  const observedPdfPages = normalizedFormat === "pdf" &&
    Number.isInteger(pageCount) && pageCount >= 1 && pageCount <= 10_000 &&
    pageCountAuthoritative === true;
  const hasContentReceipt = safeState !== "unavailable" &&
    /^[a-f0-9]{64}$/.test(String(contentSha256 || "")) &&
    Number.isSafeInteger(byteCount) && byteCount >= 0;
  return Object.freeze({
    state: safeState,
    format: normalizedFormat,
    reason_code: safeReason,
    ...(typeof textReliable === "boolean" ? { text_reliable: textReliable } : {}),
    ...(typeof extractionComplete === "boolean"
      ? { extraction_complete: safeState === "ocr_partial" ? false : extractionComplete }
      : {}),
    page_count_state: normalizedFormat === "pdf"
      ? observedPdfPages ? "authoritative" : "unavailable"
      : "not_applicable",
    ...(observedPdfPages
      ? { page_count: pageCount, page_count_authoritative: true }
      : {}),
    ...(hasContentReceipt
      ? { original_content_sha256: contentSha256, original_byte_count: byteCount }
      : {}),
    ...(multiRecord === true ? { multi_record: true } : {}),
  });
}

function withOriginalContent(observation, buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) return observation;
  return contentFreeOriginalObservation(observation.state, {
    format: observation.format,
    reasonCode: observation.reason_code,
    textReliable: observation.text_reliable,
    extractionComplete: observation.extraction_complete,
    pageCount: observation.page_count,
    pageCountAuthoritative: observation.page_count_authoritative,
    multiRecord: observation.multi_record,
    contentSha256: sha(buf),
    byteCount: buf.byteLength,
  });
}

/**
 * Reduce an extractor result to the finite, content-free original-state
 * vocabulary. No error prose, filename, path, extracted text, or content hash
 * crosses this boundary.
 */
export function originalObservationFromExtraction(result, { format = "unknown" } = {}) {
  const structured = result?.observation;
  if (structured && ORIGINAL_EXTRACTION_STATE_SET.has(structured.state)) {
    return contentFreeOriginalObservation(structured.state, {
      format: structured.format || format,
      reasonCode: structured.reason_code,
      textReliable: structured.text_reliable,
      extractionComplete: structured.extraction_complete,
      pageCount: structured.page_count,
      pageCountAuthoritative: structured.page_count_authoritative,
      multiRecord: structured.multi_record,
      contentSha256: structured.original_content_sha256,
      byteCount: structured.original_byte_count,
    });
  }

  if (result?.unsupported === true) {
    return contentFreeOriginalObservation("unsupported", {
      format,
      reasonCode: "unsupported_format",
      extractionComplete: false,
    });
  }
  if (result?.provenance?.text_source === "ocr_partial") {
    return contentFreeOriginalObservation("ocr_partial", {
      format,
      reasonCode: "ocr_partial_review",
      textReliable: result.provenance.text_reliable === true,
      extractionComplete: false,
    });
  }
  if (result?.provenance?.text_source === "ocr") {
    const reliable = result.provenance.text_reliable === true;
    return contentFreeOriginalObservation(reliable ? "ocr_reliable" : "ocr_partial", {
      format,
      reasonCode: reliable ? "provenance_unassessed" : "ocr_partial_review",
      textReliable: reliable,
      extractionComplete: reliable,
    });
  }
  if (result?.error || result?.text == null) {
    return contentFreeOriginalObservation("extraction_failed", {
      format,
      reasonCode: "extraction_failed",
      extractionComplete: false,
    });
  }
  if (!String(result.text).trim()) {
    return contentFreeOriginalObservation("empty", {
      format,
      reasonCode: "empty_original",
      extractionComplete: true,
    });
  }
  return contentFreeOriginalObservation("native_readable", {
    format,
    reasonCode: "provenance_unassessed",
    textReliable: result.incomplete !== true,
    extractionComplete: result.incomplete !== true,
  });
}

function multiRecordKind(name, buf = null) {
  const ext = extensionOf(name);
  if (ext === ".mbox") return "mbox_archive";
  if (ext === ".zip") return "archive_container";
  if (!buf || isLikelyBinary(buf)) return null;

  let text;
  try { text = decodeText(buf); } catch { return null; }
  try {
    if (ext === ".txt" && detectWhatsAppExport(text)) return "whatsapp_export";
    if (ext === ".xml" && detectSmsBackupXml(text)) return "sms_export";
    if ((ext === ".html" || ext === ".htm") && detectGoogleVoiceTakeout(text)) return "voice_export";
    if (ext === ".json" && detectFacebookMessengerExport(text)) return "messenger_export";
  } catch {
    // A failed shape check proves no multi-record identity. The normal extractor
    // below still reports the exact readable/refused outcome for this original.
  }
  return null;
}

/**
 * Read one exact walked local original without OCR and return no document data.
 *
 * This is intentionally separate from prepare(): prepare may sessionize an
 * archive into many stored records and returns private paths/content. A
 * retrospective assessment cannot safely guess which of those records a legacy
 * candidate represented, so multi-record sources stop here as an ambiguity.
 */
export async function observeLocalOriginal(file) {
  const format = safeObservationFormat(extensionOf(file?.name));
  if (file?._assessmentObservation) {
    return contentFreeOriginalObservation(file._assessmentObservation.state, {
      format: file._assessmentObservation.format || format,
      reasonCode: file._assessmentObservation.reason_code,
      textReliable: file._assessmentObservation.text_reliable,
      extractionComplete: file._assessmentObservation.extraction_complete,
      pageCount: file._assessmentObservation.page_count,
      pageCountAuthoritative: file._assessmentObservation.page_count_authoritative,
      multiRecord: file._assessmentObservation.multi_record,
      contentSha256: file._assessmentObservation.original_content_sha256,
      byteCount: file._assessmentObservation.original_byte_count,
    });
  }

  const containerKind = multiRecordKind(file?.name);
  if (containerKind) {
    return contentFreeOriginalObservation("unsupported", {
      format,
      reasonCode: "unsupported_format",
      extractionComplete: false,
      multiRecord: true,
    });
  }
  const sizeLimit = Number.isSafeInteger(file?.sizeLimit)
    ? file.sizeLimit
    : fileSizeLimitFor(file?.name, undefined, MAX_ARCHIVE_BYTES);
  let buf;
  try {
    buf = readApprovedLocalFile(file, { maxBytes: sizeLimit });
  } catch {
    return contentFreeOriginalObservation("unavailable", {
      format,
      reasonCode: "original_unavailable",
      extractionComplete: false,
    });
  }
  if (!buf.length) {
    return withOriginalContent(contentFreeOriginalObservation("empty", {
      format,
      reasonCode: "empty_original",
      extractionComplete: true,
    }), buf);
  }

  const detectedContainer = multiRecordKind(file?.name, buf);
  if (detectedContainer) {
    return withOriginalContent(contentFreeOriginalObservation("unsupported", {
      format,
      reasonCode: "unsupported_format",
      extractionComplete: false,
      multiRecord: true,
    }), buf);
  }
  if (!canExtract(file?.name)) {
    return withOriginalContent(contentFreeOriginalObservation("unsupported", {
      format,
      reasonCode: "unsupported_format",
      extractionComplete: false,
    }), buf);
  }
  if (!isBinaryFormat(file.name) && isLikelyBinary(buf)) {
    return withOriginalContent(contentFreeOriginalObservation("extraction_failed", {
      format,
      reasonCode: "extraction_failed",
      extractionComplete: false,
    }), buf);
  }

  let result;
  try {
    if (extensionOf(file.name) === ".pdf") {
      result = await extractPdf(buf, {
        // Deliberately explicit: this assessment is never an OCR execution path.
        // It is also one raw-byte observation: a cold-file retry could describe
        // different bytes than the hash below, so assessment never retries.
        ocr: null,
      });
    } else {
      result = await extract(buf, file.name);
    }
  } catch {
    // The exact bytes were available and read successfully. A parser failure
    // is therefore an extraction failure, not evidence that the original was
    // unavailable.
    return withOriginalContent(contentFreeOriginalObservation("extraction_failed", {
      format,
      reasonCode: "extraction_failed",
      extractionComplete: false,
    }), buf);
  }

  if (typeof result?.text === "string" && result.text.trim()) {
    const quality = textQuality(result.text);
    if (!quality.ok) {
      return withOriginalContent(contentFreeOriginalObservation("extraction_failed", {
        format,
        reasonCode: "extraction_failed",
        extractionComplete: false,
      }), buf);
    }
  }
  return withOriginalContent(originalObservationFromExtraction(result, { format }), buf);
}

/** Validate one exact, private source-relative locator without resolving it. */
export function canonicalLocalAssessmentLocator(value) {
  if (typeof value !== "string" || !value ||
      new TextEncoder().encode(value).length > 2_048 ||
      value !== value.normalize("NFC") ||
      /[\u0000-\u001f\u007f]/.test(value) || value.includes("\\")) {
    throw new TypeError("each local assessment target must be one bounded source-relative locator");
  }
  const locator = value;
  if (locator.startsWith("/") || locator.endsWith("/") || locator.includes("//")) {
    throw new TypeError("local assessment targets must be relative to the approved source root");
  }
  const segments = locator.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new TypeError("local assessment targets may not contain empty, dot, or parent segments");
  }
  return locator;
}

/**
 * Resolve the deliberately tiny first-source pilot scope without walking the
 * source tree. The reviewed pilot uses a dedicated root containing one direct
 * file. Listing that one directory is enough to prove the scope has not grown;
 * no unrelated file is opened or extracted.
 *
 * The returned handle is private execution input for prepare(). It contains a
 * locator and filesystem identities and must never be printed in a public
 * receipt.
 */
export function resolveExactLocalFile(root, {
  relativeLocator,
  privatePrefixes = [],
  maxBytes = MAX_FILE_BYTES,
  requireDedicatedRoot = true,
} = {}) {
  if (typeof root !== "string" || !root || !isAbsolute(root)) {
    localFileFail("LOCAL_ROOT_NOT_ABSOLUTE", "the exact-file source root must be one absolute folder");
  }
  if (!Array.isArray(privatePrefixes) ||
      privatePrefixes.some((prefix) => typeof prefix !== "string")) {
    localFileFail("LOCAL_PRIVATE_PREFIX_POLICY_INVALID", "the private path-prefix policy is invalid");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FILE_BYTES) {
    localFileFail("LOCAL_FILE_LIMIT_INVALID", "the exact-file size limit is invalid");
  }

  const locator = canonicalLocalAssessmentLocator(relativeLocator);
  const segments = locator.split("/");
  const loweredPrefixes = privatePrefixes.map((prefix) => prefix.toLowerCase());
  if (segments.some((segment) =>
    loweredPrefixes.some((prefix) => segment.toLowerCase().startsWith(prefix)))) {
    localFileFail("LOCAL_FILE_PRIVATE_PREFIX", "the exact file matches a private path prefix");
  }
  if (multiRecordKind(locator) !== null) {
    localFileFail("LOCAL_FILE_MULTI_RECORD_REFUSED", "the exact-file pilot accepts one native document, not a multi-record container");
  }

  const rootPath = resolve(root);
  let rootBefore;
  try {
    const info = lstatSync(rootPath, { bigint: true });
    if (info.isSymbolicLink()) {
      localFileFail("LOCAL_ROOT_LINK_REFUSED", "the exact-file source root is a symbolic link or junction");
    }
    if (!info.isDirectory()) {
      localFileFail("LOCAL_ROOT_NOT_DIRECTORY", "the exact-file source root is not a directory");
    }
    rootBefore = directorySnapshot(info);
  } catch (error) {
    if (error instanceof LocalFileSafetyError) throw error;
    localFileFail("LOCAL_ROOT_METADATA_UNAVAILABLE", "the exact-file source root could not be inspected");
  }

  let rootDirect;
  let rootReal;
  try {
    rootDirect = directRealpath(rootPath);
    rootReal = process.platform === "win32" ? nativeRealpath(rootPath) : rootDirect;
  } catch {
    localFileFail("LOCAL_ROOT_REALPATH_UNAVAILABLE", "the exact-file source root identity could not be resolved");
  }
  if (comparablePath(rootDirect) !== comparablePath(rootPath)) {
    localFileFail("LOCAL_ROOT_LINK_REFUSED", "the exact-file source root or one of its ancestors is a symbolic link or junction");
  }

  let entries;
  try { entries = readdirSync(rootPath, { withFileTypes: true }); }
  catch { localFileFail("LOCAL_ROOT_LIST_UNAVAILABLE", "the exact-file source root could not be listed"); }
  if (requireDedicatedRoot !== true) {
    localFileFail("LOCAL_ROOT_SCOPE_INVALID", "the exact-file pilot requires one dedicated source root");
  }
  if (segments.length !== 1 || entries.length !== 1 || entries[0].name !== locator) {
    localFileFail("LOCAL_ROOT_SCOPE_CHANGED", "the exact-file source root must contain only the one approved direct file");
  }
  if (entries[0].isSymbolicLink() || !entries[0].isFile()) {
    localFileFail("LOCAL_FILE_NOT_REGULAR", "the approved source entry is not one direct regular file");
  }

  const full = join(rootPath, ...segments);
  if (!pathIsWithin(rootPath, full) || comparablePath(full) === comparablePath(rootPath)) {
    localFileFail("LOCAL_FILE_OUTSIDE_ROOT", "the exact file is outside the approved source root");
  }
  const approval = approveWalkedFile(full, { rootPath, rootReal });
  const size = Number(approval.identity.size);
  if (!Number.isSafeInteger(size) || size < 1) {
    localFileFail(
      size === 0 ? "LOCAL_FILE_EMPTY" : "LOCAL_FILE_SIZE_UNREPRESENTABLE",
      size === 0 ? "the exact-file pilot does not ingest an empty file" : "the exact file size is unavailable",
    );
  }
  if (size > maxBytes) {
    localFileFail("LOCAL_FILE_TOO_LARGE", "the exact file exceeds the reviewed pilot size bound");
  }

  let rootAfter;
  let finalEntries;
  try {
    const info = lstatSync(rootPath, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) {
      localFileFail("LOCAL_ROOT_IDENTITY_CHANGED", "the exact-file source root changed during validation");
    }
    rootAfter = directorySnapshot(info);
    finalEntries = readdirSync(rootPath, { withFileTypes: true });
  } catch (error) {
    if (error instanceof LocalFileSafetyError) throw error;
    localFileFail("LOCAL_ROOT_IDENTITY_CHANGED", "the exact-file source root changed during validation");
  }
  if (!sameDirectoryVersion(rootBefore, rootAfter) || finalEntries.length !== 1 ||
      finalEntries[0].name !== locator || finalEntries[0].isSymbolicLink() ||
      !finalEntries[0].isFile() || nativeRealpath(rootPath) !== rootReal) {
    localFileFail("LOCAL_ROOT_IDENTITY_CHANGED", "the exact-file source root changed during validation");
  }

  return Object.freeze({
    full,
    rel: locator,
    name: locator,
    size,
    sizeLimit: maxBytes,
    _localApproval: Object.freeze(approval),
    root_identity: Object.freeze({
      realpath: rootReal,
      ...rootAfter,
    }),
  });
}

function localAssessmentMarker(locator, state, reasonCode) {
  const multiRecord = multiRecordKind(locator) != null;
  return {
    rel: locator,
    name: basename(locator),
    _assessmentLocator: locator,
    _assessmentObservation: {
      state,
      format: safeObservationFormat(extensionOf(locator)),
      reason_code: reasonCode,
      extraction_complete: state === "empty",
      ...(multiRecord ? { multi_record: true } : {}),
      ...(state === "empty"
        ? { original_content_sha256: sha(Buffer.alloc(0)), original_byte_count: 0 }
        : {}),
    },
  };
}

/**
 * Resolve one explicit set of one to ten local originals by exact relative-path
 * equality. A missing target or incomplete walk returns no readable handles,
 * so a caller cannot accidentally assess a convenient near-match.
 */
export function localOriginalsForAssessment(root, {
  relativeLocators,
  privatePrefixes = [],
  maxBytes,
  archiveBytes = MAX_ARCHIVE_BYTES,
} = {}) {
  if (!Array.isArray(relativeLocators) || relativeLocators.length < 1 ||
      relativeLocators.length > MAX_LOCAL_ASSESSMENT_ORIGINALS) {
    throw new TypeError(`local source assessment requires 1 to ${MAX_LOCAL_ASSESSMENT_ORIGINALS} exact relative locators`);
  }
  const requested = relativeLocators.map(canonicalLocalAssessmentLocator);
  if (new Set(requested).size !== requested.length) {
    throw new TypeError("local source assessment target locators must be unique");
  }

  const walked = walk(root, { privatePrefixes, maxBytes, archiveBytes });
  const byLocator = new Map();
  let unrepresentableLocatorCount = 0;
  for (const file of walked.files) {
    let locator;
    try { locator = canonicalLocalAssessmentLocator(String(file.rel).split(sep).join("/")); }
    catch {
      unrepresentableLocatorCount++;
      continue;
    }
    byLocator.set(locator, { ...file, _assessmentLocator: locator });
  }
  for (const skipped of walked.skipped) {
    if (!ORIGINAL_EXTRACTION_STATE_SET.has(skipped.original_state)) continue;
    let locator;
    try { locator = canonicalLocalAssessmentLocator(String(skipped.path || "").split(sep).join("/")); }
    catch {
      unrepresentableLocatorCount++;
      continue;
    }
    byLocator.set(locator, localAssessmentMarker(
      locator,
      skipped.original_state,
      skipped.original_state === "empty" ? "empty_original" : "original_unavailable",
    ));
    if (skipped.original_state === "empty" && skipped[LOCAL_ASSESSMENT_HANDLE]) {
      byLocator.set(locator, {
        ...skipped[LOCAL_ASSESSMENT_HANDLE],
        _assessmentLocator: locator,
      });
    }
  }

  const policyFiles = new Map();
  for (const skipped of walked.skipped) {
    if (skipped.adjudication !== "source_policy") continue;
    let locator;
    try { locator = canonicalLocalAssessmentLocator(String(skipped.path || "").split(sep).join("/")); }
    catch {
      unrepresentableLocatorCount++;
      continue;
    }
    if (skipped.scope === "file") {
      // The parent directory enumeration observed this exact file before the
      // policy fence refused its contents. That is enough to preserve an exact
      // exclusion without claiming anything about the bytes.
      policyFiles.set(locator, localAssessmentMarker(locator, "unavailable", "source_policy_excluded"));
    }
  }

  const traversalGaps = walked.skipped.filter((skipped) =>
    skipped.coverage_gap !== false && !ORIGINAL_EXTRACTION_STATE_SET.has(skipped.original_state));
  const traversalComplete = walked.complete === true && traversalGaps.length === 0 &&
    unrepresentableLocatorCount === 0;
  const policyMarkerFor = (locator) => {
    if (policyFiles.has(locator)) return policyFiles.get(locator);
    // A policy-skipped subtree was not enumerated. Its marker proves only that
    // the directory boundary was excluded, not that a requested descendant
    // exists. Descendants therefore remain unresolved and block assessment.
    return null;
  };

  const resolved = requested.map((locator) => byLocator.get(locator) || policyMarkerFor(locator));
  const missingTargetCount = traversalComplete
    ? resolved.filter((file) => !file).length
    : null;
  const targetResolutionComplete = traversalComplete && missingTargetCount === 0;
  const originals = targetResolutionComplete
    ? resolved
    : requested.map((locator) => localAssessmentMarker(
        locator,
        "unavailable",
        policyMarkerFor(locator) ? "source_policy_excluded" : "original_unavailable",
      ));

  return Object.freeze({
    originals: Object.freeze(originals),
    target_count: requested.length,
    traversal_complete: traversalComplete,
    traversal_gap_count: traversalGaps.length + unrepresentableLocatorCount,
    target_resolution_complete: targetResolutionComplete,
    missing_target_count: missingTargetCount,
    truncated: false,
    max_originals: MAX_LOCAL_ASSESSMENT_ORIGINALS,
  });
}

/**
 * The document family that one multi-document source file produces.
 *
 * A message export is ONE file that becomes MANY documents, one per
 * conversation session, and each of those keeps its own message-namespace
 * identity (`message:<first message id>`) so a citation still points at the
 * conversation rather than at the container it arrived in. Nothing inside
 * those uids names the file, so the file cannot be reconciled or removed as a
 * unit unless every document it produced says out loud which file it came
 * from. `family_of` is that statement. It carries the FULLY QUALIFIED family
 * uid (`<source>:<path>`), so no prefixing rule has to be re-derived at read
 * time and no namespace can be guessed wrong.
 *
 * Deliberately NOT `part_of`. `part_of` means "this row is one slice of a
 * single logical document": storage counts a part_of family as ONE logical
 * document (worker store.js stats, worker index.js source receipts) and
 * collapses it into one inventory slot (store-d1.js listSourceFamilies). Two
 * conversation sessions out of one export are two logical documents with two
 * separate citations, so borrowing part_of for them would quietly mis-count
 * every message export. family_of adds the missing "same origin file" edge
 * without changing what a document is.
 */
export function sourceFileFamilyUid(file, sourceName) {
  return `${sourceName}:${String(file.rel).split(sep).join("/")}`;
}

/** Stamp every document a multi-document file produced with its family uid. */
function declareFamily(envelopes, familyUid) {
  return envelopes.map((envelope) => {
    // One raw file produced several independently addressed documents. There
    // is no authoritative per-result byte binding yet, so a producer must not
    // let one file receipt look like proof for every `family_of` member.
    const withoutAmbiguousOriginal = { ...envelope };
    delete withoutAmbiguousOriginal.source_original_receipt;
    return restampFirstPartySourceProvenance(withoutAmbiguousOriginal, {
      // Family declaration changes identity, not extraction facts. Preserve a
      // producer omission so the shared boundary records unknown/unavailable.
      textSource: envelope.text_source,
      textReliable: envelope.text_reliable,
      metadataPatch: { family_of: familyUid },
    });
  });
}

/**
 * One export file, many documents. Sessionizes through the same
 * message-session.mjs every other chat platform uses, so a WhatsApp export
 * lands identically to iMessage/SMS/Messenger history once those connectors
 * exist. Returns `envelopes` (plural) rather than `envelope`; the caller in
 * cmdIngest keys the whole family on the file's own path since there is no
 * single document identity to key on.
 */
async function prepareWhatsAppExport(file, buf, hash, { sourceName }) {
  const text = decodeText(buf);
  const threadId = `${sourceName}:${file.rel.split(sep).join("/")}`;
  const threadTitle = deriveThreadTitle(file.name);
  const parsed = await parseWhatsAppExport(text, { threadId, threadTitle });

  if (parsed.ambiguous) {
    return {
      hash,
      skip: {
        path: file.rel,
        reason:
          "this WhatsApp export's dates could not be safely resolved (day/month order is " +
          "ambiguous and the chat is too short or too regular to tell from ordering alone). " +
          "Refusing to guess rather than risk silently mis-dating every message. Check what " +
          "regional date format the exporting phone uses, or export a longer history.",
      },
    };
  }
  if (!parsed.rows.length) {
    return {
      hash,
      skip: {
        path: file.rel,
        reason: `no addressable messages found (${parsed.skippedMedia} media placeholder(s), ` +
          `${parsed.skippedSystem} system notice(s) skipped)`,
      },
    };
  }

  const sessionizer = new MessageSessionizer({ groupingTimezone: "UTC" });
  const envelopes = [];
  for (const row of parsed.rows) envelopes.push(...sessionizer.push(row));
  envelopes.push(...sessionizer.finish());

  return {
    hash,
    envelopes: declareFamily(envelopes, sourceFileFamilyUid(file, sourceName)),
    ...(parsed.skippedMedia
      ? {
          note: `${parsed.skippedMedia} media or deleted-message placeholder(s) were not represented`,
          incomplete: true,
        }
      : {}),
  };
}

/**
 * One SMS Backup & Restore .xml file, many documents. Unlike a WhatsApp
 * export, one file here usually holds EVERY conversation, not just one;
 * message-session.mjs's per-thread session tracking handles the interleaved
 * result correctly as long as rows arrive in overall chronological order,
 * which parseSmsBackupXml already guarantees by sorting.
 */
function prepareSmsBackupXml(file, buf, hash, { sourceName }) {
  const text = decodeText(buf);
  // A customer may load several overlapping phone-backup snapshots. Include
  // the export file identity in every thread id so two files cannot generate
  // the same document uid and silently overwrite each other's family.
  const parsed = parseSmsBackupXml(text, {
    sourceLabel: sourceFileFamilyUid(file, sourceName),
  });

  if (!parsed.rows.length) {
    return {
      hash,
      skip: {
        path: file.rel,
        reason: `no addressable SMS messages found (${parsed.skippedEmpty} empty/unreadable, ` +
          `${parsed.skippedMms} MMS entries not parsed by this version)`,
      },
    };
  }

  const sessionizer = new MessageSessionizer({ groupingTimezone: "UTC" });
  const envelopes = [];
  for (const row of parsed.rows) envelopes.push(...sessionizer.push(row));
  envelopes.push(...sessionizer.finish());
  const omissions = parsed.skippedEmpty + parsed.skippedMms;
  const integrityNotes = [
    !parsed.rootClosed ? "the export ended before </smses>" : null,
    parsed.malformed ? `${parsed.malformed} malformed SMS entr${parsed.malformed === 1 ? "y was" : "ies were"} detected` : null,
    parsed.countMismatch
      ? `the export declared ${parsed.declaredCount} entries but ${parsed.entriesSeen} were present`
      : null,
  ].filter(Boolean);
  return {
    hash,
    envelopes: declareFamily(envelopes, sourceFileFamilyUid(file, sourceName)),
    ...(omissions || parsed.incomplete
      ? {
          note: `${parsed.skippedEmpty} empty or unreadable SMS entr${parsed.skippedEmpty === 1 ? "y" : "ies"} and ` +
            `${parsed.skippedMms} MMS entr${parsed.skippedMms === 1 ? "y was" : "ies were"} not represented` +
            (integrityNotes.length ? `; ${integrityNotes.join("; ")}` : ""),
          incomplete: true,
        }
      : {}),
  };
}

/** One Google Voice Takeout conversation page, many documents. */
function prepareGoogleVoiceTakeout(file, buf, hash, { sourceName }) {
  const text = decodeText(buf);
  const threadId = `${sourceName}:${file.rel.split(sep).join("/")}`;
  const threadTitle = deriveVoiceThreadTitle(file.name);
  const parsed = parseGoogleVoiceTakeout(text, { threadId, threadTitle });

  if (!parsed.rows.length) {
    return {
      hash,
      skip: {
        path: file.rel,
        reason: "no message text found in this Takeout page (likely a call or voicemail " +
          "record sharing the same export template, not a text conversation)",
      },
    };
  }

  const sessionizer = new MessageSessionizer({ groupingTimezone: "UTC" });
  const envelopes = [];
  for (const row of parsed.rows) envelopes.push(...sessionizer.push(row));
  envelopes.push(...sessionizer.finish());
  return {
    hash,
    envelopes: declareFamily(envelopes, sourceFileFamilyUid(file, sourceName)),
    ...(parsed.skippedNonMessage
      ? {
          note: `${parsed.skippedNonMessage} call, voicemail, empty, or malformed entr${parsed.skippedNonMessage === 1 ? "y was" : "ies were"} not represented`,
          incomplete: true,
        }
      : {}),
  };
}

/** One Meta Download Your Information thread file, many bounded sessions. */
function prepareFacebookMessengerExport(file, buf, hash, { sourceName }) {
  const text = decodeText(buf);
  const fallbackThreadId = file.rel.split(sep).join("/");
  const parsed = parseFacebookMessengerExport(text, { sourceLabel: sourceName, fallbackThreadId });
  if (parsed.error || !parsed.rows.length) {
    return {
      hash,
      skip: {
        path: file.rel,
        reason: parsed.error ||
          `no addressable Messenger text found (${parsed.skippedMedia} attachment-only, ` +
          `${parsed.skippedUnavailable} unavailable/unsent, ${parsed.skippedMalformed} malformed)`,
      },
    };
  }
  const sessionizer = new MessageSessionizer({ groupingTimezone: "UTC" });
  const envelopes = [];
  for (const row of parsed.rows) envelopes.push(...sessionizer.push(row));
  envelopes.push(...sessionizer.finish());
  return {
    hash,
    envelopes: declareFamily(envelopes, sourceFileFamilyUid(file, sourceName)),
    note: [
      parsed.skippedMedia ? `${parsed.skippedMedia} attachment-only message(s) not represented` : null,
      parsed.skippedUnavailable ? `${parsed.skippedUnavailable} unavailable or unsent message(s) not represented` : null,
      parsed.skippedMalformed ? `${parsed.skippedMalformed} malformed message(s) not represented` : null,
    ].filter(Boolean).join("; ") || null,
    ...(parsed.skippedMedia || parsed.skippedUnavailable || parsed.skippedMalformed
      ? { incomplete: true }
      : {}),
  };
}

/** One LinkedIn account-owner export ZIP, one document per recognized CSV. */
function prepareLinkedInExport(file, buf, hash, { sourceName }) {
  const parsed = parseLinkedInArchive(buf, { sourceName, archivePath: file.rel });
  if (parsed.error || !parsed.envelopes.length) {
    return {
      hash,
      skip: { path: file.rel, reason: parsed.error || "the LinkedIn export contains no readable data rows" },
    };
  }
  const omittedRows = parsed.envelopes.reduce(
    (total, envelope) => total + Math.max(0, Number(envelope?.metadata?.omitted_row_count || 0)),
    0,
  );
  const notes = [
    parsed.skipped.length
      ? `${parsed.skipped.length} recognized LinkedIn CSV file(s) were empty or unreadable`
      : null,
    omittedRows ? `${omittedRows} LinkedIn row(s) beyond the per-file limit were not represented` : null,
  ].filter(Boolean);
  return {
    hash,
    envelopes: declareFamily(parsed.envelopes, sourceFileFamilyUid(file, sourceName)),
    note: notes.join("; ") || null,
    ...(parsed.skipped.length || omittedRows ? { incomplete: true } : {}),
  };
}

/**
 * One mail archive, many documents.
 *
 * An mbox indexed whole is one enormous document dated by whichever message
 * happened to come first, and every citation into it points at a filename
 * instead of a message. Splitting it is what makes "export to .mbox and load
 * the folder" a real answer rather than a shape of one.
 *
 * Every message goes through the SAME `.eml` reader the single-message path
 * uses, so nothing about MIME, encoded subjects or multipart bodies is decided
 * twice.
 */
async function prepareMboxArchive(file, { sourceName, scanBytes }) {
  const splitter = new MboxStreamSplitter({
    maxScanBytes: scanBytes,
    maxMessageBytes: MAX_MBOX_MESSAGE_BYTES,
  });
  const hasher = createHash("sha256");
  const relPath = file.rel.split(sep).join("/");
  const envelopes = [];
  let unreadAttachments = 0;
  let unreadable = 0;
  let oversized = 0;

  const accept = async (item) => {
    if (item.oversized) {
      oversized++;
      return;
    }
    let parsed;
    try {
      parsed = await parseEmailMessage(item.message);
    } catch {
      unreadable++;
      return;
    }
    unreadAttachments += parsed.unread?.attachments || 0;
    const text = parsed.error ? "" : String(parsed.text || "").trim();
    // The same floor every other document clears. A message that is only
    // headers is not worth an embedding and would dilute the ones that are.
    if (!textQuality(text).ok) {
      unreadable++;
      return;
    }
    const key = mboxMessageKey(relPath, parsed.messageId, item.ordinal);
    envelopes.push({
      source_type: sourceName,
      source_id: key,
      title: parsed.subject || `Message ${item.ordinal} from ${basename(file.name)}`,
      content: text,
      // The message's own Date header, which is the one date about an email
      // that is neither a guess nor a filesystem artefact.
      occurred_at: parsed.occurredAt,
      date_source: parsed.occurredAt ? "mbox:date_header" : "none",
      date_reliable: !!parsed.occurredAt,
      text_source: "native",
      text_reliable: true,
      uri: key,
      metadata: {
        category: sourceName,
        extracted_as: "email",
        archive: relPath,
        message_number: item.ordinal,
        ...(parsed.from ? { sender: parsed.from } : {}),
      },
    });
  };

  // Every byte contributes to the resume hash, including bytes beyond the
  // bounded parsing window. A same-size edit late in a large archive therefore
  // cannot reuse stale `done` state. The splitter itself retains at most one
  // bounded message plus the accepted envelopes, never the raw archive.
  for (const chunk of streamApprovedLocalFile(file)) {
    hasher.update(chunk);
    for (const item of splitter.push(chunk)) await accept(item);
  }
  for (const item of splitter.finish()) await accept(item);

  const hash = hasher.digest("hex");
  const stats = splitter.stats;
  const incomplete = unreadAttachments > 0 || unreadable > 0 || oversized > 0 || stats.truncated;

  if (!envelopes.length) {
    let reason;
    if (stats.truncated) {
      reason =
        `no complete readable message was found inside the first ${(scanBytes / 1048576).toFixed(0)}MB ` +
        "of this mail archive; later bytes were not indexed";
    } else if (!stats.separatorLines) {
      reason = "this .mbox file has no message separator line in it, so it is not a mail archive";
    } else {
      reason = `none of the ${stats.messageCount} message(s) in this mail archive could be read`;
    }
    return {
      hash,
      skip: {
        path: file.rel,
        reason,
      },
      ...(incomplete ? { incomplete: true } : {}),
    };
  }

  const note = [
    `${envelopes.length} message(s) loaded from this archive`,
    unreadable ? `${unreadable} complete message(s) could not be read` : null,
    oversized
      ? `${oversized} message(s) exceeded the ${(MAX_MBOX_MESSAGE_BYTES / 1048576).toFixed(0)}MB per-message limit`
      : null,
    stats.truncated
      ? `only complete messages ending inside the first ${(scanBytes / 1048576).toFixed(0)}MB were considered; later messages were not indexed`
      : null,
  ].filter(Boolean).join("; ");

  const prepared = incomplete
    ? envelopes.map((envelope) => ({
      ...envelope,
      metadata: { ...envelope.metadata, extraction_incomplete: true },
    }))
    : envelopes;
  return {
    hash,
    // Every OTHER multi-document producer stamps its family here, and this one
    // did not. That is not a cosmetic omission: cmdIngestLocal hard-throws when
    // a multi-envelope result carries no declaration, so a single .mbox
    // anywhere under an ingested folder aborted the WHOLE run, dry run
    // included, and took every unrelated file in that folder with it.
    envelopes: declareFamily(prepared, sourceFileFamilyUid(file, sourceName)),
    ...(unreadAttachments ? { unread: { reason: "attachment", attachments: unreadAttachments } } : {}),
    note,
    ...(incomplete ? { incomplete: true } : {}),
  };
}

/**
 * What this source loaded before and can no longer find.
 *
 * A scheduled folder lane has to answer for deletions or it is not a mirror of
 * the folder, it is an append-only pile that quietly disagrees with the client
 * about what exists. Kept as a pure function of two sets so the decision can
 * be tested without a network, and so the caller can put the result through
 * the same removal-plan guard every other source's deletions go through.
 *
 * `present` must include files the walk SKIPPED as well as the ones it
 * accepted. A file that is still on disk but was skipped this run for being
 * empty, oversized or private has not vanished, and removing its document
 * because a reason changed is a different decision with a different name.
 */
export function removedSinceLastRun(knownKeys, present) {
  const here = present instanceof Set ? present : new Set(present || []);
  return [...(knownKeys instanceof Set ? knownKeys : new Set(knownKeys || []))]
    .filter((key) => !here.has(key))
    .sort();
}

/**
 * Read one file and turn it into an ingest envelope, or into a reasoned skip.
 */
export async function prepare(file, { sourceName, ocr = null, photos = true, holdPhoto = false, readReportCompany = false, acceptedPhotoHash, oldWord, onTable, acceptedPdfHash, pictureReview }) {
  if (!photos && isImageFile(file.name)) return { skip: { path: file.rel, code: "photos_off", reason: PHOTOS_OFF_LINE, coverage_gap: false } };
  const ext = extensionOf(file.name);

  const word = ext === ".doc";
  if (word && !canReadOldWord(oldWord))
    return {skip:{path:file.rel, code:"unsupported_format", reason:OLD_WORD_UNSUPPORTED}};

  // Local mbox archives are admitted independently of their total size. The
  // stream reader hashes every byte for resume integrity while the parser keeps
  // only complete messages inside a bounded window. Do this before the generic
  // whole-file read, otherwise the old 64MB allocation/refusal path still wins.
  if (ext === ".mbox") {
    const scanBytes = Number.isSafeInteger(file?.mboxScanBytes) && file.mboxScanBytes > 0
      ? file.mboxScanBytes
      : MAX_ARCHIVE_BYTES;
    try {
      return await prepareMboxArchive(file, { sourceName, scanBytes });
    } catch (error) {
      return { skip: cloudWaitingSkip(error, file.rel) || { path: file.rel, reason: localFileSafetyReason(error) } };
    }
  }

  let buf;
  const sizeLimit = Number.isSafeInteger(file?.sizeLimit)
    ? file.sizeLimit
    : fileSizeLimitFor(file?.name, undefined, MAX_ARCHIVE_BYTES);
  try {
    buf = readApprovedLocalFile(file, { maxBytes: sizeLimit });
  } catch (e) {
    return { skip: cloudWaitingSkip(e, file.rel) || { path: file.rel, reason: localFileSafetyReason(e) } };
  }
  let hash = sha(buf);
  let actualBytes = buf.length;
  // A stored scan is identified by the byte hash, never by a filename or
  // timestamp alone. Changed bytes always take the ordinary extraction path.
  const samePdf = ext === ".pdf" && acceptedPdfHash === hash;
  if (samePdf && !pictureReview) return { hash, unchangedPdf: true };
  if (acceptedPhotoHash === hash && photoMime(ext)) return { hash, unchangedPhoto: true };
  if (holdPhoto && photoMime(ext)) return { photoHeld:true };

  // Content-sniffed, not extension-alone: most files with these extensions
  // are not a message export, and the ordinary extractor below is exactly
  // right for them. Only a file that actually looks like one of these three
  // shapes routes to its own sessionizing parser.
  if (ext === ".txt" && !isLikelyBinary(buf)) {
    const peek = decodeText(buf);
    if (detectWhatsAppExport(peek)) {
      return prepareWhatsAppExport(file, buf, hash, { sourceName });
    }
  }
  if (ext === ".xml" && !isLikelyBinary(buf)) {
    const peek = decodeText(buf);
    if (detectSmsBackupXml(peek)) {
      return prepareSmsBackupXml(file, buf, hash, { sourceName });
    }
  }
  if ((ext === ".html" || ext === ".htm") && !isLikelyBinary(buf)) {
    const peek = decodeText(buf);
    if (detectGoogleVoiceTakeout(peek)) {
      return prepareGoogleVoiceTakeout(file, buf, hash, { sourceName });
    }
  }
  if (ext === ".json" && !isLikelyBinary(buf)) {
    const peek = decodeText(buf);
    if (detectFacebookMessengerExport(peek)) {
      return prepareFacebookMessengerExport(file, buf, hash, { sourceName });
    }
  }

  // LinkedIn's supported path is the account owner's Download Your Data ZIP.
  // Every ZIP is safety-validated here; an unrelated ZIP receives an explicit
  // "no recognized LinkedIn CSV" outcome rather than a generic binary skip.
  if (ext === ".zip") {
    return prepareLinkedInExport(file, buf, hash, { sourceName });
  }

  if (!word && !canExtract(file.name)) {
    return { hash, skip: { path: file.rel, code: "unsupported_format", reason: `no extractor for "${extensionOf(file.name) || "(no extension)"}" files` } };
  }
  // Checked on raw bytes, before any decode: decoding binary as UTF-8 yields
  // replacement characters that then read as ordinary text.
  //
  // Skipped for formats that are legitimately binary containers (PDF, the OOXML
  // family, .xls). Their extractors take bytes by design, and applying this
  // guard to them rejects every PDF and Word document in a corpus with a reason
  // that is technically true and completely unhelpful.
  if (!word && !isBinaryFormat(file.name) && isLikelyBinary(buf)) {
    return { hash, skip: { path: file.rel, reason: "the file is binary, not text" } };
  }

  // The reread callback exists for cloud-synced folders: see the PDF extractor
  // for why an empty first pass is not proof of an empty document.
  const localSourceLocator = file.rel.split(sep).join("/");
  const got = word ? readOldWord(buf, oldWord) : await extract(buf, file.name, {
    onTable,
    reread: () => {
      try {
        return readApprovedLocalFile(file, { maxBytes: sizeLimit });
      } catch {
        return null;
      }
    },
    // Couple the receipt to the PDF parse that won. The extractor can discard
    // an empty or failed reread and OCR the first pass instead; merely reading
    // fresh bytes is therefore not enough to make them authoritative.
    onRereadAccepted: (reread) => {
      hash = sha(reread);
      actualBytes = reread.length;
    },
    // Null on a dry run and whenever OCR is off, so the cheapest command stays
    // the cheapest command and nothing bills the owner without being asked.
    ocr,
    ...(samePdf || !acceptedPdfHash ? { pictureReview } : {}),
    ...(readReportCompany ? { readReportCompany } : {}),
    ...(ocr ? {
      ocrDocument: { source: sourceName, sourceItemId: localSourceLocator },
    } : {}),
  });
  // Keep the extractor's closed, content-free observation even when the
  // document itself is refused. Scanned PDFs intentionally return no text,
  // so dropping this beside the human skip reason erased the authoritative
  // page count that a read-only OCR plan needs. This object contains no path,
  // filename, extracted text, or raw parser error.
  const observation = originalObservationFromExtraction(got, { format: ext });
  if (got.error || got.text == null) {
    // Only a proven signature mismatch needs a different copy. A decoder
    // failure on a matching file still counts as a failed read and retries.
    const mismatchedPhoto = got.code === "photo_unreadable" && !got.retryable &&
      photoMime(ext) && !photoMatchesType(buf, photoMime(ext));
    return {
      hash,
      observation,
      ...(mismatchedPhoto ? { unread: { reason: "unsupported" } } : {}),
      skip: {
        path: file.rel,
        reason: got.error || "extraction produced nothing",
        ...(got.code ? { code: got.code } : {}),
        ...(got.retryable === true ? { retryable: true } : {}),
      },
    };
  }

  const q = textQuality(got.text);
  if (!q.ok) {
    return {
      hash,
      observation,
      skip: { path: file.rel, reason: q.reason, metrics: q.metrics },
    };
  }

  // A format that extracted something but wants to flag it (a mostly-image PDF,
  // a truncated sheet) is reported alongside the document, not instead of it.
  const note = got.note || null;

  // NOT the file mtime. See ingest/doc-date.mjs for why that is refused outright.
  const dd = documentDate({ filename: file.name, relPath: dirname(file.rel), contentHead: got.text });
  let originalByteReceipt = null;
  let originalBindingUnavailableReason = null;
  try {
    originalByteReceipt = sourceOriginalReceipt(file, hash, actualBytes);
  } catch (error) {
    // macOS commonly exposes decomposed Unicode filenames. Preserve the
    // existing source_id byte-for-byte so an upgrade cannot fork a document's
    // identity. Such a row remains explicitly unbound instead of aborting the
    // entire source run or HMAC-sealing a normalization collision.
    if (localSourceLocator !== localSourceLocator.normalize("NFC")) {
      canonicalLocalAssessmentLocator(localSourceLocator.normalize("NFC"));
      originalBindingUnavailableReason = "source_locator_not_nfc";
    } else {
      throw error;
    }
  }

  // These bytes may be stored from before scanned pages beside typed ones were
  // accounted for. The fuller reading has its own mark, so it is sent once,
  // and a later, poorer reading of the same bytes never replaces it.
  const scansRead = got.provenance?.keeps_typed_text === true;
  const typedReliable = got.observation?.text_reliable === true;
  const readHash = scansRead || (got.incomplete && typedReliable) ? sha(`${hash}:scanned pages read`) : null;

  return {
    ...(got.unread ? { unread: got.unread } : {}),
    ...(got.incomplete ? { incomplete: true } : {}),
    observation,
    hash: scansRead ? readHash : readHash ? sha(`${hash}:scanned pages named`) : hash,
    ...(readHash ? { readHash } : {}),
    observation,
    ...(got.reportCompany ? { reportCompany: got.reportCompany } : {}),
    ...(Array.isArray(got.ocr_page_request_ids)
      ? { ocrPageRequestIds: [...got.ocr_page_request_ids] }
      : {}),
    envelope: {
      source_type: sourceName,
      source_id: localSourceLocator,
      ...(got.photo_original ? { photo_original: got.photo_original } : {}),
      // The full-admin-authorized local ingester attests to the exact
      // descriptor bytes used by extraction. The Worker derives the transient
      // locator from source_id/part_of and never needs a second path copy here.
      ...(originalByteReceipt ? { source_original_receipt: originalByteReceipt } : {}),
      title: basename(file.name, extensionOf(file.name)) || file.name,
      content: got.text,
      occurred_at: dd.value ? new Date(dd.value).toISOString() : null,
      date_source: dd.source,
      date_reliable: dd.reliable,
      uri: localSourceLocator,
      // Promoted out of metadata on purpose: these two reach a citation, and a
      // flag that never reaches the reader is not a flag.
      ...(got.provenance
        ? { text_source: got.provenance.text_source, text_reliable: got.provenance.text_reliable }
        // Typed text stays reliable when what is missing is a named scanned page.
        : { text_source: "native", text_reliable: got.incomplete !== true || typedReliable }),
      metadata: {
        category: sourceName, extracted_as: got.how, bytes: actualBytes,
        ...(note ? { extraction_note: note } : {}),
        ...(got.incomplete === true ? { extraction_incomplete: true } : {}),
        ...(got.provenance ? { ocr: got.provenance } : {}),
        ...(originalBindingUnavailableReason ? {
          source_original_binding_status: "unavailable",
          source_original_binding_reason: originalBindingUnavailableReason,
        } : {}),
      },
    },
    note,
    ...(got.incomplete === true ? { incomplete: true } : {}),
  };
}

/**
 * Extract and emit batches as they fill, instead of building the whole corpus
 * in memory first.
 *
 * THE MEASUREMENT THAT FORCED THIS
 *
 * 250 extractable files held 18.3M characters and grew RSS by 584MB. The same
 * corpus has 3,646 extractable files, projecting ~540MB of live string data
 * before the first byte is sent. At the tens-of-thousands scale a real client
 * has, it is several gigabytes: past V8's default old space on a laptop, where
 * it dies with a raw heap-limit abort that no error handler can catch.
 *
 * The second failure was quieter and just as bad. Resume state is only written
 * after a batch is SENT, so an interrupt during the extraction phase threw away
 * every minute of work and restarted from zero, while the module header
 * promised that a re-run "skips what already landed".
 *
 * Streaming fixes both: peak memory is one batch, progress is continuous
 * instead of a long silence, and an interrupt costs at most one batch.
 */
export async function* batchStream(files, prepareOne, {
  maxDocs = 50,
  maxBytes = 900_000,
  maxStatements = 810,
  onSkip,
  onProgress,
  onPrepareError,
} = {}) {
  let cur = [];
  let bytes = 0;
  let statements = 0;
  let scanned = 0;

  // `for await` also accepts ordinary arrays. Remote connectors can therefore
  // feed a paginated async iterator without first collecting every Drive file
  // or Gmail id, while the local walker keeps using the exact same path.
  for await (const f of files) {
    scanned++;
    let r;
    try {
      r = await prepareOne(f);
    } catch (error) {
      // Isolation is opt-in. Remote cursor paths and callers with no explicit
      // per-file recovery contract retain the historical fail-closed behavior.
      // The handler must positively claim the error; returning anything else
      // preserves the original exception and its safety semantics.
      if (error?.llm_cap_exceeded) {
        if (cur.length) yield cur;
        throw error;
      }
      if (!onPrepareError || await onPrepareError(error, f) !== true) throw error;
      if (onProgress) onProgress(scanned, f);
      continue;
    }
    if (onProgress) onProgress(scanned, f);
    if (!r) continue;
    if (r.skip) {
      if (onSkip) onSkip(r.skip);
      continue;
    }
    if (r.unchanged) continue;

    // A remote producer may need the split count before anything is sent so it
    // can reconcile an old document family safely. Let it supply the one-file
    // split rather than doing the same large string slicing twice.
    const stampSource = (envelope) => restampFirstPartySourceProvenance(envelope, {
      // Batching and splitting do not establish a text origin. If a producer
      // did not assess it, keep the normalized unknown/unavailable receipt.
      textSource: envelope?.text_source,
      textReliable: envelope?.text_reliable,
    });
    const envelopes = r.envelopes
      ? r.envelopes.map(stampSource)
      : splitOversized(stampSource(r.envelope));
    const { envelope: _envelope, envelopes: _envelopes, unchanged: _unchanged, skip: _skip, ...context } = r;
    for (const envelope of envelopes) {
      const n = envelopeBytes(envelope);
      // Same statement ceiling as batches(): the worker refuses any batch
      // whose conservative D1 estimate exceeds its budget, and chunk weight
      // is invisible to document count and bytes. This loop is the one the
      // Drive and Gmail connectors stream through — the first fix landed
      // only in batches() and the very next Drive catch-up refused again.
      const stmts = estimatedStatements(envelope);
      if (cur.length && (cur.length >= maxDocs || bytes + n > maxBytes || statements + stmts > maxStatements)) {
        yield cur;
        cur = [];
        bytes = 0;
        statements = 0;
      }
      // Preserve connector bookkeeping such as stateKey, deferState and the
      // family plan. The previous fixed three-field wrapper silently discarded
      // those fields, which made the streaming helper unsafe for remote resume.
      cur.push({ ...context, envelope });
      bytes += n;
      statements += stmts;
    }
    // A metered original has a short-lived replay handoff. Finish its batch
    // and let the caller acknowledge delivery before starting another scan.
    if (cur.length && context.familyPlan?.ocrPageRequestIds?.length) {
      yield cur;
      cur = [];
      bytes = 0;
      statements = 0;
    }
  }
  if (cur.length) yield cur;
}

/**
 * Run `fn` over an iterable with a bounded number in flight, yielding results
 * in the ORIGINAL order.
 *
 * Why this exists: a remote connector's per-item fetch (one Gmail
 * `messages.get`, about 300 ms) was awaited serially inside batchStream, so a
 * 190k-message mailbox took about twenty hours no matter how quickly the brain
 * accepted batches. Measured on that mailbox, eight in flight was seven times
 * faster with no errors. Overlapping the fetches is the whole gain; everything
 * downstream (credential scan, batching, resume state) still sees one item at a
 * time, in order, exactly as before.
 *
 * Order is not cosmetic. Resume state and the document family plan reason
 * about "everything before this batch has landed". An out-of-order yield could
 * record a later item as done while an earlier one was still in flight, and an
 * interrupt at that moment would skip the earlier item on every future run.
 *
 * Errors: a rejection surfaces when its item's turn comes, so the caller sees
 * the same failure at the same position it would have seen serially. Items
 * already in flight are allowed to settle first, so none is left behind as an
 * unhandled rejection, and no further items are started.
 */
export async function* prefetch(items, fn, { concurrency = 8 } = {}) {
  const width = Math.max(1, Math.floor(Number(concurrency) || 1));
  const iter = items[Symbol.asyncIterator] ? items[Symbol.asyncIterator]() : items[Symbol.iterator]();
  const window = [];
  let sourceDone = false; // the source reported done: nothing left to pull
  let stopping = false;   // an item failed: pull nothing more, let in-flight settle

  const fill = async () => {
    while (!stopping && !sourceDone && window.length < width) {
      const next = await iter.next();
      if (next.done) {
        sourceDone = true;
        break;
      }
      if (stopping) break;
      const p = Promise.resolve(next.value).then(fn);
      // Observed later, in order. Without this a rejection that has not yet
      // reached the head of the window would be reported as unhandled.
      p.catch(() => {});
      window.push(p);
    }
  };

  try {
    await fill();
    while (window.length) {
      // The head stays IN the window while awaited, so it still counts toward
      // the width. Shifting it out first let one extra fetch start, which the
      // test for the bound caught on the first run.
      let value;
      try {
        value = await window[0];
      } catch (error) {
        stopping = true;
        await Promise.allSettled(window);
        throw error;
      }
      window.shift();
      // Refill BEFORE yielding, so the freed slot is already fetching while the
      // consumer works on this value.
      await fill();
      yield value;
    }
  } finally {
    // The consumer may stop early (a `break`, or its own error), or an item may
    // have failed. Close the source so a paginating async generator does not
    // keep listing pages for nobody.
    if (!sourceDone && typeof iter.return === "function") {
      try { await iter.return(); } catch { /* the source is being abandoned anyway */ }
    }
  }
}

// The digest of the exact bytes a state object was read from. Only the journal
// needs it, and only for a base that no journal has extended.
const LOADED_BASE = new WeakMap();
export const loadedStateDigest = (state) => LOADED_BASE.get(state) ?? null;

export function loadState(path, { strict = false, digest = false } = {}) {
  const empty = () => ({ version: 1, done: {}, skipped: {} });
  const recoveryError = () => {
    const error = new Error("Drive checkpoint is invalid or unreadable; preserve it and restore a verified checkpoint before retrying. Owner-reviewed recovery is required; no token was seeded.");
    error.code = "drive_checkpoint_recovery_required";
    error.supportCode = "INGEST_FAILED";
    return error;
  };
  if (strict) {
    try {
      const artifact = lstatSync(path);
      if (!artifact.isFile() || artifact.isSymbolicLink()) throw recoveryError();
    } catch (error) {
      // ENOENT at the artifact lookup alone proves genuine first use. A broken
      // link or a disappearance after this point is a recovery condition.
      if (error.code === "ENOENT") return empty();
      throw recoveryError();
    }
  }
  try {
    const bytes = readFileSync(path);
    const s = JSON.parse(bytes.toString("utf-8"));
    // Work that a stopped run finished after its last full save. Replay before
    // validation, so the shape checks below judge the state that is returned.
    const journal = s && typeof s === "object" ? replayStateJournal(path, bytes, s) : null;
    if (strict && s?.drive_repair !== undefined && s.drive_repair !== null) validateDriveRepairCheckpoint(s.drive_repair);
    const record = value => value && typeof value === "object" && !Array.isArray(value);
    const token = s?.sync_token;
    if (!record(s) || !record(s.done) || (strict && (
      (token !== undefined && (typeof token !== "string" || !token || token.trim() !== token)) ||
      (s.drive_change_page && !token) ||
      ["skipped", "drive_failures", "drive_pending_removals"].some(key => s[key] !== undefined && !record(s[key]))
    ))) {
      if (strict) throw new Error("invalid checkpoint shape");
      return empty();
    }
    if (s.unread_inputs !== undefined) validateUnreadQueue(s.unread_inputs);
    if (digest && !journal?.lines) LOADED_BASE.set(s, stateDigest(bytes));
    return s;
  } catch (error) {
    if (error.unreadStateInvalid === true) throw error;
    if (!strict && error.code === "ENOENT") return empty();
    if (strict) throw recoveryError();
    return empty();
  }
}

export function saveState(path, state, options = {}) {
  mkdirSync(dirname(path), { recursive: true });
  // The Drive state contains private file ids, names, folder paths and the
  // incremental cursor. Keep it owner-only, and replace it atomically so a
  // crash or laptop sleep cannot leave half-written JSON that silently forces
  // the next run back to a full walk.
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    const text = JSON.stringify(state, null, 2);
    // A journaled run writes the base once per window, so it can afford to wait
    // until the disk has it before the older copy and the journal go away.
    writeFileSync(tmp, text, { mode: 0o600, ...(options.digest ? { flush: true } : {}) });
    const rename = options.rename ?? renameSync;
    const sleep = options.sleep ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
    for (let attempt = 0; ; attempt++) {
      try { rename(tmp, path); break; }
      catch (error) {
        // Windows scanners can briefly hold the destination without delete
        // sharing. Retry the atomic replacement; never unlink the old cursor.
        if ((options.platform ?? process.platform) !== "win32" || attempt >= 5 ||
            !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        sleep(10 * (2 ** attempt));
      }
    }
    // rename preserves the temp file's mode. chmod also repairs an older state
    // file that may have been created by the pre-hardening implementation.
    chmodSync(path, 0o600);
    // The new base holds everything an older journal added.
    removeStateJournal(path);
    return options.digest ? stateDigest(text) : undefined;
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* original error wins */ }
    throw error;
  }
}
