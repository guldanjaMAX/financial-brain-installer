export const DRIVE_CHECKPOINT_PENDING = "DRIVE_CHECKPOINT_PENDING";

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

/** A completed quiet walk is a check, never accepted work or history proof. */
export function providerNoChangeCheckAt(kind, run) {
  // Upload is the durable kind for local_folder, upload, and --path loads.
  // Its terminal walk proves the folder was checked, including an empty folder;
  // it says nothing about the upstream service that produced an export.
  if (!["drive", "gmail", "imap", "calendar", "microsoft", "imessage", "whatsapp", "upload"].includes(kind)) return null;
  if (run?.outcome !== "empty" || run.walk_complete !== true || run.metrics_version !== 1) return null;
  if ((run.status !== undefined && run.status !== "ready") || run.error || run.refusal_reason) return null;
  // Older Calendar walks could terminate without a valid nextSyncToken.
  // Only the dedicated, persisted boundary proof certifies a quiet check.
  if (kind === "calendar" && run.provider_check_complete !== true) return null;
  // Microsoft shares one receipt across mail, calendar and files. Every delta
  // walk must finish cleanly and its resulting cursor must be saved first.
  if (kind === "microsoft" && run.provider_check_complete !== true) return null;
  // Local walks can read rows held in an open conversation without delivering
  // a document. Their saved watermark still proves they reached the current end.
  if (!Number.isSafeInteger(run.files_seen) || run.files_seen < 0) return null;
  // Gmail can finish a label/deletion-only window without accepting a body.
  // Nonempty policy-only checks need the explicit saved cursor boundary.
  if (!["imessage", "whatsapp", "upload"].includes(kind) && run.files_seen !== 0 &&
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
const PROVIDER_KINDS = new Set(["drive", "gmail", "calendar", "microsoft", "slack", "notion", "dropbox", "hubspot", "quickbooks"]);
const DRIVE_SET_ASIDE_REASONS = Object.freeze({
  drive_file_unsupported_type: "unsupported file type",
  drive_file_no_text: "media or binary files contain no readable text",
  drive_file_too_large: "exceeds the size limit",
  drive_file_low_quality: "extracted text is unreadable",
});

export const PROVIDER_WITHHELD_REASON_CODES = Object.freeze([
  "calendar_event_incomplete",
  "credential_detected",
  ...Object.keys(DRIVE_SET_ASIDE_REASONS),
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
    if (Object.hasOwn(DRIVE_SET_ASIDE_REASONS, code)) causes.push(`${count} ${DRIVE_SET_ASIDE_REASONS[code]}`);
    if (code.startsWith("microsoft_file_")) causes.push(`${count} Microsoft ${count === 1 ? "file" : "files"} skipped: ${code.slice(15).replaceAll("_", " ")}`);
  }
  const noun = Object.keys(aggregate.reasons).every(code => Object.hasOwn(DRIVE_SET_ASIDE_REASONS, code)) ? "file" : "item";
  return `${aggregate.count} ${noun}${aggregate.count === 1 ? "" : "s"} set aside (${causes.join("; ")})`;
}

export function providerWithheldReason(value) {
  const aggregate = normalizeProviderWithheldReasons(value);
  return aggregate ? `${PROVIDER_WITHHELD_PREFIX}${JSON.stringify(aggregate.reasons)}` : null;
}

function reasonAllowedForProvider(code, kind) {
  if (Object.hasOwn(DRIVE_SET_ASIDE_REASONS, code)) return kind === "drive";
  if (kind === "drive") return false;
  if (code === "calendar_event_incomplete" || code.startsWith("microsoft_file_")) return kind === "microsoft";
  return true;
}

export function parseProviderWithheldReason(value, kind, refused) {
  if (!PROVIDER_KINDS.has(kind) || typeof value !== "string" || !value.startsWith(PROVIDER_WITHHELD_PREFIX)) return null;
  try {
    const reasons = JSON.parse(value.slice(PROVIDER_WITHHELD_PREFIX.length));
    const aggregate = normalizeProviderWithheldReasons(reasons);
    if (!aggregate || providerWithheldReason(aggregate.reasons) !== value ||
        !Number.isSafeInteger(refused) || aggregate.count !== refused ||
        Object.keys(aggregate.reasons).some(code => !reasonAllowedForProvider(code, kind))) return null;
    return aggregate;
  } catch { return null; }
}

/** A completed check with policy omissions proves freshness, never full history. */
export function providerWithheldCheckAt(kind, run) {
  const aggregate = normalizeProviderWithheldReasons(run?.withheld_reasons);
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

const GMAIL_SET_ASIDE_CLASSES = new Set([
  "attachment_unreadable", "malformed_mime", "message_oversize", "provider_4xx", "provider_5xx",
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

export function gmailSetAsideOwnerCopy(source) {
  const summary = normalizeGmailSetAside(source?.gmail_set_aside_reasons);
  return summary?.count && summary.count === source.gmail_set_aside_count
    ? `${summary.count} set aside (${Object.keys(summary.reasons).join(", ")})` : "";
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
} = {}) {
  if (value === null || value === undefined) return null;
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
    return normalizeSourceFailureEvidence(JSON.parse(value), context);
  } catch {
    return null;
  }
}

/** Normalize an untrusted receipt value against the server-owned allowlist. */
export function normalizeSourceReceiptIssueCode(value) {
  const candidate = typeof value === "string" ? value.trim().toUpperCase() : "";
  return ISSUE_CODES.has(candidate) ? candidate : DEFAULT_SOURCE_RECEIPT_ISSUE_CODE;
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
  EXTRACTION_FAILED: "Some source material could not be prepared. Your installer can help review it and try again.",
  FORMAT_UNSUPPORTED: "Some source material uses a format that is not supported yet.",
  INDEX_WRITE_FAILED: "The latest update reached the brain but could not finish indexing. Your installer can safely retry it.",
  INGEST_FAILED: "The latest update did not finish. Your installer can safely retry it.",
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
