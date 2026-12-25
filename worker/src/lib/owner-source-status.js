import { validSourceProgress } from "./source-progress-policy.js";
import { normalizeUnreadSummary, unreadInputsOwnerCopy } from "./unread-inputs.js";
import { OUTLOOK_ATTACHMENT_NOTE } from './cloud-sync-status.js';
import { DRIVE_CHECKPOINT_PENDING, normalizeGmailSetAside, normalizeProviderWithheldReasons, normalizeSourceFailureDetail, providerSetAsideOwnerCopy,
  providerNoChangeCheckAt, providerWithheldCheckAt, driveFileAttentionPresentation, onlyPartlyRead } from "./source-receipt.js";

// Presentation only. Never feed these tiers back into ingest, acceptance,
// history completeness, answer confidence, or the public writer-health flag.
export const SMALL_SET_ASIDE_LIMIT = 25;
export const CLOUD_OWNED_REFRESH_REASON = "Cloud refresh owns this source; laptop work was deferred.";
const MAX_IDLE_MS = 48 * 60 * 60 * 1000;
// The one next step every owner has, with or without an installer.
const HELP = 'Say "Help with my Brain" in Claude.';
const LABELS = { gmail: "Gmail", drive: "Google Drive", calendar: "Calendar", imap: "Email",
  imessage: "Messages", whatsapp: "WhatsApp", upload: "Saved files", bank_activity: "Bank activity",
  microsoft: "Microsoft 365", dropbox: "Dropbox", notion: "Notion", slack: "Slack", zoom: "Meeting recordings",
  quickbooks: "QuickBooks", hubspot: "HubSpot", custom_api: "Business data connection",
  granola: "Granola", plaid: "Bank connection", "iphone-backup": "iPhone backup" };
// Phone and status answers already have their own readable names. Number
// any that still coincide after the unsafe parts have been removed.
export function distinctSourceNames() {
  const seen = new Map();
  return label => {
    const key = label.toLowerCase();
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    return n === 1 ? label : label + ' (' + n + ')';
  };
}

// Keep the connector kind authoritative. Only repeated labels need a name.
// Use stable list positions for names that collide or cannot safely be shown.
export function sourceStatusLabels(rows, base = row => LABELS[row.kind] || "This source") {
  const groups = new Map(), labels = new Map();
  for (const row of rows) {
    const label = base(row);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }
  for (const [label, group] of groups) {
    if (group.length === 1) { labels.set(group[0], label); continue; }
    const used = new Map();
    for (const [index, row] of group.entries()) {
      const name = String(row.name ?? "").replace(/[-_ ]+/g, " ").trim();
      const safe = !row.setup_issue && row.state !== "unregistered" && row.kind !== "unregistered" &&
        /^(?!.*(?:\d *){4})\p{L}[\p{L}\p{N} ]{0,59}$/u.test(name);
      const key = name.toLowerCase();
      const n = (used.get(key) || 0) + 1;
      used.set(key, n);
      const own = safe ? name + (n > 1 ? " (" + n + ")" : "") : "#" + (index + 1);
      labels.set(row, label + " (" + own + ")");
    }
  }
  return labels;
}

const time = (value, now) => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms <= now ? ms : null;
};
const number = n => n.toLocaleString("en-US");
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : 0;

function omissions(source) {
  const gmail = normalizeGmailSetAside(source.gmail_set_aside_reasons);
  const measured = gmail && gmail.count === source.gmail_set_aside_count ? gmail : null;
  const { unsupported_attachment: unsupported = 0, ...messageReasons } = measured?.reasons || {};
  const knownMail = measured && measured.count > unsupported ? normalizeGmailSetAside(messageReasons) : null;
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
  const count = mailCount + unsupported + held + fileCount - repeatedOversize;
  const descriptions = [];
  if (unsupported) descriptions.push(`${unsupported} unsupported attachment${unsupported === 1 ? " was" : "s were"} set aside`);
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
      parse: files.reason_counts.parse === 1 ? "file in an unreadable format" : "files in an unreadable format", credential_hold: "files held for safety",
      removal_hold: "awaiting removal review",
      removal_kept: files.reason_counts.removal_kept === 1 ? "saved copy kept after removal review" : "saved copies kept after removal review",
      family_review: "awaiting a check of related files", identity_review: "that could not be identified",
      item_retry: "waiting to be tried again", unread_hold: "held because the contents could not be read" };
    const remaining = { ...files.reason_counts, oversize: positive(files.reason_counts.oversize) - repeatedOversize };
    const shown = fileCount - repeatedOversize;
    descriptions.push(`${shown} ${shown === 1 ? "file was" : "files were"} set aside (${Object.entries(remaining).filter(([, n]) => n > 0)
      .map(([key, n]) => `${n} ${reasons[key]}`).join(", ")})`);
  }
  if (fileCount && files.retained_old_count > 0 && fileCount > positive(files.reason_counts.removal_kept)) {
    const n = files.retained_old_count;
    descriptions.push(n === 1 ? "1 older copy is kept" : `${number(n)} older copies are kept`);
  }
  // A measured Drive policy exclusion needs no retry. Count only actual
  // file holds against the attention limit, including retained replacements.
  const policyOnly = source.kind === "drive" && withheld?.count === held &&
    Object.keys(withheld.reasons).every(key => key.startsWith("drive_file_"));
  // Repeating a refresh cannot make a held credential safe or supply an
  // unreadable attachment. Keep the counts and any other reasons visible.
  const settledMail = source.kind === "gmail"
    ? unsupported + (withheld?.count === held ? positive(withheld.reasons.credential_detected) : 0) +
      (legacyMailCount && legacyMailCount !== knownMail?.count ? 0 : positive(knownMail?.reasons.attachment_unreadable))
    : 0;
  return { count, unsupported, text: descriptions.join("; "), fileCount, files, repeatedOversize, policyOnly,
    attentionCount: policyOnly ? mailCount + fileCount : count - settledMail };
}

// A failed file count says nothing about the success of the feed check.
// The reason split and retention must describe that same measured set.
function driveHolds(source, aside) {
  if (source.kind !== "drive") return null;
  const n = positive(source.failed_documents ?? source.docs_failed ?? source.drive_partial_failed_count);
  if (!n) return null;
  const detail = aside.files;
  const counts = detail?.reason_counts;
  // KEEP decisions have their own count. They never contribute to docs_failed.
  const typed = detail?.operation_class === "drive_changes_check" && counts &&
    Object.keys(counts).every(k => ["oversize", "parse", "unread_hold", "unknown", "removal_kept"].includes(k)) &&
    Object.values(counts).reduce((sum, value) => sum + value, 0) - positive(counts.removal_kept) === n;
  const subject = number(n) + (n === 1 ? " file" : " files");
  if (!typed) return subject + (n === 1 ? " still needs an update" : " still need an update");
  const unreadable = positive(counts.parse) + positive(counts.unread_hold);
  const reasons = [[counts.oversize, "too large"], [unreadable, "unreadable"], [counts.unknown, "other"]]
    .filter(([count]) => count).map(([count, label]) => number(count) + " " + label);
  const kept = detail.retained_old_count;
  const copies = !kept || kept > n ? "" : kept === 1 ? "; 1 older copy is kept" :
    kept === n ? "; older copies are kept" : "; " + number(kept) + " older copies are kept";
  const action = counts.unknown ? (n === 1 ? " needs" : " need") + " an update" : " could not be read";
  return subject + action + " (" + reasons.join(", ") + ")" + copies;
}

function lastUpdate(checked, days, now) {
  if (checked !== null) {
    const date = new Date(checked);
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC",
      ...(date.getUTCFullYear() !== new Date(now).getUTCFullYear() ? { year: "numeric" } : {}) });
  }
  return positive(days) ? days + (days === 1 ? " day ago" : " days ago") : null;
}

function pendingCount(source) {
  if (source.kind === "gmail" && source.reason_code === "gmail_continuation_budget" &&
      source.status === "deferred" && validSourceProgress(source.progress)) {
    // On the local runner this is remaining_ids, not all outstanding history.
    return positive(source.progress.queued_work);
  }
  return positive(source.content_pending_count);
}

function catchingUp(label, source, count) {
  const unit = source.kind === "gmail" ? "message" : "file";
  const batch = source.reason_code === "gmail_continuation_budget" ? " in this batch" : "";
  return `${label} is catching up with ${number(count)} ${unit}${count === 1 ? "" : "s"} left${batch} for the next scheduled update.`;
}

/** Files that are gone from Drive, or that the owner's choices now leave out. Their copies stay, and the
 * wait before each one is settled as kept ends by itself. */
export function removedFilesMessage(n) {
  return `${number(n)} ${n === 1 ? "file was" : "files were"} deleted in Google Drive, or ${n === 1 ? "is" : "are"} no longer shared with you or chosen for your Brain. ` +
    `Your Brain keeps its ${n === 1 ? "copy" : "copies"}. You do not have to do anything.`;
}

export function driveBacklogMessage(read, waiting, fileErrors = false, label = LABELS.drive, { more = false, reviews = 0, held = 0 } = {}) {
  const progress = (read ? `${number(read)} ${read === 1 ? "file" : "files"} came in` : "No new files came in") +
    (more ? ", and more are still to load." : ".");
  return `${label} is partly loaded. ${progress}` +
    (waiting ? ` ${number(waiting)} more ${waiting === 1 ? "is" : "are"} still waiting and will be tried again at the next update.` : "") +
    (held ? ` ${number(held)} ${held === 1 ? "file" : "files"} could not be read and ${held === 1 ? "is" : "are"} tried again only after a change in Drive.` : "") +
    (fileErrors ? " Some files could not be read this time." : "") +
    (reviews ? ` ${removedFilesMessage(reviews)}` : "");
}

// A folder check can finish while a few files stay unreadable. Saving a file
// again gives it a new version, so the next update always reads it again.
export function localReadFailureMessage(files, label = LABELS.upload) {
  const one = files === 1;
  return `${label}: ${number(files)} ${one ? "file" : "files"} could not be read. All other files were checked. ` +
    `Open ${one ? "that file" : "each one"} and save it again, or take it out of the folder. The next update will try again.`;
}

// A new Brain prepares its list of stored files a little after Setup.
export function brainNotReadyMessage(label = "This source") {
  return `${label} is waiting because your Brain is still getting ready. The next update will try again.`;
}

// A bank with an open problem needs the owner. An unfinished check does not.
export function bankAttentionMessage(banks = 0, label = LABELS.bank_activity) {
  return `${label}: ` + (banks > 0
    ? `${banks === 1 ? "One bank needs" : `${number(banks)} banks need`} a look. Open Access, then Banks, to see what to do.`
    : "The bank check did not finish. The next update will try again.") + " Your saved records are still available.";
}

export function driveFirstLoadContinuing(source) {
  return source.status === "deferred" && source.reason_code === "drive_continuation_budget" &&
    source.more_history === true && !source.issue_code && !source.cause &&
    validSourceProgress(source.progress) && source.progress.phase === "history" &&
    source.progress.queued_work > 0 && source.progress.reason_code === "progress";
}

export function ownerSourceStatus(source, { label = LABELS[source.kind] || "This source", now = Date.now(),
  scheduled = Number(source.expected_every_days) > 0 } = {}) {
  scheduled = scheduled === true;
  const make = (tier, sentence) => ({ tier, label: { ok: "OK", catching_up: "Catching up", needs_you: "Needs you" }[tier], sentence });
  const days = source.days_since_ingest;
  if (source.state === "manual") {
    // Notes the owner had saved have no other copy to load again.
    if (source.kind === "owner-notes") {
      const age = !Number.isSafeInteger(days) || days < 0 ? "" : days === 0 ? "; the last one was saved within the past day"
        : `; the last one was saved ${days} ${days === 1 ? "day" : "days"} ago`;
      return { tier: null, label: "Saved copy", sentence: `Notes you saved are kept as you wrote them${age}.` };
    }
    const age = Number.isSafeInteger(days) && days >= 0 ? ` last checked ${days} ${days === 1 ? "day" : "days"} ago` : "";
    return { tier: null, label: "Saved copy", sentence: `${label} is a saved copy${age}. Add it again when you want newer records.` };
  }
  if (source.kind === "imessage" && source.reason_code === "IMESSAGE_OPEN_CONVERSATIONS" && source.state === "stale") {
    return { ...make("needs_you", "Some Messages conversations are still on the capture Mac and have not been delivered yet."), delayed: true };
  }
  const aside = omissions(source);
  const needs = action => make("needs_you", `${label}: ${action}` + (aside.text && !action.includes(aside.text) ? ` ${aside.text}.` : ""));
  const code = source.issue_code || source.reason_code || source.cause?.issue_code;
  const providerUnauthorized = source.last_failure?.http_status === 401 &&
    !["gmail_unknown", "gmail_ingest_batch", "gmail_saved_mail_check", "gmail_coverage_check"].includes(source.last_failure?.operation_class);
  if (source.repair_action === "reconnect_google" && ["gmail", "drive", "calendar"].includes(source.kind)) {
    return needs("Open Connections in your Brain and choose Reconnect.");
  }
  if (["AUTH_EXPIRED", "AUTH_REQUIRED", "AUTH_DENIED"].includes(code) || providerUnauthorized) {
    return needs(["gmail", "drive", "calendar"].includes(source.kind)
      ? "Reconnect your Google account." : source.kind === "bank_activity"
        ? "Sign in to your bank again." : "Sign in to this connection again.");
  }
  if (code === "REMOTE_PERMISSION_DENIED") return needs(source.kind === "drive" &&
    (source.last_failure?.operation_class === "drive_approved_root" || source.cause?.stage === "approved_root")
    ? "Restore access to the connected Google Drive folder." : `This connection was refused. ${HELP}`);
  if (source.last_failure?.error_class === "auth") return needs(`This connection was refused. ${HELP}`);
  if (source.gmail_review_count > 0) {
    const n = source.gmail_review_count;
    return needs(`${number(n)} ${n === 1 ? "email" : "emails"} could not be read after several tries. ${HELP}`);
  }
  if (source.status === "waiting_for_owner" || ["removal_review", "drive_owner_review"].includes(code) ||
      (code === "SAFETY_REVIEW_REQUIRED" && source.kind === "drive")) {
    return needs(`Some items are waiting for your decision. They stay in your Brain until then. ${HELP}`);
  }
  if (code === "SAFETY_REVIEW_REQUIRED") {
    return needs(`Updates are paused until something is checked. Your saved records are still available. ${HELP}`);
  }
  if (source.state === "unregistered") return needs(`Your Brain has records from here, but this connection is not set up. ${HELP}`);
  if (source.kind === "gmail" && (["SOURCE_PROGRESS_STALLED", "source_progress_stalled", "source_progress_checkpoint_unavailable"].includes(code) ||
      (validSourceProgress(source.progress) && source.progress.reason_code === "stalled"))) {
    return needs(`Loading has stopped. Your saved mail is safe. ${HELP}`);
  }
  if (source.reason_code === "brain_getting_ready" && source.status === "deferred" && !source.issue_code) {
    return make("catching_up", brainNotReadyMessage(label));
  }
  const driveErrors = source.reason_code === "drive_file_errors" && source.cause?.stage === "file_failed";
  const heldFiles = positive(source.drive_held);
  if (source.kind === "drive" && (positive(source.drive_waiting) || heldFiles) &&
      (source.status === "partial" && code === "drive_backlog" || ["partial", "failed"].includes(source.status) && driveErrors ||
       source.status === "deferred" && code === "drive_continuation_budget")) {
    const reviews = positive(source.drive_removal_reviews);
    const waiting = positive(source.drive_waiting), more = source.drive_more === true;
    return make(driveErrors || (heldFiles && !waiting && !more) ? "needs_you" : "catching_up",
      driveBacklogMessage(positive(source.drive_files_read), waiting, driveErrors, label, { more, reviews, held: heldFiles }));
  }
  const drivePending = source.kind === "drive" && !source.issue_code && (
    driveFirstLoadContinuing(source) ||
    (source.status === "deferred" && source.reason_code === "brain_request_timeout") ||
    // A checkpoint can cover already stored files without a new accepted write.
    (source.source_status === "ready" && source.state === "stale" && source.reason_code === DRIVE_CHECKPOINT_PENDING &&
      scheduled && !source.last_attempt_code && !source.failed_documents &&
      now - (time(source.finished_at ?? source.last_attempt_at ?? source.last_good_run_at, now) ?? -Infinity) <= MAX_IDLE_MS));
  if (drivePending || (source.status === "deferred" && source.reason_code === "source_continuation_budget" && source.budget_continuation)) {
    const { files_loaded: loaded, files_total: total } = source.budget_continuation ?? {};
    const count = Number.isSafeInteger(loaded) && loaded > 0
      ? `${loaded.toLocaleString("en-US")}${Number.isSafeInteger(total) && total >= loaded ? ` of ${total.toLocaleString("en-US")}` : ""} ${loaded === 1 && !total ? "file" : "files"} loaded.`
      : "Progress was saved.";
    const next = scheduled ? "It will continue automatically at the next run." : "Run the daily update again to continue.";
    return make("catching_up", `${label}: Still loading. ${count} ${next}`);
  }
  const pending = pendingCount(source);
  const dailyGmail = source.kind === "gmail" && scheduled && code === "gmail_continuation_budget" &&
    !source.cause && !source.issue_code && !source.last_failure?.http_status;
  if (dailyGmail && pending && ["progress", "unreadable"].includes(source.progress?.reason_code)) {
    return make("catching_up", catchingUp(label, source, pending) + (aside.text ? " " + aside.text + "." : ""));
  }
  if (source.kind === "gmail" && scheduled && source.gmail_retry_pending === true && code === "INGEST_FAILED") {
    return make("catching_up", "Gmail could not finish checking saved mail. Some mail may be missing. The next scheduled update will try again.");
  }
  if (dailyGmail && source.gmail_run_id) {
    const refused = positive(source.docs_refused);
    return make("catching_up", "Gmail saved progress. Some mail is waiting for the next scheduled update." +
      (refused ? ` This run recorded ${refused} refused ${refused === 1 ? "item" : "items"}.` : "") +
      (aside.text ? ` ${aside.text}.` : ""));
  }
  if (source.kind === "drive" && source.drive_partial_failed_count > 0 && !aside.fileCount) {
    const n = source.drive_partial_failed_count;
    if (positive(n) && n <= SMALL_SET_ASIDE_LIMIT && (!code || code === "INGEST_FAILED") && !source.cause) {
      return { ...make("needs_you", `${label} saved some files; ${n} ${n === 1 ? "file still needs" : "files still need"} attention.`),
        delayed: true, pending_files: n };
    }
    return needs(`saved some files; ${n} ${n === 1 ? "file still needs" : "files still need"} attention. ${HELP}`);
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
    if (pending && !automaticRetry && ["gmail", "drive"].includes(source.kind)) {
      return make("catching_up", catchingUp(label, source, pending) + (aside.text ? " " + aside.text + "." : ""));
    }
    return make("catching_up", `${label} is ${dateCopy}; it will continue on its next scheduled run and finish on its own.` +
      (automaticRetry ? " The service asked us to wait." : "") +
      (aside.text ? ` ${aside.text}.` : ""));
  }

  const last = !invalidCheck && lastUpdate(checked, days, now);
  const held = driveHolds(source, aside);
  const late = ["stale", "broken"].includes(source.state) || source.status === "failed";
  const retryable = !code || ["NOT_RECORDED", "CHECK_OK", "INGEST_FAILED", DRIVE_CHECKPOINT_PENDING,
    "NETWORK_UNREACHABLE", "REMOTE_UNAVAILABLE", "UNKNOWN"].includes(code);
  if (last && late && (checked !== null ? now - checked <= 7 * 86400000 : days <= 7) &&
      (scheduled || held) && retryable && !source.last_failure?.http_status && !source.cause &&
      !(aside.fileCount && source.checked_at) && !source.gmail_review_count) {
    const records = { gmail: "mail", drive: "files", calendar: "events", imessage: "messages", upload: "files" }[source.kind] || "records";
    const checkpoint = source.kind === "drive" && code === DRIVE_CHECKPOINT_PENDING;
    const retry = scheduled ? " until the next scheduled update" : "";
    const update = checkpoint ? " and saved its place" + (scheduled ? " for the next scheduled update" : "") :
      `, so newer ${records} may be missing${retry}`;
    const gap = held || aside.text;
    // Keep the diagnostic tier for unverified attempts. A delayed refresh
    // with an automatic retry is not itself an instruction to reconnect.
    const sentence = held && !checkpoint
      ? `${label} last updated ${last}. ${held}.` + (scheduled ? " The next scheduled update checks for new files." : "")
      : `${label} last updated ${last}${gap ? " (" + gap + ")" : ""}${update}.`;
    return { ...make("needs_you", sentence), delayed: true,
      ...(held ? { pending_files: source.failed_documents ?? source.docs_failed ?? source.drive_partial_failed_count } : {}) };
  }

  if (code === "NETWORK_UNREACHABLE") return needs("The network is unavailable; check the connection, then retry this source.");
  if (aside.count > 0 && (source.documents === 0 || source.documents_with_searchable_text === 0)) return needs(`No readable records are saved here. ${aside.text}. ${HELP}`);
  if (!currentCheck) return needs(`Newer records may be missing. ${HELP}`);
  const reasons = aside.fileCount ? source.last_failure.reason_counts : {};
  const kept = positive(reasons.removal_kept);
  if (aside.attentionCount - kept > SMALL_SET_ASIDE_LIMIT) return needs(`${aside.text}. ${HELP}`);
  // The durable validator counts credential holds as refused, while oversize
  // files can contribute to both failed and refused. Do not count either twice.
  const fileFailed = aside.fileCount - kept - positive(reasons.credential_hold);
  const checkedFileHold = aside.fileCount > 0 && ["review", "broken"].includes(source.state) &&
    time(source.checked_at, now) !== null && (!code || ["CHECK_OK", "NOT_RECORDED", "INGEST_FAILED"].includes(code));
  const openRemovals = positive(reasons.removal_hold);
  if (checkedFileHold && openRemovals && fileFailed - openRemovals === source.failed_documents &&
      source.status !== "failed" && !backlog && source.source_status !== "ready_with_warnings") {
    return needs(`${aside.text}. ${HELP}`);
  }
  const routineFileHold = checkedFileHold && !openRemovals && !reasons.item_retry &&
    fileFailed === source.failed_documents;
  const attachmentNote = source.kind === 'microsoft' && source.source_status === 'ready' && code === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ';
  const informationalReason = attachmentNote || (code === "bank_safety_net_checked" && source.kind === "bank_activity" &&
    source.status === "complete" && source.check_verified === true) ||
    (code === "refresh_owner_held" && source.reason === CLOUD_OWNED_REFRESH_REASON);
  const unread = normalizeUnreadSummary(source.unread_inputs);
  // When the full recovery inventory is present, report the affected
  // emails once. Unsupported files are already included in that inventory.
  const attachments = source.kind === "gmail" && unread?.count && unread.count === unread.reasons.attachment &&
    source.state === "ok" && source.coverage?.live_updates?.state === "current" &&
    // Status can omit the count. Only a measured zero means no mail was saved.
    source.documents !== 0 && source.failed_documents === 0 && !source.content_pending_count &&
    aside.count === aside.unsupported;
  const partlyRead = source.only_partly_read === true && unread?.count > 0 && aside.count === 0;
  const failed = (source.failed_documents > 0 && !routineFileHold) || source.status === "failed" ||
    ["broken", "stale", "review", "never_synced", "unscheduled"].includes(source.state) && !routineFileHold ||
    source.source_status === "ready_with_warnings" || backlog ||
    (source.coverage?.history?.state === "needs_attention" && aside.count === 0 && !attachments && !partlyRead) ||
    (code && !["CHECK_OK", "NOT_RECORDED"].includes(code) && !routineFileHold && !informationalReason);
  if (failed) return needs(`The last update did not finish. Your saved records are still available. ${HELP}`);
  if (source.state !== "ok" && source.check_verified !== true && !routineFileHold) {
    return needs(`This connection could not be checked. ${HELP}`);
  }
  const olderScheduledCheck = checked !== null && now - checked > MAX_IDLE_MS
    ? `${label} was last checked on ${new Date(checked).toISOString().slice(0, 10)}; updates are planned every ${cadenceDays} days, and newer records have not been checked yet.`
    : Number.isSafeInteger(days) && days >= 2
      ? `${label} was last checked ${days} days ago, within its planned update interval; newer records have not been checked yet.` : null;
  if (attachments && !olderScheduledCheck) {
    return { ...make("ok", `${label} is up to date. ${number(unread.count)} ${unread.count === 1 ? "email has" : "emails have"} unread attachments.`),
      unread_reported: true };
  }
  if (partlyRead && !olderScheduledCheck) {
    return { ...make("ok", `${label} is up to date. ${unreadInputsOwnerCopy(unread)}`), unread_reported: true };
  }
  const retained = routineFileHold && aside.files.retained_old_count > 0;
  // The unread inventory spans other versions, excluded media and removals.
  // Use only this checked replacement set. Keep separate policy details
  // available in the underlying receipt and the detailed checklist.
  if (retained && held && !olderScheduledCheck && aside.files.retained_old_count <= fileFailed &&
      Object.keys(reasons).every(k => ["oversize", "parse", "unread_hold", "removal_kept"].includes(k)) &&
      (positive(source.docs_withheld) === aside.repeatedOversize || aside.policyOnly &&
        Object.keys(source.withheld_reasons).every(k => ["drive_file_too_large", "drive_file_no_text"].includes(k)))) {
    // A single unreadable file and a separate removal are two distinct events.
    const detail = kept && fileFailed === 1 ? aside.text : held;
    return { ...make("ok", `${label} is up to date. ${detail}.`), pending_files: fileFailed,
      ...(unread?.count ? { unread_reported: true } : {}) };
  }
  const count = positive(source.documents);
  const unit = source.kind === "drive" || source.kind === "upload" ? "file" : "record";
  const total = count && !aside.text && !unread?.count ? ` (${number(count)} ${unit}${count === 1 ? "" : "s"})` : "";
  const omissionFollowup = source.documents_with_searchable_text === null
    ? ". This check did not measure how many records have readable text."
    : "; nothing you need to do.";
  const checkedCopy = retained
    ? `We checked ${label} for changes.` : `${label} is up to date${total}.`;
  return make("ok", (olderScheduledCheck || checkedCopy) + (attachmentNote ? ` ${OUTLOOK_ATTACHMENT_NOTE}` : "") + (aside.text ? ` ${aside.text}${omissionFollowup}` : ""));
}

// Date of the stored record, not when we imported it or how far history goes.
// CLI diagnostics continue to carry the exact accepted-work timestamp.
export function sourceTiming({ last_check_at, newest_item_at, last_successful_run_at } = {}, now = Date.now(),
  { quiet = false, showItem = true } = {}) {
  const format = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const checked = time(last_check_at, now);
  const item = time(newest_item_at, Infinity);
  const check = checked === null ? "Last check unknown." : quiet
    ? `Last checked ${last_check_at}; no changes; last ingest ${last_successful_run_at || "never"}.`
    : `Last checked ${format(checked)}.`;
  if (!showItem) return check;
  return check + (item === null ? " Newest item date unknown." : ` Newest dated item ${format(item)}.`);
}

/** The latest Drive run read every new change, and older files still wait for their turn. A refused
 * connection is no waiting file, and a run that failed later proves nothing about today. */
export function driveOnlyWaits(source, now) {
  const checked = time(source.feed_checked_at, now);
  return source.kind === "drive" && source.state === "broken" && source.reason_code === "INGEST_FAILED" &&
    source.last_failure?.feed_caught_up === true && source.last_failure.error_class !== "auth" &&
    checked !== null && checked >= Date.parse(source.last_attempt_at) &&
    now - checked <= Math.max(MAX_IDLE_MS, positive(source.expected_every_days) * 1.5 * 86400000);
}

const removedFiles = source => {
  const { operation_class: work, reason_counts: counts = {} } = source.last_failure ?? {};
  return source.kind === "drive" && source.state === "review" && work === "drive_changes_check" &&
    Object.keys(counts).every(reason => ["removal_hold", "removal_kept"].includes(reason)) ? positive(counts.removal_hold) : 0;
};
/** How many removed files wait to be settled, when nothing else is open in a Drive that was just checked. */
export const driveOnlyRemoved = source => source.last_failure?.error_class === "file_attention" &&
  Date.parse(source.feed_checked_at) >= Date.parse(source.last_attempt_at) ? removedFiles(source) : 0;
/** A run that ended before the end of the change list reports removed files as a safety review. The next
 * run goes on by itself, so it is an unfinished try and no repair. */
export const driveTryUnfinished = source => source.reason_code === "SAFETY_REVIEW_REQUIRED" && removedFiles(source) > 0;

// Hours do not matter here: a daily source can be a little late without anything missing.
const STOPPED_MS = 24 * 60 * 60 * 1000;
/** One plain line for each source that stopped loading, or only now catches up, with the last time it did. An old email
 * looks like the newest one, and an empty search looks like proof, unless the reader is told. */
export function stoppedSourceLines({ sources, gaps } = {}, { timeZone, now = Date.now() } = {}) {
  try { if (timeZone) new Intl.DateTimeFormat('en-US', { timeZone }); }
  catch { timeZone = undefined; }
  const late = new Set((gaps || []).filter(gap => gap.type === "sync_broken" || gap.type === "coverage_stale" && gap.expected_every_days).map(gap => gap.source));
  const loading = new Set((gaps || []).filter(gap => gap.type === "sync_in_progress").map(gap => gap.source));
  // Two folders or mailboxes need their own names, or the line blames the one that works.
  const labels = sourceStatusLabels(sources || [], row => LABELS[row.kind] || row.name);
  // A folder that was loaded once has nothing to stop.
  return (sources || []).filter(source => late.has(source.name) && source.kind !== "bank_activity" && !source.loaded_once).flatMap(source => {
    // The last whole load can be months old while every new record comes in.
    const loaded = Math.max(...[source.last_ingest_at, source.feed_checked_at, source.feed_saved_at].map(value => time(value, now) ?? 0)) || null, label = labels.get(source);
    if (loaded === null || now - loaded < STOPPED_MS) return [];
    const at = new Intl.DateTimeFormat("en-US", { timeZone: timeZone || "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit", ...(timeZone ? {} : { timeZoneName: "short" }) }).format(loaded).replace(/\s/g, " ");
    if (loading.has(source.name)) return [`${label} is loading now. What came in after ${at} may not be here yet.`];
    return [`${label} stopped loading. Nothing that came in after ${at} is here.`];
  });
}

export function ownerStatusLine(status) {
  return status.delayed || status.label === "Skipped" ? status.sentence : `${status.label}: ${status.sentence}`;
}

// Count source rows, never add overlapping file, refusal or attachment counts.
export function ownerStatusSummary(statuses) {
  const groups = { current: 0, "catching up": 0, behind: 0, "waiting for you": 0 };
  for (const status of statuses) {
    if (status?.tier === "ok") groups.current++;
    else if (status?.delayed) groups.behind++;
    else if (status?.tier === "catching_up") groups["catching up"]++;
    else if (status?.tier === "needs_you") groups["waiting for you"]++;
  }
  const parts = Object.entries(groups).filter(([, n]) => n).map(([state, n], i) =>
    `${number(n)}${i === 0 ? (n === 1 ? " source" : " sources") : ""} ${n === 1 ? "is" : "are"} ${state}`);
  const pending = statuses.filter(s => positive(s?.pending_files));
  const files = pending.length === 1 ? pending[0].pending_files : null;
  const note = files ? ` Drive has ${number(files)} ${files === 1 ? "file" : "files"} awaiting updates.` : "";
  return parts.length ? "In your Brain, " + new Intl.ListFormat("en-US").format(parts) + "." + note
    : "No automatic source updates were reported.";
}

export function sourceStatusSummary(counts) {
  if (!counts || counts.unavailable) return "Source updates could not be checked; saved records may still be available.";
  const pending = counts.stale + counts.unscheduled;
  return pending ? `${pending} ${pending === 1 ? "source update is" : "source updates are"} not fully confirmed; saved records are still available. Sources shows progress and any action needed.`
    : "No overdue source refresh was reported; this does not confirm complete history.";
}

// Keep historical metrics in inventory. Do not attach a superseded local
// run's "no changes" or set-aside counts to a newer cloud observation.
export function currentInventoryRun(row) {
  const run = row?.receipt?.latest_run;
  return ["calendar", "microsoft"].includes(row?.kind) &&
    Date.parse(row.receipt?.last_check_at) > Date.parse(run?.finished_at) ? null : run;
}

/** Adapt the existing exact inventory without changing any receipt or count. */
export function inventoryOwnerSourceStatus(row, options = {}) {
  const now = options.now ?? Date.now();
  const run = currentInventoryRun(row);
  const attention = driveFileAttentionPresentation(row.last_failure,
    { ...run, error: row.receipt?.status === "error" ? "INGEST_FAILED" : null }, now);
  return ownerSourceStatus({ ...row.freshness, ...row.receipt, ...run,
    kind: row.kind, source_status: row.receipt?.status,
    documents: row.storage?.physical_documents ?? row.freshness?.documents,
    documents_with_searchable_text: row.storage?.readable_documents ?? row.freshness?.documents_with_searchable_text,
    last_good_run_at: row.receipt?.last_check_at ?? (row.kind === "imessage" ? null : row.receipt?.last_successful_run_at),
    last_failure: row.last_failure,
    failed_documents: run?.docs_failed,
    only_partly_read: onlyPartlyRead(row.kind, run),
    checked_at: providerNoChangeCheckAt(row.kind, run) || providerWithheldCheckAt(row.kind, run) ||
      (attention ? run.finished_at : null),
  }, { ...options, now, label: options.label ?? (options.siblings && sourceStatusLabels(options.siblings).get(row)) });
}
