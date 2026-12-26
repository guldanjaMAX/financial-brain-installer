import { storageWait, storageLine } from "../worker/src/lib/storage.js";
import { UNREAD_MAX_ATTEMPTS, needsPictureRetry, canAttemptUnread, recordUnreadInput, resolveUnreadInput, unreadInputSummary, unreadEntry, unreadInputDecision, unreadInputHoldReason } from "../ingest/unread-inputs.mjs";
/** Bounded add/update-only Drive ingestion. Checkpoints contain metadata, never bytes. */
import { createHash } from 'node:crypto';
import { photoExtension, photoMime, PHOTOS_OFF_LINE, isImageFile } from "../worker/src/lib/folder-photo-format.js";
import { extname } from "node:path";
import { oldWordName, oldWordCount, OLD_WORD_LIMIT, OLD_WORD_WAIT, canReadOldWord } from "../ingest/old-word.mjs";
import { DOWNLOAD_LIMIT, downloadLimitFor, triage, validDriveChangeId, oldWordFile } from '../connectors/google-drive.mjs';
import { driveScanOnly, driveFailureDetail, driveFileAttentionPresentation, pairedDriveRemovalFailure, providerSetAsideOwnerCopy, providerWithheldReason } from '../worker/src/lib/source-receipt.js';
import { SMALL_SET_ASIDE_LIMIT } from '../worker/src/lib/owner-source-status.js';
import { readCurrentIngestParts, revalidateIngestProgress } from './ingest-part-proof.mjs';
import { pictureRetries } from "../ingest/picture-retry.mjs";
import { queueDriveSheets, restoringSheet, finishSheet } from "../ingest/sheet-reread.mjs";
import { driveRepairPosition } from './source-progress-checkpoint.mjs';
import { requestDriveRepair, reconcileDriveRemovalDecisions, runDriveRepair, driveRepairPending, pendingDriveDecisionChecks,
  syncDriveFirstLoad, driveFirstLoadProgress, runDriveFirstLoad } from './drive-repair.mjs';
import { keptCopiesToSend, removalKept, removalObservation, settleWaitingRemovals } from './removal-review-policy.mjs';
import { isD1TransientFaultBody } from './d1-transient-fault.mjs';
export const DRIVE_CHANGE_LIMITS = Object.freeze({ pageSize: 50, maxPages: 2, maxFiles: 100, timeBudgetMs: 60_000 });
/** How the command loads a real Drive: six files at a time, a long gap from its
 * newest change, photos after text files. Without these settings the loader
 * settles one change at a time, oldest first, with the same checks. */
export const DRIVE_FAST = Object.freeze({ concurrency:6, newestFirst:true, photosLater:true });
// At most this many changes may be finished ahead of the saved offset. After a
// stop they are checked again, never written again.
const LOOK_AHEAD = 50;
// A gap older than a day is listed first and worked from its newest change.
const NEWEST_FIRST_AGE_MS = 86_400_000;
const NEWEST_FIRST_LIST = Object.freeze({ pageSize:1000, pages:20, changes:20_000 });
// The time a history turn gives to photos, and the unanswered scans in a row
// after which the rest of the queue waits for the next window.
const PHOTO_SLICE_MS = 15_000;
const PHOTO_TIMEOUTS_IN_A_ROW = 2;
// A scan without an answer cost its whole minute. Its next try waits this long,
// so one such photo cannot take a minute of every window.
const PHOTO_REST_MS = 6 * 3_600_000;
const ROOT_VERIFICATION_BUDGET_MS = 120_000;
const ROOT_BATCH_SIZE = 4;
const ROOT_VERIFICATION_TIMEOUT = "Checking access to approved Google Drive folders timed out. Check folder access and try again.";
const ROOT_PERMISSION_DENIED = "Restore access to the approved Google Drive folder so the change check can finish.";
const validChangeCheckpoint = (page, token) => page?.token === token && Array.isArray(page.changes) &&
  Number.isInteger(page.offset) && page.offset >= 0 && page.offset <= page.changes.length &&
  typeof page.nextToken === 'string' && Boolean(page.nextToken) && page.nextToken.trim() === page.nextToken &&
  (page.nextToken !== token || page.terminal === true && page.changes.length === 0);

const changeTime = change => typeof change?.time === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(change.time) &&
  Number.isFinite(Date.parse(change.time)) ? change.time : null;

// The name and type in Google's own listing already settle these kinds. A later
// rename or upload is its own later change, so the second look comes by itself.
const NEVER_TEXT = new Set(["non_text_media", "unsupported_extension", "shortcut_not_followed", "unsupported_google_type"]);
const neverHoldsText = file => typeof file?.name === "string" && typeof file.mimeType === "string" &&
  NEVER_TEXT.has(triage(file).skipCode);
const needsPhotoScan = file => Boolean((photoExtension(file.mimeType) ||
  photoMime(extname(String(file.name)).toLowerCase())) && triage(file).download);
const isWriteRetry = row => row?.code === 'ingest_write_failed' && row.retryable === true;
const writeTriedLast = row => isWriteRetry(row) && row.write_failed_days >= 3;
const photosWaiting = state => Object.keys(state.drive_photo_queue || {}).length;

// The run's own time limit is a stop, never a finding about the file it met.
function runTimeEnded(error, ended) {
  for (let current = error, depth = 0; current && depth < 5; depth++, current = current.cause) {
    if (current.checkpointFailure || current.code === "source_ingest_lock_lost") return false;
    if (current.reason === "requestDeadline") return ended;
  }
  return false;
}

async function checkApprovedRoots({ drive, getToken, roots, checked, now, deadlineAt }) {
  while (checked < roots.length && now() < deadlineAt) {
    const batch = roots.slice(checked, checked + ROOT_BATCH_SIZE);
    const reads = await Promise.allSettled(batch.map(async id => {
      const root = await drive.getFileMetadata(getToken, id, { deadlineAt, now });
      if (typeof root?.id !== "string" || !root.id || (id !== "root" && root.id !== id) ||
          root.trashed === true || root.mimeType !== drive.FOLDER_MIME) {
        throw Object.assign(new Error("Check that each approved Google Drive folder still exists and is accessible."), { code: "CONFIG_INVALID" });
      }
    }));
    const expired = now() >= deadlineAt;
    const failed = reads.find(read => read.status === "rejected" &&
      !(expired && (read.reason?.reason === "requestDeadline" || ["AbortError", "TimeoutError"].includes(read.reason?.name))));
    if (failed) {
      const error = failed.reason;
      const quota = error.status === 429 || (error.status === 403 &&
        /rateLimitExceeded|quotaExceeded/i.test(error.reason || error.providerReason || ""));
      const issue_code = error.needsReauth || error.status === 401 ? "AUTH_EXPIRED"
        : quota ? "RATE_LIMITED"
        : error.status === 403 ? "REMOTE_PERMISSION_DENIED"
        : error.status === 404 ? "REMOTE_NOT_FOUND"
        : error.status >= 500 ? "REMOTE_UNAVAILABLE"
        : error.code === "CONFIG_INVALID" ? "CONFIG_INVALID" : "INGEST_FAILED";
      error.driveCause = { issue_code, stage: "approved_root", ...(Number.isInteger(error.status) ? { http_status: error.status } : {}) };
      if (issue_code === "REMOTE_PERMISSION_DENIED") {
        throw Object.assign(new Error(ROOT_PERMISSION_DENIED, { cause: error }), {
          driveCause: error.driveCause, status: error.status,
        });
      }
      throw error;
    }
    if (expired) break;
    checked += batch.length;
  }
  return checked;
}

// Closed admission codes from the paired writer. Never turn an arbitrary
// error string or an unknown retryable=false result into cursor settlement.
const ADMISSION_REASONS = Object.freeze({
  retained_prior_revision_limit: 'The accepted document exceeds the bounded revision snapshot limit; its text is retained. Owner-reviewed recovery is required.',
  retained_incoming_revision_limit: 'The replacement exceeds the bounded chunk limit; the accepted text is retained. Split the source document before retrying.',
  retained_document_retired: 'The accepted document is retired; owner-reviewed recovery is required before accepting a replacement.',
});

// Why the Brain did not save a file. Only these words, sizes and counts are
// kept. The Brain's own sentence can quote the document and is never stored.
const SAVE_FAILURES = [
  ['row_too_big', /SQLITE_TOOBIG|string or blob too big/i],
  ['better_copy_kept', /^(?:a reingest cannot |an existing provenance receipt cannot )/],
  ['duplicate_unverified', /^(?:Cannot verify duplicate promotion|Duplicate commit could not be verified)/],
  ['changed_meanwhile', /^(?:retained revision changed before checkpoint|ingest revision was superseded)/],
  ['stage_unverified', /^retained (?:snapshot read|stage readback) failed/],
  ['activation_unverified', /^retained revision (?:activation could not be verified|readback failed)|CHECK constraint failed: verified/],
  ['photo_unconfirmed', /^The original photo could not be confirmed/],
  ['reason_not_given', /^The document write failed; retry the same file identity/],
  ['database_error', /D1_ERROR|SQLITE_/],
];
export const saveFailureReason = ({ status, error }) => status === 'refused' ? 'refused' : typeof error !== 'string' || !error ? 'reason_not_given'
  : isD1TransientFaultBody(error) ? 'database_busy' : SAVE_FAILURES.find(([, words]) => words.test(error))?.[0] ?? 'other';
const DOCUMENT_SAVE_FAILURES = new Set(['row_too_big', 'better_copy_kept', 'duplicate_unverified', 'photo_unconfirmed']);
function saveFailure(rejected, parts) {
  // The largest failed part speaks for the file, because the database limits one row.
  const bytes = ({ item }) => Buffer.byteLength(String(item.envelope.content ?? ''));
  const largest = rejected.reduce((a, b) => bytes(b) > bytes(a) ? b : a);
  return { reason:saveFailureReason(largest.result), ...(Number.isInteger(largest.httpStatus) ? { http_status:largest.httpStatus } : {}),
    parts, failed_parts:rejected.length, part_bytes:bytes(largest) };
}

function partFailure(item, result) {
  const deterministic = Object.hasOwn(ADMISSION_REASONS, result.code) && result.retryable === false && result.retry_class === 'owner_recovery';
  return { source_id:item.envelope.source_id,
    code:deterministic ? result.code : 'ingest_write_failed', retryable:!deterministic,
    retry_class:deterministic ? 'owner_recovery' : 'retry',
    reason:deterministic ? ADMISSION_REASONS[result.code] : 'The document write failed; retry the same file identity. Accepted text is retained.' };
}

// Only shared access, transport/protocol uncertainty, lost ownership or an
// uncertain checkpoint can stop independent entry work. A held-item provider
// outage retains the R11 recovery rule: the feed is still independently tested.
function runWideFailure(error, recovery) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth++, current = current.cause) {
    if (current.checkpointFailure || current.driveRunWide || current.needsReauth ||
        current.system_evidence || current.code === 'source_ingest_lock_lost' ||
        current.code === 'NETWORK_UNREACHABLE' || [401, 403, 429].includes(current.status) ||
        ['tokenRefreshError', 'rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'].includes(current.reason)) return true;
    if (!recovery && (current.status === 0 || (current.status >= 500 && !current.driveItemFailure) ||
        ['networkError', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(current.reason || current.code) ||
        ['AbortError', 'TimeoutError'].includes(current.name))) return true;
  }
  return false;
}

function checkpointWriter(persist) {
  return () => {
    try { persist(); }
    catch (error) { throw Object.assign(error, { checkpointFailure:true }); }
  };
}

// Only closed reader decisions qualify. Generic extraction, access, and write
// gaps still need recovery, even when automatically retrying is unsafe.
const SET_ASIDE_CODES = Object.freeze({
  old_word_wait: "drive_file_old_word",
  old_word_unreadable: "drive_file_old_word",
  photo_page_limit: "drive_file_too_large",
  photo_too_large: "drive_file_too_large",
  photo_unreadable: "drive_file_no_text",
  photo_ocr_off: "drive_file_no_text",
  shortcut_not_followed: "drive_file_unsupported_type",
  unsupported_google_type: "drive_file_unsupported_type",
  unsupported_extension: "drive_file_unsupported_type",
  non_text_media: "drive_file_no_text",
  binary_content: "drive_file_no_text",
  download_limit: "drive_file_too_large",
  export_limit: "drive_file_too_large",
  quality_refused: "drive_file_low_quality",
});

function photoHeld(row) {
  return row?.code === "photo_scan_expired" && row.retryable === false && row.photo_scan_timeout === true &&
    row.version && row.name && Array.isArray(row.scan_days) && new Set(row.scan_days).size === 3;
}

const unreadHold = {code:"drive_read_exhausted", retryable:false,
  reason:"I could not read this file after three tries. Change it or ask me to try again."};

function setAsideReason(failure) {
  if (failure.code === unreadHold.code && failure.retryable === false && failure.version && failure.name)
    return "drive_file_unread";
  if (photoHeld(failure)) return "drive_file_photo_timeout";
  if (failure.retryable !== false) return null;
  if (oldWordName(failure.name) && ["unsupported_extension","download_limit","quality_refused"].includes(failure.code))
    return "drive_file_old_word";
  if (failure.code === "credential_refused" && failure.version) return "drive_file_credential_hold";
  if (driveScanOnly(failure) && (failure.version || failure.failure_class === "no_text_layer")) return "drive_file_no_text";
  return Object.hasOwn(SET_ASIDE_CODES, failure.code) ? SET_ASIDE_CODES[failure.code] : null;
}

const hasRetainedDriveCopy = (state, uid) => Boolean(state.done?.[uid] || state.drive_accepted_parts?.[uid] || state.drive_restore_pending?.[uid]);
const retainedSetAsideGap = (state, uid, failure) => Boolean(setAsideReason(failure) && hasRetainedDriveCopy(state, uid));

// A saved, settled reader decision is visible by name in the local list.
// Never turn an unacknowledged write, access failure or live retry into an
// exclusion. Keep a newly unreadable replacement visible as a gap this run.
function listedReason(state, uid, failure, startedAt) {
  if (failure.retryable !== false) return null;
  const reason = setAsideReason(failure);
  const retained = hasRetainedDriveCopy(state,uid) || state.drive_pending_removals?.[uid]?.stored_verified;
  if (reason && (!retained || photoHeld(failure) || failure.code === unreadHold.code)) return reason;
  if (!validDriveChangeId(failure.id) || !uid.endsWith(':'+failure.id) || !failure.name ||
      !failure.version || !(Date.parse(failure.observed_at) < startedAt)) return null;
  if (reason) return reason;
  if (['extraction_refused','parse'].includes(failure.code)) return 'drive_file_low_quality';
  return null;
}
const lastCheckStart = state => Date.parse(state.drive_incremental_last_run?.started_at);
const firstLoadPending = state => {
  const progress = driveFirstLoadProgress(state);
  return Boolean(progress && progress.complete < progress.total);
};
const firstLoadMessage = progress => progress &&
  `Drive first load ${progress.complete} of ${progress.total} approved folder selections checked (${progress.checked} entries checked).`;

function driveReceiptMetrics(state, complete = false) {
  const withheld_reasons = {};
  let docs_withheld = 0;
  let docs_refused = 0;
  let docs_failed = 0;
  for (const [uid, failure] of Object.entries(state.drive_failures || {})) {
    const reason = complete ? listedReason(state, uid, failure, lastCheckStart(state)) : setAsideReason(failure);
    if (reason) {
      withheld_reasons[reason] = (withheld_reasons[reason] || 0) + 1;
      docs_withheld++;
      // An unconfirmed or newly unreadable replacement is still a gap.
      // A settled exclusion remains in the local list and receipt tally.
      // A scanner refusal is already measured as refused in file-attention evidence.
      if (!complete && hasRetainedDriveCopy(state, uid) && failure.code !== "credential_refused") docs_failed++;
    } else if (failure.code === "credential_refused") docs_refused++;
    else if (!isOwnerReviewFailure(state, uid, failure)) docs_failed++;
  }
  const detail = providerSetAsideOwnerCopy({ docs_withheld, withheld_reasons });
  return {
    detail,
    counters: {
      docs_failed,
      docs_refused: docs_refused + docs_withheld,
      ...(docs_withheld && !docs_refused ? { refusal_reason: providerWithheldReason(withheld_reasons) } : {}),
    },
  };
}

export function driveIncrementalStatus(state = {}) {
  const entries = Object.values(state.drive_failures || {});
  const listed = (uid,failure) => state.drive_incremental_last_run?.complete
    ? listedReason(state,uid,failure,lastCheckStart(state))
    : setAsideReason(failure) && !retainedSetAsideGap(state,uid,failure);
  const decisions = Object.values(state.drive_pending_removals || {});
  const retainedReviews = decisions.filter(decision => decision?.reason === "legacy_owner_review").length;
  return {
    mode: "incremental_add_update_only",
    token_saved: Boolean(state.sync_token),
    last_successful_change_token_at: state.drive_change_token_at || null,
    change_feed_position: state.drive_change_feed_position || null,
    last_run: state.drive_incremental_last_run || null,
    first_load: driveFirstLoadProgress(state),
    pending_removals: decisions.filter(decision => decision?.reason !== 'legacy_owner_review' && !removalKept(decision)).length,
    retained_removals: decisions.filter(removalKept).length,
    retained_old_reviews: retainedReviews,
    failures: Object.entries(state.drive_failures || {}).filter(([uid,failure]) => !listed(uid,failure)).map(([,failure])=>failure),
    set_aside_items: Object.entries(state.drive_failures || {}).filter(([uid,failure]) => listed(uid,failure)).map(([,failure])=>failure),
    skipped_items: entries,
    old_word_unread: entries.filter(entry => oldWordName(entry.name)).length,
    error: state.drive_incremental_error || null,
    page_pending: Boolean(state.drive_change_page),
    recovery_pending: Object.keys(state.drive_restore_pending || {}).length,
    ...(photosWaiting(state) ? { photos_waiting: photosWaiting(state) } : {}),
    ...(state.drive_change_page?.newest_first ? { newest_first: { ...state.drive_change_page.newest_first,
      waiting: state.drive_change_page.changes.length - state.drive_change_page.offset } } : {}),
    failure_detail: driveFailureDetail(state, {feedCaughtUp:state.drive_incremental_last_run?.feed_caught_up,
      blocked:Boolean(state.drive_incremental_last_run?.progress_checked !== true || state.drive_change_page || state.drive_removal_recheck_error || driveRepairPending(state) || firstLoadPending(state))}),
    history_backfill_complete: Boolean(driveFirstLoadProgress(state) && !firstLoadPending(state)),
  };
}

const OUTSIDE_WATCHED_FOLDERS = "outside the watched folders";
const needsIdentityReview = failure => failure.code === "invalid_change_identity" && failure.id === null;
// Keep both records for recovery. The paired file-unavailable evidence describes the same
// owner decision and must not count as a second, operational failure.
function isOwnerReviewFailure(state, uid, failure) {
  const decision = state.drive_pending_removals?.[uid];
  return needsIdentityReview(failure) || pairedDriveRemovalFailure(decision, failure);
}

export function renderDriveIncrementalStatus(state, display = String) {
  const status = driveIncrementalStatus(state);
  const retainedOmissions = Object.entries(state.drive_failures || {}).filter(([uid,failure])=>retainedSetAsideGap(state,uid,failure)).length;
  const outsideScope = new Set([
    ...Object.keys(state.skipped || {}).filter(uid => state.skipped[uid] === OUTSIDE_WATCHED_FOLDERS),
    ...Object.keys(state.drive_pending_removals || {})
      .filter(uid => state.drive_pending_removals[uid].reason === "left_configured_roots"),
  ]).size;
  return [
    "Drive: incremental, add/update only",
    ...(state.drive_last_spend_hold ? [state.drive_last_spend_hold] : []),
    ...(status.first_load ? [firstLoadMessage(status.first_load)] : []),
    ...(status.last_run?.first_load_error ? [display(status.last_run.first_load_error)] : []),
    ...(status.last_run?.complete && !status.error && !firstLoadPending(state)
      ? [`Drive is up to date${status.pending_removals ? `, ${status.pending_removals} decisions waiting` : ""}.`]
      : []),
    `Last successful change-token time: ${status.last_successful_change_token_at || "never"}`,
    `Change feed position: ${status.change_feed_position || "unknown"}`,
    ...(status.newest_first ? [`Newest files first: ${status.newest_first.waiting} older changes still wait, back to ${status.newest_first.oldest_at || "an unknown time"}. The feed position moves only when all of them are settled.`] : []),
    ...(status.last_run?.storage_wait ? [storageLine(status.last_run.storage_wait)] : []),
    ...(status.last_run?.photos_off ? [`${status.last_run.photos_off} left out on purpose. ${PHOTOS_OFF_LINE}`] : []),
    ...(status.photos_waiting ? [`Photos waiting for their private text scan: ${status.photos_waiting}`] : []),
    `Last run: ${status.last_run?.created || 0} added, ${status.last_run?.updated || 0} updated; ${status.last_run?.feed_caught_up ? "change feed caught up" : "change feed incomplete or not yet checked"}; coverage ${status.last_run?.complete ? "checked for this window" : "incomplete"}`,
    ...(status.failure_detail.error_class === "file_attention" ? [
      driveFileAttentionPresentation(status.failure_detail, {error:"INGEST_FAILED",lane:"incremental",
        started_at:status.last_run?.completed_at,finished_at:status.last_run?.completed_at},
        Date.parse(status.last_run?.completed_at))?.reason,
    ].filter(Boolean) : []),
    `Pending owner removal decisions: ${status.pending_removals}`,
    ...(status.pending_removals ? ['Removal reviews hold only the affected copies. New and changed files continue; after 7 days the safe default for a waiting removal is KEEP. Document-family checks still need their exact readback.'] : []),
    ...(status.retained_removals ? [`${status.retained_removals} removal reviews resolved: kept after 7 days. Nothing was deleted. Retained copies may be older than the source.`] : []),
    ...Object.values(state.drive_pending_removals || {}).filter(removalKept)
      .map(decision => '  Kept saved copy: '+display(decision.name || decision.id)),
    ...(state.drive_repair ? [
      `Drive additions repair: ${state.drive_repair.phase === 'done' ? 'completed' : 'saved; the next daily refresh continues'}; ${state.drive_repair.scanned} entries checked, ${state.drive_repair.prepared} documents prepared, ${state.drive_repair.set_aside} files set aside.`,
      ...(state.drive_repair.selfcheck ? [`Repair answer check: ${state.drive_repair.selfcheck.passed ? 'completed' : 'pending; the next daily refresh retries it'}.`] : []),
    ] : []),
    ...(status.retained_old_reviews ? [`Retained old reviews: ${status.retained_old_reviews}`] : []),
    ...(outsideScope ? [`Skipped outside the watched folders: ${outsideScope}`] : []),
    `Failures: ${status.failures.length}`,
    ...(status.old_word_unread ? [oldWordCount(status.old_word_unread)] : []),
    ...(retainedOmissions ? [`${retainedOmissions} stored document(s) still use an older copy because the replacement could not be read. Save the replacement in a supported readable format so the next daily refresh can load it.`] : []),
    `Skipped items: ${status.skipped_items.length} (set-aside files, retries and owner reviews)`,
    ...(status.set_aside_items.length ? [driveReceiptMetrics(state,status.last_run?.complete).detail] : []),
    `Database recovery entries pending: ${status.recovery_pending}`,
    ...(status.error ? [`Last check error: ${display(status.error)}`] : []),
    ...(state.drive_removal_recheck_error ? [state.drive_removal_recheck_error] : []),
    ...(!status.error && status.last_run?.cause?.stage === "approved_root" ? [ROOT_VERIFICATION_TIMEOUT] : []),
    ...status.skipped_items.map((failure) => `  ${display(failure.name || failure.id)} [${display(failure.id)}]: ${display(failure.reason)} [${display(failure.code || 'file_failed')}; ${display(setAsideReason(failure) ? 'set aside' : failure.retry_class || (failure.retryable === false ? 'owner_recovery' : 'retry'))}${failure.version ? `; version ${display(failure.version)}` : '; version unavailable'}]${failure.prior_skip ? `; prior skip: ${display(failure.prior_skip.reason)} [${display(failure.prior_skip.code)}]` : ''}`),
    ...(status.history_backfill_complete ? [] : ["Historical backfill and semantic-index completion are not proven by this check."]),
  ].join("\n");
}

export async function runDriveIncremental({
  drive, getToken, state, save, checkpoint = save, sourceName, policy, policyFingerprint, processFile,
  now = Date.now, deadlineAt = Infinity, limits = {}, retryFailures = false, display = String,
  // How many files may wait for Google and the Brain at the same time, and
  // whether a long gap is worked from its newest change.
  concurrency = 1, newestFirst = false, photos = true, oldWord,
  requested = new Set(), onWindow, folderLoadCounts, folderLoadId, bootstrapLimit = 0, retryUnread = () => false, pictureCandidates = () => [],
  dailyRecent = false, daily = dailyRecent, driveTurn, priorTerminalToken, validateProgress = async () => true,
  // "Clean my Brain": true when the owner removed this file from the Brain.
  isOwnerRemoved = async () => false,
  // The same answer for up to 97 waiting files in one request.
  ownerRemovedAmong = null,
  readStoredFamilies, readStoredPage, firstLoadInventory, runStartedAt, storagePercent,
  // Waits for a new Brain that is still preparing its list of stored files.
  brainReady = { again: async () => false },
}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new TypeError("Drive concurrency must be from 1 through 8");
  if (!Number.isInteger(bootstrapLimit) || bootstrapLimit < 0 || bootstrapLimit > 3) throw new TypeError("Setup Drive sample must be bounded by three");
  const budget = { ...DRIVE_CHANGE_LIMITS, ...limits };
  for (const [key, value] of Object.entries(budget)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > DRIVE_CHANGE_LIMITS[key]) {
      throw new TypeError(`Drive ${key} must be bounded by ${DRIVE_CHANGE_LIMITS[key]}`);
    }
  }
  const started = now();
  runStartedAt ??= started;
  const timestamp = () => new Date(now()).toISOString();
  checkpoint = checkpointWriter(checkpoint);
  save = checkpointWriter(save);
  const runEnded = () => now() >= deadlineAt;
  state.done ||= {};
  state.skipped ||= {};
  state.drive_failures ||= {};
  state.drive_pending_removals ||= {};
  state.drive_restore_pending ||= {};
  // Old mass-removal reviews are retained as decisions. They cannot hold the
  // new feed, authorize a forget, or erase an accepted source version.
  if (!state.drive_incremental_started_at) {
    const legacy = new Set([
      ...Object.keys(state.removed || {}),
      ...(state.ingest_removal_plan?.targets || []),
      ...(state.drive_removal_review?.uids || []),
    ]);
    for (const uid of legacy) if (typeof uid === "string" && uid.startsWith(`${sourceName}:`)) {
      state.drive_pending_removals[uid] ||= { id: uid.slice(sourceName.length + 1), reason: "legacy_owner_review", observed_at: timestamp() };
    }
    state.drive_incremental_started_at = timestamp();
    save();
  }
  const result = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0, scanned: 0, skipped: 0,
    complete: false, seeded: false, pages: 0 };
  const leftOut = new Set();
  const leavePhotoOut = uid => {
    resolveUnreadInput(state, uid);
    delete state.skipped[uid];
    delete state.drive_failures[uid];
    if (!leftOut.has(uid)) result.skipped++;
    leftOut.add(uid);
    result.photos_off = leftOut.size;
  };
  if (!photos) {
    // A queued scan is already identified. Settle it before storage, daily
    // spend and retry holds, keeping every accepted version and family proof.
    for (const [uid, item] of Object.entries(state.drive_photo_queue || {})) {
      leavePhotoOut(uid);
      folderLoadCounts?.skipped(item.id, "photos_off", item.name);
      delete state.drive_photo_queue[uid];
    }
    if (state.drive_photo_hold_day) {
      delete state.drive_photo_hold_day;
      delete state.drive_last_spend_hold;
    }
    for (const [uid, failure] of Object.entries(state.drive_failures)) {
      if (state.drive_pending_removals[uid] || state.ingest_pending_families?.[uid] ||
          state.drive_restore_pending[uid] || needsIdentityReview(failure)) continue;
      let version;
      try { version = JSON.parse(failure.version); } catch { /* Legacy revision. */ }
      if (failure.photo_scan_timeout || failure.code?.startsWith("photo_") ||
          (Array.isArray(version) && isImageFile(version[2], version[3]))) leavePhotoOut(uid);
    }
    if (result.photos_off) save();
  }
  let windowDeadline = Math.min(deadlineAt, started + budget.timeBudgetMs);
  // A new command opens the checkpoint each minute. Only this source's
  // leased daily shares the attempts and the run of consecutive failures.
  const turn = daily ? driveTurn ?? { failed: new Set(), streak: 0 } : null;
  const outageLimit = 5;
  const outageCount = () => Math.max(turn.streak, turn.unsaved || 0);
  const stopped = () => Boolean(result.failure_streak);
  const observeFile = outcome => {
    if (!turn || stopped() || outcome?.deferred || outcome?.photoWaiting) return;
    // Keep the document queued. Its rejection says nothing about shared
    // availability, so it neither adds to nor clears either outage counter.
    if (outcome?.documentOnly) return;
    turn.streak = outcome?.retryable ? turn.streak + 1 : 0;
    // A file without text or one already stored asks for no save. It cannot
    // show that saving works, so it never ends a run of failed saves.
    if (outcome?.saved) turn.unsaved = 0;
    else if (outcome?.saveFailed) turn.unsaved = (turn.unsaved || 0) + 1;
    const streak = outageCount();
    if (streak >= outageLimit) result.failure_streak = streak;
  };
  const withinBudget = () => !stopped() && result.scanned < budget.maxFiles && now() < windowDeadline;
  // Side by side, a feed turn is bounded by its minute. One page of files that
  // are settled at a glance must not use the turn up. A caller's limit stays.
  const feedCap = (key, wide) => limits[key] ?? (concurrency > 1 ? wide : budget[key]);
  const feedLimit = { pageSize:feedCap("pageSize", 100), maxPages:feedCap("maxPages", 100), maxFiles:feedCap("maxFiles", 5000) };
  const withinFeedBudget = () => !stopped() && result.scanned < feedLimit.maxFiles && now() < windowDeadline;
  const firstChecked = driveFirstLoadProgress(state)?.checked || 0;
  const initialRestores = Object.keys(state.drive_restore_pending).length;
  const startOffset = state.drive_change_page?.offset || 0;
  let progressChecked = false;
  let feedStarted = false;
  let retriesDeferred = false;
  let repairAdvanced = false;
  let dailyWalkAdvanced = false;
  let quietList = false;
  let windowFailed = false;
  let changesScanned = 0;
  let continuingFailures = 0;
  let photoTimeouts = 0;
  const tryLast = uid => daily && !retryFailures && writeTriedLast(state.drive_failures[uid]);
  // The daily can start five times a day. A try the Brain stages but cannot
  // finish leaves its text in the database for good, so a file that failed on
  // three days gets one try a day.
  const failedToday = uid => Date.parse(state.drive_failures[uid]?.observed_at) >= Date.parse(timestamp().slice(0, 10));
  const failure = (file, reason, code = "file_failed", retryable = true, details = {}) => {
    const uid = details.key || `${sourceName}:${file.id}`;
    const previous = state.drive_failures[uid];
    const version = details.version || previous?.version || state.done[uid];
    // Only an actual photo scan, bound to this revision, can spend a day.
    // A legacy typed timeout proves one day. Generic transport errors prove none.
    let scanDays;
    if (details.photo_scan_timeout && details.version && file.name && code === "file_failed") {
      const prior = previous?.photo_scan_timeout && previous.version === version ? previous : null;
      const days = prior?.scan_days ?? (Number.isFinite(Date.parse(prior?.observed_at))
        ? [new Date(prior.observed_at).toISOString().slice(0,10)] : []);
      scanDays = [...new Set([...days, timestamp().slice(0,10)])].slice(-3);
      if (scanDays.length === 3) {
        code = "photo_scan_expired";
        reason = "This photo took too long to read on three days. Change it or ask me to try again.";
        retryable = false;
      }
    }
    // A transient retry must surface as retryable without destroying the
    // earlier unresolved version/reason. Keep one prior skip, never a chain.
    const priorSkip = retryable ? (previous?.retryable === false ? previous : previous?.prior_skip) : null;
    const known = !retryable && previous?.retryable === false && previous.code === code &&
      previous.version === version && previous.observed_at;
    const observed = known || timestamp();
    // Count distinct UTC days on this revision, just like the daily photo
    // budget. A legacy observation proves one day at most, never three.
    let writeDays = 1;
    const sameWrite = code === 'ingest_write_failed' && previous?.code === code && previous.version === version &&
      Number.isFinite(Date.parse(previous.observed_at));
    if (sameWrite) {
      const earlier = new Date(previous.observed_at).toISOString().slice(0, 10);
      const days = Number.isSafeInteger(previous.write_failed_days) ? previous.write_failed_days : 1;
      writeDays = Math.min(3, days + Number(observed.slice(0, 10) > earlier));
    }
    state.drive_failures[uid] = { id: file.id, name: display(file.name || file.id),
      ...(code === 'ingest_write_failed' ? { write_failed_days: writeDays } : {}),
      ...(code === 'ingest_write_failed' && details.save ? { save: { ...details.save,
        tries:sameWrite ? (previous.save?.tries || 1) + 1 : 1,
        first_failed_at:sameWrite ? previous.save?.first_failed_at || previous.observed_at : observed } } : {}),
      reason: display(reason), code, retryable, retry_class:retryable ? 'retry' : 'owner_recovery',
      version:version || null, version_basis:details.version ? 'observed' : previous?.version ? 'previous_failure' : state.done[uid] ? 'accepted' : 'unavailable',
      ...(priorSkip ? { prior_skip: { reason:priorSkip.reason, code:priorSkip.code, version:priorSkip.version,
        retry_class:priorSkip.retry_class, observed_at:priorSkip.observed_at,
        ...(priorSkip.parts ? { parts:priorSkip.parts } : {}) } } : {}),
      ...(details.parts ? { parts:details.parts } : {}),
      ...(["no_text_layer", "parse"].includes(details.failure_class) ? {failure_class:details.failure_class} : {}),
      ...(scanDays ? { scan_days:scanDays } : {}),
      ...(details.photo_scan_timeout === true ? { photo_scan_timeout:true } : {}), observed_at: observed };
    // Leave a permanent miss on the unread list. A reader upgrade must
    // not turn that decision into a perpetual recovery job.
    if (!retryable && restoringSheet(state, uid)) finishSheet(state, uid);
    // A rejected write is not an unreadable document. Only suppress the
    // read warning if every failure in this invocation was a retryable write.
    if (turn) turn.onlyWriteFailures = turn.onlyWriteFailures !== false && retryable && code === "ingest_write_failed";
    if (turn && retryable) {
      turn.failed.add(uid);
      continuingFailures++;
    }
    state.skipped[uid] = display(reason);
    if (code === "credential_refused") result.refused++;
    else if (!listedReason(state, uid, state.drive_failures[uid], runStartedAt)) result.failed++;
    if (!details.quiet) save();
  };
  const pending = (id, reason, name = null, repairObservation = false) => {
    const uid = `${sourceName}:${id}`;
    finishSheet(state, uid);
    state.drive_pending_removals[uid] = removalObservation(state.drive_pending_removals[uid],
      { id, reason, ...(name ? { name: display(name) } : {}),
        ...(repairObservation ? {repair_observation:true} : {}), observed_at: timestamp() });
  };
  const hasRetainedCopy = (uid) => Boolean(state.done[uid] || state.drive_accepted_parts?.[uid]);
  const settleOutsideScope = (id, uid, file) => {
    if (file.mimeType === drive.FOLDER_MIME) pending(id, 'folder_change_needs_descendant_review', file.name);
    else if (hasRetainedCopy(uid)) pending(id, "left_configured_roots", file.name);
    state.skipped[uid] = OUTSIDE_WATCHED_FOLDERS;
    result.skipped++;
    delete state.drive_failures[uid];
  };
  const exclusionChecks = new Set(state.drive_exclusion_checks);
  const metadata = new Map();
  // Identify a provider slot without retaining the malformed ID it carried.
  // A newest-first list moves entries, so there each one keeps its first slot.
  const changeKey = (page, index) => `${sourceName}-change:${createHash("sha256")
    .update(JSON.stringify(page.changes[index]?.slot || [page.token, index])).digest("hex")}`;
  // This is the ONE entry boundary, shared by saved-page work and fair
  // retries. Every delegated step and synchronous decision lives inside it.
  // Feed settlement follows only a successful result or a durable visible gap.
  const settle = async (change, { recovery = false, repair = false, firstLoad = false, photo = false, wordTurn = false, deadlineAt, page, index, admitWrite, onAccepted, ownerRemoved = isOwnerRemoved } = {}) => {
    const id = change.fileId, uid = `${sourceName}:${id}`;
    let file = change.file, version, folder = '', metadataRead = false, written = false;
    // While sharing the daily with an unfinished walk, repair must not spend
    // five provider attempts past its minute on one held identity.
    const boundedRepair = daily && repair && !firstLoad && firstLoadPending(state);
    const opts = firstLoad ? {deadlineAt,now} : boundedRepair ? {deadlineAt:windowDeadline,now} : wordTurn ? {requestTimeoutMs:10000, attempts:1} : undefined;
    result.scanned++;
    if (!recovery) changesScanned++;
    try {
      // Replayed item work invalidates any earlier post-write scope proof.
      if (!firstLoad && state.drive_change_page?.root_verification) {
        delete state.drive_change_page.root_verification;
        save();
      }
      metadata.delete(id);
      if (metadata.get("root")?.id === id) metadata.delete("root");
      if (change.identityFailure) {
        failure({ id, name: id || "Unidentified Drive change" }, change.identityFailure,
          "invalid_change_identity", false, { key: id === null ? changeKey(page, index) : uid });
        result.skipped++;
        return;
      }
      if (change.removed === true || file?.trashed === true) {
        if (!firstLoad) {
          pending(id, change.removed ? "removed_or_access_lost" : "trashed", file?.name);
          delete state.drive_failures[uid];
        }
        return;
      }
      // A page snapshot can cheaply exclude an unseen file, but never admit
      // content or make a decision about a retained copy.
      // A kind that can never hold text is settled here too: with nothing stored
      // and nothing held for it, there is no content to admit and no copy to judge.
      const kindSettles = (!recovery || firstLoad) && neverHoldsText(file) && !hasRetainedCopy(uid) &&
        !state.drive_restore_pending[uid] && !state.drive_pending_removals[uid] && !state.ingest_pending_families?.[uid];
      let listedScope = null;
      if ((!firstLoad || kindSettles) && !hasRetainedCopy(uid) && Array.isArray(file?.parents) && file.parents.every(validDriveChangeId)) {
        let scope;
        try { scope = await drive.changeScope(getToken, file, { ...policy, metadata, ...(opts ? { opts } : {}) }); }
        catch { /* Let the current metadata path determine the durable outcome. */ }
        if (!firstLoad && scope?.inScope === false && !scope.unresolved) {
          settleOutsideScope(id, uid, file);
          return { quiet: true };
        }
        if (kindSettles && scope?.inScope === true && !scope.unresolved) listedScope = scope;
      }
      // Admission and retained-copy decisions still use current file metadata.
      if (!listedScope) file = await drive.getFileMetadata(getToken, id, opts);
      metadataRead = true;
      if (file?.id !== id || (file.trashed !== true &&
          file.parents != null && !Array.isArray(file.parents))) {
        throw new Error("Drive current file metadata is incomplete or mismatched");
      }
      if (exclusionChecks.has(id) && file.mimeType === drive.FOLDER_MIME) {
        // An excluded folder changes its descendants as well. Recheck their
        // scope through the existing bounded held-family and folder walks.
        requestDriveRepair(state, policyFingerprint);
      }
      if (file.trashed === true) {
        if (!firstLoad) { pending(id, "trashed", file.name); delete state.drive_failures[uid]; }
        return;
      }
      const scope = listedScope || await drive.changeScope(getToken, file, { ...policy, metadata, opts });
      if (scope.unresolved) {
        if (firstLoad && file.mimeType === drive.FOLDER_MIME) {
          throw Object.assign(new Error('A Drive first-load folder scope could not be proved.'), {
            driveRunWide:true, driveFailure:{code:'first_load_folder_scope',reason:scope.unresolved.reason},
          });
        }
        failure(file, scope.unresolved.reason, scope.unresolved.code, false,
          { version: drive.driveVersion(file, '') });
        result.skipped++;
        return;
      }
      if (!scope.inScope) {
        if (!firstLoad) settleOutsideScope(id, uid, file);
        return;
      }
      if (!photos && triage(file, { photos }).skipCode === "photos_off") {
        if (scope.rootIds?.includes(folderLoadId)) folderLoadCounts?.skipped(id, "photos_off", file.name);
        leavePhotoOut(uid);
        return { quiet: true };
      }
      const priorDecision = state.drive_pending_removals[uid];

      if (scope.parentId !== undefined && file.parents.length > 1) {
        file = { ...file, parents: [scope.parentId], scope_parent_id: scope.parentId };
      }
      folder = drive.folderPathFor(file, scope.folders);
      const counts = scope.rootIds?.includes(folderLoadId) ? folderLoadCounts : null;
      const ancestorExcluded = scope.excludedAncestor || Object.entries(scope.folders || {}).some(([parentId, parent]) =>
        drive.exclusionReason({ ...parent, id: parentId }, drive.folderPathFor(parent, scope.folders), policy));
      const excluded = drive.exclusionReason(file, folder, policy) || (ancestorExcluded && "excluded folder");
      if (excluded) {
        if (file.mimeType !== drive.FOLDER_MIME) counts?.skipped(id,"source_policy",file.name);
        delete state.drive_accepted_parts?.[uid];
        delete state.drive_scanned_versions?.[uid];
        if (!firstLoad && (!priorDecision || priorDecision.reason === "source_policy")) {
          pending(id, "source_policy", file.name, repair);
          if (file.mimeType !== drive.FOLDER_MIME && policy.excludeFileIds?.includes(id))
            state.drive_pending_removals[uid] = {...state.drive_pending_removals[uid], exact_file_exclusion:true};
          delete state.drive_restore_pending[uid];
        }
        state.skipped[uid] = display(excluded); delete state.drive_failures[uid]; result.skipped++;
        return {descend:false};
      }
      if (!firstLoad && priorDecision?.reason !== "replacement_family_needs_review") delete state.drive_pending_removals[uid];
      if (file.mimeType === drive.FOLDER_MIME) {
        if (!repair) pending(id, "folder_change_needs_descendant_review", file.name);
        if (firstLoad && state.drive_failures[uid]?.code === 'first_load_folder_scope') {
          delete state.drive_failures[uid];
          delete state.skipped[uid];
        }
        return firstLoad ? {descend:true} : undefined;
      }
      // The owner removed this file with Clean my Brain: a later edit does not
      // bring it back. Settled like a policy skip: not downloaded, not a retry,
      // not a removal decision (it is already gone), and the feed moves on.
      // A kind without text is never downloaded or stored, so it needs no answer.
      if (!listedScope && await ownerRemoved(uid)) {
        finishSheet(state, uid);
        counts?.skipped(id,"owner_removed",file.name);
        state.skipped[uid] = display("you removed this item with Clean my Brain (OWNER_REMOVED)");
        delete state.drive_failures[uid];
        result.skipped++;
        return;
      }
      // A walk or a repeated feed event may name an old retry. Check the
      // current revision first so changed content gets its normal turn.
      if ((!recovery || repair) && tryLast(uid) && state.drive_failures[uid].version === drive.driveVersion(file, folder))
        return { deferred: true };
      const outcome = await processFile({ ...file, scope_root_ids: scope.rootIds }, folder, tally => {
        written = true;
        for (const key of ["created", "updated", "unchanged", "refused"]) result[key] += tally[key] || 0;
      }, opts, { windowDeadline, wordTurn, admitWrite, onAccepted, quiet:Boolean(listedScope), photoLater:!photo && (!recovery || firstLoad || Boolean(state.drive_failures[uid]?.retryable)) });
      if (outcome.postponed || outcome.held) return outcome;
      if (outcome.photoWaiting) {
        // Its change is settled by this saved place in the photo queue, which
        // holds back "up to date" until the photo itself has a result.
        (state.drive_photo_queue ||= {})[uid] = { id, name:display(file.name), version:outcome.version,
          changed_at:changeTime(change) || changeTime({ time:file.modifiedTime }), queued_at:timestamp() };
        return { photoWaiting: true };
      }
      if (outcome.familyReview) pending(id, "replacement_family_needs_review", file.name);
      else if (outcome.familyVerified && state.drive_pending_removals[uid]?.reason === 'replacement_family_needs_review') {
        delete state.drive_pending_removals[uid];
      }
      if (outcome.skip) {
        counts?.skipped(id,outcome.skip.code,file.name);
        failure(file, outcome.skip.reason, outcome.skip.code, outcome.skip.retryable === true,
          { version:outcome.version || drive.driveVersion(file, folder), parts:outcome.skip.parts, failure_class:outcome.skip.failure_class, quiet:Boolean(listedScope) });
        result.skipped++;
        if (outcome.skip.retryable === true) state.drive_retry_feed_pending = true;
        return { retryable: outcome.skip.retryable, saveFailed: isWriteRetry(state.drive_failures[uid]), setAside: Boolean(setAsideReason(state.drive_failures[uid])), quiet: Boolean(listedScope) };
      }
      if (outcome.created || outcome.updated) counts?.accepted(id,outcome.readKind);
      if (!written) for (const key of ["created", "updated", "unchanged", "refused"]) result[key] += outcome[key] || 0;
      delete state.drive_failures[uid];
      delete state.skipped[uid];
      delete state.drive_restore_pending[uid];
      return { prepared: true, saved: Boolean(outcome.created || outcome.updated) };
    } catch (error) {
      // A definitive per-page OCR reply can arrive after the walk deadline.
      // Save the retry before moving the offset, even in that case.
      // A scan that gave no answer in its minute is that photo's retry as well.
      const photoOcrOnly = (error.code === 'owner_upload_ocr_unavailable' && error.status === 502) ||
        (error.code === 'owner_upload_ocr_retry_later' && error.status === 425) || error.photo_scan_timeout === true;
      // A timed-out Brain readback must keep the item retryable even after the first-load budget expires.
      if (error.code === 'storage_full' || error.llm_cap_exceeded || error.checkpointFailure || error.code === 'source_ingest_lock_lost' ||
          !photoOcrOnly && !error.driveRequestTimeout && !(daily && error.driveFailure?.retryable) &&
          firstLoad && (error.reason === 'requestDeadline' || now() >= deadlineAt)) throw error;
      // The run ran out of its own time inside this file. Nothing is known
      // against the file, so record nothing and leave its place in the feed.
      if (!firstLoad && runTimeEnded(error, runEnded() || boundedRepair && now() >= windowDeadline))
        throw Object.assign(new Error("The time for this Drive run ended."), { driveTimeEnded:true, cause:error });
      const permanent = drive.isPermanentFileFailure(error);
      if (permanent && !firstLoad) {
        pending(id, "removed_or_access_lost", file?.name);
        // Persist the KEEP review and retired restore together in the failure checkpoint.
        delete state.drive_restore_pending[uid];
      }
      // A failure in version calculation must not defeat the failure recorder.
      // Accepted-version fallback is marked when current metadata is unavailable.
      try { if (metadataRead) version = drive.driveVersion(file, folder); } catch { /* prior accepted version remains evidence */ }
      const held = error.photo_scan_timeout === true ? { code:"file_failed", retryable:true, photo_scan_timeout:true,
        reason:"The private photo scan gave no answer in its time. This photo is tried again later." } : error.driveFailure;
      failure({ ...(file || change.file), id }, held?.reason || error.message || "Drive file processing failed",
        permanent ? 'file_unavailable' : held?.code, permanent ? false : held?.retryable ?? true,
        { version, ...held });
      // One photo's failed or held private OCR call (HTTP 502 or 425) is about that
      // page, not the run. Keep it as a visible retry and let the walk and feed go on.
      if (photoOcrOnly && !turn) continuingFailures++;
      photoTimeouts = error.photo_scan_timeout === true ? photoTimeouts + 1 : photoTimeouts;
      if (!permanent && !photoOcrOnly && runWideFailure(error, recovery)) throw error;
      result.skipped++;
      state.drive_retry_feed_pending = true;
      return { retryable: state.drive_failures[uid]?.retryable, saveFailed: isWriteRetry(state.drive_failures[uid]),
        documentOnly: photoOcrOnly || held?.documentOnly === true };
    }
  };
  // A photo leaves the queue only after its own result is recorded. A stop in
  // between leaves it in both places, and the scan is simply asked for again.
  const process = async (change, options) => {
    const uid = `${sourceName}:${change.fileId}`;
    // The feed, a walk and recovery can all see the same identity. Its
    // durable gap owns the next try. Still record a later removal or bad ID.
    if (turn?.failed.has(uid) && state.drive_failures[uid]?.retryable &&
        !change.removed && !change.file?.trashed && !change.identityFailure) return { deferred: true };
    const outcome = await settle(change, options);
    if (outcome?.postponed) return outcome;
    if (!options?.firstLoad && !outcome?.deferred && !outcome?.retryable && !change.identityFailure &&
        exclusionChecks.delete(change.fileId)) {
      state.drive_exclusion_checks = [...exclusionChecks];
      save();
    }
    // Background retries are a biased sample of known bad files. Only fresh
    // work drives the outage stop. Concurrent changes are counted at commit.
    if (options?.firstLoad || options?.repair) observeFile(outcome);
    // A background retry that was saved does prove that the Brain takes writes.
    else if (turn && options?.recovery && outcome?.saved) turn.unsaved = 0;
    if (!outcome?.photoWaiting && state.drive_photo_queue?.[uid]) {
      delete state.drive_photo_queue[uid];
      save();
    }
    if (turn && options?.repair && outcome?.retryable && change.file?.mimeType === drive.FOLDER_MIME) return { ...outcome, deferred: true };
    return outcome;
  };
  // Lost ownership and a failed save outrank whatever else went wrong meanwhile.
  const worst = errors => errors.find(error => error.code === "source_ingest_lock_lost") ||
    errors.find(error => error.checkpointFailure) || errors.find(error => error.code === 'storage_full') || errors[0];
  /** Bounded side-by-side work. The first failure stops admission; work that
   * already started records its own result before the failure is reported. */
  const together = async (items, width, admit, work) => {
    const active = new Set(), errors = [];
    for (const item of items) {
      while (active.size >= width) await Promise.race(active);
      if (errors.length || !admit()) break;
      const job = (async () => work(item))().catch(error => { errors.push(error); }).finally(() => active.delete(job));
      active.add(job);
    }
    await Promise.all(active);
    if (errors.length) throw worst(errors);
  };
  /**
   * Settle one saved page. Several changes may wait for their own requests at
   * the same time, each through the one entry boundary above. Two rules keep
   * the feed exact: the same file is never in flight twice, and the saved
   * offset moves only over changes that are settled together with everything
   * before them. Files finished ahead of the offset keep their saved proof, so
   * a stop costs a check of each and never a second write. A copy of a file in
   * flight waits as well: the Brain keeps one text for both, and it can only
   * recognize the second when the first is stored.
   */
  const settleChanges = async page => {
    const finished = new Map(), active = new Map(), errors = [];
    let next = page.offset, unsaved = false;
    const commit = () => {
      const offset = page.offset, position = state.drive_change_feed_position;
      while (finished.has(page.offset)) {
        // A fast rejection can arrive before many earlier successes.
        observeFile(finished.get(page.offset));
        finished.delete(page.offset);
        // While a gap is worked newest first, the position stays at its old end.
        const time = page.newest_first ? null : changeTime(page.changes[page.offset]);
        if (time) state.drive_change_feed_position = time;
        page.offset++;
      }
      if (page.offset === offset) return;
      try { save(); }
      catch (error) {
        page.offset = offset;
        if (position === undefined) delete state.drive_change_feed_position;
        else state.drive_change_feed_position = position;
        throw error;
      }
    };
    const guarded = step => { try { step(); } catch (error) { errors.push(error); } };
    // One read of the owner's removal ledger answers for a whole group.
    const ledger = new Map();
    const ownerRemoved = index => async uid => {
      if (!ownerRemovedAmong) return isOwnerRemoved(uid);
      const group = Math.floor(index / 97);
      if (!ledger.has(group)) ledger.set(group, ownerRemovedAmong([...new Set(page.changes.slice(group * 97, group * 97 + 97)
        .filter(change => change.fileId !== null && change.removed !== true).map(change => `${sourceName}:${change.fileId}`))]));
      return (await ledger.get(group)).has(uid);
    };
    // Keep the normal read pipeline. A change can prepare while earlier
    // writes settle, but must not post past a possible fifth failure.
    const waitingWrites = new Map();
    const acceptedWrites = new Set(); // Only for admission. Settlement still needs exact readback.
    const canPost = index => {
      let possible = outageCount();
      for (let i = page.offset; i < index; i++) {
        const outcome = finished.get(i);
        if (outcome?.saved || !finished.has(i) && acceptedWrites.has(i)) possible = 0;
        else if (!finished.has(i) || outcome?.retryable && !outcome.documentOnly) possible++;
      }
      return possible < outageLimit;
    };
    const admitWrite = index => () => {
      if (stopped() || errors.length) return false;
      if (canPost(index)) return true;
      return new Promise(resolve => waitingWrites.set(index, resolve));
    };
    const resumeWrites = () => {
      for (const [index, resume] of waitingWrites) {
        if (!stopped() && !errors.length && !canPost(index)) continue;
        waitingWrites.delete(index);
        resume(!stopped() && !errors.length);
      }
    };
    const begin = index => {
      if (state.drive_retry_feed_pending !== false) {
        state.drive_retry_feed_pending = false;
        save();
      }
      const change = page.changes[index];
      const job = process(change, { page, index, ownerRemoved:ownerRemoved(index), admitWrite:turn && admitWrite(index),
        onAccepted:turn && (() => { acceptedWrites.add(index); resumeWrites(); }) })
        .then(outcome => {
          if (outcome?.postponed) return; // The unattempted suffix stays on the saved page.
          finished.set(index, outcome);
          if (!outcome?.quiet) unsaved = true;
        }, error => { errors.push(error); })
        .finally(() => active.delete(job));
      active.set(job, change);
    };
    const sameFile = (a, b) => a.fileId !== null && a.fileId === b.fileId ||
      Boolean(a.file?.md5Checksum) && a.file.md5Checksum === b.file?.md5Checksum;
    const waiting = () => next < page.changes.length && next - page.offset < LOOK_AHEAD && active.size < concurrency &&
      ![...active.values()].some(change => sameFile(change, page.changes[next]));
    for (;;) {
      while (!errors.length && waiting() && withinFeedBudget()) guarded(() => begin(next++));
      if (!active.size) break;
      if (errors.length) resumeWrites();
      await Promise.race(active.keys());
      // Changes settled at a glance share the next save. They cost no request,
      // so there is nothing to lose in between. A long row of them still has to
      // move the offset, or the look-ahead would end the window.
      const waitingForProof = waitingWrites.size || turn && next - page.offset >= outageLimit && finished.has(page.offset);
      if (!errors.length && (unsaved || concurrency === 1 || waitingForProof || next - page.offset >= LOOK_AHEAD)) {
        unsaved = false;
        guarded(commit);
      }
      resumeWrites();
    }
    if (!errors.some(error => error.checkpointFailure || error.code === "source_ingest_lock_lost")) guarded(commit);
    if (errors.length) throw worst(errors);
  };
  /**
   * Work a long gap from its newest change. Only the LIST is read ahead. The
   * saved token stays at the old end of the gap and every listed change keeps a
   * place in one saved page, so the gap closes by the same rule as any page:
   * when each change in it is settled. Google lists changes oldest first; a
   * file listed twice is read once, at its newest event, in its current form.
   */
  const listNewestFirst = async page => {
    const gap = page.newest_first, waiting = page.changes.slice(page.offset);
    // A daily can run out of time even on one short page. Use the same
    // saved checkpoint and latest-event deduplication for that page.
    const dailyList = daily && (!page.terminal || waiting.length > 1);
    if (!gap && !dailyList && (page.terminal || !(now() - Date.parse(waiting.map(changeTime).find(Boolean)) > NEWEST_FIRST_AGE_MS))) return;
    const newer = [], asked = new Set([page.token]);
    let { nextToken, terminal } = page, pages = 0;
    try {
      do {
        if (terminal && !gap) break;
        const token = nextToken;
        if (asked.has(token)) throw new Error("Drive repeated a change page token");
        asked.add(token);
        const listed = await drive.listChangePage(getToken, token, { pageSize:NEWEST_FIRST_LIST.pageSize, deadlineAt:windowDeadline, now });
        listed.changes.forEach((change, index) => newer.push(change.fileId === null ? { ...change, slot:[token, index] } : change));
        nextToken = listed.nextToken; terminal = listed.terminal;
      } while (!terminal && ++pages < NEWEST_FIRST_LIST.pages && waiting.length + newer.length < NEWEST_FIRST_LIST.changes && now() < windowDeadline);
    } catch (error) {
      // Each page read so far is whole. Keep those and go on in the next window.
      if (error.reason !== "requestDeadline" && now() < windowDeadline) throw error;
    }
    const slim = change => ({ fileId:change.fileId, ...(change.removed === true ? { removed:true } : {}),
      ...(changeTime(change) ? { time:change.time } : {}), ...(change.slot ? { slot:change.slot } : {}),
      ...(change.identityFailure ? { identityFailure:change.identityFailure } : {}),
      ...(change.file ? { file:Object.fromEntries(["id", "name", "mimeType", "size", "md5Checksum", "modifiedTime", "parents", "trashed"]
        .filter(key => change.file[key] !== undefined).map(key => [key, change.file[key]])) } : {}) });
    const placed = page.changes.map((change, index) => change.fileId === null && !change.slot
      ? { ...change, slot:[page.token, index] } : change);
    const older = placed.slice(page.offset);
    const seen = new Set();
    const list = [...newer.reverse(), ...(gap ? older : older.reverse())].filter(change => {
      // An event without its file data cannot stand in for an older whole one.
      if (change.fileId === null || change.identityFailure) return true;
      if (seen.has(change.fileId)) return false;
      return seen.add(change.fileId);
    });
    const times = [gap?.newest_at, gap?.oldest_at, ...list.map(changeTime)].filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
    const settled = placed.slice(0, page.offset).map(({ fileId, removed, slot }) => ({ fileId, ...(removed === true ? { removed } : {}), ...(slot ? { slot } : {}) }));
    const before = { ...page };
    Object.assign(page, { changes:[...settled, ...list.map(slim)], nextToken, terminal,
      newest_first:{ oldest_at:times[0] || null, newest_at:times.at(-1) || null, listed:(gap?.listed || 0) + list.length - (gap ? waiting.length : 0) } });
    if (gap && !newer.length && page.nextToken === before.nextToken && page.terminal === before.terminal) { Object.assign(page, before); return; }
    // The turn that lists the gap is the first of its feed turns.
    const turn = state.drive_history_turn;
    if (!gap && turn === true) { state.drive_history_turn = false; state.drive_feed_turns = 1; }
    try { save(); }
    catch (error) {
      if (!gap) { delete page.newest_first; delete state.drive_feed_turns; state.drive_history_turn = turn; }
      Object.assign(page, before);
      throw error;
    }
  };
  const checkedDecisions = new Set();
  const recheckDecisions = async () => {
    try {
      const checked = await reconcileDriveRemovalDecisions({state,sourceName,policyFingerprint,readStoredFamilies,save,
        checked:checkedDecisions,expired:()=>now() >= windowDeadline});
      if (checked || pendingDriveDecisionChecks(state,sourceName).size === 0) delete state.drive_removal_recheck_error;
    } catch (error) {
      if (runWideFailure(error, false)) throw error;
      state.drive_removal_recheck_error = 'Stored Drive decisions could not be verified; they were retained for the next daily run.';
      save();
    }
  };
  // KEEP proves a decision about one retained copy. It can settle with no
  // paired failure and never settles a different failure on that same file.
  const settledRemoval = uid => {
    const decision = state.drive_pending_removals[uid];
    return removalKept(decision) && validDriveChangeId(decision.id) && uid === `${sourceName}:${decision.id}` &&
      // A standalone decision must be identifiable in the local list.
      // An older paired removal still has its exact unavailable-file record.
      (pairedDriveRemovalFailure(decision, state.drive_failures[uid]) ||
        typeof decision.name === 'string' && /\S/u.test(decision.name)) &&
      (decision.stored_verified === true || hasRetainedCopy(uid)) &&
      !state.drive_removal_recheck_error && Object.keys(state.ingest_pending_families || {}).length === 0;
  };
  const listed = (uid,failure) => uid === `${sourceName}:${failure.id}` &&
    listedReason(state, uid, failure, runStartedAt);
  const settledFiles = () => {
    let exceptions = 0;
    for (const [uid,failure] of Object.entries(state.drive_failures)) {
      if (settledRemoval(uid) && pairedDriveRemovalFailure(state.drive_pending_removals[uid],failure)) continue;
      if (!listed(uid,failure)) return false;
      if (!setAsideReason(failure) || retainedSetAsideGap(state,uid,failure)) exceptions++;
    }
    return exceptions <= SMALL_SET_ASIDE_LIMIT;
  };
  const canComplete = () => !exclusionChecks.size && progressChecked && Object.keys(state.drive_restore_pending).length === 0 && !photosWaiting(state) &&
    !driveRepairPending(state) && !firstLoadPending(state) && settledFiles() &&
    Object.entries(state.drive_pending_removals).every(([uid, decision]) =>
      decision?.reason === 'legacy_owner_review' || settledRemoval(uid));
  try {
    settleWaitingRemovals({decisions:state.drive_pending_removals,sourceName,now:now(),save});
    const canWalk = typeof drive.listFolderPage === 'function' && typeof firstLoadInventory === 'function';
    if (canWalk) syncDriveFirstLoad(state,policy,save);
    const firstLoad = async (maxFiles, end) => {
      if (!canWalk || !firstLoadPending(state) || storageWait(storagePercent,"first")) return;
      // Compare the same selection after policy sync. A page fetch at offset
      // zero earns no turn. An empty page, a shallow skip or a finished root can.
      const root = state.drive_first_load.find(root => root.walk);
      const position = () => root.walk && `${driveRepairPosition(root.walk)}:${root.walk.page?.offset ?? 0}`;
      const beforeWalk = daily && position();
      const inventory = async (...args) => {
        try { return await firstLoadInventory(...args); }
        catch (error) {
          // The inventory timer is capped by this walk's deadline. HTTP wraps
          // TimeoutError. A committed write and saved retry can yield too.
          // Early timeouts and walks with only failures still stop here.
          if (error.code === 'NETWORK_UNREACHABLE' && error.transport === 'timeout' && error.retryable === true &&
              now() >= end && (daily || !result.refused) && driveFirstLoadProgress(state).checked > firstChecked &&
              (!result.failed || daily && result.failed === continuingFailures && result.created + result.updated > 0))
            error.reason = 'requestDeadline';
          throw error;
        }
      };
      try {
        for (;;) {
          try {
            await runDriveFirstLoad({drive,getToken,state,sourceName,policy,process,readStoredFamilies:inventory,save,now,
              deadlineAt:end,maxFiles,maxPages:budget.maxPages,stopped,
              // Only when this window's change list was read to its end and was empty:
              // then stored files and folder pages may pass beyond the ordinary limits.
              wide:quietList && concurrency > 1 && limits.maxFiles === undefined && limits.maxPages === undefined});
            break;
          } catch (error) {
            // The listed page is saved. Waiting for a new Brain is not work, so
            // this window gets the same time back, up to the end of the run.
            const before = now();
            if (!await brainReady.again(error, deadlineAt)) throw error;
            const waited = now() - before;
            end = Math.min(deadlineAt, end + waited);
            windowDeadline = Math.min(deadlineAt, windowDeadline + waited);
          }
        }
      } catch (error) {
        if (brainReady.ended && error.reason === 'requestDeadline') result.brain_getting_ready = true;
        if (error.reason === 'requestDeadline' || now() >= end && ['AbortError','TimeoutError'].includes(error.name)) return;
        if (daily && (error.needsReauth || [401, 403, 429].includes(error.status) || error.driveRunWide)) throw error;
        if (error.code === 'storage_full' || error.driveRequestTimeout || error.llm_cap_exceeded || error.checkpointFailure || error.code === 'source_ingest_lock_lost' || result.seeded) throw error;
        result.first_load_error = display(error.message || 'Drive could not finish checking an approved folder.');
      } finally {
        if (daily) dailyWalkAdvanced = position() !== beforeWalk;
      }
    };
    if (!state.sync_token) {
      // Capture the feed before listing so changes during the walk replay.
      state.sync_token = await drive.startPageToken(getToken, canWalk ? {deadlineAt:windowDeadline,now} : undefined);
      state.drive_change_token_at = timestamp();
      result.seeded = true;
      save();
      // Once seeded, a daily must check changes before spending time on the walk.
      if (dailyRecent && !bootstrapLimit && firstLoadPending(state)) return result;
      if (canWalk) {
        await firstLoad(bootstrapLimit || Math.max(1,Math.floor(budget.maxFiles / 2)), windowDeadline);
      } else if (bootstrapLimit && !storageWait(storagePercent,"first")) {
        // A Setup-only sample, never a mirror walk or removal baseline. The
        // token is saved BEFORE sampling, so edits during the sample replay.
        // Reuse current metadata, scope, exclusion, owner-removal and scanner
        // admission; never trust preview metadata to authorize a write.
        for await (const file of drive.listRootedFilesPreview(getToken, {
          rootFolderIds:policy.rootFolderIds, includeMyDriveRootFiles:policy.includeMyDriveRootFiles,
          limit:100, maxPages:3, maxFolders:3,
        })) {
          if (!withinBudget() || result.scanned >= bootstrapLimit) break;
          if (file.mimeType === drive.FOLDER_MIME) continue;
          await process({fileId:file.id,file});
        }
      }
      return result;
    }
    if (bootstrapLimit) return result;
    feedStarted = true;
    // A request can retry several times. Bound the entire daily list by the
    // window, including backoff. No reply means the saved token stays put.
    const listPage = async (pageSize, bounded = daily) => {
      try {
        const listed = await drive.listChangePage(getToken, state.sync_token,
          { pageSize, ...(bounded ? { deadlineAt: windowDeadline, now } : {}) });
        delete state.drive_list_unanswered;
        return listed;
      } catch (error) {
        // One slow minute is no outage. A second one in a row without an answer
        // is: otherwise Drive would be "still loading" for as long as it lasts.
        if (daily && error.reason === "requestDeadline" && now() >= windowDeadline && !state.drive_list_unanswered &&
            !error.checkpointFailure && error.code !== "source_ingest_lock_lost") {
          state.drive_list_unanswered = true;
          throw Object.assign(new Error("Drive change listing reached the window deadline."), { driveTimeEnded: true, cause: error });
        }
        throw error;
      }
    };
    // Proof and removal inventory can spend the whole window, even with
    // retries disabled. Give every daily its changes turn before those reads.
    let feedFirst = dailyRecent;
    let walkStart = started;
    if (feedFirst) result.recent_pass = true;
    if (!feedFirst && canWalk && (firstLoadPending(state) || priorTerminalToken !== state.sync_token) && withinBudget()) {
      // A saved, covered page anchors this new work to the existing feed.
      // An expired or malformed feed must still go through reviewed recovery.
      const prior = state.drive_change_page;
      if (!prior) {
        if (requested.has(state.sync_token)) throw new Error("Drive repeated a change page token");
        const observed = await listPage(budget.pageSize, true);
        const page = {token:state.sync_token,...observed,offset:0};
        if (!validChangeCheckpoint(page,state.sync_token)) throw new Error("Drive saved page checkpoint is invalid; preserve it for review");
        state.drive_change_page = page;
        save();
      } else if (!validChangeCheckpoint(prior,state.sync_token)) {
        throw new Error("Drive saved page checkpoint is invalid; preserve it for review");
      }
      // Give a busy feed a whole turn ahead of ALL background reads.
      // Finish a parked token transition or root check too. During repair
      // settle even a parked no-op before repair probes the token again.
      const page = state.drive_change_page;
      // A fresh empty terminal list has no changes to serve. Give the walk
      // its half minute from here, still inside this window and source lease.
      if (daily && !prior && page.terminal && !page.changes.length) { walkStart = now(); quietList = true; }
      // The scheduled newest-first pass may span multiple minutes. A
      // partially consumed page still takes precedence over old retries.
      // A long list takes three turns of four. Without the fourth, a Drive that
      // changes all day never loads its older files and never tries a retry.
      feedFirst = (daily && newestFirst && page.offset < page.changes.length && !(page.newest_first && state.drive_history_turn)) ||
        !state.drive_history_turn && Boolean(page.changes.length ||
        prior && (page.nextToken !== page.token || page.root_verification || driveRepairPending(state) || budget.maxFiles === 1));
    }
    if (canWalk) {
      // Newest files come first: a long gap gets three feed turns for each
      // history turn. The walk still moves in every fourth window.
      const turns = feedFirst ? (state.drive_feed_turns || 0) + 1 : 0;
      const long = Boolean(state.drive_change_page?.newest_first);
      state.drive_history_turn = feedFirst && (!long || turns >= 3);
      if (long && !state.drive_history_turn) state.drive_feed_turns = turns;
      else delete state.drive_feed_turns;
    }
    const wordSlice = async () => {
      // The failure map already holds the names and versions of pre-upgrade
      // files. A new change joins that same queue. Re-enter through settle so
      // no old folder, name or stored decision authorizes a download.
      const day = timestamp().slice(0,10);
      const usedToday = () => state.old_word_day?.date === day ? state.old_word_day.used : 0;
      if (oldWord && canReadOldWord(oldWord) && result.feed_caught_up && withinFeedBudget() &&
          !storageWait(storagePercent,"history") && Number.isSafeInteger(usedToday()) && usedToday() >= 0 && usedToday() < OLD_WORD_LIMIT) {
        const waiting = [];
        for (const [uid, entry] of Object.entries(state.drive_failures)) {
          if (!oldWordName(entry.name) || !validDriveChangeId(entry.id) || uid !== sourceName + ":" + entry.id ||
              !["unsupported_extension","old_word_wait","unread_input_held"].includes(entry.code) ||
              (entry.code === "unread_input_held" && unreadEntry(state,uid)?.reason !== "unsupported")) continue;
          let modified;
          try { modified = JSON.parse(entry.version)?.[0]; } catch { /* No timestamp puts a legacy file last. */ }
          waiting.push({id:entry.id, name:entry.name, at:Date.parse(modified) || 0});
        }
        waiting.sort((a,b) => b.at-a.at || a.id.localeCompare(b.id));
        for (const item of waiting) {
          const used = usedToday();
          if (!withinFeedBudget() || used >= OLD_WORD_LIMIT) break;
          state.old_word_day = {date:day,used:used+1};
          save();
          await process({fileId:item.id,file:item},{recovery:true,wordTurn:true});
          const uid = sourceName + ":" + item.id;
          if (!state.drive_failures[uid] && !hasRetainedCopy(uid) && unreadEntry(state,uid)?.reason === "unsupported")
            resolveUnreadInput(state,uid);
          save();
        }
      }
    };
    // Photos wait for a slice of their own, newest first. Two scans in a row
    // without an answer end the slice; those two are ordinary retries by then.
    // When today's scan budget is spent, text files go on without photos. The
    // cap still ends the run, visibly, once only photos are left to do.
    const textWaits = () => !result.feed_caught_up || firstLoadPending(state);
    const photoSlice = async end => {
      const today = timestamp().slice(0, 10);
      if (storageWait(storagePercent, "photo") || !photosWaiting(state) || textWaits() && state.drive_photo_hold_day === today) return;
      photoTimeouts = 0;
      const newest = ([, a], [, b]) => (Date.parse(b.changed_at) || 0) - (Date.parse(a.changed_at) || 0);
      const more = () => withinFeedBudget() && now() < end && photoTimeouts < PHOTO_TIMEOUTS_IN_A_ROW;
      try {
        await together(Object.entries(state.drive_photo_queue).sort(newest), Math.min(concurrency, 3), more, async ([, photo]) => {
          const read = result.created + result.updated;
          await process({ fileId:photo.id, file:{ id:photo.id, name:photo.name } }, { recovery:true, photo:true });
          if (result.created + result.updated === read) return;
          photoTimeouts = 0;
          // Photos are read again, so yesterday's notice is over.
          if (state.drive_photo_hold_day) { delete state.drive_photo_hold_day; delete state.drive_last_spend_hold; }
        });
      } catch (error) {
        if (!error.llm_cap_exceeded || !textWaits()) throw error;
        state.drive_last_spend_hold = error.message;
        state.drive_photo_hold_day = today;
        save();
      }
    };
    const backgroundLimit = () => Math.min(budget.maxFiles - result.scanned, Math.max(1, Math.floor(budget.maxFiles / 2)));
    const walkSlice = () => firstLoad(backgroundLimit(),
      Math.min(windowDeadline, walkStart + budget.timeBudgetMs / 2));
    if (!feedFirst && withinBudget()) await walkSlice();
    if (stopped()) return result;
    if (!feedFirst && withinBudget()) await photoSlice(Math.min(windowDeadline, now() + PHOTO_SLICE_MS));
    const checkProgress = () => validateProgress({deadlineAt:Math.min(deadlineAt, started + budget.timeBudgetMs / 3), maxEntries:100});
    if (!feedFirst) {
      progressChecked = await checkProgress();
      await recheckDecisions();
    }
    // A held-family repair can spend the entire time budget at any file limit.
    // Persist alternating turns so it cannot starve the saved change page.
    const repairTurn = !feedFirst && state.drive_repair_feed_turn !== true;
    const repairSlice = async () => {
      state.drive_repair_feed_turn = true; save();
      const repair = state.drive_repair;
      const before = driveRepairPosition(repair);
      await runDriveRepair({drive,getToken,state,sourceName,policy,policyFingerprint,process,readStoredPage,save,now,
        deadlineAt:windowDeadline,maxFiles:backgroundLimit(),maxPages:budget.maxPages,stopped});
      repairAdvanced = repair === state.drive_repair && driveRepairPosition(repair) !== before;
    };
    if (!feedFirst && !repairTurn && driveRepairPending(state)) {
      state.drive_repair_feed_turn = false; save();
    }
    if (repairTurn && driveRepairPending(state) && typeof readStoredPage === 'function' && withinBudget()) {
      // A 410 or malformed feed remains a real safety stop. Establish token
      // usability before starting the separate history walk. A saved exact
      // page is retained; a fresh read never replaces its accepted offset.
      const cached = state.drive_change_page;
      if (cached && !validChangeCheckpoint(cached,state.sync_token)) throw new Error('Drive saved page checkpoint is invalid; preserve it for review');
      if (!cached && requested.has(state.sync_token)) throw new Error('Drive repeated a change page token');
      const observed = await listPage(budget.pageSize);
      const checkedPage = {token:state.sync_token,...observed,offset:0};
      if (!validChangeCheckpoint(checkedPage,state.sync_token)) throw new Error('Drive saved page checkpoint is invalid; preserve it for review');
      if (!cached) {state.drive_change_page = checkedPage;requested.add(state.sync_token);save();}
      await repairSlice();
    }
    const retryCandidates = () => [...new Set([
      ...Object.keys(state.drive_failures).filter(uid => state.drive_failures[uid].id !== null &&
        !state.drive_photo_queue?.[uid] &&
        state.drive_failures[uid].code !== 'first_load_folder_scope' &&
        (retryFailures || state.drive_failures[uid].retryable === true || retryUnread(uid)) &&
        (retryFailures || !state.drive_failures[uid].photo_scan_timeout ||
          state.drive_photo_hold_day !== timestamp().slice(0, 10) &&
          !(now() - Date.parse(state.drive_failures[uid].observed_at) < PHOTO_REST_MS)) &&
        (retryFailures || !unreadEntry(state,uid) || unreadEntry(state,uid).status === "retrying" || retryUnread(uid))),
      ...Object.keys(state.drive_pending_removals).filter(uid =>
        state.drive_pending_removals[uid].reason === 'replacement_family_needs_review'),
      ...Object.keys(state.drive_restore_pending),
      ...pictureCandidates(),
      ...[...exclusionChecks].map(id=>sourceName+':'+id),
    ])].filter((held => uid => !turn?.failed.has(uid) && !held.has(uid))(new Set(state.drive_change_page?.changes.slice(state.drive_change_page.offset)
      .map(change => `${sourceName}:${change.fileId}`))));
    if (!feedFirst) {
      // Rotate over every held identity, retaining entries and checkpointing
      // admission BEFORE a request can interrupt. A failed prefix cannot own
      // every later run. Ordinary runs also resolve old false family holds.
      const candidates = retryCandidates().sort();
      const after = candidates.findIndex(uid => uid > (state.drive_retry_after || ''));
      const start = after < 0 ? 0 : after;
      // At the one-slot minimum, persist alternating turns so a genuine
      // family hold cannot monopolize ordinary runs and starve the feed.
      const feedTurn = state.drive_retry_feed_pending === true ||
        (budget.maxFiles === 1 && state.drive_retry_single_turn === 'feed');
      if (feedTurn) { state.drive_retry_single_turn = 'retry'; save(); }
      // Reserve an admission for the feed except at the one-item minimum.
      const retryLimit = feedTurn ? 0 : Math.min(10, budget.maxFiles > 1 ? budget.maxFiles - 1 : 1, candidates.length);
      const rotated = candidates.slice(start).concat(candidates.slice(0, start));
      const retryBatch = rotated.filter(uid => !tryLast(uid)).slice(0, retryLimit);
      const lateBatch = retryBatch.length < retryLimit
        ? rotated.filter(uid => tryLast(uid) && !failedToday(uid)).slice(0, retryLimit - retryBatch.length) : [];
      const failedBefore = result.failed;
      const attempt = async uid => {
        const entry = state.drive_failures[uid] || state.drive_pending_removals[uid] || state.drive_restore_pending[uid] || { id:uid.slice(sourceName.length+1) };
        state.drive_retry_after = uid;
        // Save before any interruptible item step. Even a request that spends
        // the whole time budget cannot take the next run's feed opportunity.
        state.drive_retry_feed_pending = true;
        if (budget.maxFiles === 1) state.drive_retry_single_turn = 'feed';
        save();
        await process({ fileId: entry.id, file: { id: entry.id, name: entry.name } }, { recovery:true });
        save();
      };
      await together(retryBatch, concurrency, withinBudget, attempt);
      // Finish ordinary work first, even with parallel readers. Only spend
      // spare slots in one final bounded slice on repeatedly rejected writes.
      const page = state.drive_change_page;
      if (turn && !turn.triedLast && lateBatch.length && withinBudget() &&
          !firstLoadPending(state) && !driveRepairPending(state) && !photosWaiting(state) &&
          (!page || page.terminal && page.offset === page.changes.length)) {
        turn.triedLast = true;
        await together(lateBatch, concurrency, withinBudget, attempt);
      }
      if (result.failed > failedBefore) result.failed_retries = result.failed - failedBefore;
      // A successful slice may have more than ten distinct retries behind it.
      if (daily && retryBatch.length && result.created + result.updated && retryCandidates().length) retriesDeferred = true;
    }
    // While draining a single command, a proof-only slice can use the
    // preceding terminal page. Never advance the check time or certify the
    // feed here. Poll again when proof finishes or a restore needs work.
    if (priorTerminalToken === state.sync_token && !progressChecked && !result.scanned &&
        !state.drive_change_page && !Object.keys(state.drive_restore_pending).length) {
      result.feed_caught_up = true;
      return result;
    }
    const roots = [...new Set([...(policy.rootFolderIds || []), ...(policy.includeMyDriveRootFiles ? ["root"] : [])])];
    const scopeKey = createHash("sha256").update(JSON.stringify([policyFingerprint, roots])).digest("hex");
    while (withinFeedBudget() && result.pages < feedLimit.maxPages) {
      metadata.delete(metadata.get("root")?.id);
      for (const id of roots) metadata.delete(id);
      if (!state.drive_change_page) {
        if (requested.has(state.sync_token)) throw new Error("Drive repeated a change page token");
        requested.add(state.sync_token);
        const page = await listPage(feedLimit.pageSize);
        // Persist the exact page before sending anything. An offset alone is
        // unsafe if the provider compacts or changes a repeated page response.
        state.drive_change_page = { token: state.sync_token, ...page, offset: 0 };
        save();
      }
      const page = state.drive_change_page;
      if (!validChangeCheckpoint(page,state.sync_token)) {
        throw new Error("Drive saved page checkpoint is invalid; preserve it for review");
      }
      if (page.nextToken !== page.token && requested.has(page.nextToken)) {
        throw new Error("Drive repeated a change page token");
      }
      requested.add(page.token);
      if (newestFirst) await listNewestFirst(page);
      // A folder that moved is read again by every file that needs it, in
      // whatever order the changes are settled.
      for (const change of page.changes.slice(page.offset)) metadata.delete(change.fileId);
      // Older checkpoints have no exact part proof. A bare page offset never
      // certifies an accepted version, even when the family still exists.
      const proven = i => {
        const change = page.changes[i];
        const uid = change.fileId === null ? changeKey(page, i) : `${sourceName}:${change.fileId}`;
        return Boolean(change.removed || state.skipped[uid] || state.drive_pending_removals[uid] ||
          state.drive_failures[uid] || state.drive_accepted_parts?.[uid] || state.drive_photo_queue?.[uid]);
      };
      const lost = Array.from({ length:page.offset }, (_, i) => i).filter(i => !proven(i));
      if (lost.length && page.newest_first) {
        // In a long list, only the entries that lost their proof wait again.
        const again = new Set(lost);
        page.changes = [...page.changes.slice(0, page.offset).filter((_, i) => !again.has(i)),
          ...lost.map(i => page.changes[i]), ...page.changes.slice(page.offset)];
        page.offset -= lost.length; save();
      } else if (lost.length) { page.offset = lost[0]; save(); }
      await settleChanges(page);
      if (stopped() || page.offset !== page.changes.length) break;
      // Check access after writes. Resume only whole batches from this page and scope.
      const rootDeadline = Math.min(deadlineAt, now() + ROOT_VERIFICATION_BUDGET_MS);
      const phaseCapped = rootDeadline < deadlineAt;
      const saved = page.root_verification;
      const checked = saved?.scope === scopeKey && (!phaseCapped || saved.phase_capped === true) &&
        Number.isSafeInteger(saved.checked) && saved.checked > 0 && saved.checked < roots.length &&
        saved.checked % ROOT_BATCH_SIZE === 0 ? saved.checked : 0;
      delete page.root_verification;
      const verified = await checkApprovedRoots({ drive, getToken, roots, checked, now, deadlineAt: rootDeadline });
      if (verified < roots.length) {
        if (verified > 0) page.root_verification = { scope: scopeKey, checked: verified,
          phase_capped: phaseCapped || (checked > 0 && saved.phase_capped === true) };
        // Let the parked feed resume its scope check before an unrelated retry
        // consumes the next lease or invalidates its completed batches.
        state.drive_retry_feed_pending = true;
        const cause = { issue_code: "NETWORK_UNREACHABLE", stage: "approved_root" };
        if (phaseCapped && verified === checked) {
          throw Object.assign(new Error(ROOT_VERIFICATION_TIMEOUT), { driveCause: cause });
        }
        result.cause = cause;
        break;
      }
      // Take the bounded proof slice before crossing even the first token.
      // A throw leaves the accepted offset intact. An unfinished slice still
      // blocks coverage and resumes at its own checkpoint in the next window.
      if (feedFirst && result.pages === 0) progressChecked = await checkProgress();
      const previousCheckedAt = state.drive_change_token_at;
      const previousFeedTurn = state.drive_retry_feed_pending;
      const previousPosition = state.drive_change_feed_position;
      // The whole gap is settled, so the position crosses it in one step.
      if (page.newest_first?.newest_at) state.drive_change_feed_position = page.newest_first.newest_at;
      state.drive_retry_feed_pending = false;
      state.sync_token = page.nextToken;
      delete state.drive_change_page;
      result.pages++;
      if (page.terminal) {
        state.drive_change_token_at = timestamp();
        result.feed_caught_up = true;
        // Legacy reviews retain indexed text and authorize no removal. They
        // cannot invalidate a saved current-feed check. Current family/scope
        // holds and every real file/recovery gap still require resolution.
        result.complete = canComplete();
      }
      try { save(); }
      catch (error) {
        // Later error/finally saves must never accidentally commit a token
        // whose own persistence failed. Replaying the full page is idempotent.
        state.sync_token = page.token;
        state.drive_change_page = page;
        if (previousCheckedAt === undefined) delete state.drive_change_token_at;
        else state.drive_change_token_at = previousCheckedAt;
        state.drive_retry_feed_pending = previousFeedTurn;
        if (previousPosition === undefined) delete state.drive_change_feed_position;
        else state.drive_change_feed_position = previousPosition;
        result.pages--;
        result.feed_caught_up = false;
        result.complete = false;
        throw error;
      }
      if (page.terminal) break;
    }
    if (stopped()) return result;
    // A fast terminal page has already proved the feed usable. Spend spare
    // capacity on history without an extra changes request.
    if (feedFirst && !dailyRecent && result.feed_caught_up && withinBudget()) {
      // No change was waiting in this window either: the same quiet list.
      quietList = daily && changesScanned === 0;
      if (firstLoadPending(state)) await walkSlice();
      if (!firstLoadPending(state) && driveRepairPending(state) && typeof readStoredPage === 'function' && withinBudget())
        await repairSlice();
    }
    if (stopped()) return result;
    // Every waiting text file has had its turn. Now the photos.
    await wordSlice();
    if (result.feed_caught_up && withinFeedBudget()) await photoSlice(windowDeadline);
    // Fresh account-wide events need the same absence check as carried ones.
    // Otherwise a harmless event could ask for owner attention until tomorrow.
    await recheckDecisions();
    settleWaitingRemovals({decisions:state.drive_pending_removals,sourceName,now:now(),save});
    // A saved page can be unfinished or contain a retryable item. Neither
    // means that the independent restore queue has had a turn yet.
    if (feedFirst && !result.cause && (result.pages || state.drive_change_page)) {
      // Even if every queued identity is in the unfinished page and hence
      // excluded from retryCandidates, it still awaits its feed admission.
      // A change can also be the only restore. Deferring its second try
      // must still give the independent folder walk its first window.
      retriesDeferred = (daily && (!result.feed_caught_up || firstLoadPending(state) || driveRepairPending(state))) ||
        retryCandidates().length > 0;
    } else if (daily && !feedFirst && !result.cause && state.drive_change_page?.newest_first) {
      // The list goes on after this turn, whatever became of the old files.
      retriesDeferred = true;
    }
    // Nothing else needs this minute: go on with the check of loaded files. Any write restarts it, and at 100 files
    // a minute it never reached the end on a Drive that gets a new file every day.
    if (result.feed_caught_up && !progressChecked && !retriesDeferred && !Object.keys(state.drive_restore_pending).length &&
        !firstLoadPending(state) && !driveRepairPending(state) && !photosWaiting(state) && withinFeedBudget()) {
      progressChecked = await validateProgress({deadlineAt:windowDeadline, maxEntries:Infinity});
      // Files it found missing in the Brain are loaded again from the next window on.
      retriesDeferred = Object.keys(state.drive_restore_pending).length > 0;
    }
    if (result.feed_caught_up) result.complete = canComplete();
    return result;
  } catch (error) {
    // The lease ended in the middle of a file. Its place in the feed is kept
    // and the next run starts there.
    if (error.driveTimeEnded) return result;
    // A token alone proves no work. Keep the interrupted offset and let the
    // final checkpoint save and the usual recovery vetoes decide continuation.
    if (error.driveRequestTimeout && !error.checkpointFailure && state.sync_token &&
        (result.pages || state.drive_change_page?.offset || driveFirstLoadProgress(state)?.checked ||
          Object.keys(state.drive_accepted_parts || {}).length)) {
      result.cause = { stage: "brain_request_timeout", issue_code: "NETWORK_UNREACHABLE" };
      return result;
    }
    windowFailed = true;
    if (daily && !error.driveCause && (error.needsReauth || [401, 403, 429, 503].includes(error.status))) {
      error.driveCause = { issue_code: error.needsReauth || error.status === 401 ? 'AUTH_EXPIRED'
        : error.status === 403 ? 'REMOTE_PERMISSION_DENIED' : error.status === 429 ? 'RATE_LIMITED' : 'REMOTE_UNAVAILABLE',
        ...(error.status ? { http_status: error.status } : {}) };
    }
    state.drive_incremental_error = display(error?.status === 410
      ? "Saved Drive change token expired; additions before a replacement token require owner-reviewed recovery. No full walk or reseed was attempted."
      : error.message || "Drive incremental sync failed");
    save();
    throw error;
  } finally {
    result.progress_checked = progressChecked;
    result.pending_removals = Object.values(state.drive_pending_removals).filter(decision => !removalKept(decision)).length;
    result.retained_removals = Object.values(state.drive_pending_removals).filter(removalKept).length;
    const failures = Object.entries(state.drive_failures).filter(([uid, failure]) => !listed(uid,failure));
    result.failures = failures.length;
    result.set_aside = Object.keys(state.drive_failures).length - failures.length;
    result.retryable_failures = Object.values(state.drive_failures).filter(failure => failure.retryable === true).length;
    result.recovery_pending = Object.keys(state.drive_restore_pending).filter(uid => state.drive_failures[uid]?.retryable !== false).length;
    result.first_load = driveFirstLoadProgress(state);
    if (photosWaiting(state)) result.photos_waiting = photosWaiting(state);
    if (storageWait(storagePercent,"history") && (result.photos_waiting || firstLoadPending(state)))
      result.storage_wait = storagePercent;
    result.drive_feed_checked = !exclusionChecks.size && !windowFailed && result.feed_caught_up === true && progressChecked &&
      result.recovery_pending === 0 && !result.photos_waiting && !state.drive_change_page && !state.drive_removal_recheck_error && !driveRepairPending(state) && !firstLoadPending(state);
    const checking = typeof readStoredFamilies === 'function' ? pendingDriveDecisionChecks(state,sourceName) : new Set();
    const operationalGap = failures.some(([uid, failure]) => !isOwnerReviewFailure(state, uid, failure)) ||
      result.recovery_pending > 0 || checking.size > 0 && Boolean(state.drive_removal_recheck_error);
    const hasOwnerDecision = failures.some(([, failure]) => needsIdentityReview(failure)) ||
      Object.entries(state.drive_pending_removals).some(([uid,decision]) => decision?.reason !== "legacy_owner_review" && !removalKept(decision) && !checking.has(uid));
    result.review_required = !operationalGap && hasOwnerDecision;
    // A terminal token can precede completion of the bounded D1 recheck.
    // Continue from the saved token and proof checkpoint without certifying it.
    // A file that stays unreadable is settled per-file evidence, published by
    // the terminal check. It must not stop the bounded check of every other
    // file; only an unconfirmed database or decision read holds the checkpoint.
    // Only ten restores can run per window. Queued work is not a failed
    // restore. Allow another window on measured progress, never completion.
    const advancing = repairAdvanced || result.created + result.updated > 0 || result.first_load?.checked > firstChecked ||
      state.drive_change_page?.offset > startOffset || (result.pages > 0 && !result.feed_caught_up);
    // A slow start or list can exhaust the minute before the first admission.
    // Neither the feed nor recovery has had a turn. Keep the feed first even
    // when the next ordinary window reopens a previously saved page.
    const feedOwed = !bootstrapLimit && !windowFailed && !result.cause && !result.pages && !result.scanned &&
      (dailyRecent || daily && !advancing && now() >= windowDeadline);
    if (feedOwed) state.drive_history_turn = false;
    const restoreAdvanced = Object.keys(state.drive_restore_pending).length < initialRestores &&
      !Object.keys(state.drive_restore_pending).some(uid => state.drive_failures[uid]?.retryable === true);
    const restoring = result.recovery_pending > 0 &&
      (feedOwed || retriesDeferred || restoreAdvanced || advancing && !result.retryable_failures);
    // A first-load folder cursor can advance without a write or a smaller
    // queue. The daily loop checks its saved position. A held-family repair
    // still needs measured progress, not just a freshly fetched page.
    const folderPending = firstLoadPending(state);
    // A carried write retry can block recovery while an independent folder
    // walk is committing entries. Keep its error receipt, but let the daily
    // use its remaining lease. A durable per-file retry is safe to pass.
    const recoveryBlocked = result.recovery_pending > 0 && !restoring &&
      (result.retryable_failures > 0 || !folderPending);
    // A permanent file miss is saved too, but isn't a retry. It must not
    // cancel an independent daily walk. Recovery still gets an error receipt.
    const walkAdvanced = folderPending && !result.cause && (daily ? dailyWalkAdvanced :
      result.first_load.checked > firstChecked && result.failed === continuingFailures && !result.refused);
    // Either pass can spend the window before reaching an old decision error.
    // Keep the error for the next attempt. A failed read still vetoes this one.
    const recheckDeferred = (feedOwed || (retriesDeferred && advancing) || walkAdvanced) &&
      checkedDecisions.size === 0 && now() >= windowDeadline;
    // One failed read is no outage, so the daily asks again in its next window.
    // The second in a row still ends the turn with the error shown.
    if (driveTurn && checkedDecisions.size)
      driveTurn.failedReads = state.drive_removal_recheck_error ? (driveTurn.failedReads || 0) + 1 : 0;
    const readAgain = checkedDecisions.size > 0 && driveTurn?.failedReads === 1;
    const decisionBlocked = checking.size > 0 && Boolean(state.drive_removal_recheck_error) && !recheckDeferred && !readAgain;
    const continuationBlocked = (recoveryBlocked && !walkAdvanced) || decisionBlocked;
    // Generic unread holds left by an older replay are rechecked ten per window.
    // Keep the saved checkpoint open until each one has had its metadata recheck.
    const holdRecheckPending = Object.entries(state.drive_failures).some(([uid, failure]) =>
      failure.code === "unread_input_held" && failure.id !== null && retryUnread(uid));
    result.more_history = (feedStarted || result.seeded && (checking.size > 0 || result.first_load)) &&
      !windowFailed && !stopped() && !continuationBlocked && !result.first_load_error &&
      (exclusionChecks.size > 0 || retriesDeferred || restoring || !result.feed_caught_up || !progressChecked || driveRepairPending(state) || folderPending || checking.size > 0 || holdRecheckPending || Boolean(result.photos_waiting));
    // The loader wraps an incomplete window. Preserve the gate that stopped it,
    // without copying any file identity or provider message into the daily log.
    if (folderPending && !windowFailed && !result.cause && !result.review_required &&
        (result.first_load_error || decisionBlocked || recoveryBlocked)) {
      const stage = result.failed ? 'file_failed' : result.refused ? 'file_refused'
        : result.first_load_error ? 'first_load_error' : !decisionBlocked ? 'recovery_blocked'
        : checkedDecisions.size ? 'decision_read_failed' : 'decision_read_pending';
      result.cause = { issue_code: 'INGEST_FAILED', stage };
    }
    if (stopped()) result.cause = { issue_code: 'INGEST_FAILED', stage: 'file_failed' };
    if (recoveryBlocked && result.more_history) result.recovery_blocked = true;
    state.drive_incremental_last_run = { ...result, started_at: new Date(started).toISOString(), completed_at: timestamp() };
    // The one full save of the window. Everything inside it went to the journal.
    checkpoint();
    onWindow?.(result, changesScanned);
  }
}

/** Adapter retains the existing envelope identity, scanner and batch writer. */
export async function driveIncrementalCommand({
  drive, getToken, state, save, checkpoint = save, sourceName, policy, policyFingerprint, policyFingerprintForIds,
  scannerOn, scannerFingerprint, ocr, batchStream, splitOversized, sendBatches, oldWord = {},
  retrySleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  sanitize, refusalOf, rememberAccepted, rememberFamily, acknowledgeOcr, display, receipt,
  base, adminKey, statePath, assertOwned, flags, now, deadlineAt = Infinity, limits, write, translateFailure = (error) => error,
  maxMinutes = 30, bootstrapLimit = 0, folderLoadCounts, folderLoadId, dailyRecent, driveTurn,
  // Several files side by side, a long gap from its newest change, and photos
  // after text files. The command turns these on.
  concurrency = 1, newestFirst = false, photosLater = false, photos = true,
  isOwnerRemoved = async () => false, ownerRemovedAmong = null,
  readDriveFamily = readDriveSingleFamily, readCurrentParts = readCurrentIngestParts, request = fetch,
  readStoredFamilies, readStoredPage, firstLoadInventory, readStoredInventory, rerunAnswerSelfcheck, brainReady,
}) {
  checkpoint = checkpointWriter(checkpoint);
  save = checkpointWriter(save);
  const started = now();
  const startedAt = new Date(started).toISOString();
  // Keep the full policy for root, scope and removal checks. Content proofs
  // still bind roots, path rules, scanner and readers. File IDs are enforced
  // separately, before any proof can be reused, even with an empty feed.
  const readPolicy = policyFingerprintForIds ? policyFingerprintForIds([]) : policyFingerprint;
  if (policyFingerprintForIds && (policy.excludeFileIds?.length || state.drive_file_exclusions || state.drive_exclusion_checks?.length ||
      (state.drive_policy_fingerprint && state.drive_policy_fingerprint !== policyFingerprint))) {
    const ids = [...new Set(policy.excludeFileIds || [])].sort();
    const excluded = new Set(ids);
    const previous = state.drive_file_exclusions;
    // A pre-upgrade file list can be recovered from exact skips only when
    // the old full fingerprint proves the list and every reader setting.
    const legacy = previous ? [] : Object.entries(state.skipped || {})
      .filter(([uid,reason])=>uid.startsWith(sourceName+':') && reason === 'excluded by reviewed file-id policy')
      .map(([uid])=>uid.slice(sourceName.length+1));
    const verifiedLegacy = legacy.length > 0 && policyFingerprintForIds(legacy) === state.drive_policy_fingerprint;
    const before = new Set(previous ?? (verifiedLegacy ? legacy : []));
    const changes = new Set(state.drive_exclusion_checks || []);
    if (state.sync_token) {
      for (const id of before) if (!excluded.has(id)) changes.add(id);
      for (const id of ids) if (!before.has(id) && (previous || state.drive_policy_fingerprint !== policyFingerprint)) changes.add(id);
      // Older checkpoints saved the exact policy skip but no list. A lifted
      // exclusion must get a fresh scope check without waiting for a file edit.
      for (const id of legacy) if (!excluded.has(id)) changes.add(id);
    }
    for (const id of ids) {
      const uid = sourceName+':'+id;
      if (state.drive_accepted_parts?.[uid] || state.drive_scanned_versions?.[uid]) {
        changes.add(id);
        delete state.drive_accepted_parts?.[uid];
        delete state.drive_scanned_versions?.[uid];
      }
    }
    // Migrate only proofs whose original list and all other settings can be
    // reconstructed exactly. An unknown legacy policy gets the normal audit.
    if (!previous && (verifiedLegacy || (ids.length && state.drive_policy_fingerprint === policyFingerprint))) {
      for (const [uid,proof] of Object.entries(state.drive_accepted_parts || {})) {
        if (proof.policy_fingerprint === state.drive_policy_fingerprint && !changes.has(uid.slice(sourceName.length+1)))
          state.drive_accepted_parts[uid] = {...proof,policy_fingerprint:readPolicy};
      }
      // A file that could not be read was decided under the same settings. Its
      // decision moves along, or an update would download every such file again.
      for (const [uid,entry] of Object.entries(state.unread_inputs?.items || {})) {
        let fields;
        try { fields = JSON.parse(entry?.revision); } catch { /* An opaque revision keeps its identity. */ }
        if (Array.isArray(fields) && fields[1] === state.drive_policy_fingerprint && !changes.has(uid.slice(sourceName.length+1)))
          state.unread_inputs.items[uid] = {...entry,revision:JSON.stringify([fields[0],readPolicy,...fields.slice(2)])};
      }
    }
    if ([...changes].some(id=>!validDriveChangeId(id))) throw new Error("Check the file IDs in the Drive skip list.");
    if (!previous || changes.size || previous.length !== ids.length) {
      state.drive_file_exclusions = ids;
      state.drive_exclusion_checks = [...changes];
      save();
    }
  }
  const unreadVersionFor = (version, code, legacy=false) => {
    const fields = [version,readPolicy,Boolean(ocr),ocr?.maxPages];
    if (!legacy && (ocr?.photo || code === "download_limit")) {
      let previous;
      try { previous=JSON.parse(version); } catch { /* Older opaque revisions keep their identity. */ }
      if (Array.isArray(previous)) {
        const [, , name, mimeType] = previous;
        if (ocr?.photo && (photoExtension(mimeType) || photoMime(extname(String(name)).toLowerCase()))) fields.push("folder-photo-v1");
        // A size refusal can outlive the changes page. Re-evaluate it even
        // when Drive has no new revision or change event for this file.
        const limit = downloadLimitFor({name,mimeType});
        if (code === "download_limit" && limit > DOWNLOAD_LIMIT) fields.push(limit);
      }
    }
    return JSON.stringify(fields);
  };
  // The shared unread queue defaults unknown skips to extraction retries.
  // Keep its reason counts, but a closed Drive decision needs a changed
  // revision, changed reader policy or an explicit retry.
  const recordDriveUnread = (uid, revision, prepared, at) => {
    if (!recordUnreadInput(state, uid, revision, prepared, at)) return false;
    const entry = unreadEntry(state, uid);
    if (prepared.skip) {
      entry.drive_skip_code = prepared.skip.code;
      if (setAsideReason({ retryable: false, ...prepared.skip })) {
        entry.status = "review";
        entry.next_retry_at = null;
      }
    }
    return true;
  };
  // A review alone is not proof of exhaustion. Never settle a live retry,
  // an access loss, or an observation for another reader policy or revision.
  const exhausted = (uid, revision) => {
    const entry = unreadEntry(state,uid);
    return entry?.revision === revision && entry.status === "review" && entry.attempts === UNREAD_MAX_ATTEMPTS &&
      entry.next_retry_at === null && entry.original_available === true &&
      ["extraction_failed","timeout"].includes(entry.reason) && entry.recovery === "bounded_retry";
  };
  const forcedUnread = new Set();
  const extractionFailures = new Map();
  const legacyReaderCodes = new Set([...Object.keys(SET_ASIDE_CODES), "extraction_refused", "ocr_page_timeout", "pdf_timeout", "file_unavailable"]);
  for (const [uid, failure] of Object.entries(state.drive_failures || {})) {
    if (failure.code === "unread_input_held" && failure.retryable === false && validDriveChangeId(failure.id) &&
        uid === sourceName+":"+failure.id && failure.version && failure.name &&
        exhausted(uid,unreadVersionFor(failure.version,failure.code))) {
      state.drive_failures[uid] = {...failure,...unreadHold};
      (state.skipped ||= {})[uid] = unreadHold.reason;
    }
    if (!unreadEntry(state,uid) && legacyReaderCodes.has(failure.code)) {
      const observed = Date.parse(failure.observed_at || "");
      recordDriveUnread(uid,unreadVersionFor(failure.version || null, failure.code, ["non_text_media","unsupported_extension","download_limit"].includes(failure.code)),{skip:failure},Number.isFinite(observed)?observed:now());
    }
  }
  if (!bootstrapLimit || !Object.keys(state.done || {}).length) queueDriveSheets(state, sourceName, started, validDriveChangeId);
  if (state.unread_inputs || state.sheet_reader) save();
  // Older clients replaced a reader exclusion with a generic hold on replay.
  // Recheck those identities within the ordinary retry budget using metadata only.
  const legacyReaderHold = (uid, entry, failure) => failure?.code === "unread_input_held" &&
    failure.retryable === false && uid === `${sourceName}:${failure.id}` &&
    entry?.status === "review" && ["unsupported", "too_large"].includes(entry.reason);
  // A scan with an unreadable page, or a mail with an unread attachment, is
  // stored all the same. Drive lists it again when it is shared or starred.
  // With nothing changed in the file that is no failure: it is stored still.
  const storedPartly = (uid, version) => ["partial", "attachment"].includes(unreadEntry(state,uid)?.reason) &&
    Boolean(version) && state.done[uid] === version;
  const retryUnread = uid => {
    const entry = unreadEntry(state,uid), failure = state.drive_failures?.[uid];
    return Boolean(entry && failure && (needsPictureRetry(state, uid, ocr) && pictures.available() ||
      entry.revision !== unreadVersionFor(failure.version || null, failure.code) ||
      (failure.code === "unread_input_held" && storedPartly(uid, failure.version)) ||
      (legacyReaderHold(uid, entry, failure) && entry.drive_skip_code !== null)));
  };
  // Callers with a lease already own their continuation loop. An explicit file
  // limit also keeps its one-window meaning.
  const drain = !Number.isFinite(deadlineAt) && !flags.limit;
  const daily = Number.isFinite(deadlineAt) && typeof dailyRecent === "boolean";
  if (drain || flags["max-minutes"] !== undefined) {
    deadlineAt = Math.min(deadlineAt ?? Infinity, started + maxMinutes * 60_000);
  }
  const pictures = pictureRetries({ state, ocr, now, deadlineAt, save,
    driveName(key, version) {
      if (!key.startsWith(sourceName + ":") || !validDriveChangeId(key.slice(sourceName.length + 1))) return;
      try {
        const fields = JSON.parse(version);
        if (Array.isArray(fields) && !isImageFile(fields[2], fields[3])) return fields[2];
      } catch { /* An opaque version provides no evidence of a PDF. */ }
    },
  });
  // An unchanged file has no change event. Offer its ID to the normal
  // bounded queue, including the current scope, exclusion and removal checks.
  const pictureCandidates = () => bootstrapLimit || !pictures.available() || storageWait(storagePercent,"history")
    ? [] : Object.keys(state.picture_rechecks || {}).filter(uid => {
      const saved = state.drive_accepted_parts?.[uid];
      return pictures.pending(uid) && saved?.revision === state.done[uid] && saved.policy_fingerprint === readPolicy;
    });
  const checkFamily = async (file, version, keep, observed) => {
    const uid = `${sourceName}:${file.id}`;
    const proof = state.drive_accepted_parts?.[uid];
    const split = keep.length > 1;
    if (split) {
      const ids = new Set(proof?.parts?.map(part => sourceName + ':' + part.source_id));
      if (proof?.revision !== version || state.done[uid] !== version || ids.size !== keep.length ||
          new Set(keep).size !== keep.length || keep.some(id => !ids.has(id)) ||
          keep.some((_,i) => !ids.has(uid+'#part'+(i+1)+'of'+keep.length))) return false;
    } else if (keep.length !== 1 || keep[0] !== uid) return false;
    if (observed?.status === 'rejected') throw observed.reason;
    const verified = observed ? observed.value : await readDriveFamily({ base, adminKey, source: sourceName, id: file.id, request, assertOwned, ...(split ? { partCount:keep.length, database:proof.database } : {}) });
    if (!verified) return false;
    const plan = state.ingest_pending_families?.[uid];
    if (plan) {
      if (plan.stateKey !== uid || plan.hash !== version || plan.family?.base_doc_uid !== uid ||
          plan.family?.family_kind !== 'structural' || !Array.isArray(plan.family.keep_doc_uids) ||
          plan.family.keep_doc_uids.length !== keep.length || new Set(plan.family.keep_doc_uids).size !== keep.length ||
          plan.family.keep_doc_uids.some(id => !keep.includes(id))) return false;
      delete state.ingest_pending_families[uid];
    }
    return true;
  };
  // Manual runs only. Daily runs never repost an uncertain batch.
  // Writes that wait side by side can be more than a large Brain's database
  // takes. A first refusal narrows this run to one write at a time and sends
  // the same document again, which the Brain answers with "unchanged" if it had
  // kept it. A refusal of a single write ends the run, as it always did.
  let writers = concurrency, writing = 0;
  const writeQueue = [];
  const oneOf = async work => {
    while (writing >= writers) await new Promise(resolve => writeQueue.push(resolve));
    writing++;
    try { return await work(); }
    finally { writing--; for (const resume of writeQueue.splice(0)) resume(); }
  };
  const sendInTurn = async input => {
    const width = writers;
    try { return await oneOf(() => sendBatches(input)); }
    catch (error) {
      if (daily || error?.code === "storage_full" || width === 1 || ![429, 503].includes(error?.status)) throw error;
      writers = 1;
      await retrySleep(2000);
      assertOwned?.();
      return oneOf(() => sendBatches(input));
    }
  };
  let storagePercent;
  const processFile = async (file, folder, recordWritten, opts, { windowDeadline, quiet = false, photoLater = false, wordTurn = false, admitWrite, onAccepted } = {}) => {
    const uid = `${sourceName}:${file.id}`, version = drive.driveVersion(file, folder);
    const unreadVersion = unreadVersionFor(version, state.drive_failures[uid]?.code);
    const word = oldWordFile(file) && canReadOldWord(oldWord);
    const priorWord = state.drive_failures[uid];
    const force = (flags.reset && !forcedUnread.has(uid)) || word && wordTurn &&
      (["unsupported_extension","old_word_wait"].includes(priorWord?.code) || unreadEntry(state,uid)?.reason === "unsupported");
    // Replaying a page while other files restore is the same read attempt.
    // Leave the retry live for the next invocation, including after a restart.
    if (!force && version && extractionFailures.get(uid) === version) return {held:true,version};
    const heldPhoto = state.drive_failures[uid];
    if (!force && photoHeld(heldPhoto) && heldPhoto.id === file.id && heldPhoto.version === version) {
      return { held:true, version };
    }
    const held = !force && !storedPartly(uid, version) && !canAttemptUnread(state, uid, unreadVersion, now());
    const retryScan = held && extname(file.name).toLowerCase() === ".pdf" && needsPictureRetry(state, uid, ocr);
    if (retryScan && !pictures.available()) return { held:true, version };
    if (held && !retryScan) {
      const entry = unreadEntry(state, uid);
      const previous = state.drive_failures[uid];
      if (exhausted(uid,unreadVersion) && previous?.code === unreadHold.code && previous.version === version)
        return {held:true,version};
      // The unread queue and file result are saved separately. Reuse the old
      // decision only when the current queue observation corroborates it.
      if (previous?.id === file.id && previous.version === version && setAsideReason(previous) &&
          unreadInputDecision({ skip: previous })?.reason === entry.reason &&
          (entry.drive_skip_code === previous.code ||
            (entry.drive_skip_code === undefined && ["unsupported", "too_large", "scan"].includes(entry.reason)))) {
        return { skip: previous, version };
      }
      if (legacyReaderHold(uid, entry, previous)) {
        const plan = triage(file);
        const skip = { code: plan.skipCode, reason: plan.skip };
        if (plan.skip && Object.hasOwn(SET_ASIDE_CODES, skip.code) && unreadInputDecision({ skip })?.reason === entry.reason) {
          return { skip, version };
        }
        // The same revision still needs review. A later revision starts a fresh queue record.
        // Put the row back whole, so a journaled save sees it.
        state.unread_inputs.items[uid] = { ...entry, drive_skip_code: null };
      }
      return { skip: { id: file.id, path: file.name, code: "unread_input_held", retryable: false,
        reason: unreadInputHoldReason(entry) } };
    }
    if (force) forcedUnread.add(uid);
    let pictureReview = retryScan ? pictures.review(uid, { refused:true, end:windowDeadline }) : null;
    const scanned = state.drive_scanned_versions?.[uid];
    if ((state.credential_scanner_fingerprint === scannerFingerprint ||
        (scanned?.fingerprint === scannerFingerprint && scanned.version === version)) && state.done[uid] === version && !restoringSheet(state, uid)) {
      const checkPicture = pictures.pending(uid) && pictures.available() && !storageWait(storagePercent,"history");
      const saved = state.drive_accepted_parts?.[uid];
      const proof = saved?.revision === version && saved.policy_fingerprint === readPolicy
        ? await readCurrentParts({base,adminKey,source:sourceName,proof:saved,request,assertOwned,
          ...(checkPicture ? {pictureId:saved.parts[0]?.source_id} : {})}) : null;
      if (!proof || proof.parts.length !== saved.parts.length) {
        // A restored database can retain the family while losing one part.
        // Invalidate only this version and fall through to the normal writer.
        delete state.done[uid];
        if (state.drive_accepted_parts) delete state.drive_accepted_parts[uid];
        save();
      } else {
        const { picturePages, ...confirmed } = proof;
        state.drive_accepted_parts[uid] = {...saved,...confirmed};
        if (state.drive_pending_removals?.[uid]?.reason === 'replacement_family_needs_review' || state.ingest_pending_families?.[uid]) {
          const familyVerified = await checkFamily(file, version, saved.parts.map(p=>sourceName+':'+p.source_id));
          return { unchanged: 1, familyVerified, familyReview: !familyVerified };
        }
        if (checkPicture && picturePages === null) pictures.finish(uid);
        if (!checkPicture || !Array.isArray(picturePages) || !pictures.available()) return { unchanged: 1 };
        pictureReview = pictures.review(uid, { prior: () => picturePages, end:windowDeadline });
      }
    }
    // One photo can hold its private scan for a minute. Text files go first and
    // the photo waits in a saved queue, with every check above still ahead of it.
    // Setup's sample is up to three files that must be searchable at its end.
    if (photosLater && photoLater && !bootstrapLimit && ocr?.photo && needsPhotoScan(file)) return { photoWaiting: true, version };
    if (storageWait(storagePercent, "photo") && (photoExtension(file.mimeType) || photoMime(extname(String(file.name)).toLowerCase())))
      return { skip: { code: "storage_wait", reason: storageLine(storagePercent), retryable: true } };
    if (word && !wordTurn) {
      if (priorWord?.code === "credential_refused" && priorWord.version === version && !flags.reset)
        return {skip:priorWord, version};
      // Keep the prior unread entry until the new text has been accepted.
      return {skip:{code:"old_word_wait", reason:OLD_WORD_WAIT}, version};
    }
    let prepared;
    try { prepared = await drive.toEnvelope(getToken, file, { sourceName, pathOf: () => folder, ocr, photos, oldWord, pictureReview }, opts); }
    catch (error) {
      // Unexpected extractor exceptions may contain source text or paths. Keep
      // typed provider/OCR/ownership failures intact for the shared boundary.
      if (error && !error.code && !error.reason && !error.status &&
          !error.providerStatus && !error.fatal && !error.driveFailure &&
          !error.needsReauth && !error.system_evidence &&
          !['AbortError','TimeoutError'].includes(error.name)) {
        extractionFailures.set(uid,version);
        recordUnreadInput(state, uid, unreadVersionFor(version), { skip: {code:"extraction_failed"} }, now());
        save();
        if (exhausted(uid, unreadVersion)) return {skip:unreadHold,version};
        error.driveFailure = { reason:'Drive item processing failed; its prior family was retained for retry',
          code:'file_failed', retryable:true };
      }
      throw error;
    }
    if (!prepared) throw new Error("Drive produced no document outcome");
    if (pictureReview?.deferred) return { held:true, version };
    if (pictureReview && !retryScan && !pictureReview.improved(prepared)) {
      pictures.finish(uid);
      return { unchanged: 1 };
    }
    const unread = recordDriveUnread(uid, unreadVersionFor(version, prepared.skip?.code), prepared, now());
    if (unread && !quiet) save();
    if (prepared.skip && ["extraction_failed","ocr_page_timeout","pdf_timeout"].includes(prepared.skip.code) &&
        exhausted(uid,unreadVersion)) return {skip:unreadHold,version};
    if (prepared.skip) return prepared;
    const envelope = sanitize(prepared.envelope);
    envelope.metadata = { ...envelope.metadata, brain_retained_ingest: 1 };
    const refusal = refusalOf(envelope, scannerOn);
    if (refusal && pictureReview && !retryScan) {
      pictures.finish(uid);
      return { unchanged: 1 };
    }
    if (refusal) return { skip: { reason: refusal.reason, code: "credential_refused" } };
    const parts = splitOversized(envelope);
    const accepted = new Set();
    const failures = [], unsaved = [];
    const tally = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0 };
    for await (const group of batchStream([file], async () => ({ envelopes: parts,
      hash: prepared.version, stateKey: uid, deferState: true }))) {
      if (admitWrite && !await admitWrite()) return { postponed: true };
      admitWrite = null; // One admission covers every part of this document.
      let pending = group;
      for (let attempt = 0; attempt < 2; attempt++) {
        const rejected = [];
        const part = await sendInTurn({ base, adminKey, groups: [pending], state, statePath, skips: [], quiet: true,
          saveState: () => save(), assertOwned, deadlineAt, now,
          onResult: (item, result, httpStatus) => {
            if (["created", "updated", "unchanged"].includes(result.status)) accepted.add(item.envelope.source_id);
            else rejected.push({ item, result, httpStatus });
          } });
        for (const key of Object.keys(tally)) tally[key] += Number(part?.[key] || 0);
        // Retry the same prepared bytes only for an explicit temporary write
        // failure. A refusal or mixed admission decision keeps the usual hold.
        if (!daily && attempt === 0 && rejected.length && rejected.length === part.failed &&
            rejected.every(({ result: r }) => r.status === "failed" && r.code === "ingest_write_failed" &&
              r.retryable === true && r.retry_class === "retry") && now() + 1000 < deadlineAt) {
          await retrySleep(1000);
          assertOwned?.();
          if (now() < deadlineAt) {
            tally.failed -= rejected.length;
            pending = rejected.map(({ item }) => item);
            continue;
          }
        }
        for (const row of rejected) {
          const failed = partFailure(row.item, row.result);
          failures.push(failed);
          if (failed.retryable) unsaved.push(row);
        }
        break;
      }
    }
    if (accepted.size !== parts.length || tally.failed || tally.refused) {
      const retry=failures.find(f=>f.retryable);
      const held={ ...(retry || failures[0] || partFailure({ envelope:{ source_id:file.id } },{})),
        version:prepared.version, parts:failures, ...(unsaved.length ? { save:saveFailure(unsaved, parts.length) } : {}) };
      if (failures.length > 0 && !retry) return { skip:held, version:prepared.version };
      // The receipt describes the largest rejected part. A smaller part
      // with a shared or unknown failure still counts for the outage stop.
      held.documentOnly = unsaved.length > 0 && unsaved.every(({ result }) =>
        DOCUMENT_SAVE_FAILURES.has(saveFailureReason(result)));
      throw Object.assign(new Error(held.reason),{ driveFailure:held });
    }
    // Successful retained writes remain measured even when later settlement
    // (OCR acknowledgement or family readback) leaves this identity retryable.
    const written = { created:tally.created > 0 ? 1 : 0, updated:tally.created === 0 && tally.updated > 0 ? 1 : 0,
      unchanged:tally.created === 0 && tally.updated === 0 ? 1 : 0 };
    if (onAccepted && (written.created || written.updated)) onAccepted();
    const readParts = () => readCurrentParts({base,adminKey,source:sourceName,envelopes:parts,request,assertOwned});
    let proof, observed;
    // The two independent reads can share the daily writer pool after a
    // single-part save. Yield to any waiting send first. Finish both reads
    // before recording proof, then check the family against the saved hold.
    if (onAccepted && concurrency > 1 && parts.length === 1 && parts[0].source_id === file.id &&
        parts[0].source_type === sourceName && !prepared.ocrPageRequestIds?.length) {
      const [current, family] = await Promise.allSettled([
        Promise.resolve().then(() => oneOf(readParts)),
        Promise.resolve().then(() => oneOf(() => readDriveFamily({ base, adminKey, source:sourceName, id:file.id, request, assertOwned }))),
      ]);
      assertOwned?.();
      if (family.reason?.code === 'source_ingest_lock_lost' || family.reason?.code === 'storage_full') throw family.reason;
      if (current.status === 'rejected') throw current.reason;
      proof = current.value;
      observed = family;
    } else proof = await readParts();
    if (proof?.parts.length !== parts.length) throw new Error('Drive parts are not all readable in the current database; retry the file.');
    recordWritten(written);
    state.drive_accepted_parts ||= {};
    state.drive_accepted_parts[uid] = {...proof,revision:prepared.version,policy_fingerprint:readPolicy};
    await acknowledgeOcr(prepared.ocrPageRequestIds || []);
    const keep = parts.map((part) => `${part.source_type}:${part.source_id}`);
    rememberFamily([{ stateKey: uid, hash: prepared.version, base_doc_uid: uid,
      keep_doc_uids: keep, family_kind: "structural" }]);
    rememberAccepted(state, { stateKey: uid, hash: prepared.version, skipKeys: [file.id], legacyPartRoot: file.id });
    finishSheet(state, uid);
    pictures.finish(uid);
    if (!unread) resolveUnreadInput(state, uid);
    state.drive_scanned_versions ||= {};
    state.drive_scanned_versions[uid] = { fingerprint: scannerFingerprint, version: prepared.version };
    // Save a conservative hold with acceptance before readback can interrupt.
    state.drive_pending_removals[uid] = { id: file.id, reason: 'replacement_family_needs_review',
      name: display(file.name), observed_at: new Date(now()).toISOString() };
    save();
    const familyVerified = await checkFamily(file, prepared.version, keep, observed);
    const readKind = prepared.envelope.photo_original ? "photo" : prepared.envelope.text_source?.startsWith("ocr") ? "ocr" : "native";
    return { ...written, readKind, familyVerified, familyReview: !familyVerified };
  };
  let result;
  let windowsFinished = false;
  let continueAfterFeed = false;
  let drainingRestores = false;
  let windowNumber = 0;
  const requested = new Set();
  const decisionCheckPending = () => typeof readStoredFamilies === 'function' &&
    pendingDriveDecisionChecks(state,sourceName).size > 0 && !state.drive_removal_recheck_error;
  const retryCounts = result => {
    // A failed restore is also a retry. Count its identity once and keep
    // removal decisions separate.
    // A file whose tries are used up waits for a change in Drive. No later run
    // tries it again, so it must not be counted as waiting for a retry.
    const held = Object.keys(state.drive_failures).filter(uid => state.drive_failures[uid].retryable === true &&
      !state.drive_restore_pending[uid] && ![undefined, "retrying"].includes(unreadEntry(state,uid)?.status) && !retryUnread(uid)).length;
    const waiting = result.recovery_pending + result.retryable_failures - held -
      Object.keys(state.drive_restore_pending).filter(uid => state.drive_failures[uid]?.retryable === true).length;
    return { waiting, held, last: daily && Object.values(state.drive_failures).some(writeTriedLast) };
  };
  const totals = { pages: 0, scanned: 0, created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0, skipped: 0 };
  let keptHeld;
  try {
    const opening = await receipt({ source: sourceName, kind: "drive", status: "indexing", lane: "incremental", started_at: startedAt,
      detail: "Drive bounded add/update-only changes check started" });
    storagePercent = opening?.storage_percent;
    keptHeld = opening?.kept_copies;
    do {
      const { after, fingerprint } = state.drive_progress_recheck || {};
      result = await runDriveIncremental({
        drive, getToken, state, save, checkpoint, sourceName, policy, policyFingerprint, processFile, now, deadlineAt, isOwnerRemoved, requested, bootstrapLimit, retryUnread, pictureCandidates,
        concurrency, newestFirst, ownerRemovedAmong, storagePercent, photos, oldWord,
        // Leased daily runs already make this distinction in the scheduler.
        dailyRecent: dailyRecent && windowNumber === 0, daily, driveTurn, runStartedAt:started,
        priorTerminalToken: drainingRestores && result?.feed_caught_up && !result.recovery_pending &&
          !result.progress_checked ? state.sync_token : undefined,
        folderLoadCounts, folderLoadId,
        readStoredFamilies, readStoredPage, firstLoadInventory, brainReady,
        onWindow: (window, changesScanned) => {
          // A subsequent access failure throws through the loader. Only
          // report work that already reached the full checkpoint above.
          if (driveTurn) {
            driveTurn.read += window.created + window.updated;
            driveTurn.queue = retryCounts(window);
          }
          if (window.photos_off) totals.photos_off ??= 0;
          for (const key of Object.keys(totals)) totals[key] += window[key] ?? 0;
          write(`Drive window ${++windowNumber}: ${window.pages} ${window.pages === 1 ? "page" : "pages"}, ${changesScanned} changes scanned, ${window.created} added, ${window.updated} updated`);
        },
        validateProgress: ({ deadlineAt: end, maxEntries }) => revalidateIngestProgress({
          state, source: sourceName, proofs: state.drive_accepted_parts, checkpointKey: 'drive_progress_recheck', policyFingerprint:readPolicy,
          maxEntries, expired: () => now() >= end, together: concurrency > 1,
          // A request that starts in time may finish after its slice. Cut off at the end of the slice it looked
          // like a Brain that does not answer, and that ends Drive for the day.
          read: args => readCurrentParts({ base, adminKey, source: sourceName, request, assertOwned, deadlineAt:Math.min(deadlineAt, end + 10_000), now, ...args }),
          invalidate: uid => {
            delete state.done[uid];
            state.drive_restore_pending[uid] = { id: uid.slice(sourceName.length + 1), reason: 'current_database_unconfirmed' };
          }, save,
        }),
        display, limits: { ...limits, ...(flags.limit ? { maxFiles: Number(flags.limit) } : {}) }, retryFailures: !!flags.reset,
      });
      // Restores can leave more saved parts than one proof window can
      // check. Resume only when a write or the proof cursor advanced.
      const proof = state.drive_progress_recheck;
      const proofAdvanced = proof?.after && (proof.after !== after || proof.fingerprint !== fingerprint);
      if (result.recovery_pending) drainingRestores = true;
      continueAfterFeed = driveRepairPending(state) || firstLoadPending(state) || decisionCheckPending() || photosWaiting(state) > 0 ||
        (drainingRestores && result.more_history && (result.recovery_pending ||
          (!result.progress_checked && (proofAdvanced || result.created + result.updated > 0))));
      if (result.feed_caught_up && continueAfterFeed) requested.clear();
    } while (drain && !bootstrapLimit && !result.first_load_error && !result.brain_getting_ready && (!result.seeded || result.first_load) &&
      (!result.feed_caught_up || (continueAfterFeed && !storageWait(storagePercent,"history"))) && now() < deadlineAt);
    windowsFinished = true;
    Object.assign(result, totals);
    state.drive_incremental_last_run = { ...result, started_at: startedAt, completed_at: new Date(now()).toISOString() };
    state.drive_policy_fingerprint = policyFingerprint;
    // Incremental work does not prove every old document passed a new scanner.
    // Retain the old global fingerprint until a separately reviewed migration.
    delete state.drive_incremental_error;
    save();
    const ready = result.complete || (result.more_history && !result.review_required && !result.recovery_blocked);
    // Accepted files count as work even when the saved checkpoint leaves the
    // current feed unverified.
    const checkpointPending = ready && !result.complete;
    const metrics = driveReceiptMetrics(state,result.complete);
    // Keep the daily count available even if its final inventory read is missing.
    // A settled file is not pending work and cannot verify the inventory.
    if (driveTurn) driveTurn.unreadHeld = result.complete ? Object.values(state.drive_failures)
      .filter(failure => failure.code === unreadHold.code).length : 0;
    // Verify a quiet window only. Never count a just-written file twice.
    let reviewed = 0;
    const verifyHistory = flags["verify-drive-history"] === true;
    if (verifyHistory && result.complete && result.drive_feed_checked && !result.scanned &&
        !result.created && !result.updated && !result.unchanged && !result.first_load_error &&
        !metrics.counters.docs_failed && !metrics.counters.docs_refused && !unreadInputSummary(state).count) {
      const {verifyDriveHistory} = await import('./drive-reviewed-history.mjs');
      try {
        reviewed = await verifyDriveHistory({drive, getToken, state, policy, sourceName, policyFingerprint, readPolicy,
          scannerFingerprint, readStoredInventory, deadlineAt, now, assertOwned,
          readFamily: id => readDriveFamily({base, adminKey, source:sourceName, id, request, assertOwned}),
          readParts: proof => readCurrentParts({base, adminKey, source:sourceName, proof, request, assertOwned, deadlineAt, now}),
        });
      } catch (error) {
        if (error?.code === 'source_ingest_lock_lost') throw error;
        // An unavailable review cannot certify history or erase a feed check.
      }
      assertOwned?.();
    }
    const historyUnproven = verifyHistory ? !reviewed : firstLoadPending(state) || !result.first_load;
    const kept_copies = keptCopiesToSend(state.drive_pending_removals, keptHeld);
    await receipt({ source: sourceName, kind: "drive", status: ready ? "ready" : "error", lane: reviewed ? "sweep" : "incremental",
      started_at: startedAt, completed_at: new Date(now()).toISOString(), walk_complete: result.complete, complete_sweep: reviewed > 0,
      files_seen: result.scanned + reviewed, docs_added: result.created, docs_updated: result.updated,
      docs_unchanged: result.unchanged + reviewed,
      // The checkpoint receipt measures only accepted work. Publish the
      // saved set-aside tally when the provider check finishes.
      ...(checkpointPending ? { docs_refused: 0, docs_failed: 0 } : metrics.counters),
      provider_check_complete: !checkpointPending && !firstLoadPending(state) && result.feed_caught_up === true,
      ...(checkpointPending ? { checkpoint_pending: true } : {}),
      detail: [
        result.storage_wait ? storageLine(result.storage_wait) : null,
        result.storage_wait && result.photos_waiting ? `${result.photos_waiting} photos waiting` : null,
        firstLoadMessage(result.first_load),
        result.first_load_error,
        result.complete ? `Drive is up to date; pending_owner_decisions=${result.pending_removals}; historical_backfill_unproven=${Number(historyUnproven)}`
          : ready ? result.cause?.stage === "approved_root" ? ROOT_VERIFICATION_TIMEOUT
            : "Drive checkpoint saved; the bounded changes check will resume." : null,
        result.photos_off ? `photos_off=${result.photos_off}` : null,
        metrics.detail,
      ].filter(Boolean).join(". "),
      ...(!ready ? { issue_code: result.review_required && result.feed_caught_up !== true ? "SAFETY_REVIEW_REQUIRED" : "INGEST_FAILED",
        failure_evidence: driveFailureDetail(state, {feedCaughtUp:result.feed_caught_up,
          error: result.cause ? {driveCause:result.cause} : null,
          blocked:Boolean(result.progress_checked !== true || result.recovery_pending || state.drive_change_page || state.drive_removal_recheck_error || driveRepairPending(state) || firstLoadPending(state))}),
      } : {}), ...(kept_copies.length ? { kept_copies } : {}) });
    if (verifyHistory) write(reviewed
      ? `Drive history checked against current stored copies (${reviewed} files). Verify the history date in source status.`
      : "Drive history remains unverified. Check pending files, folder access and saved copies, then retry during a quiet window.");
    if (state.drive_last_spend_hold && result.complete) { delete state.drive_last_spend_hold; save(); }
    if (state.drive_repair?.selfcheck_pending && result.complete && typeof rerunAnswerSelfcheck === 'function' && now() < deadlineAt) {
      const checked = await rerunAnswerSelfcheck();
      state.drive_repair.selfcheck = {passed:checked?.passed === true,checked_at:new Date(now()).toISOString()};
      state.drive_repair.selfcheck_pending = checked?.passed !== true;
      save();
      for (const line of checked?.lines || []) write(line);
    }
    write(renderDriveIncrementalStatus(state, display));
    const { waiting, held, last } = driveTurn?.queue ?? retryCounts(result);
    if (daily && (waiting || held) && !result.first_load_error && !state.drive_removal_recheck_error &&
        !result.refused && !result.storage_wait &&
        (!result.cause || ["recovery_blocked", "file_failed"].includes(result.cause.stage))) {
      // An open folder walk, a saved list, a repair or photos are more than this queue.
      const more = firstLoadPending(state) || driveRepairPending(state) || photosWaiting(state) > 0 || Boolean(state.drive_change_page);
      result.drive_backlog = { waiting, held, more, retries: result.retryable_failures, read: result.created + result.updated,
        ...(last ? { tried_last: true } : {}),
        ...(result.failure_streak ? { failure_streak: result.failure_streak } : {}),
        open_list: state.drive_change_page?.offset < state.drive_change_page?.changes.length,
        reviews: driveFailureDetail(state).reason_counts.removal_hold || 0,
        feed_caught_up: result.feed_caught_up === true, file_errors: result.failed > (result.failed_retries || 0) };
    }
    return { ...result, unread_inputs: unreadInputSummary(state) };
  } catch (error) {
    if (error?.code === "source_ingest_lock_lost") throw error;
    if (error.llm_cap_exceeded) {
      state.drive_last_spend_hold = error.message;
      save();
    }
    write(renderDriveIncrementalStatus(state, display));
    const metrics = driveReceiptMetrics(state);
    try {
      await receipt({ source: sourceName, kind: "drive", status: "error", lane: "incremental", started_at: startedAt,
        completed_at: new Date(now()).toISOString(), complete_sweep: false, walk_complete: false, provider_check_complete: false,
        files_seen: totals.scanned, docs_added: totals.created, docs_updated: totals.updated, docs_unchanged: totals.unchanged,
        ...metrics.counters, detail: [state.drive_last_spend_hold,firstLoadMessage(driveFirstLoadProgress(state)),metrics.detail].filter(Boolean).join(" "),
        docs_failed: error.code === "storage_full" ? metrics.counters.docs_failed : Math.max(1, metrics.counters.docs_failed),
        issue_code: error.driveCause?.issue_code || "INGEST_FAILED",
        failure_evidence: driveFailureDetail(state, {error}),
        ...(error?.provider_help ? { help_provider: error.provider_help } : {}),
      });
    } catch (receiptError) {
      if (receiptError?.code === "source_ingest_lock_lost") throw receiptError;
      if (error.code === "storage_full") throw error;
      write("The failed check's source receipt could not be recorded. The local checkpoint remains authoritative.");
    }
    throw translateFailure(error, { settled: windowsFinished });
  }
}

/** Exact bounded physical-family proof. Unknown replies cannot clear a hold. */
export async function readDriveSingleFamily({ base, adminKey, source, id, request = fetch, assertOwned, partCount, database }) {
  const seen = new Set();
  let after = 0;
  for (;;) {
    assertOwned?.();
    const response = await request(`${base}/api/admin/brain/drive-family`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey },
      body: JSON.stringify({ source, file_id: id, ...(partCount ? {part_count:partCount, after} : {}) }), signal: AbortSignal.timeout(30_000),
    });
    assertOwned?.();
    if (!response.ok) throw Object.assign(new Error('Drive family readback failed; the accepted family remains held.'), { ...(response.status >= 500 ? { driveItemFailure:true } : {}), status:response.status });
    const body = await response.json();
    if (body?.source !== source || body.file_id !== id || body.base_doc_uid !== `${source}:${id}`) return false;
    if (!partCount) return body.same_identity_single_part === true;
    if (!database || !body.database || database.instance !== body.database.instance ||
        database.nonce !== body.database.nonce || database.generation !== body.database.generation ||
        !Array.isArray(body.parts) || !body.parts.length || body.parts.length > 50) return false;
    for (const n of body.parts) {
      if (!Number.isSafeInteger(n) || n < 1 || n > partCount || seen.has(n)) return false;
      seen.add(n);
    }
    if (body.more !== true) return body.more === false && seen.size === partCount;
    after = body.parts.at(-1);
  }
}

/** Reject mixed CLI/Worker generations before a single receipt or batch write. */
export async function verifyDriveIncrementalWorker(base, adminKey, { request = fetch, assertOwned = null } = {}) {
  const refuse = (reason, status) => Object.assign(
    new Error(`Drive ingest capability check failed: ${reason}. No source write was started.`), { status },
  );
  for (let attempt = 1; attempt <= 3; attempt++) {
    assertOwned?.();
    let response;
    try {
      response = await request(`${base}/api/admin/brain/ingest-capabilities`, {
        method: 'GET', headers: { 'X-Admin-Key': adminKey }, signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (error?.code === 'source_ingest_lock_lost') throw error;
      if (attempt < 3) continue;
      throw refuse(Number.isInteger(error?.status) ? `HTTP ${error.status}` : 'Worker request did not return an HTTP response', error?.status);
    }
    assertOwned?.();
    if (response.status !== 200) {
      if (attempt < 3 && (response.status >= 500 || [408, 425, 429].includes(response.status))) continue;
      throw refuse(`HTTP ${response.status}`, response.status);
    }
    let body;
    try { body = await response.json(); }
    catch { throw refuse('HTTP 200 returned invalid capability JSON'); }
    assertOwned?.();
    if (body?.writes_paused === true) throw refuse('writes_paused is true; resume Worker writes before retrying');
    const mismatches = [
      ...(body?.retained_revision_protocol === 1 ? [] : ['retained_revision_protocol']),
      ...(body?.bounded_source_receipts === true ? [] : ['bounded_source_receipts']),
      ...(Number.isSafeInteger(body?.schema_version) && body.schema_version >= 65 ? [] : ['schema_version']),
      ...(body?.writes_paused === false ? [] : ['writes_paused']),
    ];
    if (mismatches.length) {
      throw refuse(`HTTP 200 capability mismatch in ${mismatches.join(', ')}; complete the verified paired Worker update before retrying`);
    }
    return;
  }
}
