import { OUTLOOK_ATTACHMENT_NOTE } from './cloud-sync-status.js';
import { DRIVE_CHECKPOINT_PENDING, normalizeGmailSetAside, normalizeProviderWithheldReasons, normalizeSourceFailureDetail, providerSetAsideOwnerCopy,
  providerNoChangeCheckAt, providerWithheldCheckAt, driveFileAttentionPresentation } from "./source-receipt.js";

// Presentation only. Never feed these tiers back into ingest, acceptance,
// history completeness, answer confidence, or the public writer-health flag.
export const SMALL_SET_ASIDE_LIMIT = 25;
export const CLOUD_OWNED_REFRESH_REASON = "Cloud refresh owns this source; laptop work was deferred.";
const MAX_IDLE_MS = 48 * 60 * 60 * 1000;
const LABELS = { gmail: "Gmail", drive: "Google Drive", calendar: "Calendar", imap: "Email",
  imessage: "Messages", whatsapp: "Messages", upload: "Saved files", bank_activity: "Bank activity",
  microsoft: "Microsoft 365", dropbox: "Dropbox", notion: "Notion", slack: "Slack", zoom: "Meeting recordings",
  quickbooks: "QuickBooks", hubspot: "HubSpot", custom_api: "Business data connection" };
const time = (value, now) => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms <= now ? ms : null;
};
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : 0;

function omissions(source) {
  const gmail = normalizeGmailSetAside(source.gmail_set_aside_reasons);
  const knownMail = gmail && gmail.count === source.gmail_set_aside_count ? gmail : null;
  const legacyMailCount = positive(source.gmail_unreadable_count);
  const mailCount = Math.max(knownMail?.count || 0, legacyMailCount);
  const withheld = normalizeProviderWithheldReasons(source.withheld_reasons);
  const held = positive(source.docs_withheld);
  let files = null;
  try { files = normalizeSourceFailureDetail(source.last_failure); } catch { /* Unknown is never a small-gap proof. */ }
  const fileCount = source.kind === "drive" && files?.error_class === "file_attention" && files.feed_caught_up === true
    ? Object.values(files.reason_counts).reduce((sum, n) => sum + n, 0) : 0;
  // driveReceiptMetrics counts every oversize exclusion as withheld; the
  // file-attention detail repeats the subset retaining an older stored copy.
  const repeatedOversize = fileCount && withheld?.count === held
    ? Math.min(positive(files.reason_counts.oversize), positive(withheld.reasons.drive_file_too_large)) : 0;
  const count = mailCount + held + fileCount - repeatedOversize;
  const descriptions = [];
  const mailReasons = { malformed_mime: "unusual formats", attachment_unreadable: "unreadable attachments",
    message_oversize: "above the reading size limit", provider_4xx: "the email service could not return these items",
    provider_5xx: "the email service was temporarily unavailable" };
  const mailReason = knownMail ? [...new Set(Object.keys(knownMail.reasons).map(code => mailReasons[code]))].join("; ") : "the reading reason was not recorded";
  if (knownMail && legacyMailCount && knownMail.count !== legacyMailCount) {
    descriptions.push(`${legacyMailCount} ${legacyMailCount === 1 ? "email couldn't" : "emails couldn't"} be read (last recorded unreadable count); latest set-aside check: ${knownMail.count} (${mailReason}); these measurements may overlap`);
  } else if (mailCount) descriptions.push(`${mailCount} ${mailCount === 1 ? "email couldn't" : "emails couldn't"} be read (${mailReason})`);
  if (held) descriptions.push(withheld?.count === held ? providerSetAsideOwnerCopy(source)
    : `${held} ${held === 1 ? "item" : "items"} set aside (the reasons could not be confirmed)`);
  if (fileCount > repeatedOversize) {
    const reasons = { no_text_layer: "image-only PDFs", oversize: "files above the size limit",
      parse: "files in an unreadable format", credential_hold: "files held for safety",
      removal_hold: "awaiting removal review",
      removal_kept: files.reason_counts.removal_kept === 1 ? "saved copy kept after removal review" : "saved copies kept after removal review",
      family_review: "awaiting a check of related files", identity_review: "that could not be identified",
      item_retry: "waiting to be tried again", unread_hold: "held because the contents could not be read" };
    const remaining = { ...files.reason_counts, oversize: positive(files.reason_counts.oversize) - repeatedOversize };
    const shown = fileCount - repeatedOversize;
    descriptions.push(`${shown} ${shown === 1 ? "file was" : "files were"} set aside (${Object.entries(remaining).filter(([, n]) => n > 0)
      .map(([key, n]) => `${n} ${reasons[key]}`).join(", ")})`);
  }
  if (fileCount && files.retained_old_count) {
    const n = files.retained_old_count;
    descriptions.push(n === 1 ? "1 older copy is kept" : `${n} older copies are kept`);
  }
  // A measured Drive policy exclusion needs no retry. Count only actual
  // file holds against the attention limit, including retained replacements.
  const policyOnly = source.kind === "drive" && withheld?.count === held &&
    Object.keys(withheld.reasons).every(key => key.startsWith("drive_file_"));
  // Repeating a refresh cannot make a held credential safe or supply an
  // unreadable attachment. Keep the counts and any other reasons visible.
  const settledMail = source.kind === "gmail"
    ? (withheld?.count === held ? positive(withheld.reasons.credential_detected) : 0) +
      (legacyMailCount && legacyMailCount !== knownMail?.count ? 0 : positive(knownMail?.reasons.attachment_unreadable))
    : 0;
  return { count, text: descriptions.join("; "), fileCount,
    attentionCount: policyOnly ? mailCount + fileCount : count - settledMail };
}

export function ownerSourceStatus(source, { label = LABELS[source.kind] || "This source", now = Date.now(),
  scheduled = Number(source.expected_every_days) > 0 } = {}) {
  scheduled = scheduled === true;
  const make = (tier, sentence) => ({ tier, label: { ok: "OK", catching_up: "Catching up", needs_you: "Needs you" }[tier], sentence });
  const drivePending = source.kind === "drive" && !source.issue_code && (
    (source.status === "deferred" && source.reason_code === "brain_request_timeout") ||
    (source.source_status === "ready" && source.state === "stale" && source.reason_code === DRIVE_CHECKPOINT_PENDING &&
      scheduled && now - (time(source.last_good_run_at, now) ?? -Infinity) <= MAX_IDLE_MS));
  if (drivePending || (source.status === "deferred" && source.reason_code === "source_continuation_budget" && source.budget_continuation)) {
    const { files_loaded: loaded, files_total: total } = source.budget_continuation ?? {};
    const count = Number.isSafeInteger(loaded) && loaded > 0
      ? `${loaded.toLocaleString("en-US")}${Number.isSafeInteger(total) && total >= loaded ? ` of ${total.toLocaleString("en-US")}` : ""} ${loaded === 1 && !total ? "file" : "files"} loaded.`
      : "Progress was saved.";
    const next = scheduled ? "It will continue automatically at the next run." : "Run the daily update again to continue.";
    return make("catching_up", `${label}: Still loading. ${count} ${next}`);
  }
  const days = source.days_since_ingest;
  if (source.state === "manual") {
    return { tier: null, label: "Saved copy", sentence: `${label} is a saved copy${Number.isSafeInteger(days) && days >= 0 ? ` last loaded ${days} days ago` : ""}; add it again when you want newer records.` };
  }
  const aside = omissions(source);
  const needs = action => make("needs_you", `${label}: ${action}` + (aside.text && !action.includes(aside.text) ? ` ${aside.text}.` : ""));
  const code = source.issue_code || source.reason_code || source.cause?.issue_code;
  const providerUnauthorized = source.last_failure?.http_status === 401 &&
    !["gmail_unknown", "gmail_ingest_batch", "gmail_saved_mail_check", "gmail_coverage_check"].includes(source.last_failure?.operation_class);
  if (source.repair_action === "reconnect_google" && ["gmail", "drive", "calendar"].includes(source.kind)) {
    return needs(source.refresh_mode === "cloud"
      ? "Reconnect Google in Access, then ask your installer to check the next refresh."
      : `Reconnect your Google account, then refresh ${label} again.`);
  }
  if (["AUTH_EXPIRED", "AUTH_REQUIRED", "AUTH_DENIED"].includes(code) || providerUnauthorized) {
    return needs(["gmail", "drive", "calendar"].includes(source.kind)
      ? "Reconnect your Google account." : source.kind === "bank_activity"
        ? "Sign in to your bank again." : "Sign in to this connection again.");
  }
  if (code === "REMOTE_PERMISSION_DENIED") return needs(source.kind === "drive" &&
    (source.last_failure?.operation_class === "drive_approved_root" || source.cause?.stage === "approved_root")
    ? "Restore access to the connected Google Drive folder." : "Ask your installer to check this connection's access.");
  if (source.last_failure?.error_class === "auth") return needs("Ask your installer to check this connection's access.");
  if (source.gmail_review_count > 0 || source.status === "waiting_for_owner" || source.state === "unregistered" ||
      ["SAFETY_REVIEW_REQUIRED", "removal_review", "drive_owner_review"].includes(code)) {
    return needs("Review the saved connection request with your installer.");
  }
  if (source.kind === "gmail" && ["source_progress_stalled", "source_progress_checkpoint_unavailable"].includes(code)) {
    return needs("Ask your installer to check the saved Gmail checkpoint.");
  }
  if (source.kind === "gmail" && scheduled && source.gmail_retry_pending === true && code === "INGEST_FAILED") {
    return make("catching_up", "Gmail could not finish checking saved mail. Some mail may be missing. The next scheduled update will try again.");
  }
  if (source.kind === "gmail" && scheduled && code === "gmail_continuation_budget" && source.gmail_run_id) {
    const refused = positive(source.docs_refused);
    return make("catching_up", "Gmail saved progress. Some mail is still missing. The next scheduled update will continue." +
      (refused ? ` This run recorded ${refused} refused ${refused === 1 ? "item" : "items"}.` : "") +
      (aside.text ? ` ${aside.text}.` : ""));
  }
  if (source.kind === "drive" && source.drive_partial_failed_count > 0 && !aside.fileCount) {
    const n = source.drive_partial_failed_count;
    return needs(`saved some files; ${n} ${n === 1 ? "file still needs" : "files still need"} attention. Ask your installer to retry those files.`);
  }
  const checked = time(source.checked_at, now) ??
    (source.check_verified === true ? time(source.last_check_at_after, now) : null) ?? time(source.last_good_run_at, now);
  const invalidCheck = [source.checked_at, source.last_good_run_at,
    source.check_verified === true ? source.last_check_at_after : null]
    .some(value => value !== null && value !== undefined && value !== "" && time(value, now) === null);
  const cadenceDays = Number.isFinite(source.expected_every_days) && source.expected_every_days > 0 ? source.expected_every_days : 0;
  const freshWindow = Math.max(MAX_IDLE_MS, Math.min(30 * 86400000, cadenceDays * 1.5 * 86400000));
  const currentCheck = !invalidCheck && (checked !== null ? now - checked <= freshWindow :
    Number.isSafeInteger(days) && days >= 0 && days < freshWindow / 86400000);
  const retryObserved = source.continuation === "rate_limited" ? time(source.retry_observed_at, now) : null;
  const automaticRetry = code === "RATE_LIMITED" || retryObserved !== null;
  // A matched saved-mail check can advance without delivering any new mail.
  const gmailProgress = source.kind === "gmail" && source.source_status === "ready" && !source.content_pending_count &&
    ["catching_up", "checking_saved_mail"].includes(source.continuation)
    ? time(source.finished_at ?? source.last_attempt_at, now) : null;
  const progress = (automaticRetry ? retryObserved : null) ?? gmailProgress ?? time(source.coverage?.last_progress_at, now) ?? checked;
  const through = time(source.coverage?.confirmed_range?.through, now);
  const dateCopy = through === null ? "catching up; the caught-up-through date has not been recorded" : `caught up through ${new Date(through).toISOString().slice(0, 10)}`;
  const backlog = automaticRetry || source.state === "indexing" || ["catching_up", "checking_saved_mail", "rate_limited"].includes(source.continuation) ||
    source.more_history === true || source.reason_code === "gmail_proof_deferred";
  if (backlog && !invalidCheck && ((progress !== null && now - progress <= MAX_IDLE_MS) || (automaticRetry && currentCheck)) && scheduled &&
      (!source.issue_code || automaticRetry) && (!source.cause || source.cause.issue_code === "RATE_LIMITED")) {
    return make("catching_up", `${label} is ${dateCopy}; it will continue on its next scheduled run and finish on its own.` +
      (automaticRetry ? " The service asked us to wait." : "") +
      (aside.text ? ` ${aside.text}.` : ""));
  }

  if (code === "NETWORK_UNREACHABLE") return needs("The network is unavailable; check the connection, then retry this source.");
  if (aside.count > 0 && (source.documents === 0 || source.documents_with_searchable_text === 0)) return needs(`${aside.text}. Ask your installer to check the missing readable records.`);
  if (!currentCheck) return needs("Ask your installer to check the refresh; newer records have not been confirmed.");
  const reasons = aside.fileCount ? source.last_failure.reason_counts : {};
  const kept = positive(reasons.removal_kept);
  if (aside.attentionCount - kept > SMALL_SET_ASIDE_LIMIT) return needs(`${aside.text}. Ask your installer to review these items.`);
  // The durable validator counts credential holds as refused, while oversize
  // files can contribute to both failed and refused. Do not count either twice.
  const fileFailed = aside.fileCount - kept - positive(reasons.credential_hold);
  const checkedFileHold = aside.fileCount > 0 && ["review", "broken"].includes(source.state) &&
    time(source.checked_at, now) !== null && (!code || ["CHECK_OK", "NOT_RECORDED", "INGEST_FAILED"].includes(code));
  const openRemovals = positive(reasons.removal_hold);
  if (checkedFileHold && openRemovals && fileFailed - openRemovals === source.failed_documents &&
      source.status !== "failed" && !backlog && source.source_status !== "ready_with_warnings") {
    return needs(`${aside.text}. Review the pending removal${openRemovals === 1 ? "" : "s"} with your installer.`);
  }
  const routineFileHold = checkedFileHold && !openRemovals && !(kept && reasons.item_retry) &&
    fileFailed === source.failed_documents;
  const attachmentNote = source.kind === 'microsoft' && source.source_status === 'ready' && code === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ';
  const informationalReason = attachmentNote || (code === "bank_safety_net_checked" && source.kind === "bank_activity" &&
    source.status === "complete" && source.check_verified === true) ||
    (code === "refresh_owner_held" && source.reason === CLOUD_OWNED_REFRESH_REASON);
  const failed = (source.failed_documents > 0 && !routineFileHold) || source.status === "failed" ||
    ["broken", "stale", "review", "never_synced", "unscheduled"].includes(source.state) && !routineFileHold ||
    source.source_status === "ready_with_warnings" || backlog ||
    (source.coverage?.history?.state === "needs_attention" && aside.count === 0) ||
    (code && !["CHECK_OK", "NOT_RECORDED"].includes(code) && !routineFileHold && !informationalReason);
  if (failed) return needs("Ask your installer to check the refresh; your saved records are still available.");
  if (source.state !== "ok" && source.check_verified !== true && !routineFileHold) {
    return needs("Ask your installer to check this connection.");
  }
  const olderScheduledCheck = checked !== null && now - checked > MAX_IDLE_MS
    ? `${label} was last checked on ${new Date(checked).toISOString().slice(0, 10)}; updates are planned every ${cadenceDays} days, and newer records have not been checked yet.`
    : Number.isSafeInteger(days) && days >= 2
      ? `${label} was last checked ${days} days ago, within its planned update interval; newer records have not been checked yet.` : null;
  const omissionFollowup = source.documents_with_searchable_text === null
    ? ". This check did not measure how many records have readable text."
    : "; nothing you need to do.";
  const checkedCopy = routineFileHold && source.last_failure.retained_old_count > 0
    ? `We checked ${label} for changes.` : `${label} is up to date.`;
  return make("ok", (olderScheduledCheck || checkedCopy) + (attachmentNote ? ` ${OUTLOOK_ATTACHMENT_NOTE}` : "") + (aside.text ? ` ${aside.text}${omissionFollowup}` : ""));
}

export function sourceStatusSummary(counts) {
  if (!counts || counts.unavailable) return "Source updates could not be checked; saved records may still be available.";
  const pending = counts.stale + counts.unscheduled;
  return pending ? `${pending} ${pending === 1 ? "source update is" : "source updates are"} not fully confirmed; saved records are still available. Sources shows progress and any action needed.`
    : "No overdue source refresh was reported; this does not confirm complete history.";
}

/** Adapt the existing exact inventory without changing any receipt or count. */
export function inventoryOwnerSourceStatus(row, options = {}) {
  const now = options.now ?? Date.now();
  const run = row.receipt?.latest_run;
  const attention = driveFileAttentionPresentation(row.last_failure,
    { ...run, error: row.receipt?.status === "error" ? "INGEST_FAILED" : null }, now);
  return ownerSourceStatus({ ...row.freshness, ...row.receipt, ...run,
    kind: row.kind, source_status: row.receipt?.status,
    documents: row.storage?.physical_documents ?? row.freshness?.documents,
    documents_with_searchable_text: row.storage?.readable_documents ?? row.freshness?.documents_with_searchable_text,
    last_good_run_at: row.receipt?.last_successful_run_at,
    last_failure: row.last_failure,
    failed_documents: run?.docs_failed,
    checked_at: providerNoChangeCheckAt(row.kind, run) || providerWithheldCheckAt(row.kind, run) ||
      (attention ? run.finished_at : null),
  }, { ...options, now });
}
