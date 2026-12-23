import { imessageCaptureFailureReason } from "./operations/imessage-capture-proof.mjs";
import { gmailAttachmentFields, gmailStopFields, projectHelpCloudConnections, helpBankTieOut, projectHelpDaily, projectHelpCalendar } from './help-intake-contract.mjs';
import { buildHelpDiagnostics, HELP_SOURCE_KINDS, isHelpDiagnosticLine } from "./help-diagnostics.mjs";
import { buildHelpEvidence, helpEvidenceCode, validHelpEvidence } from "./help-evidence.mjs";
import { bankFailureFields, helpBankCode, helpHttpFields } from "./worker/src/lib/help-bank-codes.js";
import { helpProviderForSource, providerHelpCode, providerHelpMessage } from "./worker/src/lib/help-provider-diagnostics.js";
import { HELP_SYNC_LOG_LIMIT, HELP_SYNC_WINDOW_MS } from "./worker/src/lib/help-sync-log.js";
import { normalizeUnreadSummary } from "./worker/src/lib/unread-inputs.js";
import { validHelpReasonLine } from "./help-reasons.mjs";

const kinds = new Set(HELP_SOURCE_KINDS);
const states = new Set(["needs_you", "ok", "never_synced", "stale", "broken", "review", "indexing", "manual", "unscheduled", "unregistered", "unknown"]);
const bankStates = new Set(["connected", "not-connected", "sign-in-required", "reconnect-required", "waiting", "attention", "unknown"]);
const lanes = new Set(["incremental", "sweep", "manual"]);
const reference = /^FB-(?:[A-F0-9]{4}-){3}[A-F0-9]{4}$/u;
const version = value => typeof value === "string" && /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?$/u.test(value) ? value : undefined;
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : undefined;
const truth = value => typeof value === "boolean" ? value : undefined;
const code = value => helpEvidenceCode(value) === "unknown" ? undefined : helpEvidenceCode(value);
const array = (value, limit) => Array.isArray(value) ? value.slice(0, limit) : [];
const strings = (value, limit, qualifies) => array(value, limit).filter(line => typeof line === "string" && line.length <= 512 && qualifies(line));

function instant(value, max) {
  const stamp = Number.isSafeInteger(value) ? value :
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/u.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(stamp) && stamp >= 0 && stamp <= max ? new Date(stamp).toISOString() : undefined;
}

function diagnosticError(row, provider) {
  return {
    ...(provider ? { provider } : {}),
    provider_error_code: providerHelpCode(provider, row?.provider_error_code),
    provider_error_message: providerHelpMessage(provider, row?.provider_error_message),
  };
}

const scheduleRows = line => /^(?:Reason daily schedule:|Reason Claude routine for source )/u.test(line) && validHelpReasonLine(line);
const lifecycleRows = line => /^Reason (?:Setup|Update): /u.test(line) && validHelpReasonLine(line);
const logRows = line => /^Run line [1-9]\d?: /u.test(line) && validHelpEvidence(line);
const doctorRows = line => line.startsWith("Check ") && isHelpDiagnosticLine(line);

// Rebuild every row. Do not spread or recursively copy provider responses,
// checkup objects, journal entries, CLI output, or D1 rows.
export function projectHelpBundle(input, now = Date.now()) {
  const sourceRows = array(input?.sources, 2000);
  const sourceByRow = new Map();
  const sources = sourceRows.map((row, index) => {
    const kind = kinds.has(row?.kind) ? row.kind : "other";
    const provider = helpProviderForSource(kind);
    sourceByRow.set(index + 1, provider);
    const schedule = row?.schedule === "on" || row?.schedule === "off" ? row.schedule : undefined;
    return {
      row: index + 1, kind, state: states.has(row?.state) ? row.state : "unknown",
      issue_code: code(row?.issue_code), ...diagnosticError(row, provider),
      ...(kind === "imessage" && row?.capture_reason
        ? { capture_reason: imessageCaptureFailureReason({ reason: row.capture_reason }) } : {}),
      last_attempt_at: instant(row?.last_attempt_at, now), last_good_run_at: instant(row?.last_good_run_at, now),
      failed: count(row?.failed), refused: count(row?.refused),
      ...(kind === "gmail" ? {
        ...gmailStopFields(row.gmail_stop),
        ...gmailAttachmentFields(row.gmail_attachments),
        emails_with_unread_attachments: count(row.emails_with_unread_attachments),
        gmail_unreadable_count: count(row.gmail_unreadable_count),
        gmail_set_aside_count: count(row.gmail_set_aside_count),
      } : {}),
      schedule, next_run: instant(row?.next_run, now + 30 * 86400_000),
      schedule_present: truth(row?.schedule_present), schedule_fired: truth(row?.schedule_fired),
    };
  });
  const banks = array(input?.banks, 1000).map((row, index) => ({
    row: index + 1, state: bankStates.has(row?.state) ? row.state : "unknown",
    reason_code: helpBankCode(row?.reason_code),
    ...helpHttpFields(row?.http_status),
    ...diagnosticError(row, row?.provider === "simplefin" ? "simplefin" : "plaid"),
    last_attempt_at: instant(row?.last_attempt_at, now), last_good_run_at: instant(row?.last_good_run_at, now),
  }));
  const syncRows = array(input?.sync_log?.rows, HELP_SYNC_LOG_LIMIT).flatMap(row => {
    const started = instant(row?.started_at, now);
    if (!started || Date.parse(started) < now - HELP_SYNC_WINDOW_MS) return [];
    const fields = ["docs_added", "docs_updated", "docs_unchanged", "docs_refused", "docs_failed"];
    const source = sourceByRow.has(row?.source) ? row.source : undefined;
    return [{
      source, lane: lanes.has(row?.lane) ? row.lane : undefined, started_at: started,
      finished_at: instant(row?.finished_at, now), walk_complete: truth(row?.walk_complete),
      provider_check_complete: truth(row?.provider_check_complete), issue_code: code(row?.issue_code),
      ...diagnosticError(row, sourceByRow.get(source)),
      ...Object.fromEntries(fields.map(field => [field, count(row?.[field])])),
    }];
  });
  return {
    format_version: 1,
    reference_id: typeof input?.reference_id === "string" && reference.test(input.reference_id) ? input.reference_id : undefined,
    observed_at: instant(input?.observed_at, now),
    versions: {
      product: version(input?.versions?.product), worker: version(input?.versions?.worker),
      installed: array(input?.versions?.installed, 100).map(version).filter(Boolean),
    },
    schema: count(input?.schema),
    doctor: { completed: truth(input?.doctor?.completed), checks: strings(input?.doctor?.checks, 100, doctorRows) },
    sources_available: truth(input?.sources_available),
    sources_truncated: input?.sources_truncated === true || (input?.sources?.length ?? 0) > sourceRows.length,
    sources,
    daily: projectHelpDaily(input?.daily, now),
    microsoft_calendar: projectHelpCalendar(input?.microsoft_calendar, now),
    cloud_connections: projectHelpCloudConnections(input?.cloud_connections, now),
    bank_tie_out: helpBankTieOut(input?.bank_tie_out),
    banks_available: truth(input?.banks_available),
    banks,
    schedules: strings(input?.schedules, 64, scheduleRows),
    lifecycle: strings(input?.lifecycle, 8, lifecycleRows),
    logs: array(input?.logs, 2).map(log => ({
      kind: log?.kind === "setup" || log?.kind === "update" ? log.kind : undefined,
      at: instant(log?.at, now), lines: strings(log?.lines, 30, logRows),
    })).filter(log => log.kind && log.at),
    sync_log: {
      ...(Array.isArray(input?.sync_log?.bank_failures) ? {
        bank_failures: array(input.sync_log.bank_failures,100).flatMap(row=>{
          const at = instant(row?.at,now);
          const fields = bankFailureFields(row?.provider,row?.code,row?.http_status);
          return fields && at && Date.parse(at)>=now-HELP_SYNC_WINDOW_MS ? [{...fields,at}] : [];
        }),
      } : {}),
      window_days: 14, available: input?.sync_log?.available === true,
      truncated: input?.sync_log?.truncated === true, rows: syncRows,
    },
  };
}

export function collectHelpBundle(checkup, now) {
  const d = checkup.diagnostics ?? {};
  const evidence = buildHelpEvidence(checkup, now).split("\n");
  const attempts = new Map();
  for (const row of array(d.sync_log?.rows, HELP_SYNC_LOG_LIMIT)) {
    const started = instant(row?.started_at, now);
    if (started) attempts.set(row.source + "/" + started, row);
  }
  return projectHelpBundle({
    observed_at: now, versions: { product: checkup.productVersion, worker: d.worker_version, installed: d.copies?.map(copy => copy.version) },
    schema: d.schema,
    doctor: { completed: checkup.completed, checks: buildHelpDiagnostics(checkup, now).split("\n") },
    sources_available: Array.isArray(checkup.sources),
    sources: checkup.sources?.map((source, index) => {
      const attempt = attempts.get((index + 1) + "/" + instant(source.last_attempt_at, now));
      return {
        kind: source.kind, state: source.state, capture_reason: source.capture_reason, issue_code: source.last_attempt_code ?? source.issue_code ?? source.reason_code,
        provider_error_code: source.provider_error_code ?? attempt?.provider_error_code ?? source.reason_code,
        provider_error_message: source.provider_error_message ?? attempt?.provider_error_message,
        last_attempt_at: source.last_attempt_at, last_good_run_at: source.last_good_run_at,
        failed: source.failed_documents, refused: source.last_attempt_refused, schedule: source.schedule,
        // These measurements can overlap. Keep them separate and content-free.
        emails_with_unread_attachments: normalizeUnreadSummary(source.unread_inputs)?.reasons.attachment,
        ...gmailStopFields(source.gmail_stop),
        ...gmailAttachmentFields(source.gmail_attachments),
        gmail_unreadable_count: source.gmail_unreadable_count,
        gmail_set_aside_count: source.gmail_set_aside_count,
        next_run: source.next_run, schedule_present: source.schedule_present, schedule_fired: source.schedule_fired,
      };
    }),
    microsoft_calendar: d.microsoft_calendar,
    cloud_connections: d.cloud_connections,
    daily: {last_result:d.daily_last_result,last_run_at:d.daily_last_run_at,observed_at:d.observed_at},
    bank_tie_out: helpBankTieOut(d.bank_tie_out_status,d.bank_tie_out_reason),
    banks_available: Array.isArray(d.bank), banks: d.bank, schedules: evidence, lifecycle: evidence,
    logs: d.sealed_logs, sync_log: d.sync_log,
  }, now);
}
