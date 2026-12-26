import { capital } from "./owner-status-words.js";
import { validSourceProgress } from "./source-progress-policy.js";
import { normalizeUnreadSummary, unreadInputsOwnerCopy } from "./unread-inputs.js";
import { OUTLOOK_ATTACHMENT_NOTE } from './cloud-sync-status.js';
import { arrivalSentences, needsRepair, sourceArrivals } from './source-arrivals.js';
import { SOURCE_STATES, driveOnlyRemoved, driveTryUnfinished, judgeSource, stateAfterRun, stateClock, stateSentence } from './source-state.js';
import { GMAIL_READ_REASONS, DRIVE_CHECKPOINT_PENDING, normalizeGmailSetAside, normalizeProviderWithheldReasons, normalizeSourceFailureDetail, providerSetAsideOwnerCopy,
  providerNoChangeCheckAt, providerWithheldCheckAt, driveFileAttentionPresentation, onlyPartlyRead } from "./source-receipt.js";

// Presentation only. Never feed these tiers back into ingest, acceptance,
// history completeness, answer confidence, or the public writer-health flag.
export const TEXTS_CATCHING_UP = "Texts are catching up. Recent conversations come in after a few quiet hours or when the day ends.";
export const SMALL_SET_ASIDE_LIMIT = 25;
export const GMAIL_NEWEST_CURRENT = "Newest mail is current. Older mail is still being checked.";
export const GMAIL_STORAGE_WAIT = "Older mail is paused. Make space in your Brain to continue.";
export const CLOUD_OWNED_REFRESH_REASON = "Cloud refresh owns this source; laptop work was deferred.";
const MAX_IDLE_MS = 48 * 60 * 60 * 1000;
// The one next step every owner has, with or without an installer.
const HELP = 'Say "Help with my Brain" in Claude.';
const DECIDE = `Some items are waiting for your decision. They stay in your Brain until then. ${HELP}`;
const TURN_ON = 'If the computer that loads your Brain was off, turn it on. If it was on, say "Help with my Brain" in Claude.';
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
export const olderMailLine = count => `Still reading older mail, ${number(count)} left.`;
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : 0;

/**
 * How many attachments of one mailbox could not be read: one number for every
 * view. `seen` is what the saved records show, or null when nobody could look.
 * The load itself only knows emails, with every mail report in an older
 * version, and files of a kind it never opens. Some of those have no record
 * here. Then the number says "at least", and the load's own count stays unsaid.
 */
export function attachmentCount(seen, unread, setAside) {
  const emails = positive(normalizeUnreadSummary(unread)?.reasons.attachment);
  const files = positive(normalizeGmailSetAside(setAside)?.reasons.unsupported_attachment);
  // Without one saved record the load's count is all there is.
  if (seen && !seen.partial && !seen.all_mails) return files > emails ? { count: files, ...(emails ? { more: true } : {}) } : emails ? { emails } : {};
  // The records explain the load when they cover it: those counted here, or all of them together with the reports.
  const more = !seen || seen.partial || !(emails <= seen.mails || [seen.all_mails, seen.other_mails].includes(emails)) ||
    !(files <= seen.unsupported || files === seen.all_unsupported);
  if (seen?.count) return { count: seen.count, ...(more ? { more } : {}) };
  return more && (emails || files) ? { some: true } : {};
}
/** The words for that number. Null when this report does not know it, "" when nothing is left to say. */
export function unreadAttachmentsCopy(unread) {
  if (!unread) return null;
  const { count, more, emails, some } = unread;
  return count ? `${more ? "at least " : ""}${number(count)} email attachment${count === 1 ? "" : "s"} could not be read`
    : emails ? `${number(emails)} ${emails === 1 ? "email has" : "emails have"} unread attachments` : some ? "some email attachments could not be read" : "";
}
const mailboxCopy = source => source.kind === "gmail" ? unreadAttachmentsCopy(source.unread_attachments) : null;

function omissions(source) {
  const gmail = normalizeGmailSetAside(source.gmail_set_aside_reasons);
  const measured = gmail && gmail.count === source.gmail_set_aside_count ? gmail : null;
  const { unsupported_attachment: setAside = 0, ...messageReasons } = measured?.reasons || {};
  const knownMail = measured && measured.count > setAside ? normalizeGmailSetAside(messageReasons) : null;
  // With nothing left to say, all of them were mail reports or calendar replies. Those are not set aside: they hold no file.
  const attachments = mailboxCopy(source), unsupported = attachments === "" ? 0 : setAside;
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
  if (attachments && (unsupported || !source.unread_attachments.emails)) descriptions.push(capital(attachments));
  else if (unsupported && attachments === null) descriptions.push(source.gmail_newest_checked_at ? "Some email attachments could not be read" : `${unsupported} unsupported attachment${unsupported === 1 ? " was" : "s were"} set aside`);
  const mailReasons = { ...GMAIL_READ_REASONS, malformed_mime: "unusual formats", attachment_unreadable: "unreadable attachments",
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

/** What a load of Drive got done, without a word for the state of Drive. */
function driveProgress(read, waiting, fileErrors, { more = false, reviews = 0, held = 0, streak = 0, last = false } = {}) {
  return (read ? `${number(read)} ${read === 1 ? "file" : "files"} came in` : "No new files came in") +
    (more ? ", and more are still to load." : ".") +
    (streak ? ` Loading stopped after ${number(streak)} files failed in a row.` : "") +
    (waiting ? ` ${number(waiting)} more ${waiting === 1 ? "is" : "are"} still waiting` +
      (last ? ". Files that repeatedly failed to save are tried last when time allows." : " and will be tried again at the next update.") : "") +
    (held ? ` ${number(held)} ${held === 1 ? "file" : "files"} could not be read and ${held === 1 ? "is" : "are"} tried again only after a change in Drive.` : "") +
    (fileErrors ? " Some files could not be read this time." : "") +
    (reviews ? ` ${removedFilesMessage(reviews)}` : "");
}

export function driveBacklogMessage(read, waiting, fileErrors = false, label = LABELS.drive, more = {}) {
  return `${label} ${fileErrors && !read ? "failed" : "is partly loaded"}. ` + driveProgress(read, waiting, fileErrors, more);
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

/** One line about one source: its state, in the words that every place uses, and what only this line shows. */
export function ownerSourceStatus(source, options = {}) {
  return source.load_state && Object.hasOwn(SOURCE_STATES, source.load_state.id) ? judgedStatus(source, options) : rowStatus(source, options);
}

/** Did a run of this computer save something, and did it leave work over? */
const runLeft = run => ({ saved: positive(run.drive_files_read) > 0 || positive(run.budget_continuation?.files_loaded) > 0, waiting: positive(run.drive_waiting),
  left: positive(run.drive_waiting) > 0 || run.drive_more === true || run.more_history === true || Boolean(run.budget_continuation) });

/** What one run of this computer did, for the daily report. It stands behind the state and never names another one. */
function runNews(run, source, state, scheduled) {
  if (run.status === "complete" || run.check_verified) return [];
  const { files_loaded: loaded, files_total: total } = run.budget_continuation ?? {}, waiting = positive(run.drive_waiting), held = positive(run.drive_held);
  return [source.kind === "drive" && (positive(run.drive_files_read) || waiting || held) &&
      driveProgress(positive(run.drive_files_read), state.id === "still_loading" && state.waiting ? 0 : waiting, run.reason_code === "drive_file_errors" && run.drive_save_retry !== true,
        { more: run.drive_more === true, reviews: positive(run.drive_removal_reviews), held, streak: positive(run.drive_failure_streak), last: run.drive_tried_last === true }),
    positive(loaded) && `${number(loaded)}${positive(total) && total >= loaded ? ` of ${number(total)}` : ""} ${loaded === 1 && !total ? "file" : "files"} loaded.`,
    run.reason_code === "brain_getting_ready" && "Your Brain is still getting ready. The next update will try again.",
    (run.issue_code || run.cause?.issue_code || run.reason_code) === "NETWORK_UNREACHABLE" && "The network was not available.",
    positive(run.docs_refused) && `This run recorded ${number(run.docs_refused)} refused ${run.docs_refused === 1 ? "item" : "items"}.`,
    run.more_history === true && !scheduled && "Run the daily update again to continue."].filter(Boolean);
}

// The state and its sentence come from the one judge (source-state.js). This adds the items that could not be read,
// what `run`, a run of this computer, did, and the step to press. It never says the state in other words.
function judgedStatus(source, { label = LABELS[source.kind] || "This source", now = Date.now(), scheduled, run = null } = {}) {
  // This computer loads it every day, and the Brain was not told so yet.
  const judged = scheduled === true && source.load_state.daily || source.load_state, off = scheduled === false;
  scheduled ??= judged.scheduled === true;
  // When the Brain knows the run, it has judged it already.
  const known = !run || run.check_verified === true || Date.parse(source.started_at) >= Date.parse(run.started_at), state = known ? judged : stateAfterRun(judged, run, runLeft(run));
  const { tier, delayed } = SOURCE_STATES[state.id], notes = [], news = run ? runNews(run, source, state, scheduled) : [];
  if (run && !known && run.status !== "complete" && !news.length && tier === "ok") news.push("This update did not check it.");
  const said = (wanted, more = {}) => ({ tier: wanted === "ok" && news.length ? "catching_up" : wanted, label: { ok: "OK", catching_up: "Catching up", needs_you: "Needs you" }[wanted] ?? "Saved copy",
    sentence: [stateSentence(state, label, source.kind, { scheduled }), ...news, ...notes].filter(Boolean).join(" "), ...more });
  if (state.id === "sign_in") {
    notes.push(["gmail", "drive", "calendar", "microsoft"].includes(source.kind) ? "Open Connections in your Brain and choose Reconnect." : HELP);
    return said(tier);
  }
  // The words of a plain row without its name in front: it knows the reason of most repairs. Without one, help is the step.
  const plain = rowStatus({ ...source, load_state: undefined }, { label, now, scheduled }), action = plain.sentence.startsWith(label + ": ") ? plain.sentence.slice(label.length + 2) : "";
  if (state.id === "repair" || state.repair) {
    notes.push(plain.tier === "needs_you" && !plain.delayed && action && !/^(?:The last update did not finish|Newer records may be missing)\./.test(action) ? action : HELP);
    return said("needs_you");
  }
  if (state.id === "stopped" || state.overdue) notes.push(state.cloud ? HELP : TURN_ON);

  // The items that are not here, each once.
  const aside = omissions(source), unread = normalizeUnreadSummary(source.unread_inputs), holds = driveHolds(source, aside), removed = driveOnlyRemoved(source) || positive(source.load_state.removed), reasons = aside.fileCount ? aside.files.reason_counts : {};
  // The list of unread attachments counts the emails, and the unsupported files are in it.
  const mailCopy = mailboxCopy(source);
  const mailFiles = source.kind === "gmail" && (unread?.count ? unread.count === unread.reasons.attachment : mailCopy) && aside.count === aside.unsupported;
  // The sentence of a source that still loads has counted the files that wait or are tried again.
  const counted = state.id === "still_loading" && (state.waiting || state.failed) && Object.keys(reasons).every(reason => ["item_retry", "unknown"].includes(reason));
  const items = counted && aside.fileCount ? omissions({ ...source, last_failure: null }).text : aside.text, held = counted ? null : holds;
  // Files with an older copy still need an update. One such file and a removal are two things, so each has its words.
  const kept = positive(reasons.removal_kept), older = aside.files?.retained_old_count > 0 && !(kept && aside.fileCount - kept === 1);
  const files = tier === "ok" && !older ? items || held : held || items;
  // A few of them need nobody. Many, or files that nobody could place, or a source without one readable record, do.
  const bare = aside.count > 0 && (source.documents === 0 || source.documents_with_searchable_text === 0);
  const look = bare || source.source_status === "ready_with_warnings" || positive(reasons.identity_review) + positive(reasons.family_review) > 0 ||
    aside.attentionCount - kept - (removed ? positive(reasons.removal_hold) : 0) > SMALL_SET_ASIDE_LIMIT;
  if (removed) notes.push(removedFilesMessage(removed));
  else if (mailFiles) {
    const left = mailCopy ?? unreadAttachmentsCopy({ emails: unread.count });
    if (left) notes.push(`${capital(left)}.`);
  }
  else if (files) {
    if (tier === "ok" && bare) notes.push("No readable records are saved here.");
    notes.push(files + (tier !== "ok" || look || files !== items ? "." : source.documents_with_searchable_text === null ? ". This check did not measure how many records have readable text." : "; nothing you need to do."));
  } else if (unread?.count) notes.push(unreadInputsOwnerCopy(unread));
  const more = { ...(unread?.count && (mailFiles || !removed && !files) ? { unread_reported: true } : {}),
    ...(holds ? { pending_files: positive(source.failed_documents ?? source.docs_failed ?? source.drive_partial_failed_count) } : {}) };
  if (source.kind === "microsoft" && (source.issue_code || source.reason_code) === "OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ") notes.push(OUTLOOK_ATTACHMENT_NOTE);
  if (source.refused_rows > 0) notes.push(`${number(source.refused_rows)} ${source.refused_rows === 1 ? "record" : "records"} could not be read in the last load.`);
  // A file that was refused, and no list says why. The owner would never hear of it.
  const refused = tier !== "ok" || files || !["drive", "upload"].includes(source.kind) ? 0
    : positive(source.last_attempt_refused ?? source.docs_refused) - positive(source.docs_withheld) - positive(unread?.count) + positive(unread?.reasons.partial);
  if (refused > 0) notes.push(`${number(refused)} ${refused === 1 ? "file was" : "files were"} refused in the last check.`);

  // These wait for a person, however the load itself goes: a decision, a full Brain, mail that nobody can read after several tries.
  const wants = run?.status === "waiting_for_owner" ? DECIDE : source.kind === "gmail" && source.gmail_storage_wait === true ? GMAIL_STORAGE_WAIT : source.gmail_review_count > 0 ? action
    : refused > 0 || (tier === "ok" || state.id === "unplanned") && look ? HELP
    // The daily update of this computer is off, so nothing goes on by itself.
    : off && !state.cloud && (delayed || tier === "catching_up" && !["first_load", "loading_now"].includes(state.id) || state.id === "nothing_yet") ? HELP : "";
  if (wants) { notes.push(wants); return said("needs_you", more); }
  const total = positive(source.documents), unit = ["drive", "upload"].includes(source.kind) ? "file" : "record";
  if (tier === "ok" && !notes.length && total) notes.push(`${number(total)} ${unit}${total === 1 ? " is" : "s are"} saved.`);
  // Connected a moment ago. Its first load comes by itself.
  if (state.id === "nothing_yet" && !state.overdue) return said("catching_up", more);
  return said(tier, { ...(delayed ? { delayed: true } : {}), ...more });
}

// Older receipts have no load_state. A failed capture still needs attention.
export function openConversationsWaiting(source) {
  const code = source.issue_code || source.reason_code || source.cause?.issue_code;
  return source.kind === "imessage" && code === "IMESSAGE_OPEN_CONVERSATIONS" && source.state === "stale" &&
    source.status !== "failed" && source.source_status !== "error" && !source.setup_issue && !source.failed_documents &&
    !source.last_failure && !(source.owner_status?.tier === "needs_you" && !source.owner_status.delayed);
}

// A row that no judge has seen: the result of a run that is not in the Brain yet, a bank, a saved note, or a Brain
// that is older than this program.
function rowStatus(source, { label = LABELS[source.kind] || "This source", now = Date.now(),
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
  const aside = omissions(source);
  const needs = action => make("needs_you", `${label}: ${action}` + (aside.text && !action.includes(aside.text) ? ` ${aside.text}.` : ""));
  const code = source.issue_code || source.reason_code || source.cause?.issue_code;
  if (source.kind === "drive" && ["drive_check_unverified", "source_execution_failed"].includes(source.reason_code)) {
    const service = code === "RATE_LIMITED" ? "Loading stopped because there were too many requests. Try again later."
      : code === "REMOTE_UNAVAILABLE" ? "Loading stopped because the service was unavailable. Try again later." : null;
    if (source.status === "failed" && service) return needs(service);
    if (code === "drive_check_unverified" && positive(source.drive_held))
      return make("needs_you", "The final check could not be confirmed. " +
        driveBacklogMessage(positive(source.drive_files_read), 0, false, label, {held:source.drive_held}));
    if (source.status === "partial" && positive(source.drive_files_read)) {
      const action = service || (code === "drive_check_unverified" ? "The final check could not be confirmed."
        : code === "REMOTE_PERMISSION_DENIED" ? "Restore access to Google Drive." : "Reconnect your Google account.");
      return make("needs_you", driveBacklogMessage(source.drive_files_read, positive(source.drive_waiting), false, label,
        { more: code !== "drive_check_unverified", last: source.drive_tried_last === true }) + " " + action);
    }
  }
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
  if (openConversationsWaiting(source)) return make("catching_up", TEXTS_CATCHING_UP);
  if (source.kind === "gmail" && source.gmail_storage_wait === true) return needs(GMAIL_STORAGE_WAIT);
  if (source.gmail_review_count > 0) {
    const n = source.gmail_review_count;
    return needs(`${number(n)} ${n === 1 ? "email" : "emails"} could not be read after several tries. ${HELP}`);
  }
  if (source.status === "waiting_for_owner" || ["removal_review", "drive_owner_review"].includes(code) ||
      (code === "SAFETY_REVIEW_REQUIRED" && source.kind === "drive")) {
    return needs(DECIDE);
  }
  if (code === "SAFETY_REVIEW_REQUIRED") {
    return needs(`Updates are paused until something is checked. Your saved records are still available. ${HELP}`);
  }
  if (source.state === "unregistered") return needs(`Your Brain has records from here, but this connection is not set up. ${HELP}`);
  if (source.kind === "gmail" && (["SOURCE_PROGRESS_STALLED", "source_progress_stalled", "source_progress_checkpoint_unavailable"].includes(code) ||
      (validSourceProgress(source.progress) && source.progress.reason_code === "stalled"))) {
    return needs(`Loading has stopped. Your saved mail is safe. ${HELP}`);
  }
  // Only unjudged rows reach this fallback. A saved load_state always
  // uses the shared source-state sentence, including its waiting count.
  if (!source.last_failure && (!code || code === "INGEST_FAILED")) {
    const unread = positive(source.failed_documents);
    if (["calendar", "imessage", "whatsapp"].includes(source.kind) && unread &&
        ["ready", "error"].includes(source.source_status) && !positive(source.last_attempt_refused)) {
      const calendar = source.kind === "calendar";
      const noun = calendar ? "calendar event" : "conversation";
      return make("catching_up", `${unread} ${noun}${unread === 1 ? "" : "s"} could not be ${calendar ? "read" : "saved"} yet. I'll try again.`);
    }
    if (source.kind === "microsoft" && source.source_status === "ready" && !code &&
        !unread && positive(source.docs_withheld) && source.last_attempt_refused === source.docs_withheld &&
        source.withheld_reasons?.microsoft_file_unreadable_file === source.docs_withheld &&
        Object.keys(source.withheld_reasons).length === 1) {
      const n = source.docs_withheld;
      return make("catching_up", `${n} Microsoft file${n === 1 ? "" : "s"} could not be read yet.`);
    }
    if (source.kind === "zoom" && positive(source.unidentified)) {
      const n = source.unidentified;
      return make("catching_up", `${n} ${n === 1 ? "recording" : "recordings"} could not be identified yet. I'll check again.`);
    }
    if (["gmail", "microsoft", "calendar"].includes(source.kind) && positive(source.item_retries) &&
        !["broken", "review"].includes(source.state)) {
      const n = source.item_retries;
      return make("catching_up", `In ${label}, ${n} ${n === 1 ? "item" : "items"} could not be read yet. I'll try ${n === 1 ? "it" : "them"} again.`);
    }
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
    const fileErrors = driveErrors && source.drive_save_retry !== true;
    return make(fileErrors || (heldFiles && !waiting && !more) ? "needs_you" : "catching_up",
      driveBacklogMessage(positive(source.drive_files_read), waiting, fileErrors, label, { more, reviews, held: heldFiles, streak: positive(source.drive_failure_streak), last: source.drive_tried_last === true }));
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
  if (dailyGmail && positive(source.gmail_older_waiting) && source.gmail_run_id && !source.failed_documents) {
    return make("catching_up", olderMailLine(source.gmail_older_waiting) + (aside.text ? " " + aside.text + "." : ""));
  }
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
  // Records do come in while the full check is still open. That is neither
  // stopped nor a reason to ask the owner for help. A saved status can be read
  // days later: then it says nothing about today.
  const sign = Math.max(time(source.last_saved_at, now) ?? 0, time(source.last_moved_at, now) ?? 0);
  if (source.still_arriving && now - sign <= freshWindow && !needsRepair(code) && !(time(source.checked_at, now) !== null && now - time(source.checked_at, now) <= freshWindow)) {
    return make("catching_up", (pending && ["gmail", "drive"].includes(source.kind) ? catchingUp(label, source, pending)
      : arrivalSentences(label, source.kind, { coming: source.still_arriving === "saving" },
        { waiting: pending, failed: pending ? 0 : positive(source.failed_documents) })) +
      (aside.text ? ` ${aside.text}.` : ""));
  }
  if (backlog && !source.quiet && !invalidCheck && ((progress !== null && now - progress <= MAX_IDLE_MS) || (automaticRetry && currentCheck)) && scheduled &&
      (!source.issue_code || automaticRetry) && (!source.cause || source.cause.issue_code === "RATE_LIMITED")) {
    const newest = time(source.gmail_newest_checked_at, now);
    const currentMail = gmailProgress !== null && !automaticRetry && source.continuation === "catching_up" &&
      newest !== null && now - newest < 30 * 60 * 1000 && !source.failed_documents;
    if (gmailProgress !== null && positive(source.gmail_older_waiting) && !source.failed_documents && !automaticRetry) {
      return make("catching_up", (currentMail ? "Newest mail is current. " : "") +
        olderMailLine(source.gmail_older_waiting) + (aside.text ? " " + aside.text + "." : ""));
    }
    if (currentMail) {
      return make("catching_up", GMAIL_NEWEST_CURRENT +
        (aside.text ? " " + aside.text + "." : ""));
    }
    if (pending && !automaticRetry && ["gmail", "drive"].includes(source.kind)) {
      return make("catching_up", catchingUp(label, source, pending) + (aside.text ? " " + aside.text + "." : ""));
    }
    return make("catching_up", `${label} is ${dateCopy}; it will continue on its next scheduled run and finish on its own.` +
      (automaticRetry ? " The service asked us to wait." : "") +
      (aside.text ? ` ${aside.text}.` : ""));
  }

  const last = !invalidCheck && lastUpdate(checked, days, now);
  const held = driveHolds(source, aside);
  // A source that went quiet while something still waited is late. The next update tries again by itself.
  const late = source.quiet || ["stale", "broken"].includes(source.state) || source.status === "failed";
  const retryable = !code || source.quiet && String(code).endsWith("_PENDING") || ["NOT_RECORDED", "CHECK_OK", "INGEST_FAILED", DRIVE_CHECKPOINT_PENDING,
    "NETWORK_UNREACHABLE", "REMOTE_UNAVAILABLE", "UNKNOWN"].includes(code);
  if (last && late && (checked !== null ? now - checked <= 7 * 86400000 : days <= 7) &&
      (scheduled || held) && retryable && !source.last_failure?.http_status && !source.cause &&
      !(aside.fileCount && source.checked_at) && !source.gmail_review_count) {
    const records = { gmail: "mail", drive: "files", calendar: "events", imessage: "messages", upload: "files" }[source.kind] || "records";
    const checkpoint = source.kind === "drive" && code === DRIVE_CHECKPOINT_PENDING;
    const retry = scheduled ? " until the next scheduled update" : "";
    const update = checkpoint ? " and saved its place" + (scheduled ? " for the next scheduled update" : "") :
      `, so newer ${records} may be missing${retry}`;
    const gap = held || aside.text.replace(/^(?:At least|Some) /, start => start.toLowerCase());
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
  const unreadMail = mailboxCopy(source);
  const attachments = source.kind === "gmail" && (unread?.count ? unread.count === unread.reasons.attachment : unreadMail) &&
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
    const left = unreadMail ?? unreadAttachmentsCopy({ emails: unread.count });
    return { ...make("ok", `${label} is up to date.${left && ` ${capital(left)}.`}`),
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

export { driveOnlyRemoved, driveTryUnfinished };

// Hours do not matter here: a daily source can be a little late without anything missing.
const OLD_MS = 24 * 60 * 60 * 1000;
/** Only these say something about a source that is late. */
export const lateGap = gap => gap.type === "sync_broken" || gap.type === "sync_in_progress" || gap.type === "coverage_stale" && gap.expected_every_days || gap.still_arriving;
// The other states are fine, or have a warning of their own. A folder that was loaded once has nothing to stop: it only has a line when its last try failed.
const IN_FRONT = new Set(["stopped", "behind", "try_failed", "waits", "loading_now", "sign_in", "repair"]);
/** Two folders or mailboxes need their own names, or a line blames the one that works. */
export const lateSourceLabels = sources => sourceStatusLabels(sources, row => LABELS[row.kind] || row.name);
/** One plain line for each source that is late, in the words of source-state.js. `stopped`: nothing came in for a
 * day or more. An old email looks like the newest one, and an empty search looks like proof, unless the reader is
 * told. `open`: records do come in, and the check to the end is not finished. */
export function lateSourceLines({ sources, gaps } = {}, { timeZone, now = Date.now() } = {}) {
  const when = stateClock(timeZone), old = value => !value || now - Date.parse(value) >= OLD_MS;
  const late = new Set((gaps || []).filter(lateGap).map(gap => gap.source));
  const has = type => new Set((gaps || []).filter(gap => gap.type === type).map(gap => gap.source)), loading = has("sync_in_progress"), broken = has("sync_broken");
  const labels = lateSourceLabels(sources || []);
  const lines = { stopped: [], open: [] };
  for (const source of (sources || []).filter(row => late.has(row.name))) {
    const state = source.load_state ?? judgeSource({ ...source, reason_code: source.stale_reason, state: loading.has(source.name) ? "indexing" : broken.has(source.name) ? "broken" : "ok",
      content_pending_count: source.waiting, failed_documents: source.failed }, sourceArrivals(source, now),
      { now, rhythm: source.loaded_once ? null : 1000 * (Number(source.expected_refresh_seconds) || 86400), open: source.indexing_started_at });
    if (!state) continue;
    const line = stateSentence(state, labels.get(source), source.kind, { when });
    if (state.id === "still_loading") { if (old(state.checked_at)) lines.open.push(line); }
    else if ((IN_FRONT.has(state.id) || state.failed_at) && state.at && old(state.at)) lines.stopped.push(line);
  }
  return lines;
}
export const stoppedSourceLines = (coverage, options) => lateSourceLines(coverage, options).stopped;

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
    // A failed receipt that the saved state does not know yet excuses nothing.
    still_arriving: row.receipt?.status === "error" && row.freshness?.state !== "broken" ? null : row.freshness?.still_arriving,
    // This list does not look at the saved records, so it says that there are some and leaves the number to the views that know it.
    ...(row.kind === "gmail" ? { unread_attachments: attachmentCount(null, run?.unread_inputs, row.receipt?.gmail_set_aside_reasons) } : {}),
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
