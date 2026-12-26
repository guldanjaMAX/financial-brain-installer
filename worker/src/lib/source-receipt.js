import { unreadInputsPrevious, normalizeUnreadSummary } from "./unread-inputs.js";
export const DRIVE_CHECKPOINT_PENDING = "DRIVE_CHECKPOINT_PENDING";
export const DROPBOX_CHECKPOINT_PENDING = "DROPBOX_CHECKPOINT_PENDING";
export const DROPBOX_COVERAGE_VERSION = 1;
export const DRIVE_FOLDER_REVIEW_PENDING = "DRIVE_FOLDER_REVIEW_PENDING";
export const sourceCheckpointPending = reason => [DRIVE_CHECKPOINT_PENDING, DRIVE_FOLDER_REVIEW_PENDING, DROPBOX_CHECKPOINT_PENDING].includes(reason);

/**
 * Privacy-safe failure contract for connector source receipts.
 *
 * Provider errors can contain filenames, account names, remote identifiers,
 * request URLs, or source content. They are useful in the private local
 * terminal, but they are not safe durable metadata. The Worker therefore
 * accepts only one of these closed issue codes for an error receipt and treats
 * every missing or unknown value as the generic INGEST_FAILED code.
 */
export const SOURCE_RECEIPT_ISSUE_CODES = Object.freeze([
  "AUTH_DENIED",
  "AUTH_EXPIRED",
  "AUTH_REQUIRED",
  "COMMAND_FAILED",
  "CONFIG_INVALID",
  "EXTRACTION_FAILED",
  "FORMAT_UNSUPPORTED",
  "HEALTH_CHECK_FAILED",
  "INDEX_WRITE_FAILED",
  "INGEST_FAILED",
  "GMAIL_REFRESH_PENDING",
  "GMAIL_REFRESH_WRITE_PENDING",
  "GMAIL_HISTORY_RECONCILIATION_REQUIRED",
  "INPUT_REFUSED",
  "INTERNAL_ERROR",
  "MIGRATION_FAILED",
  "MICROSOFT_ACCOUNT_NOT_SUPPORTED",
  "MICROSOFT_DRIVE_UNAVAILABLE",
  "MICROSOFT_FILE_SKIPPED",
  "NETWORK_UNREACHABLE",
  "PDF_PROCESS_FAILED",
  "PDF_PROCESS_TIMEOUT",
  "RATE_LIMITED",
  "REMOTE_NOT_FOUND",
  "REMOTE_PERMISSION_DENIED",
  "REMOTE_UNAVAILABLE",
  "SAFETY_REVIEW_REQUIRED",
  "SCHEDULE_INSTALL_FAILED",
  "SCHEDULE_RUN_FAILED",
  "UPGRADE_FAILED",
  "VECTOR_DRAIN_FAILED",
]);

const ISSUE_CODES = new Set(SOURCE_RECEIPT_ISSUE_CODES);
export const DEFAULT_SOURCE_RECEIPT_ISSUE_CODE = "INGEST_FAILED";

// These providers enumerate a snapshot without a durable delta cursor.
// The runner must explicitly confirm a complete, measured empty walk.
export const cursorlessSnapshotKind = kind => ["quickbooks", "slack", "notion", "hubspot"].includes(kind);

/** A completed quiet walk is a check, never accepted work or history proof. */
export function providerNoChangeCheckAt(kind, run) {
  // Upload is the durable kind for local_folder, upload, and --path loads.
  // Its terminal walk proves the folder was checked, including an empty folder;
  // it says nothing about the upstream service that produced an export.
  if (cursorlessSnapshotKind(kind)) {
    if (run?.provider_check_complete !== true || run.outcome !== "empty") return null;
  } else if (!["drive", "gmail", "imap", "calendar", "microsoft", "dropbox", "imessage", "whatsapp", "upload"].includes(kind)) return null;
  const unreadPartial = run?.outcome === "partial" && normalizeUnreadSummary(run.unread_inputs)?.count > 0;
  if ((!unreadPartial && run?.outcome !== "empty") || run.walk_complete !== true || run.metrics_version !== 1) return null;
  if ((run.status !== undefined && run.status !== "ready") || run.error || unreadInputsPrevious(run.refusal_reason)) return null;
  // Older Calendar walks could terminate without a valid nextSyncToken.
  // Only the dedicated, persisted boundary proof certifies a quiet check.
  if (kind === "calendar" && run.provider_check_complete !== true) return null;
  // Microsoft shares one receipt across mail, calendar and files. Every delta
  // walk must finish cleanly and its resulting cursor must be saved first.
  if (["microsoft", "dropbox"].includes(kind) && run.provider_check_complete !== true) return null;
  // Local walks can read rows held in an open conversation without delivering
  // a document. Their saved watermark still proves they reached the current end.
  if (!Number.isSafeInteger(run.files_seen) || run.files_seen < 0) return null;
  // Gmail can finish a label/deletion-only window without accepting a body.
  // Nonempty policy-only checks need the explicit saved cursor boundary.
  // Nonzero Calendar rows must all be explained by exact readbacks or
  // verified cancellations. A terminal token alone cannot account for them.
  const calendarKept = kind === "calendar" && run.delete_action === `calendar_kept_v1:${run.files_seen}`;
  if (!calendarKept && !["imessage", "whatsapp", "upload"].includes(kind) && run.files_seen !== 0 &&
      !(["drive", "gmail"].includes(kind) && run.provider_check_complete === true)) return null;
  if (!["docs_added", "docs_updated", "docs_unchanged", "docs_refused", "docs_failed"]
    .every(field => run[field] === 0)) return null;
  const started = typeof run.started_at === "string" ? Date.parse(run.started_at) : NaN;
  const finished = typeof run.finished_at === "string" ? Date.parse(run.finished_at) : NaN;
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) return null;
  return new Date(finished).toISOString();
}

// Reuse the existing durable refusal_reason column with a versioned, closed
// aggregate. It carries no document identities or arbitrary provider strings.
const PROVIDER_WITHHELD_PREFIX = "provider_withheld_v1:";
const PROVIDER_KINDS = new Set(["drive", "gmail", "calendar", "microsoft", "slack", "notion", "dropbox", "hubspot", "quickbooks", "upload"]);
export const LOCAL_OMISSION_LIMIT = 25;
const LOCAL_SET_ASIDE_REASONS = Object.freeze({
  local_file_unsupported: "unsupported file type",
  local_file_too_large: "over the file size limit",
  local_file_scan: "needs OCR",
  local_file_password_protected: "password protected",
  local_file_credential_hold: "held by the credential safety check",
  local_file_empty: "empty file",
  local_file_excluded: "excluded by source policy",
});
const DRIVE_SET_ASIDE_REASONS = Object.freeze({
  drive_file_unread: "still unread after three tries",
  drive_file_photo_timeout: "photo scans ran out of time",
  drive_file_unsupported_type: "unsupported file type",
  drive_file_old_word: "old Word files (.doc) not read",
  drive_file_no_text: "files contain no readable text",
  drive_file_too_large: "exceeds the size limit",
  drive_file_low_quality: "extracted text is unreadable",
  drive_file_credential_hold: "held by the credential safety check",
});
const DROPBOX_SET_ASIDE_REASONS = Object.freeze({
  dropbox_file_not_downloadable: "file body is not downloadable",
  dropbox_file_file_too_large: "file exceeds the safe download size",
  dropbox_file_unsupported_file_type: "file type has no installed reader",
  dropbox_file_unreadable_file: "file has no readable text",
  dropbox_file_incomplete_extraction: "file was not read completely",
  dropbox_file_low_quality_text: "extracted text is not reliable",
  dropbox_file_extracted_text_too_large: "extracted text exceeds the safe size",
});

export const PROVIDER_WITHHELD_REASON_CODES = Object.freeze([
  "calendar_event_incomplete",
  "credential_detected",
  ...Object.keys(DRIVE_SET_ASIDE_REASONS),
  ...Object.keys(LOCAL_SET_ASIDE_REASONS),
  ...Object.keys(DROPBOX_SET_ASIDE_REASONS),
  "microsoft_file_file_too_large",
  "microsoft_file_unsupported_file_type",
  "microsoft_file_unreadable_file",
  "microsoft_file_incomplete_extraction",
  "microsoft_file_low_quality_text",
  "microsoft_file_extracted_text_too_large",
]);
const PROVIDER_WITHHELD_REASONS = new Set(PROVIDER_WITHHELD_REASON_CODES);

export function normalizeProviderWithheldReasons(value) {
  const candidate = Number.isSafeInteger(value)
    ? { credential_detected: value }
    : value;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const keys = Object.keys(candidate).sort();
  if (!keys.length || keys.some((key) => !PROVIDER_WITHHELD_REASONS.has(key))) return null;
  const reasons = {};
  let count = 0;
  for (const key of keys) {
    const valueCount = candidate[key];
    if (!Number.isSafeInteger(valueCount) || valueCount <= 0 || !Number.isSafeInteger(count + valueCount)) return null;
    reasons[key] = valueCount;
    count += valueCount;
  }
  return { count, reasons };
}

export function mergeProviderWithheldReasons(values) {
  if (!Array.isArray(values) || !values.length) return null;
  const merged = {};
  for (const value of values) {
    const aggregate = normalizeProviderWithheldReasons(value);
    if (!aggregate) return null;
    for (const code of PROVIDER_WITHHELD_REASON_CODES) {
      const next = (merged[code] || 0) + (aggregate.reasons[code] || 0);
      if (!Number.isSafeInteger(next)) return null;
      if (next > 0) merged[code] = next;
    }
  }
  return normalizeProviderWithheldReasons(merged);
}

/** Render only closed aggregate causes, never provider text or document data. */
export function providerSetAsideOwnerCopy(run) {
  const aggregate = normalizeProviderWithheldReasons(run?.withheld_reasons);
  if (!aggregate || aggregate.count !== run?.docs_withheld) return null;
  const causes = [];
  const calendar = aggregate.reasons.calendar_event_incomplete;
  const credentials = aggregate.reasons.credential_detected;
  if (calendar) causes.push(`${calendar} incomplete calendar ${calendar === 1 ? "item" : "items"} queued for retry`);
  if (credentials) causes.push(`${credentials} ${credentials === 1 ? "item" : "items"} held by the credential safety check for review`);
  for (const [code, count] of Object.entries(aggregate.reasons)) {
    if (code === "drive_file_photo_timeout" && count === 1) causes.push("1 photo scan ran out of time");
    else if (code === "drive_file_old_word" && count === 1) causes.push("1 old Word file (.doc) not read");
    else if (Object.hasOwn(DRIVE_SET_ASIDE_REASONS, code)) causes.push(`${count} ${DRIVE_SET_ASIDE_REASONS[code]}`);    if (Object.hasOwn(LOCAL_SET_ASIDE_REASONS, code)) causes.push(`${count} ${LOCAL_SET_ASIDE_REASONS[code]}`);
    if (Object.hasOwn(DROPBOX_SET_ASIDE_REASONS, code)) causes.push(`${count} Dropbox: ${DROPBOX_SET_ASIDE_REASONS[code]}`);
    if (code.startsWith("microsoft_file_")) causes.push(`${count} Microsoft ${count === 1 ? "file" : "files"} skipped: ${code.slice(15).replaceAll("_", " ")}`);
  }
  const noun = Object.keys(aggregate.reasons).every(code => Object.hasOwn(LOCAL_SET_ASIDE_REASONS, code) ||
    Object.hasOwn(DRIVE_SET_ASIDE_REASONS, code) || Object.hasOwn(DROPBOX_SET_ASIDE_REASONS, code)) ? "file" : "item";
  return `${aggregate.count} ${noun}${aggregate.count === 1 ? "" : "s"} set aside (${causes.join("; ")})`;
}

export function providerWithheldReason(value) {
  const aggregate = normalizeProviderWithheldReasons(value);
  return aggregate ? `${PROVIDER_WITHHELD_PREFIX}${JSON.stringify(aggregate.reasons)}` : null;
}

function reasonAllowedForProvider(code, kind) {
  if (kind === "upload" || Object.hasOwn(LOCAL_SET_ASIDE_REASONS, code))
    return kind === "upload" && Object.hasOwn(LOCAL_SET_ASIDE_REASONS, code);
  if (Object.hasOwn(DROPBOX_SET_ASIDE_REASONS, code)) return kind === "dropbox";
  if (Object.hasOwn(DRIVE_SET_ASIDE_REASONS, code)) return kind === "drive";
  if (kind === "drive") return false;
  if (code === "calendar_event_incomplete" || code.startsWith("microsoft_file_")) return kind === "microsoft";
  return true;
}

export function parseProviderWithheldReason(value, kind, refused) {
  value = unreadInputsPrevious(value);
  if (!PROVIDER_KINDS.has(kind) || typeof value !== "string" || !value.startsWith(PROVIDER_WITHHELD_PREFIX)) return null;
  try {
    const reasons = JSON.parse(value.slice(PROVIDER_WITHHELD_PREFIX.length));
    const aggregate = normalizeProviderWithheldReasons(reasons);
    if (!aggregate || (kind === "upload" && refused - (aggregate.reasons.local_file_unsupported || 0) > LOCAL_OMISSION_LIMIT) || providerWithheldReason(aggregate.reasons) !== value ||
        !Number.isSafeInteger(refused) || aggregate.count !== refused ||
        Object.keys(aggregate.reasons).some(code => !reasonAllowedForProvider(code, kind))) return null;
    return aggregate;
  } catch { return null; }
}

// This timestamp covers the accepted siblings only. A failed read still
// leaves the daily slot open and cannot move the successful sweep date.
export function localReadProgressAt(kind, run) {
  if (kind !== "upload" || run?.metrics_version !== 1 || !run.run_id ||
      run.outcome !== "failed" || !run.walk_complete || !Number.isSafeInteger(run.docs_failed) ||
      run.docs_failed < 1 || run.docs_failed !== (run.unread_inputs?.reasons?.extraction_failed || 0) +
        (run.unread_inputs?.reasons?.timeout || 0) ||
      ![run.docs_added, run.docs_updated, run.docs_unchanged].some(n => Number.isSafeInteger(n) && n > 0) ||
      !(Date.parse(run.finished_at) >= Date.parse(run.started_at))) return null;
  return run.finished_at;
}

/** A completed check with policy omissions proves freshness, never full history. */
export function providerWithheldCheckAt(kind, run) {
  const aggregate = normalizeProviderWithheldReasons(run?.withheld_reasons);
  if (kind === "upload" && (aggregate?.count - (aggregate?.reasons.local_file_unsupported || 0) > LOCAL_OMISSION_LIMIT ||
      ![run?.docs_added, run?.docs_updated, run?.docs_unchanged].some(n => n > 0))) return null;
  if (!PROVIDER_KINDS.has(kind) || run?.outcome !== "partial" || run.walk_complete !== true ||
      run.provider_check_complete !== true || run.metrics_version !== 1 || run.docs_failed !== 0 ||
      !Number.isSafeInteger(run.docs_withheld) || run.docs_withheld <= 0 || run.docs_withheld !== run.docs_refused ||
      !aggregate || aggregate.count !== run.docs_withheld ||
      Object.keys(aggregate.reasons).some(code => !reasonAllowedForProvider(code, kind)) || run.error) return null;
  if (!["files_seen", "docs_added", "docs_updated", "docs_unchanged"]
      .every(field => Number.isSafeInteger(run[field]) && run[field] >= 0) || (run.files_seen === 0 && kind !== "drive")) return null;
  const started = typeof run.started_at === "string" ? Date.parse(run.started_at) : NaN;
  const finished = typeof run.finished_at === "string" ? Date.parse(run.finished_at) : NaN;
  return Number.isFinite(started) && Number.isFinite(finished) && finished >= started
    ? new Date(finished).toISOString() : null;
}

/**
 * A finished check that stored every file and left only unreadable parts
 * behind: a bad page in a scan, an unread attachment of a saved mail. The next
 * refresh would read those files the same way, so the day is done and the owner
 * needs the count, not a call for help. This never proves full history.
 */
export function onlyPartlyRead(kind, run) {
  const unread = normalizeUnreadSummary(run?.unread_inputs);
  return ["drive", "upload", "imap"].includes(kind) &&
    (run?.outcome == null || ["completed", "partial"].includes(run.outcome)) && unread?.count > 0 && unread.retrying === 0 &&
    unread.count === (unread.reasons.partial || 0) + (unread.reasons.attachment || 0) &&
    (run.walk_complete === true || run.walk_complete === 1) && run.metrics_version === 1 && !run.error &&
    run.docs_refused === 0 && run.docs_failed === 0 && !unreadInputsPrevious(run.refusal_reason);
}

/**
 * A folder load that stored every file, some of them with a missing part. The
 * file says so itself, in its own text and in every answer that uses it, so the
 * other files of the folder stay as sure as they were.
 */
export function storedWithMissingParts(kind, unread) {
  return kind === "upload" && unread?.count > 0 && unread.retrying === 0 && unread.count === unread.reasons.partial;
}

export const SOURCE_FAILURE_EVIDENCE_VERSION = 1;
export const GMAIL_FAILURE_OPERATION_CLASSES = Object.freeze([
  "gmail_profile_read",
  "gmail_history_list",
  "gmail_message_list",
  "gmail_policy_read",
  "gmail_message_read",
  "gmail_ingest_batch",
  "gmail_coverage_check",
  "gmail_saved_mail_check",
  "gmail_unknown",
]);

export const UNMEASURED_GMAIL_FAILURE = Object.freeze({
  version: SOURCE_FAILURE_EVIDENCE_VERSION, operation_class: "gmail_unknown",
  http_status: null, provider_reason: null, checkpoint_readback: "unverified",
  checkpoint_done: null, checkpoint_skipped: null, cursor_preservation: "unverified",
});

export const GMAIL_READ_REASONS = Object.freeze({
  message_empty: "no text in the email",
  message_quality: "too little clear text",
  message_read_failed: "the email could not be fetched",
  message_interrupted: "the check stopped early",
  message_unconfirmed: "the saved copy could not be checked",
  message_private: "held back for safety",
});
const GMAIL_SET_ASIDE_CLASSES = new Set([
  ...Object.keys(GMAIL_READ_REASONS),
  "attachment_unreadable", "unsupported_attachment", "malformed_mime", "message_oversize", "provider_4xx", "provider_5xx",
]);

export function normalizeGmailSetAside(reasons) {
  if (!isPlainRecord(reasons)) return null;
  const entries = Object.entries(reasons).sort(([a], [b]) => a.localeCompare(b));
  if (entries.some(([code, n]) => !GMAIL_SET_ASIDE_CLASSES.has(code) || !Number.isSafeInteger(n) || n < 1)) return null;
  const count = entries.reduce((sum, [, n]) => sum + n, 0);
  return Number.isSafeInteger(count) ? { count, reasons: Object.fromEntries(entries) } : null;
}

export function gmailSetAsideFields(summary) {
  return summary?.count > 0 ? {
    gmail_set_aside_count: summary.count, gmail_set_aside_reasons: summary.reasons,
  } : {};
}

const GMAIL_PLAIN_REASONS = { ...GMAIL_READ_REASONS,
  malformed_mime: "damaged email", message_oversize: "too big", attachment_unreadable: "a file could not be read",
  unsupported_attachment: "a file type we cannot read", provider_4xx: "the mail service did not send it",
  provider_5xx: "the mail service was down",
};
export function gmailSetAsideOwnerCopy(source, plain = false) {
  const summary = normalizeGmailSetAside(source?.gmail_set_aside_reasons);
  return summary?.count && summary.count === source.gmail_set_aside_count
    ? `${summary.count} set aside (${Object.keys(summary.reasons).map(key => plain ? GMAIL_PLAIN_REASONS[key] : key).join(", ")})` : "";
}

export function parseGmailSetAside(value) {
  try { return normalizeGmailSetAside(JSON.parse(value)); }
  catch { return null; }
}

export function recordGmailSetAsideEvent(db, source, runId, completedAt, summary) {
  return db.prepare(`INSERT INTO source_events (source_name,event,at,documents,detail)
    SELECT ?1, 'gmail_set_aside', ?3, ?4, ?2 || ':' || ?5
     WHERE NOT EXISTS (SELECT 1 FROM source_events
       WHERE source_name = ?1 AND event = 'gmail_set_aside' AND substr(detail, 1, instr(detail, ':') - 1) = ?2)`)
    .bind(source, runId, completedAt, summary.count, JSON.stringify(summary.reasons));
}

export const gmailSetAsideSql = `CASE WHEN s.kind = 'gmail' THEN (
  SELECT substr(e.detail, instr(e.detail, ':') + 1) FROM source_events e
   WHERE e.source_name = s.name AND e.event = 'gmail_set_aside' ORDER BY e.id DESC LIMIT 1
) END AS gmail_set_aside`;
export const GOOGLE_PROVIDER_REASON_CODES = Object.freeze([
  "access_not_configured",
  "auth_error",
  "bad_request",
  "backend_error",
  "daily_limit_exceeded",
  "failed_precondition",
  "forbidden",
  "insufficient_permissions",
  "invalid_argument",
  "not_found",
  "permission_denied",
  "quota_exceeded",
  "rate_limit_exceeded",
  "resource_exhausted",
  "unauthenticated",
  "unavailable",
  "unknown",
  "user_rate_limit_exceeded",
]);

const GMAIL_FAILURE_OPERATIONS = new Set(GMAIL_FAILURE_OPERATION_CLASSES);
const GMAIL_DOCUMENT_FAILURE_OPERATIONS = new Set([
  "gmail_policy_read",
  "gmail_message_read",
]);
const GOOGLE_PROVIDER_REASONS = new Set(GOOGLE_PROVIDER_REASON_CODES);
const SOURCE_FAILURE_EVIDENCE_KEYS = Object.freeze([
  "version",
  "operation_class",
  "http_status",
  "provider_reason",
  "checkpoint_readback",
  "checkpoint_done",
  "checkpoint_skipped",
  "cursor_preservation",
]);
const GOOGLE_PROVIDER_REASON_ALIASES = new Map([
  ["accessnotconfigured", "access_not_configured"],
  ["autherror", "auth_error"],
  ["badrequest", "bad_request"],
  ["backenderror", "backend_error"],
  ["dailylimitexceeded", "daily_limit_exceeded"],
  ["failedprecondition", "failed_precondition"],
  ["forbidden", "forbidden"],
  ["insufficientpermissions", "insufficient_permissions"],
  ["invalidargument", "invalid_argument"],
  ["notfound", "not_found"],
  ["permissiondenied", "permission_denied"],
  ["quotaexceeded", "quota_exceeded"],
  ["ratelimitexceeded", "rate_limit_exceeded"],
  ["resourceexhausted", "resource_exhausted"],
  ["unauthenticated", "unauthenticated"],
  ["unavailable", "unavailable"],
  ["userratelimitexceeded", "user_rate_limit_exceeded"],
]);

const isPlainRecord = (value) => value !== null && typeof value === "object" &&
  !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** Collapse a provider-owned reason into a closed metadata category in memory. */
export function canonicalGoogleProviderReason(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const key = String(value).trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return GOOGLE_PROVIDER_REASON_ALIASES.get(key) || "unknown";
}

// Version 2 adds content-free stage/class evidence. Version 1 Gmail receipts
// retain their original wire contract. Unknown observations never prove health.
export const SOURCE_DETAIL_OPERATIONS = Object.freeze([
  ...GMAIL_FAILURE_OPERATION_CLASSES, "drive_changes_check", "drive_approved_root",
  "drive_file_read", "drive_ingest_batch", "imessage_prepare", "imessage_read", "imessage_ingest_batch",
  "imessage_capture_verify", "unknown",
]);
export const SOURCE_DETAIL_CLASSES = Object.freeze([
  "auth", "quota", "network", "parse", "credential_hold", "oversize", "no_text_layer",
  "write", "verify", "removal_hold", "removal_kept", "identity_review", "family_review", "item_retry", "unread_hold", "file_attention", "unknown",
]);
const DETAIL_RETRIES = ["owner_action", "retry_pending", "unknown"];
const DETAIL_KEYS = ["version", "operation_class", "error_class", "retry_state", "reason_counts",
  "feed_caught_up", "retained_old_count"];
const reviewClasses = ["removal_hold", "removal_kept", "identity_review", "family_review"];
const attentionClasses = ["parse", "credential_hold", "oversize", "no_text_layer", "item_retry", "unread_hold", ...reviewClasses];
const boundedCount = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;

export function normalizeSourceFailureDetail(value) {
  if (!isPlainRecord(value) || Object.keys(value).length !== DETAIL_KEYS.length ||
      DETAIL_KEYS.some(key => !Object.hasOwn(value, key)) || value.version !== 2 ||
      !SOURCE_DETAIL_OPERATIONS.includes(value.operation_class) ||
      !SOURCE_DETAIL_CLASSES.includes(value.error_class) || !DETAIL_RETRIES.includes(value.retry_state) ||
      ![true, false, null].includes(value.feed_caught_up) || !boundedCount(value.retained_old_count) ||
      !isPlainRecord(value.reason_counts)) throw new TypeError("invalid source failure detail");
  const reasons = {};
  let total = 0;
  for (const key of Object.keys(value.reason_counts).sort()) {
    const n = value.reason_counts[key];
    if (!SOURCE_DETAIL_CLASSES.includes(key) || key === "file_attention" || !boundedCount(n) || n === 0 ||
        !boundedCount(total + n)) throw new TypeError("invalid source failure reason count");
    reasons[key] = n; total += n;
  }
  if (value.retained_old_count > total || (value.error_class === "file_attention" &&
      (!total || Object.keys(reasons).some(key => !attentionClasses.includes(key))))) {
    throw new TypeError("invalid source file attention counts");
  }
  return {...value, reason_counts: reasons};
}

export function sourceFailureClass(code, httpStatus, providerReason) {
  if (["rate_limit_exceeded", "user_rate_limit_exceeded", "quota_exceeded", "daily_limit_exceeded", "resource_exhausted"].includes(providerReason) ||
      code === "RATE_LIMITED" || httpStatus === 429) return "quota";
  if (["AUTH_DENIED", "AUTH_EXPIRED", "AUTH_REQUIRED", "REMOTE_PERMISSION_DENIED"].includes(code) ||
      [401, 403].includes(httpStatus)) return "auth";
  if (["NETWORK_UNREACHABLE", "REMOTE_UNAVAILABLE"].includes(code) || httpStatus >= 500) return "network";
  if (["EXTRACTION_FAILED", "PDF_PROCESS_FAILED"].includes(code)) return "parse";
  if (code === "INDEX_WRITE_FAILED") return "write";
  return "unknown";
}

export function sourceFailureDetailLine(source, index, label = "Source") {
  let evidence = null;
  try {
    evidence = source?.last_failure?.version === 2 ? normalizeSourceFailureDetail(source.last_failure)
      : normalizeSourceFailureEvidence(source?.last_failure, {status:"error", kind:source?.kind});
  } catch { /* Never print unvalidated provider evidence. */ }
  const cls = evidence?.error_class ?? sourceFailureClass(source?.reason_code, evidence?.http_status, evidence?.provider_reason);
  const retry = evidence?.retry_state ?? (["auth", "parse"].includes(cls) ? "owner_action"
    : ["quota", "network"].includes(cls) ? "retry_pending" : "unknown");
  const count = n => boundedCount(n) ? String(n) : "unknown";
  const failed = source?.failed_documents;
  const counts = evidence?.reason_counts ?? (boundedCount(failed) && failed > 0 ? {[cls]:failed} : null);
  return `${["Drive","Messages"].includes(label) ? label : "Source"} ${boundedCount(index) ? index : "unknown"} failure: operation: ${evidence?.operation_class ?? "unknown"}; class: ${cls}; retry: ${retry}; ` +
    `provider: ${evidence?.provider_reason ?? "unknown"}; HTTP: ${count(evidence?.http_status)}; ` +
    `counts: ${counts && Object.keys(counts).length ? Object.entries(counts).map(([k,n])=>`${k}=${n}`).join(",") : "unknown"}; ` +
    `feed: ${evidence?.feed_caught_up === true ? "caught_up" : evidence?.feed_caught_up === false ? "incomplete" : "unknown"}; ` +
    `older copies: ${count(evidence?.retained_old_count)}; checkpoint: ${evidence?.checkpoint_readback ?? "unverified"}; ` +
    `saved: ${count(evidence?.checkpoint_done)}; skipped: ${count(evidence?.checkpoint_skipped)}; cursor: ${evidence?.cursor_preservation ?? "unverified"}`;
}

export function isSourceFailureDetailLine(line) {
  const count = "(?:unknown|0|[1-9]\\d{0,9})";
  const reasons = `(?:${SOURCE_DETAIL_CLASSES.filter(c=>c!=="file_attention").join("|")})=[1-9]\\d{0,9}`;
  return new RegExp(`^(?:Source|Drive|Messages) ${count} failure: operation: (?:${SOURCE_DETAIL_OPERATIONS.join("|")}); class: (?:${SOURCE_DETAIL_CLASSES.join("|")}); retry: (?:${DETAIL_RETRIES.join("|")}); provider: (?:${GOOGLE_PROVIDER_REASON_CODES.join("|")}); HTTP: ${count}; counts: (?:unknown|${reasons}(?:,${reasons})*); feed: (?:caught_up|incomplete|unknown); older copies: ${count}; checkpoint: (?:verified|unverified); saved: ${count}; skipped: ${count}; cursor: (?:present_preserved|absent_preserved|changed|unverified)$`, "u").test(line);
}

// Only a permanent miss and the removal of the same file describe one held copy.
export function pairedDriveRemovalFailure(decision, failure) {
  return decision?.reason === "removed_or_access_lost" && failure?.code === "file_unavailable" &&
    failure.retryable === false && typeof failure.id === "string" && failure.id === decision.id;
}

// Older readers saved the fixed scan diagnostic without a typed observation.
// Never promote an arbitrary parse failure or a retryable file to a scan.
export function driveScanOnly(failure) {
  return failure?.code === "extraction_refused" && failure.retryable === false &&
    (failure.failure_class === "no_text_layer" || (!failure.failure_class &&
      /^no text layer: this is a scanned PDF \([1-9]\d* pages? of images\)\./u.test(failure.reason || "")));
}

/** Count closed file causes from a saved Drive checkpoint, never identities. */
export function driveFailureDetail(state = {}, {feedCaughtUp = false, blocked = false, error = null} = {}) {
  const counts = {};
  let retained = 0;
  for (const [uid, failure] of Object.entries(state.drive_failures || {})) {
    const decision = state.drive_pending_removals?.[uid];
    if (pairedDriveRemovalFailure(decision, failure)) continue;
    const older = Boolean(state.done?.[uid] || state.drive_accepted_parts?.[uid] || state.drive_restore_pending?.[uid]);
    // Routine exclusions without a stored copy are not unreadable replacements.
    if (!older && failure?.retryable === false && ["shortcut_not_followed", "unsupported_google_type",
      "unsupported_extension", "non_text_media", "binary_content", "quality_refused", "download_limit", "export_limit"].includes(failure.code)) continue;
    if (!older && failure?.retryable === false && failure.version &&
        (driveScanOnly(failure) || failure.code === "credential_refused")) continue;
    let cls = "unknown";
    if (['file_failed', 'ingest_write_failed'].includes(failure?.code) && failure.retryable === true) cls = 'item_retry';
    if (failure?.code === 'invalid_change_identity' && failure.id === null) cls = 'identity_review';
    if (failure?.retryable === false) {
      if (failure.code === "credential_refused") cls = "credential_hold";
      else if (["download_limit", "export_limit"].includes(failure.code)) cls = "oversize";
      else if (failure.code === "extraction_refused") {
        cls = driveScanOnly(failure) ? "no_text_layer" : "parse";
      } else if (older && Date.parse(failure.observed_at) < Date.parse(state.drive_incremental_last_run?.started_at)) {
        // A saved reader hold explains an older copy, never a live read or write failure.
        if (failure.code === "parse" && failure.failure_class === "parse") cls = "parse";
        if (failure.code === "unread_input_held") cls = "unread_hold";
      }
    }
    counts[cls] = (counts[cls] || 0) + 1;
    if (older) retained++;
  }
  for (const [uid, decision] of Object.entries(state.drive_pending_removals || {})) {
    if (decision?.reason === 'legacy_owner_review') continue;
    const cls = ['replacement_family_needs_review', 'folder_change_needs_descendant_review'].includes(decision?.reason)
      ? 'family_review' : ['removed_or_access_lost', 'trashed', 'source_policy', 'left_configured_roots'].includes(decision?.reason)
        ? decision?.resolution === 'keep' ? 'removal_kept' : 'removal_hold' : 'unknown';
    counts[cls] = (counts[cls] || 0) + 1;
    // Settled removals are already counted as kept. They do not describe
    // an unread replacement, even when a local done marker also survives.
    if (cls !== 'removal_kept' && (state.done?.[uid] || state.drive_accepted_parts?.[uid] || state.drive_restore_pending?.[uid])) retained++;
  }
  const attentionOnly = Object.keys(counts).length > 0 && Object.keys(counts).every(key=>attentionClasses.includes(key)) &&
    !blocked && !error && !state.drive_incremental_error && !Object.keys(state.drive_restore_pending || {}).length;
  const cls = error ? sourceFailureClass(error.driveCause?.issue_code || sourceReceiptIssueCode(error), error.status,
    canonicalGoogleProviderReason(error.providerReason || error.reason)) : attentionOnly ? "file_attention" : "unknown";
  return normalizeSourceFailureDetail({version:2,
    operation_class:error?.driveCause?.stage === "approved_root" ? "drive_approved_root" : "drive_changes_check",
    error_class:cls, retry_state:attentionOnly ? "owner_action" : ["quota", "network"].includes(cls) ? "retry_pending" : cls === "auth" ? "owner_action" : "unknown",
    reason_counts:counts, feed_caught_up:feedCaughtUp === true, retained_old_count:retained});
}

/** Presentation only: never changes source status, run outcome or coverage. */
export function driveFileAttentionPresentation(evidence, run, now, cadence = 86400) {
  if (evidence?.version !== 2 || evidence.error_class !== "file_attention" ||
      evidence.operation_class !== "drive_changes_check" || evidence.retry_state !== "owner_action" ||
      evidence.feed_caught_up !== true || run?.error !== "INGEST_FAILED" || run?.lane !== "incremental") return null;
  // Inventory exposes ISO strings; the direct D1 freshness reader keeps epoch
  // milliseconds. Both represent the same durable receipt, without coercing
  // a missing value to the epoch.
  const finished = typeof run.finished_at === 'number' ? run.finished_at : Date.parse(run.finished_at);
  const started = typeof run.started_at === 'number' ? run.started_at : Date.parse(run.started_at);
  if (!Number.isFinite(finished) || !Number.isFinite(started) || finished < started || finished > now) return null;
  const labels = {no_text_layer:"scanned PDFs",oversize:"oversize files",credential_hold:"credential holds",parse:"files that could not be parsed",
    removal_hold:"removal reviews, copies retained; new and changed files continue; safe default after 7 days is KEEP",
    removal_kept:"removal reviews resolved KEEP after 7 days; nothing deleted",
    identity_review:"changes with unidentified items, held for review",
    family_review:"document-family checks pending, copies retained",item_retry:"files held for retry",unread_hold:"files held unread"};
  const total = Object.values(evidence.reason_counts).reduce((a,b)=>a+b,0);
  const detail = ["no_text_layer", "oversize", "credential_hold", "parse", "item_retry", "unread_hold", ...reviewClasses].filter(key=>evidence.reason_counts[key])
    .map(key=>`${evidence.reason_counts[key]} ${labels[key]}`).join(", ");
  const stale = now - finished > cadence * 1500;
  return {state: stale ? "stale" : "review", checked_at: new Date(finished).toISOString(), reason:
    `${stale ? "Last check" : "New changes checked"} at ${new Date(finished).toISOString()}; feed caught up; ${total} files need attention: ${detail}.` +
    (evidence.retained_old_count ? ` ${evidence.retained_old_count} stored files still use older copies.` : "")};
}

/**
 * Validate and reconstruct safe Gmail failure evidence at the Worker boundary.
 *
 * Exact keys and closed values prevent a connector from smuggling a provider
 * message, remote id, token, path, or source content into durable metadata.
 */
export function normalizeSourceFailureEvidence(value, {
  status,
  kind,
  metricsVersion = null,
  measuredDocsFailed = null,
  measuredDocsRefused = null,
} = {}) {
  if (value === null || value === undefined) return null;
  if (value?.version === 2) {
    const detail = normalizeSourceFailureDetail(value);
    if (status !== "error" || !["drive", "imessage"].includes(kind) ||
        !detail.operation_class.startsWith(`${kind}_`)) throw new TypeError("failure detail kind/status mismatch");
    if (kind !== "drive" && (detail.feed_caught_up !== null || detail.retained_old_count !== 0 ||
        detail.error_class === "file_attention")) throw new TypeError("invalid non-Drive failure detail");
    if (detail.error_class === "file_attention") {
      const failed = Object.entries(detail.reason_counts).filter(([key])=>key!=="credential_hold" && !reviewClasses.includes(key)).reduce((sum,[,n])=>sum+n,0);
      const refused = (detail.reason_counts.credential_hold || 0) + (detail.reason_counts.oversize || 0);
      if (metricsVersion !== 1 || measuredDocsFailed !== failed || !boundedCount(measuredDocsRefused) ||
          measuredDocsRefused < refused) throw new TypeError("unmeasured file attention detail");
    }
    return detail;
  }
  if (status !== "error" || kind !== "gmail") {
    throw new TypeError("failure_evidence is permitted only for Gmail error receipts");
  }
  if (!isPlainRecord(value)) throw new TypeError("failure_evidence must be a plain object");
  const keys = Object.keys(value);
  const unexpected = keys.find((key) => !SOURCE_FAILURE_EVIDENCE_KEYS.includes(key));
  const missing = SOURCE_FAILURE_EVIDENCE_KEYS.find((key) => !Object.hasOwn(value, key));
  if (unexpected || missing || keys.length !== SOURCE_FAILURE_EVIDENCE_KEYS.length) {
    throw new TypeError("failure_evidence must contain exactly the version 1 fields");
  }
  if (value.version !== SOURCE_FAILURE_EVIDENCE_VERSION) {
    throw new TypeError("failure_evidence.version must be 1");
  }
  if (!GMAIL_FAILURE_OPERATIONS.has(value.operation_class)) {
    throw new TypeError("failure_evidence.operation_class is unsupported");
  }
  if (metricsVersion !== null && metricsVersion !== 0 && metricsVersion !== 1) {
    throw new TypeError("metricsVersion must be 0, 1, or null");
  }
  const hasMeasuredOutcomes = metricsVersion === 1 || measuredDocsFailed !== null;
  if (hasMeasuredOutcomes && !(
    typeof measuredDocsFailed === "number" && Number.isSafeInteger(measuredDocsFailed) && measuredDocsFailed >= 0
  )) {
    throw new TypeError("measuredDocsFailed must be a non-negative safe integer for measured outcomes");
  }
  if (hasMeasuredOutcomes && GMAIL_DOCUMENT_FAILURE_OPERATIONS.has(value.operation_class) && measuredDocsFailed === 0) {
    throw new TypeError("a measured Gmail document-operation failure requires docs_failed of at least 1");
  }
  if (value.http_status !== null && !(
    typeof value.http_status === "number" && Number.isSafeInteger(value.http_status) &&
    value.http_status >= 100 && value.http_status <= 599
  )) {
    throw new TypeError("failure_evidence.http_status must be an HTTP status integer or null");
  }
  if (value.provider_reason !== null && !GOOGLE_PROVIDER_REASONS.has(value.provider_reason)) {
    throw new TypeError("failure_evidence.provider_reason is unsupported");
  }
  if (value.provider_reason !== null && value.http_status === null) {
    throw new TypeError("failure_evidence.provider_reason requires an HTTP status");
  }
  if (!["verified", "unverified"].includes(value.checkpoint_readback)) {
    throw new TypeError("failure_evidence.checkpoint_readback is unsupported");
  }
  for (const field of ["checkpoint_done", "checkpoint_skipped"]) {
    if (value[field] !== null && !(
      typeof value[field] === "number" && Number.isSafeInteger(value[field]) && value[field] >= 0
    )) {
      throw new TypeError(`failure_evidence.${field} must be a non-negative safe integer or null`);
    }
  }
  if (!["present_preserved", "absent_preserved", "changed", "unverified"].includes(value.cursor_preservation)) {
    throw new TypeError("failure_evidence.cursor_preservation is unsupported");
  }
  if (value.checkpoint_readback === "verified") {
    if (value.checkpoint_done === null || value.checkpoint_skipped === null || value.cursor_preservation === "unverified") {
      throw new TypeError("verified failure_evidence requires measured checkpoints and cursor comparison");
    }
  } else if (
    value.checkpoint_done !== null || value.checkpoint_skipped !== null ||
    value.cursor_preservation !== "unverified"
  ) {
    throw new TypeError("unverified failure_evidence cannot claim checkpoints or cursor preservation");
  }
  return Object.freeze({
    version: SOURCE_FAILURE_EVIDENCE_VERSION,
    operation_class: value.operation_class,
    http_status: value.http_status,
    provider_reason: value.provider_reason,
    checkpoint_readback: value.checkpoint_readback,
    checkpoint_done: value.checkpoint_done,
    checkpoint_skipped: value.checkpoint_skipped,
    cursor_preservation: value.cursor_preservation,
  });
}

/** Parse old or corrupt durable evidence without returning arbitrary JSON. */
export function parseStoredSourceFailureEvidence(value, context = {}) {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = JSON.parse(value);
    // The separately reviewed Help fields have no ordinary status surface.
    if (parsed && typeof parsed === "object") delete parsed.help_provider;
    return normalizeSourceFailureEvidence(parsed, context);
  } catch {
    return null;
  }
}

/** Normalize an untrusted receipt value against the server-owned allowlist. */
export function normalizeSourceReceiptIssueCode(value) {
  const candidate = typeof value === "string" ? value.trim().toUpperCase() : "";
  return ISSUE_CODES.has(candidate) ? candidate : DEFAULT_SOURCE_RECEIPT_ISSUE_CODE;
}

export const GOOGLE_REFRESH_KINDS = new Set(["gmail", "drive", "calendar"]);
const GOOGLE_RECONNECT_CODES = new Set(["AUTH_DENIED", "AUTH_EXPIRED", "AUTH_REQUIRED"]);

export function googleRefreshRecovery(kind, state, code, failure) {
  if (!GOOGLE_REFRESH_KINDS.has(kind) || state !== "broken") return null;
  const providerUnauthorized = failure?.http_status === 401 &&
    ["gmail_history_list", "gmail_message_list", "gmail_profile_read", "gmail_message_read", "gmail_policy_read"].includes(failure.operation_class);
  if (GOOGLE_RECONNECT_CODES.has(code) || providerUnauthorized) return "reconnect_google";
  return "retry_refresh";
}

/**
 * Classify a local connector failure without returning or retaining its text.
 * The message is inspected only in memory as a compatibility path for errors
 * that do not yet expose a typed code.
 */
export function sourceReceiptIssueCode(error, fallback = DEFAULT_SOURCE_RECEIPT_ISSUE_CODE) {
  const typed = [error?.supportCode, error?.code, error?.payload?.error_code, error?.payload?.issue_code]
    .filter((value) => typeof value === "string")
    .map((value) => value.trim().toUpperCase());
  const safetySignals = [error, error?.payload]
    .filter((value) => value && typeof value === "object");
  if (safetySignals.some((value) =>
    value.uncertain === true || value.outcome_unknown === true || value.retry_safe === false
  ) || typed.some((value) => [
    "OAUTH_RESPONSE_UNCERTAIN",
    "REFRESH_OUTCOME_UNKNOWN",
    "PLAID_EXCHANGE_OUTCOME_UNKNOWN",
    "PLAID_REMOVE_OUTCOME_UNKNOWN",
    "PROVIDER_DELETION_NOT_CONFIRMED",
    "PROVIDER_REMOVAL_REVIEW_REQUIRED",
    "PROVIDER_SNAPSHOT_REMOVAL_REVIEW_REQUIRED",
  ].includes(value))) return "SAFETY_REVIEW_REQUIRED";

  const stable = typed.find((value) => ISSUE_CODES.has(value));
  if (stable) return stable;
  if (typed.some((value) => ["ACCESS_DENIED", "OWNER_CANCELED"].includes(value))) return "AUTH_DENIED";
  if (typed.includes("REFRESH_EXPIRED")) return "AUTH_EXPIRED";
  if (typed.some((value) => [
    "MISSING_REFRESH_TOKEN",
    "NOT_CONNECTED",
    "SOURCE_BINDING_MISSING",
  ].includes(value))) return "AUTH_REQUIRED";
  if (typed.some((value) => [
    "SOURCE_BINDING_CORRUPT",
    "SOURCE_BINDING_REQUIRED",
    "UNEXPECTED_COMPANY",
    "WRONG_ENVIRONMENT",
    "WRONG_REALM",
    "PROVIDER_IDENTITY_CONFLICT",
  ].includes(value))) return "SAFETY_REVIEW_REQUIRED";
  if (typed.some((value) => [
    "INVALID_PROVIDER_IDENTITY",
    "INVALID_PROVIDER_TOMBSTONE",
    "INVALID_INGEST_RECEIPT",
  ].includes(value))) return "CONFIG_INVALID";

  // The HTTP client may wrap a provider cooldown in a retry deadline.
  // Prefer the measured status to any prose, including text echoed by a server.
  const request = error?.code === "deadline_exceeded" && error.cause ? error.cause : error;
  const status = request?.status;
  if (status === 429) return "RATE_LIMITED";
  if (status === 401) return "AUTH_DENIED";
  if (status === 403) return "REMOTE_PERMISSION_DENIED";
  if (status === 404) return "REMOTE_NOT_FOUND";
  if (Number.isInteger(status) && status >= 500 && status <= 599) return "REMOTE_UNAVAILABLE";
  if (["invalid_json","invalid_delta_page","missing_delta_link"].includes(request?.code)) return "EXTRACTION_FAILED";
  if (["timeout","deadline_exceeded","transport_error","response_read_error","ETIMEDOUT","ENOTFOUND",
    "ECONNRESET","EAI_AGAIN","ENETUNREACH","ECONNREFUSED"].includes(request?.code) ||
    ["AbortError","TimeoutError"].includes(request?.name)) return "NETWORK_UNREACHABLE";

  const message = String(error?.message || "");
  if (/PDF.*tim(?:e|ed) out/i.test(message)) return "PDF_PROCESS_TIMEOUT";
  if (/PDF.*process/i.test(message)) return "PDF_PROCESS_FAILED";
  if (/timed out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND/i.test(message)) return "NETWORK_UNREACHABLE";
  if (/rate.?limit|\b429\b/i.test(message)) return "RATE_LIMITED";
  if (/\b401\b|expired.*(?:auth|token)|reauthori[sz]/i.test(message)) return "AUTH_EXPIRED";
  if (/\b403\b|forbidden|permission denied|not permitted/i.test(message)) return "REMOTE_PERMISSION_DENIED";
  if (/admin key|credential.*(?:missing|required)|token is not set|sign.?in|required.*auth/i.test(message)) {
    return "AUTH_REQUIRED";
  }
  if (/not found|\b404\b/i.test(message)) return "REMOTE_NOT_FOUND";
  if (/extract/i.test(message)) return "EXTRACTION_FAILED";
  return normalizeSourceReceiptIssueCode(fallback);
}

const OWNER_MESSAGES = Object.freeze({
  AUTH_DENIED: "The connection was not authorized. Your installer can help reconnect it.",
  AUTH_EXPIRED: "The connection needs to be refreshed. Your installer can help reconnect it.",
  AUTH_REQUIRED: "This source needs to be connected before it can update.",
  CONFIG_INVALID: "This source needs a setup adjustment before it can update.",
  SOURCE_PROGRESS_STALLED: "This source stopped making progress. Ask your installer to check its saved checkpoint.",
  EXTRACTION_FAILED: "Some source material could not be prepared. Your installer can help review it and try again.",
  FORMAT_UNSUPPORTED: "Some source material uses a format that is not supported yet.",
  INDEX_WRITE_FAILED: "The latest update reached the brain but could not finish indexing. Your installer can safely retry it.",
  INGEST_FAILED: "The latest update did not finish. Your installer can safely retry it.",
  GMAIL_REFRESH_PENDING: "Gmail has unfinished messages or pages. The last completed checkpoint is retained; newer or changed mail may be missing.",
  GMAIL_REFRESH_WRITE_PENDING: "The latest Gmail save could not be confirmed. Its saved checkpoint is retained; later mail is waiting for a retry.",
  GMAIL_HISTORY_RECONCILIATION_REQUIRED: "Gmail's saved history checkpoint is no longer available. Stored mail is retained; the missing interval needs a reviewed history reconciliation.",
  INPUT_REFUSED: "Some source material was held for review before it could be added.",
  NETWORK_UNREACHABLE: "The source could not be reached. It is safe to try again when the connection is available.",
  PDF_PROCESS_FAILED: "A PDF could not be prepared. Your installer can help review it and try again.",
  PDF_PROCESS_TIMEOUT: "A PDF took too long to prepare. Your installer can safely retry it.",
  RATE_LIMITED: "The source asked the brain to wait. It is safe to try again later.",
  REMOTE_NOT_FOUND: "The connected source could not be found. Your installer can help review the connection.",
  REMOTE_PERMISSION_DENIED: "The source did not allow this update. Your installer can help review its access.",
  REMOTE_UNAVAILABLE: "The source is temporarily unavailable. It is safe to try again later.",
  SAFETY_REVIEW_REQUIRED: "The latest update paused for a safety review. Your installer can help confirm the next step.",
  VECTOR_DRAIN_FAILED: "The latest update is stored, but search indexing still needs attention from your installer.",
});

/** Render only reviewed owner-facing copy, never a caller-supplied reason. */
export function sourceReceiptOwnerMessage(issueCode) {
  const code = normalizeSourceReceiptIssueCode(issueCode);
  return OWNER_MESSAGES[code] || OWNER_MESSAGES[DEFAULT_SOURCE_RECEIPT_ISSUE_CODE];
}

/** Stable refusal when one source name is already bound to another connector. */
export const SOURCE_KIND_CONFLICT = "SOURCE_KIND_CONFLICT";

export class SourceKindConflictError extends Error {
  constructor({ source, requestedKind, existingKind }) {
    super("source is already registered with a different connector kind");
    this.name = "SourceKindConflictError";
    this.code = SOURCE_KIND_CONFLICT;
    this.source = source;
    this.requested_kind = requestedKind;
    this.existing_kind = existingKind;
  }
}

/**
 * Resolve the immutable connector identity for a source before mutating any
 * lifecycle state. `sources.name` is the authorization scope and historical
 * documents read `sources.kind` at query time, so changing kind would relabel
 * every older record. An omitted kind preserves an existing binding; an
 * explicit conflicting kind is refused.
 */
export async function resolveSourceKind(env, {
  source, requestedKind = null, defaultKind,
}) {
  const requested = requestedKind || defaultKind;
  const at = new Date().toISOString();
  // This statement is both the first registration and the conflict check. A
  // SELECT followed by a later UPSERT lets two first-time callers choose
  // different kinds and lets the losing request write lifecycle receipts even
  // though its source mutation no-ops. Historical unregistered documents are
  // also a closed boundary: dynamically attaching a connector kind would
  // relabel those rows during retrieval.
  const claimed = await env.DB.prepare(
    `INSERT INTO sources (name,kind,status,created_at)
     SELECT ?1,
            COALESCE(?2, (SELECT lower(trim(kind)) FROM sources WHERE name=?1), ?3),
            'pending', ?4
      WHERE EXISTS (SELECT 1 FROM sources WHERE name=?1)
         OR NOT EXISTS (SELECT 1 FROM documents WHERE source=?1)
     ON CONFLICT(name) DO UPDATE SET kind=excluded.kind
       WHERE lower(trim(sources.kind))=excluded.kind
     RETURNING lower(trim(kind)) AS kind`
  ).bind(source, requestedKind, defaultKind, at).first();
  const kind = String(claimed?.kind || "").trim().toLowerCase();
  if (!kind) {
    throw new SourceKindConflictError({
      source,
      requestedKind: requested,
      existingKind: "unregistered-or-conflicting",
    });
  }
  return { kind, existing: true };
}

export function isSourceKindConflict(error) {
  return error?.code === SOURCE_KIND_CONFLICT;
}

// SQLite applies the same omission suffix grammar to incoming receipts and
// legacy ingest events. The first delimiter anchors the count, so a second
// occurrence cannot replace an earlier field.
function omissionCount(detail) {
  return `(
    WITH tail(value) AS (
      SELECT substr(${detail}, instr(${detail}, '; unreadable=') + length('; unreadable='))
       WHERE ${detail} GLOB 'gmail *; unreadable=*'
         AND instr(${detail}, char(0)) = 0
         AND instr(${detail}, '; withheld_for_secrets=') > instr(${detail}, '; unreadable=')
         AND instr(${detail}, '; more_history=') < instr(${detail}, '; withheld_for_secrets=')
         AND (instr(${detail}, '; more_history=') = 0 OR
              instr(${detail}, '; more_history=') > instr(${detail}, '; unreadable='))
         AND (instr(${detail}, '; saved_mail_check=') = 0 OR
              instr(${detail}, '; saved_mail_check=') > instr(${detail}, '; withheld_for_secrets='))
    ), fields(unreadable, flags, remainder) AS (
      SELECT substr(value, 1, instr(value, ';') - 1),
             substr(value, instr(value, ';'), instr(value, '; withheld_for_secrets=') - instr(value, ';')),
             substr(value, instr(value, '; withheld_for_secrets=') + length('; withheld_for_secrets='))
        FROM tail
    ), counts(unreadable, flags, withheld) AS (
      SELECT unreadable, flags, CASE WHEN substr(remainder, -length('; saved_mail_check=1')) = '; saved_mail_check=1'
        THEN substr(remainder, 1, length(remainder) - length('; saved_mail_check=1')) ELSE remainder END
        FROM fields
    )
    SELECT CAST(unreadable AS INTEGER) FROM counts
     WHERE flags IN ('', '; more_history=1')
       AND unreadable <> '' AND unreadable NOT GLOB '*[^0-9]*'
       AND withheld <> '' AND withheld NOT GLOB '*[^0-9]*'
       AND CAST(unreadable AS INTEGER) <= 9007199254740991
       AND CAST(withheld AS INTEGER) <= 9007199254740991
  )`;
}

// A promoted row keeps the original acceptance position after its mutable
// sync_runs row is overwritten. Older anonymous omission events remain usable.
const acceptanceOrder = `CASE WHEN instr(e.detail, ':') > 0
  THEN CAST(substr(e.detail, instr(e.detail, ':') + 1) AS INTEGER) ELSE e.id END`;

function eventRunId(alias) {
  return `CASE WHEN ${alias}.event = 'ingest'
    THEN substr(${alias}.detail, instr(${alias}.detail, ' run_id=') + length(' run_id='))
    WHEN instr(${alias}.detail, ':') > 0 THEN substr(${alias}.detail, 1, instr(${alias}.detail, ':') - 1)
    ELSE ${alias}.detail END`;
}

function unseenRun(source, run) {
  return `NOT EXISTS (
    SELECT 1 FROM source_events seen
     WHERE seen.source_name = ${source} AND seen.event = 'gmail_omissions' AND seen.event IN ('ingest', 'gmail_omissions')
       AND ${eventRunId("seen")} = ${run}
  )`;
}

// An R2 ready transaction appended an anonymous count immediately after its
// ingest event. Match source, time and parsed count before trusting that pair
// when the mutable run row now describes a different outcome.
function legacyEvidence(source, filter = "") {
  const run = eventRunId("e");
  const suffix = `(' run_id=' || (${run}))`;
  const detail = `substr(e.detail, 1, length(e.detail) - length(${suffix}))`;
  const unreadable = omissionCount(detail);
  return `SELECT e.id, e.at, ${run} AS run_id, ${unreadable} AS unreadable
            FROM source_events e
           WHERE e.source_name = ${source} AND e.event = 'ingest' AND e.event IN ('ingest', 'gmail_omissions')
             AND instr(e.detail, ' run_id=') > 0
             ${filter}
             AND ${unseenRun("e.source_name", run)}
             AND (
               EXISTS (SELECT 1 FROM source_events omission
                        WHERE omission.id = e.id + 1 AND omission.source_name = e.source_name
                          AND omission.event = 'gmail_omissions' AND omission.detail IS NULL
                          AND omission.at = e.at AND omission.documents = ${unreadable})
               OR EXISTS (SELECT 1 FROM sync_runs r
                           WHERE r.run_id = (${run}) AND r.source = e.source_name
                             AND r.error IS NULL AND r.metrics_version = 1
                             AND e.at = strftime('%Y-%m-%dT%H:%M:%fZ', r.finished_at / 1000.0, 'unixepoch'))
             )`;
}

export const gmailUnreadableCountSql = `(
  WITH recorded AS MATERIALIZED (
    SELECT e.documents AS unreadable, ${acceptanceOrder} AS accepted
      FROM source_events e WHERE e.source_name = s.name AND e.event = 'gmail_omissions'
     ORDER BY accepted DESC LIMIT 1
  )
  SELECT unreadable FROM (
    SELECT unreadable, accepted FROM recorded
    UNION ALL
    -- Legacy events older than a recorded measurement cannot change the result.
    -- MIN(id) keeps the first acceptance for each previously unrecorded run.
    SELECT unreadable, MIN(id) FROM (${legacyEvidence("s.name", "AND e.id > COALESCE((SELECT accepted FROM recorded), 0)")})
     WHERE unreadable IS NOT NULL GROUP BY run_id
  )
  ORDER BY accepted DESC LIMIT 1
)`;

export function preserveLegacyGmailOmission(db, source, runId) {
  return db.prepare(`INSERT INTO source_events (source_name,event,at,documents,detail)
    SELECT ?1, 'gmail_omissions', at, unreadable, run_id || ':' || id
      FROM (${legacyEvidence("?1", `AND (${eventRunId("e")}) = ?2`)})
     WHERE unreadable IS NOT NULL ORDER BY id LIMIT 1`).bind(source, runId);
}

export function recordGmailOmission(db, source, runId, completedAt, detail) {
  return db.prepare(`INSERT INTO source_events (source_name,event,at,documents,detail)
    SELECT ?1, 'gmail_omissions', ?3, unreadable, ?2
      FROM (SELECT ${omissionCount("?4")} AS unreadable)
     WHERE unreadable IS NOT NULL AND ${unseenRun("?1", "?2")}`).bind(source, runId, completedAt, detail);
}
