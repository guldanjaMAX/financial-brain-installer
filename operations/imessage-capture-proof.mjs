import { normalizeSourceFailureDetail, sourceFailureClass, sourceReceiptIssueCode } from '../worker/src/lib/source-receipt.js';
/** Private, content-free evidence from the capture process started by launchd. */
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve, dirname, join } from "node:path";

export const captureStatePath = (path) => join(dirname(resolve(path)), ".brain-ingest-imessage.json");
const proofPath = (path) => join(dirname(resolve(path)), ".brain-ingest-imessage.json.capture-proof");

// Closed, content-free failure vocabulary. Raw Worker bodies and transport
// errors may contain source identities or message text and never belong here.
export const IMESSAGE_CAPTURE_FAILURE_REASONS = Object.freeze([
  "full_disk_access_denied", "chat_db_missing", "chat_db_unreadable", "history_rewind",
  "update_recovery_required", "backlog_pending", "duplicate_source_id",
  "capture_transport_failed", "capture_response_invalid", "capture_receipt_invalid",
  "capture_document_failed", "stored_history_unverified", "capture_checkpoint_unreadable",
]);
export function imessageCaptureFailureReason(error) {
  const reason = error?.reason;
  return IMESSAGE_CAPTURE_FAILURE_REASONS.includes(reason) ||
    (typeof reason === "string" && /^capture_http_[45]\d{2}$/u.test(reason)) ? reason : "capture_unverified";
}

export function captureIssueCode(reason) {
  if (/^capture_http_[45]\d{2}$/u.test(reason)) return sourceReceiptIssueCode({status:Number(reason.slice(-3))});
  if (["full_disk_access_denied", "chat_db_missing"].includes(reason)) return "INPUT_REFUSED";
  if (reason === "capture_transport_failed") return "NETWORK_UNREACHABLE";
  if (["chat_db_unreadable", "capture_checkpoint_unreadable", "capture_response_invalid",
    "capture_receipt_invalid"].includes(reason)) return "EXTRACTION_FAILED";
  return reason === "backlog_pending" ? null : "INGEST_FAILED";
}

export function writeImessageCaptureProof(path, proof, { now = () => new Date() } = {}) {
  const id = randomUUID();
  const target = proofPath(path);
  const staged = `${target}.tmp-${id}`;
  let lastCaptured;
  if (proof.last_captured_at == null) {
    try {
      const previous = readImessageCaptureProof(path)?.last_captured_at;
      if (typeof previous === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(previous) &&
          Number.isFinite(Date.parse(previous))) lastCaptured = previous;
    } catch { /* Old metadata must never stop the current capture proof. */ }
  }
  try {
    writeFileSync(staged, JSON.stringify({ id, ...proof, observed_at: now().toISOString(),
      ...(lastCaptured ? { last_captured_at: lastCaptured } : {}),
    }), { flag: "wx", mode: 0o600 });
    renameSync(staged, target);
  } finally {
    try { unlinkSync(staged); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export function readImessageCaptureProof(path) {
  try {
    const file = proofPath(path);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
        (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

/** Closed evidence only; error messages and batch bodies never enter a proof. */
export function imessageFailureDetail(error, operation = "imessage_prepare") {
  if (error?.capture_failure_detail) {
    try {
      const detail = normalizeSourceFailureDetail(error.capture_failure_detail);
      if (detail.operation_class.startsWith("imessage_") && detail.feed_caught_up === null &&
          detail.error_class !== "file_attention" && detail.retained_old_count === 0) return detail;
    } catch { /* fall through */ }
  }
  if (["full_disk_access_denied", "chat_db_missing", "chat_db_unreadable", "history_rewind"].includes(error?.reason)) operation = "imessage_read";
  if (!["imessage_prepare", "imessage_read", "imessage_ingest_batch", "imessage_capture_verify"].includes(operation)) operation = "imessage_prepare";
  const issue = sourceReceiptIssueCode(error);
  let cls = sourceFailureClass(issue, error?.status);
  if (cls === "unknown" && operation === "imessage_capture_verify") cls = "verify";
  if (error?.reason === "full_disk_access_denied") cls = "auth";
  return {version:2,operation_class:operation,error_class:cls,
    retry_state:["quota", "network"].includes(cls) ? "retry_pending" : cls === "auth" ? "owner_action" : "unknown",
    reason_counts:{},feed_caught_up:null,retained_old_count:0};
}
