// Wire contract shared by brain-installer and financialbrain-site.
// Copy this file byte for byte with any change and update the contract tests in both repos.
// Keep the code free of Node, site and owner dependencies.

export const HELP_SCHEMA_VERSION = 1;
export const HELP_ADDRESS = "help@financialbrain.ai";
export const HELP_MAX_BODY_BYTES = 23_000;
export const HELP_MAX_SUMMARY_LENGTH = 4000;
export const HELP_MAX_NOTE_LENGTH = 1000;
export const HELP_MAX_DIAGNOSTICS_BYTES = 21_000;
export const HELP_REQUIRED_FIELDS = Object.freeze(["schema_version", "product_version", "platform", "reference_id", "summary", "reply_to"]);
export const HELP_OPTIONAL_FIELDS = Object.freeze(["note", "diagnostics", "synthetic"]);
export const HELP_PLATFORMS = Object.freeze(["darwin", "win32", "linux"]);
export const HELP_PROBE_REPLY = "help-probe@example.invalid";
export const HELP_PRIVACY_REJECTION = "UNSAFE_CONTENT";
export const HELP_VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?$/u;
export const HELP_REFERENCE = /^FB-(?:[A-F0-9]{4}-){3}[A-F0-9]{4}$/u;

export const SUPPORT_COMMANDS = Object.freeze([
  "repair",
  "ask",
  "assistant-repair",
  "auth",
  "bank",
  "connect",
  "content",
  "diagnose",
  "deploy",
  "disconnect",
  "doctor",
  "drain",
  "eval",
  "financial-picture",
  "folder",
  "forget",
  "health",
  "ingest",
  "install",
  "mcp-config",
  "migrate",
  "provision",
  "provenance-repair",
  "reindex",
  "rollback",
  "schedule",
  "secrets",
  "setup",
  "sources",
  "status",
  "support",
  "test",
  "update",
  "upgrade",
  "verify",
  "whatsnew",
]);

export const SUPPORT_ERROR_CODES = Object.freeze([
  "WINDOWS_BRAIN_FOLDER_ACCESS",
  "ANSWER_MODEL_NOT_REVIEWED",
  "ANTHROPIC_ACCOUNT_NEEDS_CREDIT",
  "ANTHROPIC_CHECK_FAILED",
  "ANTHROPIC_KEY_NOT_ACCEPTED",
  "ANTHROPIC_ROLLBACK_INCOMPLETE",
  "AUTH_DENIED",
  "AUTH_EXPIRED",
  "AUTH_REQUIRED",
  "CLOUDFLARE_KEYRING_UNAVAILABLE",
  "ADMIN_KEY_MISMATCH",
  "BRAIN_DOMAIN_MISSING",
  "BRAIN_DOMAIN_NOT_SAVED",
  "BRAIN_LOCK_FOLDER_PER_USER",
  "BRAIN_LOCK_FOLDER_UNUSABLE",
  "BOOTSTRAP_READY_NO_MANIFEST",
  "CLAUDE_DOCTOR_FAILED",
  "CLAUDE_DOCTOR_REQUIRES_INTERACTIVE_TERMINAL",
  "CLAUDE_HANDOFF_FAILED",
  "CLAUDE_NATIVE_EXECUTABLE_REQUIRED",
  "CLAUDE_PATH_RUNTIME_UNAVAILABLE",
  "CLAUDE_PATH_UPDATE_FAILED",
  "CLAUDE_WORKSPACE_COLLISION",
  "CLAUDE_WORKSPACE_UNAVAILABLE",
  "CLOUDFLARE_ACCOUNT_MISMATCH",
  "CLOUDFLARE_PERMISSION_MISSING",
  "CLOUDFLARE_SECRET_READBACK_FAILED",
  "CLOUDFLARE_TOKEN_NOT_ACTIVE",
  "CLOUDFLARE_WORKERS_SUBDOMAIN_UNREGISTERED",
  "CLOUDFLARE_WORKERS_SUBDOMAIN_REGISTER_FAILED",
  "COMMAND_FAILED",
  "CONFIG_INVALID",
  "ELEVATED_INSTALL_SESSION",
  "EXISTING_BRAIN_RECOVERY_REQUIRED",
  "EXPECTED_LOCAL_INSTALL_RECORD_MISSING",
  "EXTRACTION_FAILED",
  "FORMAT_UNSUPPORTED",
  "GMAIL_MESSAGES_REFUSED",
  "HEALTH_CHECK_FAILED",
  "INDEX_WRITE_FAILED",
  "INGEST_BUSY_RETRY",
  "INGEST_FAILED",
  "INPUT_REFUSED",
  "INSTALL_DRIVE_SPACE_LOW",
  "INSTALLED_VERSION_DIFFERS",
  "INSTALL_RECORD_ALREADY_EXISTS",
  "INSTALL_RECORD_PARTIAL",
  "INSTALL_RECORD_PARTIAL_RESUME",
  "INSTALL_RECORD_RESUME_REQUESTED",
  "INTERNAL_ERROR",
  "LOCAL_CREDENTIAL_MISSING",
  "LOCAL_FILE_LOCKED",
  "MIGRATION_FAILED",
  "MICROSOFT_ACCOUNT_NOT_SUPPORTED",
  "MICROSOFT_DRIVE_UNAVAILABLE",
  "MICROSOFT_FILE_SKIPPED",
  "MIGRATION_INCOMPATIBLE",
  "MIGRATION_STILL_APPLYING",
  "NETWORK_UNREACHABLE",
  "OAUTH_SIGN_IN_TIMEOUT",
  "PDF_PROCESS_FAILED",
  "PDF_PROCESS_TIMEOUT",
  "PROVENANCE_TARGET_REPAIR_INCOMPLETE",
  "RATE_LIMITED",
  "REMOTE_NOT_FOUND",
  "REMOTE_PERMISSION_DENIED",
  "REMOTE_UNAVAILABLE",
  "RUNTIME_UNAVAILABLE",
  "SAFETY_REVIEW_REQUIRED",
  "SCHEDULE_INSTALL_FAILED",
  "SCHEDULE_RUN_FAILED",
  "SETUP_INTENT_REQUIRED",
  "TECHNICIAN_ROUTE_BLOCKED",
  "TECHNICIAN_SKILL_UNAVAILABLE",
  "UPGRADE_FAILED",
  "UPDATE_BRAIN_BUSY",
  "UPDATE_SELFCHECK_BANK_CHANGED",
  "UPDATE_SELFCHECK_CLAUDE_CHANGED",
  "UPDATE_SELFCHECK_DAILY_CHANGED",
  "UPDATE_SELFCHECK_NOT_CHECKED",
  "UPDATE_SELFCHECK_RECEIPT_FAILED",
  "UPDATE_SELFCHECK_SECRETS_CHANGED",
  "UPDATE_SELFCHECK_SOURCES_CHANGED",
  "UPDATE_WAITING_FOR_INDEXING",
  "VECTOR_DRAIN_FAILED",
  "WINDOWS_DPAPI_CLEANUP_DEFERRED",
  "WINDOWS_DPAPI_LAUNCH_REFUSED",
  "WINDOWS_DPAPI_UNKNOWN",
  "WRANGLER_UNAVAILABLE",
]);

export const ACCEPTANCE_REASON_CODES = Object.freeze([
  "bounded-keyword-recovery-failed", "projection-catching-up", "projection-incomplete",
  "vector-query-failed", "keyword-and-vector-query-failed", "keyword-query-failed",
  "answer-contract-invalid", "answer-citations-missing", "answer-gaps-missing",
  "answer-http-failed", "corpus-empty", "acceptance-check-failed", "acceptance-check-unavailable",
]);
const acceptanceNames = new Set([
  "health responds",
  "unauthenticated request is refused",
  "wrong key is refused",
  "correct key is accepted",
  "credential gate refuses a token",
  "refusal does not echo the secret",
  "corpus summary",
  "corpus is not empty",
  "embedding backlog is small",
  "storage backend matches manifest",
  "semantic index is query-ready",
  "semantic retrieval is active",
  "think uses semantic retrieval",
  "probe coverage",
  "think endpoint",
  "think response contract",
  "think returns an answer",
  "answer carries inline citations",
  "schema is migrated",
  "deployed version matches the manifest",
  "daily spend cap configured",
  "every source expected to refresh is current",
  "install state records the running version",
  "configured answer model returned an answer",
  "configured answer model matches",
  "document boundary reading",
  "document answer probe",
  "think money hand-off",
  "answer citation discipline",
  "gap analysis present",
  "think degrades cleanly",
  "credential gate version recorded",
  "configured answer model ran",
  "source freshness",
  "acceptance check",
  "full acceptance test",
]);

export function isHelpAcceptanceName(name) {
  return typeof name === "string" && (acceptanceNames.has(name) || /^saved question #[1-9]\d{0,3}$/u.test(name));
}

export const CHECKS = new Set(["Node", "Install drive", "Install session", "wrangler", "Network", "wrangler login",
  "Cloudflare:", "Cloudflare token", "Cloudflare credential", "Cloudflare plan:", "Vectorize",
  "Answer model", "Claude Code", "Codex", "Windows credential protection", "Google connection",
  "upgrade state", "Anthropic Worker key", "migration checksums", "Bank feed", "priority slice", "Other check",
  "Daily update", "Answer check", "Owner checklist"]);
export const KINDS = new Set(["upload", "drive", "message", "email", "gmail", "imap", "calendar", "folder", "outlook",
  "imessage", "whatsapp", "iphone-backup", "zoom", "plaid", "simplefin", "bank_feed", "bank_activity",
  "quickbooks", "custom_api", "dropbox", "box", "hubspot", "microsoft", "notion", "obsidian", "slack", "Other source"]);
export const STATES = new Set(["ok", "never_synced", "stale", "broken", "review", "indexing", "manual", "unscheduled", "unregistered", "unknown"]);
const CODES = new Set(SUPPORT_ERROR_CODES);
const REASONS = new Set([...CODES, "CHECK_OK", "CHECK_WARN", "CHECK_FAIL", "CHECK_UNKNOWN"]);
export const STATUS = { ok: "pass", warn: "attention", fail: "fail" };
export const BANK_STATES = new Set(["connected", "not-connected", "sign-in-required", "reconnect-required", "waiting", "attention", "unknown"]);
export const HELP_PASSED = "The checkup passed. Help is still requested.";
export const HELP_ATTENTION = "The checkup completed and found items needing attention. Help is still needed.";
export const INCOMPLETE = "The check did not finish. Help is still needed.";
const FIXED = new Set(["Checkup items: unavailable", "Source freshness: unknown", "Source freshness: none",
  "Source freshness: truncated", "Bank connection: off", "Bank connection: observed-ok", ...[...BANK_STATES].map(state => `Bank connection: ${state}`),
  "Claude answers: off", "Claude answers: on", "Claude answers: configured-unverified", "Claude answers: unknown",
  "Update state: ready", "Update state: paused", "Update state: unknown"]);

export function safeHelpErrorCode(value) { return CODES.has(value) ? value : "unknown"; }

export function day(value, observedAt = Infinity) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/u.test(value)) return "unknown";
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && stamp <= observedAt && new Date(stamp).toISOString().slice(0, 10) === value.slice(0, 10)
    ? value.slice(0, 10) : "unknown";
}

export function isHelpDiagnosticLine(line) {
  if (FIXED.has(line)) return true;
  if (line.startsWith("Last error code: ")) return ["none", "unknown"].includes(line.slice(17)) || CODES.has(line.slice(17));
  const check = /^Check (.+): (pass|attention|fail) \(([A-Z_0-9]+)\)$/u.exec(line);
  if (check) return CHECKS.has(check[1]) && REASONS.has(check[3]);
  const source = /^Source ([1-9]\d{0,5}) (.+): ([a-z_]+); last good run: (unknown|\d{4}-\d{2}-\d{2})$/u.exec(line);
  return !!source && KINDS.has(source[2]) && STATES.has(source[3]) && (source[4] === "unknown" || day(source[4]) === source[4]);
}

export const REFRESH = "The daily refresh needs attention.";
export const CONNECTION = "The connection needs review. Help is still needed.";
export const FIGURE = "A figure needs review. No financial records are included in this note.";
export const UNAVAILABLE = "The checkup result is unavailable. Help is still needed.";
export const EMPTY = "No recent issue note is available. Help is still needed.";
export const GENERIC = "An issue needs review.";
export const PHRASES = new Set([REFRESH, CONNECTION, FIGURE, INCOMPLETE, UNAVAILABLE, EMPTY, GENERIC]);
export const COMPLETE = "The checkup completed. Help is still requested.";
export const CHECKUP_PHRASES = new Set([COMPLETE, HELP_PASSED, HELP_ATTENTION, INCOMPLETE]);
const LEGACY_HELP_LINES = new Set([
  ...[...CHECKS]
    .flatMap(name => ["ok", "warn", "fail"].map(state => `Check ${name}: ${state}`)),
  ...[...KINDS]
    .flatMap(kind => [...STATES].filter(state => state !== "unregistered").map(state => `Source ${kind}: ${state}`)),
  "Source freshness: unknown", "Source freshness: none",
]);

export const GMAIL_SET_ASIDE_REASONS = [
  "attachment_unreadable", "malformed_mime", "message_oversize", "provider_4xx", "provider_5xx",
];

function isGmailHelpLine(line) {
  const match = /^Gmail has ([1-9]\d{0,15}) set aside \(([a-z0-9_, ]+)\)\.$/u.exec(line);
  if (!match) return false;
  const count = Number(match[1]);
  const reasons = match[2].split(", ");
  if (!Number.isSafeInteger(count) || count < reasons.length) return false;
  let previousPosition = -1;
  for (const reason of reasons) {
    const position = GMAIL_SET_ASIDE_REASONS.indexOf(reason);
    if (position <= previousPosition) return false;
    previousPosition = position;
  }
  return true;
}

export function isHelpSummaryLine(line) {
  return PHRASES.has(line) || CHECKUP_PHRASES.has(line) || LEGACY_HELP_LINES.has(line) ||
    isHelpDiagnosticLine(line) || isGmailHelpLine(line);
}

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

export const SOURCE_DETAIL_OPERATIONS = Object.freeze([
  ...GMAIL_FAILURE_OPERATION_CLASSES, "drive_changes_check", "drive_approved_root",
  "drive_file_read", "drive_ingest_batch", "imessage_prepare", "imessage_read", "imessage_ingest_batch",
  "imessage_capture_verify", "unknown",
]);
export const SOURCE_DETAIL_CLASSES = Object.freeze([
  "auth", "quota", "network", "parse", "credential_hold", "oversize", "no_text_layer",
  "write", "verify", "file_attention", "unknown",
]);
const DETAIL_RETRIES = ["owner_action", "retry_pending", "unknown"];
export function isSourceFailureDetailLine(line) {
  const count = "(?:unknown|0|[1-9]\\d{0,9})";
  const reasons = `(?:${SOURCE_DETAIL_CLASSES.filter(c=>c!=="file_attention").join("|")})=[1-9]\\d{0,9}`;
  return new RegExp(`^(?:Source|Drive|Messages) ${count} failure: operation: (?:${SOURCE_DETAIL_OPERATIONS.join("|")}); class: (?:${SOURCE_DETAIL_CLASSES.join("|")}); retry: (?:${DETAIL_RETRIES.join("|")}); provider: (?:${GOOGLE_PROVIDER_REASON_CODES.join("|")}); HTTP: ${count}; counts: (?:unknown|${reasons}(?:,${reasons})*); feed: (?:caught_up|incomplete|unknown); older copies: ${count}; checkpoint: (?:verified|unverified); saved: ${count}; skipped: ${count}; cursor: (?:present_preserved|absent_preserved|changed|unverified)$`, "u").test(line);
}

export const HELP_CALENDAR_CODES = Object.freeze(['OUTLOOK_CALENDAR_REFRESH_PENDING','OUTLOOK_CALENDAR_EVENT_DETAILS_MISSING','MICROSOFT_CALENDAR_SCOPE_MISSING']);
export const codes = new Set([...HELP_CALENDAR_CODES, ...SUPPORT_ERROR_CODES, ...ACCEPTANCE_REASON_CODES, 'none', 'unknown', 'CHECK_OK', 'CHECK_WARN', 'CHECK_FAIL',
  ...Array.from({length:200},(_,i)=>`HTTP_${400+i}`),
  'EACCES', 'ENOENT', 'EPERM', 'INVALID_DATA', 'UNSAFE_FILE', 'NOT_RECORDED', 'COLLECTION_FAILED',
  'COVERAGE_INCOMPLETE', 'RECEIPT_INVALID', 'TRANSPORT_FAILED', 'CAPTURE_BLOCKED', 'WINDOWS_REQUIRED',
  'HISTORY_UNVERIFIED', 'SOURCE_STALE', 'SCHEDULE_OFF', 'HELPER_NOT_RUNNING', 'UNSUPPORTED_FILES',
  'DRIVE_CHECKPOINT_PENDING', 'GMAIL_REFRESH_PENDING', 'IMESSAGE_OPEN_CONVERSATIONS', 'NO_VERIFIED_WORK',
  'GMAIL_REFRESH_WRITE_PENDING', 'GMAIL_HISTORY_RECONCILIATION_REQUIRED',
  'CONFIG_ENDPOINT_REDIRECT', 'CONFIG_TEMPLATE_FIELD_MISSING', 'CONFIG_WORKER_SETTING_INVALID',
  'CONFIG_SOURCE_NAME_CLASH', 'CONFIG_SOURCE_IDENTITY_UNVERIFIED', 'CONFIG_BACKEND_UNSUPPORTED',
  'DUPLICATE_ROW_KEY', 'INVALID_RESPONSE', 'INVALID_ROW_KEY', 'PERSISTENCE_VERIFY_FAILED',
  'REDIRECT_REFUSED', 'RESPONSE_TOO_LARGE', 'RUN_BUSY', 'SECRET_IN_RESPONSE',
  'CONFIDENCE_UNAVAILABLE','ORACLE_LIMIT_EXCEEDED','ENGINE_INCOMPLETE','ENGINE_TRUNCATED',
  'FIGURE_UNAVAILABLE','RESULT_KEYS_MISMATCH','FIGURE_MISMATCH','NO_RECORDS','SELFCHECK_QUERY_FAILED',
  'STEP_STARTED','PROMPT_ASKED','RUN_COMPLETED','DOCUMENT_CITATION_UNVERIFIED',
  'AMBIGUOUS_RUN_ORDER','CHECKUP_EXPIRED','CHECKUP_CLOCK_INVALID','CHECKUP_VERSION_MISMATCH']);
export const HELP_CHECKUP_FAILURES = new Map([
  ['CHECKUP_TIMEOUT', 'the read-only checkup exceeded 60 seconds'],
  ['CHECKUP_MANIFEST_MISSING', 'no installed manifest was found'],
  ['CHECKUP_FAILED', 'the read-only checkup could not start or finish'],
  ['CHECKUP_NO_RESULT', 'the read-only checkup did not save a usable result'],
]);
for (const code of HELP_CHECKUP_FAILURES.keys()) codes.add(code);
export const commands = new Set(SUPPORT_COMMANDS);
export const kinds = new Set(['upload','drive','message','email','gmail','imap','calendar','folder','outlook','imessage',
  'whatsapp','iphone-backup','zoom','plaid','simplefin','bank_feed','bank_activity','quickbooks','custom_api',
  'dropbox','box','hubspot','microsoft','notion','obsidian','slack']);
export const states = new Set(['ok','never_synced','stale','broken','review','indexing','manual','unscheduled','unregistered','unknown']);
export const bankStates = new Set(['connected','not-connected','sign-in-required','reconnect-required','waiting','attention','unknown']);
export const parts = new Set(['identity','checks','sources','capture','answers','update','copies','schema','daily','bank','journal','run','readiness']);
export const results = new Set(['started','completed','failed','interrupted','control-lost','unknown']);
export const steps = new Set(['launcher','broker','engine','preflight','discovery','lock','inventory','pause','bookmark',
  'migrate','deploy','verify','selfcheck','daily','capture','assistant','complete','unknown']);
export const prompts = new Set(['CONFIRM_UPDATE','CONNECT_GOOGLE','ANSWER_SETUP','CONFIRM_REMOVAL','SIGN_IN','OTHER_PROMPT']);
export const helperStates = new Set(['running','completed','blocked','stopped','not-installed','permission-denied','unverified','unknown']);
export const bankYearCoverageLabel = 'Bank months with posted rows per account this year';
export function validBankYearCounts(elapsed, counts) {
  return Number.isInteger(elapsed) && elapsed >= 1 && elapsed <= 12 && Array.isArray(counts) &&
    counts.length <= 1000 && Array.from(counts).every(n => Number.isInteger(n) && n >= 0 && n <= elapsed);
}
export function date(n, now = Infinity, future = false) {
  if (typeof n !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/u.test(n)) return 'unknown';
  const ms=Date.parse(n);
  return Number.isFinite(ms) && (future || ms <= now) && new Date(ms).toISOString().slice(0,10)===n.slice(0,10) ? n : 'unknown';
}
export function host(n) {
  // Address only: never credentials, path, query, fragment, port or an email.
  return typeof n==='string' && n.length<=253 && n===n.toLowerCase() &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(n) &&
    !/(?:^|[.-])(?:sk-proj|sk-ant|bearer|access-token|password|secret)(?:[.-]|$)/iu.test(n) ? n : 'unknown';
}
export const osVersion = n => typeof n==='string' && /^\d{1,5}(?:\.\d{1,5}){0,3}$/u.test(n) ? n : 'unknown';
export const version = value => typeof value === 'string' && HELP_VERSION.test(value) ? value : 'unknown';

export const HELP_CLOUD_FAILURE_CODES = {
  plaid: {
    reconnect: ['ITEM_LOGIN_REQUIRED', 'PENDING_EXPIRATION', 'USER_PERMISSION_REVOKED', 'ITEM_NOT_FOUND',
      'ACCESS_NOT_GRANTED', 'INVALID_ACCESS_TOKEN', 'BANK_ACCESS_REFERENCE_UNREADABLE'],
    throttled: ['RATE_LIMIT_EXCEEDED'],
    incomplete: ['BANK_SYNC_PARTIAL', 'INVALID_SYNC_PAGE'],
    setup: ['PLAID_ENVIRONMENT_NOT_CONFIGURED', 'PLAID_ENVIRONMENT_INVALID'],
  },
  simplefin: {
    reconnect: ['simplefin_login_required', 'BANK_ACCESS_REFERENCE_UNREADABLE'],
    throttled: ['simplefin_rate_limited', 'simplefin_daily_request_limit'],
    incomplete: ['BANK_SYNC_PARTIAL', 'simplefin_pending_response_unsupported', 'simplefin_currency_unsupported'],
    unavailable: ['simplefin_pull_refused', 'simplefin_pull_unavailable'],
  },
  microsoft: {
    reconnect: ['needs_reconnect'],
    setup: ['renew_credential'],
    throttled: ['throttled'],
    incomplete: ['not_found', 'content_safety', 'no_readable_body', 'cursor'],
    unavailable: ['provider_unavailable', 'refresh_failed'],
  },
};

export const HELP_DAILY_RESULTS = new Set(['running','complete','partial','failed','deferred','waiting_for_owner','never','unknown']);
export function projectHelpDaily(input = {}, now = Date.now()) {
  input ??= {};
  const last_result = HELP_DAILY_RESULTS.has(input.last_result) ? input.last_result : 'unknown';
  const last_run_at = date(input.last_run_at, now);
  const observed_at = date(input.observed_at, now);
  return { available: last_result !== 'unknown', last_result,
    last_run_at: last_run_at === 'unknown' ? undefined : last_run_at,
    last_run_age_h: last_run_at === 'unknown' ? undefined : Math.floor((now - Date.parse(last_run_at)) / 3_600_000),
    observed_at: observed_at === 'unknown' ? undefined : observed_at };
}

export function projectHelpCalendar(input = {}, now = Date.now()) {
  input ??= {};
  const consent = ['granted','missing'].includes(input.consent) ? input.consent : 'unavailable';
  const state = ['ok','pending','needs_you','unavailable'].includes(input.state) &&
    (input.state !== 'ok' || consent === 'granted' && input.enrolled === true) ? input.state : 'unavailable';
  const stamp = date(input.last_success_at, now);
  return {state,consent,enrolled:typeof input.enrolled === 'boolean' ? input.enrolled : undefined,
    reason_code:[...HELP_CALENDAR_CODES,'CHECK_OK','NOT_RECORDED','AUTH_EXPIRED'].includes(input.reason_code) ? input.reason_code : 'NOT_RECORDED',
    last_success_at:stamp === 'unknown' ? undefined : stamp};
}

export const helpBankTieOut = (status, reason) => reason === 'tie_out_gap' || status === 'gap' ? 'gap'
  : status === 'verified' ? 'verified' : 'unavailable';

export function projectHelpCloudConnections(input, now = Date.now()) {
  return (Array.isArray(input) ? input.slice(0,1000) : []).flatMap((row,index) => {
    if (typeof row?.provider !== 'string' || !Object.hasOwn(HELP_CLOUD_FAILURE_CODES,row.provider)) return [];
    const catalog = HELP_CLOUD_FAILURE_CODES[row.provider];
    const code = row.code == null || row.code === 'none' ? 'none'
      : Object.values(catalog).flat().includes(row.code) ? row.code : 'unknown';
    const attempt = date(row.last_attempt_at,now), success = date(row.last_success_at,now);
    return [{row:index+1,provider:row.provider,code,
      last_attempt_at:attempt==='unknown'?undefined:attempt,last_success_at:success==='unknown'?undefined:success}];
  });
}

const validHelpReasonLine = (() => {
  // Closed reason-line grammar from the 0.4.46 CLI's help-reasons.mjs.
  // Vendor only the code sets used by these rows; provider codes stay tied to kinds.
  const reasonProviderCodes = {
    plaid: new Set([
      "ACCESS_NOT_GRANTED", "ACCOUNTS_BALANCE_GET_LIMIT", "ACCOUNTS_LIMIT", "API_ERROR",
      "AUTH_LIMIT", "BALANCE_LIMIT", "CONSENT_UPDATED", "CREDITS_EXHAUSTED",
      "ERROR", "INCORRECT_LINK_TOKEN", "INCORRECT_OAUTH_NONCE", "INSTITUTION_DOWN",
      "INSTITUTION_ERROR", "INSTITUTION_MIGRATION", "INSTITUTION_NOT_AVAILABLE", "INSTITUTION_NOT_ENABLED_IN_ENVIRONMENT",
      "INSTITUTION_NOT_RESPONDING", "INSTITUTION_NO_LONGER_SUPPORTED", "INSTITUTION_RATE_LIMIT", "INSTITUTION_REGISTRATION_REQUIRED",
      "INSTITUTION_TOKEN_EXPIRATION", "INSUFFICIENT_CREDENTIALS", "INTERNAL_SERVER_ERROR", "INVALID_ACCESS_TOKEN",
      "INVALID_API_KEYS", "INVALID_CREDENTIALS", "INVALID_INPUT", "INVALID_LINK_TOKEN",
      "INVALID_MFA", "INVALID_OTP", "INVALID_REQUEST", "INVALID_RESULT",
      "INVALID_UPDATED_USERNAME", "ITEM_ERROR", "ITEM_GET_LIMIT", "ITEM_LOCKED",
      "ITEM_LOGIN_REQUIRED", "ITEM_NOT_FOUND", "ITEM_NOT_SUPPORTED", "LOGIN_REPAIRED",
      "MFA_NOT_SUPPORTED", "NO_ACCOUNTS", "NO_AUTH_ACCOUNTS", "OAUTH_CONSENT_EXPIRED",
      "OAUTH_ERROR", "OAUTH_INVALID_TOKEN", "OAUTH_STATE_ID_ALREADY_PROCESSED", "OAUTH_STATE_ID_NOT_FOUND",
      "OAUTH_USER_REVOKED", "PASSWORD_RESET_REQUIRED", "PENDING_DISCONNECT", "PENDING_EXPIRATION",
      "PLANNED_MAINTENANCE", "PRODUCTS_NOT_SUPPORTED", "PRODUCT_NOT_ENABLED", "PRODUCT_NOT_READY",
      "RATE_LIMIT", "RATE_LIMIT_EXCEEDED", "TRANSACTIONS_LIMIT", "TRANSACTIONS_REFRESH_LIMIT",
      "TRANSACTIONS_SYNC_LIMIT", "TRIAL_CONNECTION_LIMIT", "UNAUTHORIZED_INSTITUTION", "UNSUPPORTED_RESPONSE",
      "USER_ACCOUNT_REVOKED", "USER_INPUT_TIMEOUT", "USER_PERMISSION_REVOKED", "USER_SETUP_REQUIRED",
      "plaid-internal-error"
    ]),
    simplefin: new Set([
      "402", "403", "act.", "act.failed",
      "act.missingdata", "con.", "con.auth", "gen.",
      "gen.api", "gen.auth"
    ]),
    google: new Set([
      "401", "403", "404", "429",
      "500", "502", "503", "504",
      "accessNotConfigured", "access_denied", "admin_policy_enforced", "appNotAuthorizedToFile",
      "authError", "backendError", "badRequest", "dailyLimitExceeded",
      "deleted_client", "disallowed_useragent", "domainPolicy", "fileNotDownloadable",
      "insufficientFilePermissions", "insufficientPermissions", "invalid_client", "invalid_grant",
      "invalid_rapt", "invalid_request", "invalid_scope", "notFound",
      "org_internal", "quotaExceeded", "rateLimitExceeded", "redirect_uri_mismatch",
      "storageQuotaExceeded", "teamDriveMembershipRequired", "unauthorized_client", "unsupported_grant_type",
      "userRateLimitExceeded"
    ]),
    microsoft: new Set([
      "401", "403", "404", "429",
      "500", "503", "504", "AADSTS50074",
      "AADSTS50076", "AADSTS50079", "AADSTS50173", "AADSTS53000",
      "AADSTS53001", "AADSTS53003", "AADSTS65001", "AADSTS65004",
      "AADSTS700016", "AADSTS7000215", "AADSTS7000222", "AADSTS700082",
      "AADSTS700084", "AADSTS70011", "AADSTS70043", "AADSTS90094",
      "ErrorAccessDenied", "MailboxNotEnabledForRESTAPI", "MailboxNotSupportedForRESTAPI", "TooManyRequests",
      "consent_required", "insufficient_claims", "interaction_required", "invalid_client",
      "invalid_grant", "invalid_request", "invalid_resource", "invalid_scope",
      "temporarily_unavailable", "unauthorized_client"
    ]),
    quickbooks: new Set([
      "0x80040408", "0x80040409", "0x8004040A", "0x8004040C",
      "0x80040410", "0x80040414", "0x80040418", "0x8004041A",
      "0x8004041D", "0x8004041E", "0x80040420", "100",
      "10000", "110", "120", "130",
      "140", "150", "3100", "3200",
      "401", "403", "429", "503",
      "6190", "AuthenticationFault", "AuthorizationFault", "QBWC1000",
      "QBWC1003", "QBWC1012", "QBWC1013", "QBWC1039",
      "QBWC1040", "QBWC1041", "QBWC1042", "SystemFault",
      "ValidationFault", "invalid_grant"
    ]),
  };
  const providerHelpCodes = provider => [...(reasonProviderCodes[provider] ?? [])];
  function helpProviderForSource(kind) {
    switch (kind) {
      case "drive": case "gmail": case "email": case "calendar": return "google";
      case "microsoft": case "outlook": return "microsoft";
      case "quickbooks": return "quickbooks";
      case "plaid": case "simplefin": return kind;
      default: return null;
    }
  }
  const providerHelpCode = (provider, value) => reasonProviderCodes[provider]?.has(value);
  const HELP_BANK_CODES = [
    ...providerHelpCodes("plaid"), "INVALID_SYNC_PAGE",
    "simplefin_login_required", "simplefin_daily_request_limit", "simplefin_rate_limited", "simplefin_pull_unavailable",
    "BANK_ACCESS_REFERENCE_UNREADABLE", "BANK_SYNC_PARTIAL", "BANK_SYNC_FAILED",
  ];
  const sourceCodes = new Set([
    "AUTH_DENIED", "AUTH_EXPIRED", "AUTH_REQUIRED", "COMMAND_FAILED",
    "CONFIG_INVALID", "EXTRACTION_FAILED", "FORMAT_UNSUPPORTED", "HEALTH_CHECK_FAILED",
    "INDEX_WRITE_FAILED", "INGEST_FAILED", "GMAIL_REFRESH_PENDING", "GMAIL_REFRESH_WRITE_PENDING",
    "GMAIL_HISTORY_RECONCILIATION_REQUIRED", "INPUT_REFUSED", "INTERNAL_ERROR", "MIGRATION_FAILED",
    "MICROSOFT_ACCOUNT_NOT_SUPPORTED", "MICROSOFT_DRIVE_UNAVAILABLE", "MICROSOFT_FILE_SKIPPED", "NETWORK_UNREACHABLE",
    "PDF_PROCESS_FAILED", "PDF_PROCESS_TIMEOUT", "RATE_LIMITED", "REMOTE_NOT_FOUND",
    "REMOTE_PERMISSION_DENIED", "REMOTE_UNAVAILABLE", "SAFETY_REVIEW_REQUIRED", "SCHEDULE_INSTALL_FAILED",
    "SCHEDULE_RUN_FAILED", "UPGRADE_FAILED", "VECTOR_DRAIN_FAILED", "DRIVE_CHECKPOINT_PENDING",
    "DAILY_SOURCE_DEFERRED", "DAILY_SOURCE_PARTIAL", "DAILY_SOURCE_UNAVAILABLE", "GMAIL_CONTINUATION",
    "BANK_SYNC_NEEDS_ATTENTION", "SOURCE_STALE", "SCHEDULE_OFF", "NOT_RECORDED",
    "CHECK_OK",
    "OUTLOOK_CALENDAR_REFRESH_PENDING", "OUTLOOK_CALENDAR_EVENT_DETAILS_MISSING", "MICROSOFT_CALENDAR_SCOPE_MISSING",
    "CONFIG_ENDPOINT_REDIRECT", "CONFIG_TEMPLATE_FIELD_MISSING", "CONFIG_WORKER_SETTING_INVALID",
    "CONFIG_SOURCE_NAME_CLASH", "CONFIG_SOURCE_IDENTITY_UNVERIFIED", "CONFIG_BACKEND_UNSUPPORTED"
  ]);
  const lifecycleCodes = new Set(["COMMAND_FAILED", "CONFIG_INVALID", "AUTH_EXPIRED",
    "CLOUDFLARE_OAUTH_REAUTH_REQUIRED", "MIGRATION_FAILED", "UPGRADE_FAILED", "SCHEDULE_INSTALL_FAILED",
    "SCHEDULE_RUN_FAILED", "INTERNAL_ERROR", "SETUP_PROGRESS_SAVED", "UPDATE_PROGRESS_SAVED"]);
  const stages = new Set(["launcher", "broker", "engine", "preflight", "discovery", "lock", "inventory",
    "pause", "bookmark", "migrate", "deploy", "verify", "selfcheck", "daily", "capture", "assistant",
    "provision", "complete"]);
  const results = new Set(["started", "completed", "failed", "interrupted"]);
  const transactions = new Set(["none", "preparing", "paused", "recovery_required"]);
  const routineResults = new Set(["completed", "failed", "running", "skipped", "never"]);
  const sourceKinds = new Set([
    "upload", "drive", "message", "email",
    "gmail", "imap", "calendar", "folder",
    "outlook", "imessage", "whatsapp", "iphone-backup",
    "zoom", "plaid", "simplefin", "bank_feed",
    "bank_activity", "quickbooks", "custom_api", "dropbox",
    "box", "hubspot", "microsoft", "notion",
    "obsidian", "slack", "granola"
  ]);

  const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : "other";
  const exit = value => Number.isInteger(value) && value >= -2147483648 && value <= 4294967295 ? value : "other";
  const HELP_REASONS_HEADER = "Reason codes (times in UTC hours)";
  function validReasonHour(value) {
    // The CLI validator accepts future hours; only invalid dates/hours are rejected.
    const time = Date.parse(value + ":00:00Z");
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 13) === value;
  }
  const dt = "(?:other|\\d{4}-\\d{2}-\\d{2}T(?:[01]\\d|2[0-3])Z)";
  const truth = "(?:yes|no|other)";
  const counter = "(?:other|0|[1-9]\\d{0,9})";
  const exitValue = "(?:other|0|-?[1-9]\\d{0,9})";
  const allowed = values => `(?:other|${[...values].map(value => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})`;
  const sourceProviderCodes = new Set([...sourceKinds].flatMap(kind => providerHelpCodes(helpProviderForSource(kind))));
  const validReasonLines = [
    `bank [1-9]\\d*: ${allowed(HELP_BANK_CODES)} \\| last attempt ${dt} \\| last success ${dt}`,
    `daily schedule: ${allowed(["SCHEDULE_OFF", "SCHEDULE_RUN_FAILED"])} \\| present ${truth} \\| enabled ${truth} \\| fired ${truth} \\| last fired ${dt} \\| exit ${exitValue} \\| update checkpoint ${allowed(transactions)}`,
    `source [1-9]\\d*: ${allowed([...sourceCodes, ...sourceProviderCodes])} \\| last attempt ${dt} \\| last success ${dt} \\| schedule present ${truth} \\| task fired ${truth} \\| refused ${counter} \\| failed ${counter} \\| kind ${allowed(sourceKinds)}`,
    `(?:Update|Setup): ${allowed(lifecycleCodes)} \\| stage ${allowed(stages)} \\| result ${allowed(results)} \\| at ${dt} \\| exit ${exitValue} \\| saved step ${allowed(stages)}`,
    `Claude routine for source [1-9]\\d*: present ${truth} \\| last run ${dt} \\| result ${allowed(routineResults)}`,
  ].map(pattern => new RegExp(`^Reason ${pattern}$`, "u"));

  function validate(line) {
    if (line === HELP_REASONS_HEADER) return true;
    if (!validReasonLines.some(pattern => pattern.test(line))) return false;
    const source = /^Reason source \d+: (\S+) .* \| kind (\S+)$/u.exec(line);
    if (source && source[1] !== "other" && !sourceCodes.has(source[1]) &&
        !providerHelpCode(helpProviderForSource(source[2]), source[1])) return false;
    for (const match of line.matchAll(/\b(\d{4}-\d{2}-\d{2}T\d{2})Z\b/gu)) {
      if (!validReasonHour(match[1])) return false;
    }
    for (const match of line.matchAll(/\b(exit|refused|failed) (-?\d+)/gu)) {
      if ((match[1] === "exit" ? exit(Number(match[2])) : count(Number(match[2]))) === "other") return false;
    }
    return true;
  }
  return validate;
})();

// Shared by the local log, the sealed bundle and the help intake. A frame
// can only be a shipped module, never a provider path or an arbitrary basename.
const gmailClasses = new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','URIError',
  'AggregateError','AbortError','TimeoutError','DriveError','GoogleAuthError','Fatal','SourceIngestLockError',
  'DOMException','AssertionError','EvalError']);
export const gmailFramePaths = Object.freeze([
  'brain.mjs', 'connectors/gmail.mjs', 'connectors/google-drive.mjs', 'connectors/google-auth.mjs',
  'operations/gmail-attachments.mjs','operations/gmail-batch-window.mjs','operations/gmail-set-aside.mjs',
  'operations/gmail-entry.mjs','operations/gmail-part-progress.mjs','operations/gmail-refusal.mjs',
  'operations/gmail-refresh-bridge.mjs','operations/brain-lifecycle-lock.mjs',
  'operations/gmail-quota.mjs','operations/daily-refresh-run.mjs','operations/gmail-failure.mjs',
  'ingest/extract.mjs','ingest/formats.mjs','ingest/run.mjs','ingest/envelope-batching.mjs',
  'ingest/email-attachments.mjs','ingest/unread-inputs.mjs','worker/src/lib/email-attachments.js',
  'worker/src/lib/cloud-gmail-reader.js','worker/src/lib/secret-scan.js',
]);
const gmailFiles = new Set(gmailFramePaths.map(path => path.split('/').at(-1)));
export function gmailStopFields(stop) {
  if (!gmailClasses.has(stop?.class_name)) return {};
  const {class_name,code,file,line} = stop;
  return { gmail_stop:{class_name,
    ...(typeof code === 'string' && /^[A-Za-z_]{3,48}$/u.test(code) ? {code} : {}),
    ...(gmailFiles.has(file) && Number.isSafeInteger(line) && line > 0 && line < 10000000 ? {file,line} : {})} };
}

// An older website turns a whole note down for one line it does not know. It
// only skips the line when that reads "Source 1 some_name: ..." and holds no
// number of five digits in a row and no word of 24 letters. Keep to that form:
// then a new Brain can ask for help before the website knows its lines.
const grouped = number => String(number).replace(/\B(?=(?:\d{3})+$)/gu, ',');
const ungrouped = text => Number(text?.replaceAll(',', ''));

export function gmailStopLine(n, stop) {
  const {gmail_stop:clean} = gmailStopFields(stop);
  if (!clean) return null;
  const code = clean.code?.length < 24 ? clean.code : '-';
  return `Source ${n} gmail_stop: ${clean.class_name} ${code} ${clean.file ? clean.file + ':' + grouped(clean.line) : '-'}`;
}

// The same form carries one fixed sentence when a daily update was missed.
export const HELP_DAILY_MISSED_LINES = Object.freeze({
  missed: 'Source 1 daily_missed: The latest automatic update did not finish on time. It catches up by itself while the computer is on and signed in.',
  repair: 'Source 1 daily_missed: Automatic daily updates are waiting for a small repair of the schedule.',
});

// Why a money check is open, in fixed words. Only question numbers vary, so no
// name, date or amount can enter. The same form keeps an older website safe.
const answerReasons = Object.freeze({
  own_transfer_unproved: 'income may include a move between own accounts that is not proved',
  movement_unsettled: 'the two readings differ only by moves between accounts that are not proved',
});
export function helpAnswerReasonLines(questions) {
  return Object.entries(answerReasons).flatMap(([reason, words]) => {
    const numbers = [...new Set((Array.isArray(questions) ? questions : [])
      .filter(q => q?.status === 'not-checked' && q.reason === reason && Number.isInteger(q.question) && q.question >= 1 && q.question <= 10)
      .map(q => q.question))].sort((a, b) => a - b);
    return numbers.length ? [`Source 1 answer_reason: Question ${numbers.join(', ')}: ${words}.`] : [];
  });
}
function validAnswerReasonLine(line) {
  const match = /^Source 1 answer_reason: Question ([\d, ]{1,29}): /u.exec(line);
  if (!match) return false;
  const numbers = match[1].split(', ').map(Number);
  return Object.keys(answerReasons).some(reason =>
    helpAnswerReasonLines(numbers.map(question => ({ status: 'not-checked', reason, question })))[0] === line);
}

function validGmailStopLine(line) {
  const match = /^Source ([1-9]\d{0,5}) gmail_stop: (\w+) ([A-Za-z_]{3,23}|-) (?:([a-z.-]+):([\d,]{1,9})|-)$/u.exec(line);
  return !!match && line === gmailStopLine(match[1], {class_name:match[2],code:match[3],file:match[4],line:ungrouped(match[5])});
}

const gmailReasons = ['unsupported','inline_excluded','file_limit','message_limit','file_count_limit',
  'type_mismatch','encrypted','scan_only','unreadable','incomplete','credential_withheld','text_limit','fetch_missing'];
export function gmailAttachmentFields(value) {
  const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 1000000000;
  if (!count(value?.read) || !count(value.waiting) || !count(value.cannot_read)) return {};
  const reasons = {};
  let total = 0;
  for (const reason of gmailReasons) {
    const n = value.reasons?.[reason];
    if (count(n) && n) { reasons[reason] = n; total += n; }
  }
  return total !== value.cannot_read ? {} : { gmail_attachments:{
    read:value.read, waiting:value.waiting, cannot_read:total, reasons,
  } };
}

export function gmailAttachmentLine(n, value) {
  const { gmail_attachments:counts } = gmailAttachmentFields(value);
  if (!counts) return null;
  const rows = [['read', counts.read], ['waiting', counts.waiting], ['cannot be read', counts.cannot_read], ...Object.entries(counts.reasons)];
  return `Source ${n} gmail_attachments: ` + rows.map(([name, count]) => name + ' ' + grouped(count)).join('; ');
}

function validGmailAttachmentLine(line) {
  const match = /^Source ([1-9]\d{0,5}) gmail_attachments: read ([\d,]+); waiting ([\d,]+); cannot be read ([\d,]+)((?:; [a-z_]+ [\d,]+)*)$/u.exec(line);
  if (!match) return false;
  const [read, waiting, cannot_read] = match.slice(2, 5).map(ungrouped);
  const reasons = Object.fromEntries([...match[5].matchAll(/; ([a-z_]+) ([\d,]+)/gu)].map(([, name, count]) => [name, ungrouped(count)]));
  return line === gmailAttachmentLine(match[1], { read, waiting, cannot_read, reasons });
}

// Bank Help only. Every word comes from these lists and every date must be a
// real day. Spelled months keep long runs of digits out of the lines, so an
// older website removes a line it does not know instead of refusing the note.
const bankMonths = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
export const BANK_CHECK_KINDS = Object.freeze(['checking','savings','card','loan','line of credit','investment',
  'retirement','merchant','point of sale','escrow','other','unknown']);
export const BANK_CHECK_BANDS = Object.freeze(['under 10','10 to 100','100 to 1000','over 1000']);
export const BANK_LINK_STATES = Object.freeze(['no error on file','removed','not tied to the bank service','storage key missing',
  'needs reconnect','sign-in expired','bank asks to reconnect','payment asked','too many requests','refused',
  'bank denied the read','partial read','other error','no first read yet','overdue','unknown']);
export const BANK_LINK_SIGNS = Object.freeze(['storage key missing','saved bank access cannot be opened','sign-in expired',
  'bank asks to reconnect','payment asked','too many requests','refused','bank denied the read','partial read',
  'other error','no first read yet','second schedule is late','second schedule has a bad time',
  'daily request limit reached','daily requests used up','bank service sent us elsewhere','reply was capped',
  'bank is refreshing','bank reported a problem','a saved time is bad','no good read for over two days',
  'next read is overdue','paused for an update','bank reads are switched off','waiting to retry',
  'next read is scheduled','tried just now','due but not tried','tried after it was due',
  'a newer read is not confirmed','older history still loading','a history read is unfinished',
  'a difference has no record','last read was good']);
export const BANK_ACCOUNT_SIGNS = Object.freeze(['difference open','difference carried from an earlier check',
  'difference does not add up','difference equals first-day postings','figures are equal but opposite',
  'bank figure is on the unusual side for this type','bank gave no older history','older history still loading',
  'missing days between reads','a read is incomplete','history review partial','history not reviewed',
  'possible repeats to review','also has an uploaded file','bank changed or removed postings',
  'same bank on another link','ending shared with another','two bank figures for one day',
  'needs an owner picked','no ledger record','two ledger records','marked closed','feed not live',
  'no ending on file','bank figure date unusable','no bank figure','ledger record missing','ledger not verified',
  'needs an opening figure','never compared','check belongs to an older record','last check is old',
  'matched at last check']);
export const BANK_DAILY_STATES = Object.freeze(['started at the last slot','did not start at the last slot',
  'task missing','task switched off','start unknown']);
export const BANK_DAILY_SIGNS = Object.freeze(['task not seen','trigger switched off','node missing','runner missing',
  'plan not ready','task definition changed','task ended with an error','a saved update step is pending',
  'waited for an update to finish','no source check','clock moved back','slot already checked',
  'cooling down before a retry','another run held the lock','still running','last run complete','last run failed',
  'last run partial','last run waits for the owner','last run deferred','last result unknown',
  'bank step could not reach the network','bank step needs access','bank step was rate limited',
  'bank step found the service down','bank step got a bad reply','bank step had another issue',
  'no report reached the Brain','last report is older than the last run']);
export const BANK_FAILURE_KINDS = Object.freeze(['payment','forbidden','account issue','account failed','missing data',
  'connection issue','connection auth','general issue','api issue','general auth','timeout','transport','body',
  'invalid reply','too large','currency','pending','identity','promotion refused','promotion unverified',
  'superseded','login','rate','budget','refused','partial','access unreadable','key missing','key invalid',
  'legacy key','other']);

/** `2026-09-19` reads `19 Sep 2026`. Anything else reads `unknown`. */
export function bankDay(value) {
  const match = typeof value === 'string' ? /^(\d{4})-(\d\d)-(\d\d)$/u.exec(value) : null;
  const text = match && `${match[3]} ${bankMonths[Number(match[2]) - 1]} ${match[1]}`;
  return text && validBankDay(text) ? text : 'unknown';
}
/** `2026-09-19T13:20:00.000Z` reads `19 Sep 2026 at 13:20 UTC`. */
export function bankTime(value) {
  const day = typeof value === 'string' && /^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{3})?Z$/u.test(value) ? bankDay(value.slice(0, 10)) : 'unknown';
  return day === 'unknown' ? day : `${day} at ${value.slice(11, 16)} UTC`;
}
function validBankDay(text) {
  if (text === 'unknown') return true;
  const match = /^(\d\d) ([A-Z][a-z]{2}) ([12]\d{3})$/u.exec(text);
  const month = match ? bankMonths.indexOf(match[2]) : -1;
  const date = match && new Date(Date.UTC(Number(match[3]), month, Number(match[1])));
  return month >= 0 && date.getUTCMonth() === month && date.getUTCDate() === Number(match[1]) && date.getUTCFullYear() >= 1970;
}
function validBankTime(text) {
  if (text === 'unknown') return true;
  const match = /^(.{11}) at (?:[01]\d|2[0-3]):[0-5]\d UTC$/u.exec(text);
  return !!match && validBankDay(match[1]);
}
// The words of a list keep the order of its vocabulary, each at most once.
function validBankList(text, allowed) {
  if (text === 'none') return true;
  let last = -1;
  return text.split(', ').every(word => {
    const at = allowed.indexOf(word);
    const ordered = at > last;
    last = at;
    return ordered;
  });
}
const bankAny = list => `(?:${list.join('|')})`;
const bankIndex = '(?:[1-9][0-9]{0,2}|1000)', bankLinkIndex = '(?:[1-9]|[1-5][0-9]|6[0-4])';
const bankDayText = '(\\d\\d [A-Z][a-z]{2} \\d{4}|unknown)', bankTimeText = '(\\d\\d [A-Z][a-z]{2} \\d{4} at \\d\\d:\\d\\d UTC|unknown)';
const bankWords = '([A-Za-z0-9 -]+(?:, [A-Za-z0-9 -]+)*)', bankHttp = '(?: with HTTP [1-5][0-9]{2})?';
const bankAccountRow = new RegExp(`^Bank check ${bankIndex}: ${bankAny(BANK_CHECK_KINDS)} at bank (?:${bankIndex}|unknown) on link (?:${bankLinkIndex}|unknown)\\.` +
  ` Link state: ${bankAny(BANK_LINK_STATES)}\\. Last seen ${bankDayText}\\. Asked from ${bankDayText}\\. Has days ${bankDayText} to ${bankDayText}\\.` +
  ` Bank figure dated ${bankDayText}\\. Difference: (?:none sized|bank (?:higher|lower) by ${bankAny(BANK_CHECK_BANDS)})\\.` +
  ` Late postings: (?:yes|no|unknown)\\. In last bank reply: (?:yes|no|unknown)\\. Signs: ${bankWords}\\.$`, 'u');
const bankLinkRow = new RegExp(`^Bank link ${bankLinkIndex}: ${bankAny(BANK_LINK_STATES)}${bankHttp}\\. Tried ${bankTimeText}\\.` +
  ` Last good read ${bankTimeText}\\. Next due ${bankTimeText}\\. Signs: ${bankWords}\\.$`, 'u');
const bankDailyRow = new RegExp(`^Bank daily job: ${bankAny(BANK_DAILY_STATES)}\\. Slot ${bankTimeText}\\. Task started ${bankTimeText}\\.` +
  ` Last local run ${bankTimeText}\\. Last report ${bankTimeText}\\. Signs: ${bankWords}\\.$`, 'u');
const bankFailureRow = new RegExp(`^Bank failures: last on ${bankTimeText}, ${bankAny(BANK_FAILURE_KINDS)}${bankHttp}\\. Kinds in two weeks: ${bankWords}\\.$`, 'u');
const bankCount = '(?:0|[1-9][0-9]{0,3})';
const bankCountRow = new RegExp(`^Bank check count: (?:${bankCount}|unknown) found; ${bankCount} listed; cut: (?:yes|no)$`, 'u');

function validBankCheckLine(line) {
  if (!line.startsWith('Bank ')) return false;
  if (line === 'Bank failures: unknown.' || line === 'Bank failures: none recorded in two weeks.' || bankCountRow.test(line)) return true;
  let match = bankAccountRow.exec(line);
  if (match) return match.slice(1, 6).every(validBankDay) && validBankList(match[6], BANK_ACCOUNT_SIGNS);
  match = bankLinkRow.exec(line);
  if (match) return match.slice(1, 4).every(validBankTime) && validBankList(match[4], BANK_LINK_SIGNS);
  match = bankDailyRow.exec(line);
  if (match) return match.slice(1, 5).every(validBankTime) && validBankList(match[5], BANK_DAILY_SIGNS);
  match = bankFailureRow.exec(line);
  return !!match && match[1] !== 'unknown' && validBankTime(match[1]) && validBankList(match[2], BANK_FAILURE_KINDS);
}

/** @param {unknown} text @param {(line: string) => boolean} acceptExtraLine */
export function validHelpEvidence(text, acceptExtraLine = () => false) {
  if(typeof text!=='string'||!text||new TextEncoder().encode(text).byteLength > HELP_MAX_DIAGNOSTICS_BYTES)return false;
  const numeric='(?:unknown|0|[1-9]\\d{0,9})',dt='(?:unknown|\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z)?)';
  const sourceKind = [...kinds, 'unknown'].join('|');
  const grammar=[
    {test: isSourceFailureDetailLine},
    {test: validBankCheckLine},
    {test: validGmailStopLine},
    {test: validAnswerReasonLine},
    {test: line => Object.values(HELP_DAILY_MISSED_LINES).includes(line)},
    {test: validGmailAttachmentLine},
    /^Checkup completion: (?:completed|interrupted|unknown)$/u,
    new RegExp(`^Brain schema: ${numeric}; accepting documents: (?:yes|no|unknown); ready: ${numeric}; pending: ${numeric}; unregistered: ${numeric}$`,'u'),
    new RegExp(`^Source inventory: sources observed: ${numeric}; stale: ${numeric}; schedules off: ${numeric}$`,'u'),
    new RegExp(`^Source ${numeric} (?:${sourceKind}|\\((?:${sourceKind})\\)): (${[...states].join('|')}) \\(([^)]+)\\); last good run: ${dt}; held: ${numeric}; pending: ${numeric}; skipped: ${numeric}; unsupported: ${numeric}; schedule: (?:on|off|unknown); next run: (?:none|${dt})$`,'u'),
    new RegExp(`^Source ${numeric} cloud waiting: files: ${numeric}; folders: ${numeric}; metadata unavailable: (?:yes|no|unknown); bounded: (?:yes|no|unknown)$`,'u'),
    new RegExp(`^Drive ${numeric}: internal checks that clear by themselves: ${numeric}; folder changes: ${numeric}; skipped files: ${numeric}$`,'u'),
    new RegExp(`^Drive ${numeric}: pending decisions: ${numeric}; trashed: ${numeric}; removed or access lost: ${numeric}; folder descendant review: ${numeric}; other: ${numeric}; matching held documents: ${numeric}; comparison: (?:checkpoint|worker-inventory|unknown)$`,'u'),
    new RegExp(`^Drive ${numeric} dry run: at: ${dt}; scanned: ${numeric}; prepared: ${numeric}; skipped: ${numeric}; would remove: ${numeric}; unsupported candidates: ${numeric}; images: ${numeric}; extensionless: ${numeric}; shortcuts: ${numeric}$`,'u'),
    new RegExp(`^Messages ${numeric} last helper proof: helper: (?:${[...helperStates].join('|')}); last captured: ${dt}; blocked by message: (?:yes|no|unknown)$`,'u'),
    /^Messages capture: unknown \(NOT_RECORDED\)$/u,
    /^Answer configuration: Claude: (?:on|off|unknown); key present: (?:yes|no|unknown); last answer error: [A-Z_a-z0-9]+$/u,
    /^Answer self-check: questions observed: \d+; not checked: \d+$/u,
    /^Answer self-check expected questions: 10$/u,
    /^Answer receipt: not-checked \([A-Z_a-z0-9]+\)$/u,
    /^Update question coverage: (?:shared CLI; other prompts: unknown\.|unknown\.)$/u,
    /^Document citation check: (?:pass|not-checked|unknown) \((?:CHECK_OK|DOCUMENT_CITATION_UNVERIFIED|NOT_RECORDED)\)$/u,
    /^Bank connections: none$/u,
    new RegExp(`^Cloud connections observed: ${numeric}$`,'u'),
    new RegExp(`^Cloud connection ${numeric} (?:microsoft|plaid|simplefin): reason: (?:none|unknown|${Object.values(HELP_CLOUD_FAILURE_CODES).flatMap(c=>Object.values(c).flat()).join('|')}); last attempt: ${dt}; last success: ${dt}$`,'u'),
    /^Bank tie-out: (?:gap|verified|unavailable)$/u,
    new RegExp(`^Question ${numeric}: (?:pass|fail|not-checked|unknown) \\(([^)]+)\\); coverage: (?:verified|limited|no_records|incomplete|unknown); difference: (?:none|small|large|unknown)$`,'u'),
    /^(?:Answer questions|Installed copies|Update questions|Bank connections): unknown \(NOT_RECORDED\)$/u,
    /^Installed copy \d+: version: (?:unknown|\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?)$/u,
    /^Worker version: (?:unknown|\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?)$/u,
    new RegExp(`^(?:Installed copies|Bank connections) observed: ${numeric}$`,'u'),
    new RegExp(`^Last update: at: ${dt}; from: ([^;]+); to: ([^;]+); result: (?:${[...results].join('|')}); step: (?:${[...steps].join('|')}); prompt count: ${numeric}$`,'u'),
    new RegExp(`^Update question \\d+: (?:${[...prompts].join('|')})$`,'u'),
    new RegExp(`^Microsoft calendar: (?:ok|pending|needs_you|unavailable); consent: (?:granted|missing|unavailable); enrolled: (?:yes|no|unknown); reason: (?:${[...HELP_CALENDAR_CODES,'CHECK_OK','NOT_RECORDED','AUTH_EXPIRED'].join('|')}); last success: ${dt}$`,'u'),
    new RegExp(`^Daily schedule: (?:on|off|unknown); next run: (?:none|${dt})$`,'u'),
    new RegExp(`^Daily last result: (?:${[...HELP_DAILY_RESULTS].join('|')}); last run: ${dt}; age hours: ${numeric}; observed at: ${dt}; available: (?:yes|no)$`,'u'),
    new RegExp(`^Bank connection \\d+: (?:${[...bankStates].join('|')})$`,'u'),
    new RegExp(`^Collection (?:${[...parts].join('|')}): (?:ok|failed|unavailable) \\(([^)]+)\\)$`,'u'),
    /^Journal events: included: \d+; omitted older: \d+$/u,
    new RegExp(`^Journal \\d+: ${dt}; command: (?:${[...commands,'unknown'].join('|')}); code: [A-Z_a-z0-9]+$`,'u'),
    new RegExp(`^Journal \\d+: ${dt}; command: ingest; code: [A-Z_a-z0-9]+; source: (?:${sourceKind})$`,'u'),
    new RegExp(`^Latest run: (?:doctor|update|installer|unknown); at: ${dt}; lines: \\d+; omitted older: \\d+$`,'u'),
    /^Run line \d+: [A-Z_a-z0-9]+ \(content redacted\)$/u,
    /^Omitted (?:checks|source detail rows|capture|questions|copies|prompts|acceptance|bank|cloud|journal|run|detail rows): \d+$/u,
  ];
  return text.split('\n').every(line=>{
    if (line.startsWith("Reason ")) return validHelpReasonLine(line);
    if (acceptExtraLine(line)) return true;
    if(line.startsWith('Checkup unavailable: '))return [...HELP_CHECKUP_FAILURES].some(([code,why])=>line===`Checkup unavailable: ${why} (${code}).`);
    if(line.startsWith('Brain base URL: ')){
      const url=line.slice('Brain base URL: '.length);
      return url==='unknown'||url.startsWith('https://')&&host(url.slice(8))===url.slice(8);
    }
    if(line.startsWith('Daily sources: '))return new RegExp(`^Daily sources: (?:unknown|none|source [1-9]\\d{0,9} (?:${[...kinds,'unknown'].join('|')})(?:, source [1-9]\\d{0,9} (?:${[...kinds,'unknown'].join('|')}))*(?:; omitted: [1-9]\\d{0,9})?)$`,'u').test(line);
    if(line.startsWith(bankYearCoverageLabel)){
      if(line===`${bankYearCoverageLabel}: unknown (NOT_RECORDED)`)return true;
      const match=/^Bank months with posted rows per account this year, out of ([1-9]|1[0-2]) elapsed: (no accounts|(?:0|[1-9]\d?)(?:, (?:0|[1-9]\d?))*)$/u.exec(line);
      return Boolean(match && validBankYearCounts(Number(match[1]), match[2]==='no accounts' ? [] : match[2].split(', ').map(Number)));
    }
    if(line.startsWith('Brain address: '))return host(line.slice(15))===line.slice(15);
    if(line.startsWith('OS version: '))return osVersion(line.slice(12))===line.slice(12);
    if(line.startsWith('Observed at: '))return date(line.slice(13))===line.slice(13);
    if(line.startsWith('Check '))return ['This check passed.','This check failed.','This check needs attention.'].some(s=>line.endsWith(' '+s)&&isHelpDiagnosticLine(line.slice(0,-s.length-1)));
    if(line.startsWith('Update acceptance: ')){
      const m=/^Update acceptance: (.+) \(([^)]+)\)$/u.exec(line);
      if(!m)return false;
      return isHelpAcceptanceName(m[1]) && ACCEPTANCE_REASON_CODES.includes(m[2]);
    }
    if(!grammar.some(re=>re.test(line)))return false;
    // The first parenthesized field of a source row is its kind. Its reason is checked below.
    const reasonFields = line.replace(/^Source (?:unknown|\d+) \([^)]+\): /u, 'Source: ');
    for(const match of reasonFields.matchAll(/\(([^)]+)\)/gu))if(match[1]!=='content redacted'&&!codes.has(match[1]))return false;
    for(const match of line.matchAll(/(?:last answer error|code): ([A-Z_a-z0-9]+)/gu))if(!codes.has(match[1]))return false;
    if(line.startsWith('Run line ')&&!codes.has(line.split(': ')[1].split(' ')[0]))return false;
    if(line.startsWith('Last update: ')){const m=/; from: ([^;]+); to: ([^;]+)/u.exec(line);if(m.some((v,i)=>i>0&&version(v)!==v))return false;}
    for(const match of line.matchAll(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?\b/gu))if(date(match[0])!==match[0])return false;
    return true;
  });
}
