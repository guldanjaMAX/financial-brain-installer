import { canAttemptUnread, recordUnreadInput, resolveUnreadInput, unreadInputSummary, unreadEntry, unreadInputDecision, unreadInputHoldReason } from "../ingest/unread-inputs.mjs";
/** Bounded add/update-only Drive ingestion. Checkpoints contain metadata, never bytes. */
import { createHash } from 'node:crypto';
import { photoExtension, photoMime } from "../worker/src/lib/folder-photo-format.js";
import { extname } from "node:path";
import { DOWNLOAD_LIMIT, downloadLimitFor, triage, validDriveChangeId } from '../connectors/google-drive.mjs';
import { driveScanOnly, driveFailureDetail, driveFileAttentionPresentation, pairedDriveRemovalFailure, providerSetAsideOwnerCopy, providerWithheldReason } from '../worker/src/lib/source-receipt.js';
import { SMALL_SET_ASIDE_LIMIT } from '../worker/src/lib/owner-source-status.js';
import { readCurrentIngestParts, revalidateIngestProgress } from './ingest-part-proof.mjs';
import { driveRepairPosition } from './source-progress-checkpoint.mjs';
import { reconcileDriveRemovalDecisions, runDriveRepair, driveRepairPending, pendingDriveDecisionChecks,
  syncDriveFirstLoad, driveFirstLoadProgress, runDriveFirstLoad } from './drive-repair.mjs';
import { removalKept, removalObservation, settleWaitingRemovals } from './removal-review-policy.mjs';
export const DRIVE_CHANGE_LIMITS = Object.freeze({ pageSize: 50, maxPages: 2, maxFiles: 100, timeBudgetMs: 60_000 });
const ROOT_VERIFICATION_BUDGET_MS = 120_000;
const ROOT_BATCH_SIZE = 4;
const ROOT_VERIFICATION_TIMEOUT = "Checking access to approved Google Drive folders timed out. Check folder access and try again.";
const ROOT_PERMISSION_DENIED = "Restore access to the approved Google Drive folder so the change check can finish.";
const validChangeCheckpoint = (page, token) => page?.token === token && Array.isArray(page.changes) &&
  Number.isInteger(page.offset) && page.offset >= 0 && page.offset <= page.changes.length &&
  typeof page.nextToken === 'string' && Boolean(page.nextToken) && page.nextToken.trim() === page.nextToken &&
  (page.nextToken !== token || page.terminal === true && page.changes.length === 0);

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

function setAsideReason(failure) {
  if (failure.retryable !== false) return null;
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
  if (reason && !retained) return reason;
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
    error: state.drive_incremental_error || null,
    page_pending: Boolean(state.drive_change_page),
    recovery_pending: Object.keys(state.drive_restore_pending || {}).length,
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
  drive, getToken, state, save, sourceName, policy, policyFingerprint, processFile,
  now = Date.now, deadlineAt = Infinity, limits = {}, retryFailures = false, display = String,
  requested = new Set(), onWindow, folderLoadCounts, folderLoadId, bootstrapLimit = 0, retryUnread = () => false,
  dailyRecent = false, priorTerminalToken, validateProgress = async () => true,
  // "Clean my Brain": true when the owner removed this file from the Brain.
  isOwnerRemoved = async () => false,
  readStoredFamilies, readStoredPage, firstLoadInventory, runStartedAt,
}) {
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
  save = checkpointWriter(save);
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
  const windowDeadline = Math.min(deadlineAt, started + budget.timeBudgetMs);
  const withinBudget = () => result.scanned < budget.maxFiles && now() < windowDeadline;
  const firstChecked = driveFirstLoadProgress(state)?.checked || 0;
  const initialRestores = Object.keys(state.drive_restore_pending).length;
  const startOffset = state.drive_change_page?.offset || 0;
  let progressChecked = false;
  let feedStarted = false;
  let retriesDeferred = false;
  let repairAdvanced = false;
  let windowFailed = false;
  let changesScanned = 0;
  let photoRetries = 0;
  const failure = (file, reason, code = "file_failed", retryable = true, details = {}) => {
    const uid = details.key || `${sourceName}:${file.id}`;
    const previous = state.drive_failures[uid];
    const version = details.version || previous?.version || state.done[uid];
    // A transient retry must surface as retryable without destroying the
    // earlier unresolved version/reason. Keep one prior skip, never a chain.
    const priorSkip = retryable ? (previous?.retryable === false ? previous : previous?.prior_skip) : null;
    const known = !retryable && previous?.retryable === false && previous.code === code &&
      previous.version === version && previous.observed_at;
    state.drive_failures[uid] = { id: file.id, name: display(file.name || file.id),
      reason: display(reason), code, retryable, retry_class:retryable ? 'retry' : 'owner_recovery',
      version:version || null, version_basis:details.version ? 'observed' : previous?.version ? 'previous_failure' : state.done[uid] ? 'accepted' : 'unavailable',
      ...(priorSkip ? { prior_skip: { reason:priorSkip.reason, code:priorSkip.code, version:priorSkip.version,
        retry_class:priorSkip.retry_class, observed_at:priorSkip.observed_at,
        ...(priorSkip.parts ? { parts:priorSkip.parts } : {}) } } : {}),
      ...(details.parts ? { parts:details.parts } : {}),
      ...(["no_text_layer", "parse"].includes(details.failure_class) ? {failure_class:details.failure_class} : {}), observed_at: known || timestamp() };
    state.skipped[uid] = display(reason);
    if (code === "credential_refused") result.refused++;
    else if (!listedReason(state, uid, state.drive_failures[uid], runStartedAt)) result.failed++;
    save();
  };
  const pending = (id, reason, name = null, repairObservation = false) => {
    const uid = `${sourceName}:${id}`;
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
  const metadata = new Map();
  // Identify a provider slot without retaining the malformed ID it carried.
  const changeKey = (page, index) => `${sourceName}-change:${createHash("sha256")
    .update(JSON.stringify([page.token, index])).digest("hex")}`;
  // This is the ONE entry boundary, shared by saved-page work and fair
  // retries. Every delegated step and synchronous decision lives inside it.
  // Feed settlement follows only a successful result or a durable visible gap.
  const process = async (change, { recovery = false, repair = false, firstLoad = false, deadlineAt, page, index } = {}) => {
    const id = change.fileId, uid = `${sourceName}:${id}`;
    let file = change.file, version, folder = '', metadataRead = false, written = false;
    const opts = firstLoad ? {deadlineAt,now} : undefined;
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
      if (!firstLoad && !hasRetainedCopy(uid) && Array.isArray(file?.parents) && file.parents.every(validDriveChangeId)) {
        let scope;
        try { scope = await drive.changeScope(getToken, file, { ...policy, metadata }); }
        catch { /* Let the current metadata path determine the durable outcome. */ }
        if (scope?.inScope === false && !scope.unresolved) {
          settleOutsideScope(id, uid, file);
          return;
        }
      }
      // Admission and retained-copy decisions still use current file metadata.
      file = await drive.getFileMetadata(getToken, id, opts);
      metadataRead = true;
      if (file?.id !== id || (file.trashed !== true &&
          file.parents != null && !Array.isArray(file.parents))) {
        throw new Error("Drive current file metadata is incomplete or mismatched");
      }
      if (file.trashed === true) {
        if (!firstLoad) { pending(id, "trashed", file.name); delete state.drive_failures[uid]; }
        return;
      }
      const scope = await drive.changeScope(getToken, file, { ...policy, metadata, opts });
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
      const priorDecision = state.drive_pending_removals[uid];
      if (!firstLoad && priorDecision?.reason !== "replacement_family_needs_review") delete state.drive_pending_removals[uid];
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
        if (!firstLoad) pending(id, "source_policy", file.name, repair);
        state.skipped[uid] = display(excluded); delete state.drive_failures[uid]; result.skipped++;
        return {descend:false};
      }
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
      if (await isOwnerRemoved(uid)) {
        counts?.skipped(id,"owner_removed",file.name);
        state.skipped[uid] = display("you removed this item with Clean my Brain (OWNER_REMOVED)");
        delete state.drive_failures[uid];
        result.skipped++;
        return;
      }
      const outcome = await processFile({ ...file, scope_root_ids: scope.rootIds }, folder, tally => {
        written = true;
        for (const key of ["created", "updated", "unchanged", "refused"]) result[key] += tally[key] || 0;
      }, opts);
      if (outcome.familyReview) pending(id, "replacement_family_needs_review", file.name);
      else if (outcome.familyVerified && state.drive_pending_removals[uid]?.reason === 'replacement_family_needs_review') {
        delete state.drive_pending_removals[uid];
      }
      if (outcome.skip) {
        counts?.skipped(id,outcome.skip.code,file.name);
        failure(file, outcome.skip.reason, outcome.skip.code, outcome.skip.retryable === true,
          { version:outcome.version || drive.driveVersion(file, folder), parts:outcome.skip.parts, failure_class:outcome.skip.failure_class });
        result.skipped++;
        if (outcome.skip.retryable === true) state.drive_retry_feed_pending = true;
        return { setAside: Boolean(setAsideReason(state.drive_failures[uid])) };
      }
      if (outcome.created || outcome.updated) counts?.accepted(id,outcome.readKind);
      if (!written) for (const key of ["created", "updated", "unchanged", "refused"]) result[key] += outcome[key] || 0;
      delete state.drive_failures[uid];
      delete state.skipped[uid];
      delete state.drive_restore_pending[uid];
      return { prepared: true };
    } catch (error) {
      // A definitive per-page OCR reply can arrive after the walk deadline.
      // Save the retry before moving the offset, even in that case.
      const photoOcrOnly = (error.code === 'owner_upload_ocr_unavailable' && error.status === 502) ||
        (error.code === 'owner_upload_ocr_retry_later' && error.status === 425);
      // A timed-out Brain readback must keep the item retryable even after the first-load budget expires.
      if (error.llm_cap_exceeded || error.checkpointFailure || error.code === 'source_ingest_lock_lost' ||
          !photoOcrOnly && !error.driveRequestTimeout &&
          firstLoad && (error.reason === 'requestDeadline' || now() >= deadlineAt)) throw error;
      const permanent = drive.isPermanentFileFailure(error);
      if (permanent && !firstLoad) {
        pending(id, "removed_or_access_lost", file?.name);
        // Persist the KEEP review and retired restore together in the failure checkpoint.
        delete state.drive_restore_pending[uid];
      }
      // A failure in version calculation must not defeat the failure recorder.
      // Accepted-version fallback is marked when current metadata is unavailable.
      try { if (metadataRead) version = drive.driveVersion(file, folder); } catch { /* prior accepted version remains evidence */ }
      const held = error.driveFailure;
      failure({ ...(file || change.file), id }, held?.reason || error.message || "Drive file processing failed",
        permanent ? 'file_unavailable' : held?.code, permanent ? false : held?.retryable ?? true,
        { version, ...held });
      // One photo's failed or held private OCR call (HTTP 502 or 425) is about that
      // page, not the run. Keep it as a visible retry and let the walk and feed go on.
      if (photoOcrOnly) photoRetries++;
      if (!permanent && !photoOcrOnly && runWideFailure(error, recovery)) throw error;
      result.skipped++;
      state.drive_retry_feed_pending = true;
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
  const canComplete = () => progressChecked && Object.keys(state.drive_restore_pending).length === 0 &&
    !driveRepairPending(state) && !firstLoadPending(state) && settledFiles() &&
    Object.entries(state.drive_pending_removals).every(([uid, decision]) =>
      decision?.reason === 'legacy_owner_review' || settledRemoval(uid));
  try {
    settleWaitingRemovals({decisions:state.drive_pending_removals,sourceName,now:now(),save});
    const canWalk = typeof drive.listFolderPage === 'function' && typeof firstLoadInventory === 'function';
    if (canWalk) syncDriveFirstLoad(state,policy,save);
    const firstLoad = async (maxFiles, end) => {
      if (!canWalk || !firstLoadPending(state)) return;
      const inventory = async (...args) => {
        try { return await firstLoadInventory(...args); }
        catch (error) {
          // The inventory timer is capped by this walk's deadline. HTTP wraps
          // TimeoutError. Only a productive walk without new failures can yield.
          if (error.code === 'NETWORK_UNREACHABLE' && error.transport === 'timeout' && error.retryable === true &&
              now() >= end && !result.failed && !result.refused && driveFirstLoadProgress(state).checked > firstChecked)
            error.reason = 'requestDeadline';
          throw error;
        }
      };
      try {
        await runDriveFirstLoad({drive,getToken,state,sourceName,policy,process,readStoredFamilies:inventory,save,now,
          deadlineAt:end,maxFiles,maxPages:budget.maxPages});
      } catch (error) {
        if (error.reason === 'requestDeadline' || now() >= end && ['AbortError','TimeoutError'].includes(error.name)) return;
        if (error.driveRequestTimeout || error.llm_cap_exceeded || error.checkpointFailure || error.code === 'source_ingest_lock_lost' || result.seeded) throw error;
        result.first_load_error = display(error.message || 'Drive could not finish checking an approved folder.');
      }
    };
    if (!state.sync_token) {
      // Capture the feed before listing so changes during the walk replay.
      state.sync_token = await drive.startPageToken(getToken, canWalk ? {deadlineAt:windowDeadline,now} : undefined);
      state.drive_change_token_at = timestamp();
      result.seeded = true;
      save();
      if (canWalk) {
        await firstLoad(bootstrapLimit || Math.max(1,Math.floor(budget.maxFiles / 2)), windowDeadline);
      } else if (bootstrapLimit) {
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
    // Proof and removal inventory can spend the whole window, even with
    // retries disabled. Give every daily its changes turn before those reads.
    let feedFirst = dailyRecent;
    if (feedFirst) result.recent_pass = true;
    if (!feedFirst && canWalk && (firstLoadPending(state) || priorTerminalToken !== state.sync_token) && withinBudget()) {
      // A saved, covered page anchors this new work to the existing feed.
      // An expired or malformed feed must still go through reviewed recovery.
      const prior = state.drive_change_page;
      if (!prior) {
        if (requested.has(state.sync_token)) throw new Error("Drive repeated a change page token");
        const observed = await drive.listChangePage(getToken,state.sync_token,{pageSize:budget.pageSize,deadlineAt:windowDeadline,now});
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
      feedFirst = !state.drive_history_turn && Boolean(page.changes.length ||
        prior && (page.nextToken !== page.token || page.root_verification || driveRepairPending(state) || budget.maxFiles === 1));
    }
    if (canWalk) state.drive_history_turn = feedFirst;
    const backgroundLimit = () => Math.min(budget.maxFiles - result.scanned, Math.max(1, Math.floor(budget.maxFiles / 2)));
    const walkSlice = () => firstLoad(backgroundLimit(),
      Math.min(windowDeadline, started + budget.timeBudgetMs / 2));
    if (!feedFirst && withinBudget()) await walkSlice();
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
        deadlineAt:windowDeadline,maxFiles:backgroundLimit(),maxPages:budget.maxPages});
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
      const observed = await drive.listChangePage(getToken,state.sync_token,{pageSize:budget.pageSize});
      const checkedPage = {token:state.sync_token,...observed,offset:0};
      if (!validChangeCheckpoint(checkedPage,state.sync_token)) throw new Error('Drive saved page checkpoint is invalid; preserve it for review');
      if (!cached) {state.drive_change_page = checkedPage;requested.add(state.sync_token);save();}
      await repairSlice();
    }
    const retryCandidates = () => [...new Set([
      ...Object.keys(state.drive_failures).filter(uid => state.drive_failures[uid].id !== null &&
        state.drive_failures[uid].code !== 'first_load_folder_scope' &&
        (retryFailures || state.drive_failures[uid].retryable === true || retryUnread(uid)) &&
        (retryFailures || !unreadEntry(state,uid) || unreadEntry(state,uid).status === "retrying" || retryUnread(uid))),
      ...Object.keys(state.drive_pending_removals).filter(uid =>
        state.drive_pending_removals[uid].reason === 'replacement_family_needs_review'),
      ...Object.keys(state.drive_restore_pending),
    ])].filter(uid => !state.drive_change_page?.changes.slice(state.drive_change_page.offset)
      .some(change => `${sourceName}:${change.fileId}` === uid));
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
      for (let i = 0; i < retryLimit; i++) {
        if (!withinBudget()) break;
        const uid = candidates[(start + i) % candidates.length];
        const entry = state.drive_failures[uid] || state.drive_pending_removals[uid] || state.drive_restore_pending[uid];
        state.drive_retry_after = uid;
        // Save before any interruptible item step. Even a request that spends
        // the whole time budget cannot take the next run's feed opportunity.
        state.drive_retry_feed_pending = true;
        if (budget.maxFiles === 1) state.drive_retry_single_turn = 'feed';
        save();
        await process({ fileId: entry.id, file: { id: entry.id, name: entry.name } }, { recovery:true });
        save();
      }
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
    while (withinBudget() && result.pages < budget.maxPages) {
      metadata.delete(metadata.get("root")?.id);
      for (const id of roots) metadata.delete(id);
      if (!state.drive_change_page) {
        if (requested.has(state.sync_token)) throw new Error("Drive repeated a change page token");
        requested.add(state.sync_token);
        const page = await drive.listChangePage(getToken, state.sync_token, { pageSize: budget.pageSize });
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
      // Older checkpoints have no exact part proof. A bare page offset never
      // certifies an accepted version, even when the family still exists.
      for (let i = 0; i < page.offset; i++) {
        const change = page.changes[i];
        const uid = change.fileId === null ? changeKey(page, i) : `${sourceName}:${change.fileId}`;
        if (!change.removed && !state.skipped[uid] && !state.drive_pending_removals[uid] &&
            !state.drive_failures[uid] && !state.drive_accepted_parts?.[uid]) {
          page.offset = i; save(); break;
        }
      }
      while (page.offset < page.changes.length && withinBudget()) {
        if (state.drive_retry_feed_pending !== false) {
          state.drive_retry_feed_pending = false;
          save();
        }
        const change = page.changes[page.offset];
        await process(change, { page, index: page.offset });
        const previousPosition = state.drive_change_feed_position;
        if (typeof change.time === "string" &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(change.time) &&
            Number.isFinite(Date.parse(change.time))) {
          state.drive_change_feed_position = change.time;
        }
        page.offset++;
        try { save(); }
        catch (error) {
          page.offset--;
          if (previousPosition === undefined) delete state.drive_change_feed_position;
          else state.drive_change_feed_position = previousPosition;
          throw error;
        }
      }
      if (page.offset !== page.changes.length) break;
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
        result.pages--;
        result.feed_caught_up = false;
        result.complete = false;
        throw error;
      }
      if (page.terminal) break;
    }
    // A fast terminal page has already proved the feed usable. Spend spare
    // capacity on history without an extra changes request.
    if (feedFirst && !dailyRecent && result.feed_caught_up && withinBudget()) {
      if (firstLoadPending(state)) await walkSlice();
      if (!firstLoadPending(state) && driveRepairPending(state) && typeof readStoredPage === 'function' && withinBudget())
        await repairSlice();
    }
    // Fresh account-wide events need the same absence check as carried ones.
    // Otherwise a harmless event could ask for owner attention until tomorrow.
    await recheckDecisions();
    settleWaitingRemovals({decisions:state.drive_pending_removals,sourceName,now:now(),save});
    // A saved page can be unfinished or contain a retryable item. Neither
    // means that the independent restore queue has had a turn yet.
    if (feedFirst && !result.cause && (result.pages || state.drive_change_page)) {
      retriesDeferred = retryCandidates().length > 0;
    }
    if (result.feed_caught_up) result.complete = canComplete();
    return result;
  } catch (error) {
    // A token alone proves no work. Keep the interrupted offset and let the
    // final checkpoint save and the usual recovery vetoes decide continuation.
    if (error.driveRequestTimeout && !error.checkpointFailure && state.sync_token &&
        (result.pages || state.drive_change_page?.offset || driveFirstLoadProgress(state)?.checked ||
          Object.keys(state.drive_accepted_parts || {}).length)) {
      result.cause = { stage: "brain_request_timeout", issue_code: "NETWORK_UNREACHABLE" };
      return result;
    }
    windowFailed = true;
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
    result.drive_feed_checked = !windowFailed && result.feed_caught_up === true && progressChecked &&
      result.recovery_pending === 0 && !state.drive_change_page && !state.drive_removal_recheck_error && !driveRepairPending(state) && !firstLoadPending(state);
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
    // A quiet daily page deliberately gave restores no turn. Hand them
    // one ordinary window, still subject to the usual progress and error gates.
    const restoreAdvanced = Object.keys(state.drive_restore_pending).length < initialRestores &&
      !Object.keys(state.drive_restore_pending).some(uid => state.drive_failures[uid]?.retryable === true);
    const restoring = result.recovery_pending > 0 &&
      (retriesDeferred || restoreAdvanced || advancing && !result.retryable_failures);
    // A first-load folder cursor can advance without a write or a smaller
    // queue. The daily loop checks its saved position. A held-family repair
    // still needs measured progress, not just a freshly fetched page.
    const folderPending = firstLoadPending(state);
    // A carried write retry can block recovery while an independent folder
    // walk is committing entries. Keep its error receipt, but let the daily
    // use its remaining lease. A new failure or a page fetch alone earns no turn.
    const recoveryBlocked = result.recovery_pending > 0 && !restoring &&
      (result.retryable_failures > 0 || !folderPending);
    const walkAdvanced = folderPending && result.first_load.checked > firstChecked &&
      result.failed === photoRetries && !result.refused && !result.cause;
    // Either pass can spend the window before reaching an old decision error.
    // Keep the error for the next attempt. A failed read still vetoes this one.
    const recheckDeferred = ((retriesDeferred && advancing) || walkAdvanced) &&
      checkedDecisions.size === 0 && now() >= windowDeadline;
    const decisionBlocked = checking.size > 0 && Boolean(state.drive_removal_recheck_error) && !recheckDeferred;
    const continuationBlocked = (recoveryBlocked && !walkAdvanced) || decisionBlocked;
    // Generic unread holds left by an older replay are rechecked ten per window.
    // Keep the saved checkpoint open until each one has had its metadata recheck.
    const holdRecheckPending = Object.entries(state.drive_failures).some(([uid, failure]) =>
      failure.code === "unread_input_held" && failure.id !== null && retryUnread(uid));
    result.more_history = (feedStarted || result.seeded && (checking.size > 0 || result.first_load)) &&
      !windowFailed && !continuationBlocked && !result.first_load_error &&
      (retriesDeferred || restoring || !result.feed_caught_up || !progressChecked || driveRepairPending(state) || folderPending || checking.size > 0 || holdRecheckPending);
    // The loader wraps an incomplete window. Preserve the gate that stopped it,
    // without copying any file identity or provider message into the daily log.
    if (folderPending && !windowFailed && !result.cause && !result.review_required &&
        (result.first_load_error || decisionBlocked || recoveryBlocked)) {
      const stage = result.failed ? 'file_failed' : result.refused ? 'file_refused'
        : result.first_load_error ? 'first_load_error' : !decisionBlocked ? 'recovery_blocked'
        : checkedDecisions.size ? 'decision_read_failed' : 'decision_read_pending';
      result.cause = { issue_code: 'INGEST_FAILED', stage };
    }
    if (recoveryBlocked && result.more_history) result.recovery_blocked = true;
    state.drive_incremental_last_run = { ...result, started_at: new Date(started).toISOString(), completed_at: timestamp() };
    save();
    onWindow?.(result, changesScanned);
  }
}

/** Adapter retains the existing envelope identity, scanner and batch writer. */
export async function driveIncrementalCommand({
  drive, getToken, state, save, sourceName, policy, policyFingerprint,
  scannerOn, scannerFingerprint, ocr, batchStream, splitOversized, sendBatches,
  retrySleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  sanitize, refusalOf, rememberAccepted, rememberFamily, acknowledgeOcr, display, receipt,
  base, adminKey, statePath, assertOwned, flags, now, deadlineAt = Infinity, limits, write, translateFailure = (error) => error,
  maxMinutes = 30, bootstrapLimit = 0, folderLoadCounts, folderLoadId, dailyRecent,
  isOwnerRemoved = async () => false,
  readDriveFamily = readDriveSingleFamily, readCurrentParts = readCurrentIngestParts, request = fetch,
  readStoredFamilies, readStoredPage, firstLoadInventory, readStoredInventory, rerunAnswerSelfcheck,
}) {
  save = checkpointWriter(save);
  const started = now();
  const startedAt = new Date(started).toISOString();
  const unreadVersionFor = (version, code, legacy=false) => {
    const fields = [version,policyFingerprint,Boolean(ocr),ocr?.maxPages];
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
  const forcedUnread = new Set();
  const legacyReaderCodes = new Set([...Object.keys(SET_ASIDE_CODES), "extraction_refused", "ocr_page_timeout", "pdf_timeout", "file_unavailable"]);
  for (const [uid, failure] of Object.entries(state.drive_failures || {})) {
    if (!unreadEntry(state,uid) && legacyReaderCodes.has(failure.code)) {
      const observed = Date.parse(failure.observed_at || "");
      recordDriveUnread(uid,unreadVersionFor(failure.version || null, failure.code, ["non_text_media","unsupported_extension","download_limit"].includes(failure.code)),{skip:failure},Number.isFinite(observed)?observed:now());
    }
  }
  if (state.unread_inputs) save();
  // Older clients replaced a reader exclusion with a generic hold on replay.
  // Recheck those identities within the ordinary retry budget using metadata only.
  const legacyReaderHold = (uid, entry, failure) => failure?.code === "unread_input_held" &&
    failure.retryable === false && uid === `${sourceName}:${failure.id}` &&
    entry?.status === "review" && ["unsupported", "too_large"].includes(entry.reason);
  const retryUnread = uid => {
    const entry = unreadEntry(state,uid), failure = state.drive_failures?.[uid];
    return Boolean(entry && failure && (entry.revision !== unreadVersionFor(failure.version || null, failure.code) ||
      (legacyReaderHold(uid, entry, failure) && entry.drive_skip_code !== null)));
  };
  // Callers with a lease already own their continuation loop. An explicit file
  // limit also keeps its one-window meaning.
  const drain = !Number.isFinite(deadlineAt) && !flags.limit;
  if (drain || flags["max-minutes"] !== undefined) {
    deadlineAt = Math.min(deadlineAt ?? Infinity, started + maxMinutes * 60_000);
  }
  const checkSingleFamily = async (file, version, keep) => {
    const uid = `${sourceName}:${file.id}`;
    if (keep.length !== 1 || keep[0] !== uid) return false;
    const verified = await readDriveFamily({ base, adminKey, source: sourceName, id: file.id, request, assertOwned });
    if (!verified) return false;
    const plan = state.ingest_pending_families?.[uid];
    if (plan) {
      if (plan.stateKey !== uid || plan.hash !== version || plan.family?.base_doc_uid !== uid ||
          plan.family?.family_kind !== 'structural' || plan.family?.keep_doc_uids?.length !== 1 ||
          plan.family.keep_doc_uids[0] !== uid) return false;
      delete state.ingest_pending_families[uid];
    }
    return true;
  };
  const processFile = async (file, folder, recordWritten, opts) => {
    const uid = `${sourceName}:${file.id}`, version = drive.driveVersion(file, folder);
    const unreadVersion = unreadVersionFor(version, state.drive_failures[uid]?.code);
    const force = flags.reset && !forcedUnread.has(uid);
    if (!force && !canAttemptUnread(state, uid, unreadVersion, now())) {
      const entry = unreadEntry(state, uid);
      const previous = state.drive_failures[uid];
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
        entry.drive_skip_code = null;
      }
      return { skip: { id: file.id, path: file.name, code: "unread_input_held", retryable: false,
        reason: unreadInputHoldReason(entry) } };
    }
    if (force) forcedUnread.add(uid);
    const scanned = state.drive_scanned_versions?.[uid];
    if ((state.credential_scanner_fingerprint === scannerFingerprint ||
        (scanned?.fingerprint === scannerFingerprint && scanned.version === version)) && state.done[uid] === version) {
      const saved = state.drive_accepted_parts?.[uid];
      const proof = saved?.revision === version && saved.policy_fingerprint === policyFingerprint
        ? await readCurrentParts({base,adminKey,source:sourceName,proof:saved,request,assertOwned}) : null;
      if (!proof || proof.parts.length !== saved.parts.length) {
        // A restored database can retain the family while losing one part.
        // Invalidate only this version and fall through to the normal writer.
        delete state.done[uid];
        if (state.drive_accepted_parts) delete state.drive_accepted_parts[uid];
        save();
      } else {
        state.drive_accepted_parts[uid] = {...saved,...proof};
        if (state.drive_pending_removals?.[uid]?.reason === 'replacement_family_needs_review' || state.ingest_pending_families?.[uid]) {
          const familyVerified = await checkSingleFamily(file, version, [uid]);
          return { unchanged: 1, familyVerified, familyReview: !familyVerified };
        }
        return { unchanged: 1 };
      }
    }
    let prepared;
    try { prepared = await drive.toEnvelope(getToken, file, { sourceName, pathOf: () => folder, ocr }, opts); }
    catch (error) {
      // Unexpected extractor exceptions may contain source text or paths. Keep
      // typed provider/OCR/ownership failures intact for the shared boundary.
      if (error && !error.code && !error.reason && !error.status &&
          !error.providerStatus && !error.fatal && !error.driveFailure &&
          !error.needsReauth && !error.system_evidence &&
          !['AbortError','TimeoutError'].includes(error.name)) {
        recordUnreadInput(state, uid, unreadVersionFor(version), { skip: {code:"extraction_failed"} }, now());
        save();
        error.driveFailure = { reason:'Drive item processing failed; its prior family was retained for retry',
          code:'file_failed', retryable:true };
      }
      throw error;
    }
    if (!prepared) throw new Error("Drive produced no document outcome");
    const unread = recordDriveUnread(uid, unreadVersionFor(version, prepared.skip?.code), prepared, now());
    if (unread) save();
    if (prepared.skip) return prepared;
    const envelope = sanitize(prepared.envelope);
    envelope.metadata = { ...envelope.metadata, brain_retained_ingest: 1 };
    const refusal = refusalOf(envelope, scannerOn);
    if (refusal) return { skip: { reason: refusal.reason, code: "credential_refused" } };
    const parts = splitOversized(envelope);
    const accepted = new Set();
    const failures = [];
    const tally = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0 };
    for await (const group of batchStream([file], async () => ({ envelopes: parts,
      hash: prepared.version, stateKey: uid, deferState: true }))) {
      let pending = group;
      for (let attempt = 0; attempt < 2; attempt++) {
        const rejected = [];
        const part = await sendBatches({ base, adminKey, groups: [pending], state, statePath, skips: [], quiet: true,
          saveState: () => save(), assertOwned, deadlineAt, now,
          onResult: (item, result) => {
            if (["created", "updated", "unchanged"].includes(result.status)) accepted.add(item.envelope.source_id);
            else rejected.push({ item, result });
          } });
        for (const key of Object.keys(tally)) tally[key] += Number(part?.[key] || 0);
        // Retry the same prepared bytes only for an explicit temporary write
        // failure. A refusal or mixed admission decision keeps the usual hold.
        if (attempt === 0 && rejected.length && rejected.length === part.failed &&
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
        for (const { item, result } of rejected) failures.push(partFailure(item, result));
        break;
      }
    }
    if (accepted.size !== parts.length || tally.failed || tally.refused) {
      const retry=failures.find(f=>f.retryable);
      const held={ ...(retry || failures[0] || partFailure({ envelope:{ source_id:file.id } },{})),
        version:prepared.version, parts:failures };
      if (failures.length > 0 && !retry) return { skip:held, version:prepared.version };
      throw Object.assign(new Error(held.reason),{ driveFailure:held });
    }
    // Successful retained writes remain measured even when later settlement
    // (OCR acknowledgement or family readback) leaves this identity retryable.
    const written = { created:tally.created > 0 ? 1 : 0, updated:tally.created === 0 && tally.updated > 0 ? 1 : 0,
      unchanged:tally.created === 0 && tally.updated === 0 ? 1 : 0 };
    const proof = await readCurrentParts({base,adminKey,source:sourceName,envelopes:parts,request,assertOwned});
    if (proof?.parts.length !== parts.length) throw new Error('Drive parts are not all readable in the current database; retry the file.');
    recordWritten(written);
    state.drive_accepted_parts ||= {};
    state.drive_accepted_parts[uid] = {...proof,revision:prepared.version,policy_fingerprint:policyFingerprint};
    await acknowledgeOcr(prepared.ocrPageRequestIds || []);
    const keep = parts.map((part) => `${part.source_type}:${part.source_id}`);
    rememberFamily([{ stateKey: uid, hash: prepared.version, base_doc_uid: uid,
      keep_doc_uids: keep, family_kind: "structural" }]);
    rememberAccepted(state, { stateKey: uid, hash: prepared.version, skipKeys: [file.id], legacyPartRoot: file.id });
    if (!unread) resolveUnreadInput(state, uid);
    state.drive_scanned_versions ||= {};
    state.drive_scanned_versions[uid] = { fingerprint: scannerFingerprint, version: prepared.version };
    // Save a conservative hold with acceptance before readback can interrupt.
    state.drive_pending_removals[uid] = { id: file.id, reason: 'replacement_family_needs_review',
      name: display(file.name), observed_at: new Date(now()).toISOString() };
    save();
    const familyVerified = await checkSingleFamily(file, prepared.version, keep);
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
  const totals = { pages: 0, scanned: 0, created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0, skipped: 0 };
  try {
    await receipt({ source: sourceName, kind: "drive", status: "indexing", lane: "incremental", started_at: startedAt,
      detail: "Drive bounded add/update-only changes check started" });
    do {
      const { after, fingerprint } = state.drive_progress_recheck || {};
      result = await runDriveIncremental({
        drive, getToken, state, save, sourceName, policy, policyFingerprint, processFile, now, deadlineAt, isOwnerRemoved, requested, bootstrapLimit, retryUnread,
        // Leased daily runs already make this distinction in the scheduler.
        dailyRecent: dailyRecent && windowNumber === 0, runStartedAt:started,
        priorTerminalToken: drainingRestores && result?.feed_caught_up && !result.recovery_pending &&
          !result.progress_checked ? state.sync_token : undefined,
        folderLoadCounts, folderLoadId,
        readStoredFamilies, readStoredPage, firstLoadInventory,
        onWindow: (window, changesScanned) => {
          for (const key of Object.keys(totals)) totals[key] += window[key];
          write(`Drive window ${++windowNumber}: ${window.pages} ${window.pages === 1 ? "page" : "pages"}, ${changesScanned} changes scanned, ${window.created} added, ${window.updated} updated`);
        },
        validateProgress: ({ deadlineAt, maxEntries }) => revalidateIngestProgress({
          state, source: sourceName, proofs: state.drive_accepted_parts, checkpointKey: 'drive_progress_recheck', policyFingerprint,
          maxEntries, expired: () => now() >= deadlineAt,
          read: args => readCurrentParts({ base, adminKey, source: sourceName, request, assertOwned, deadlineAt, now, ...args }),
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
      continueAfterFeed = driveRepairPending(state) || firstLoadPending(state) || decisionCheckPending() ||
        (drainingRestores && result.more_history && (result.recovery_pending ||
          (!result.progress_checked && (proofAdvanced || result.created + result.updated > 0))));
      if (result.feed_caught_up && continueAfterFeed) requested.clear();
    } while (drain && !bootstrapLimit && !result.first_load_error && (!result.seeded || result.first_load) &&
      (!result.feed_caught_up || continueAfterFeed) && now() < deadlineAt);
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
    // Verify a quiet window only. Never count a just-written file twice.
    let reviewed = 0;
    const verifyHistory = flags["verify-drive-history"] === true;
    if (verifyHistory && result.complete && result.drive_feed_checked && !result.scanned &&
        !result.created && !result.updated && !result.unchanged && !result.first_load_error &&
        !metrics.counters.docs_failed && !metrics.counters.docs_refused && !unreadInputSummary(state).count) {
      const {verifyDriveHistory} = await import('./drive-reviewed-history.mjs');
      try {
        reviewed = await verifyDriveHistory({drive, getToken, state, policy, sourceName, policyFingerprint,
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
        firstLoadMessage(result.first_load),
        result.first_load_error,
        result.complete ? `Drive is up to date; pending_owner_decisions=${result.pending_removals}; historical_backfill_unproven=${Number(historyUnproven)}`
          : ready ? result.cause?.stage === "approved_root" ? ROOT_VERIFICATION_TIMEOUT
            : "Drive checkpoint saved; the bounded changes check will resume." : null,
        metrics.detail,
      ].filter(Boolean).join(". "),
      ...(!ready ? { issue_code: result.review_required && result.feed_caught_up !== true ? "SAFETY_REVIEW_REQUIRED" : "INGEST_FAILED",
        failure_evidence: driveFailureDetail(state, {feedCaughtUp:result.feed_caught_up,
          error: result.cause ? {driveCause:result.cause} : null,
          blocked:Boolean(result.progress_checked !== true || result.recovery_pending || state.drive_change_page || state.drive_removal_recheck_error || driveRepairPending(state))}),
      } : {}) });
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
        docs_failed: Math.max(1, metrics.counters.docs_failed), issue_code: error.driveCause?.issue_code || "INGEST_FAILED",
        failure_evidence: driveFailureDetail(state, {error}),
        ...(error?.provider_help ? { help_provider: error.provider_help } : {}),
      });
    } catch (receiptError) {
      if (receiptError?.code === "source_ingest_lock_lost") throw receiptError;
      write("The failed check's source receipt could not be recorded. The local checkpoint remains authoritative.");
    }
    throw translateFailure(error, { settled: windowsFinished });
  }
}

/** Exact bounded physical-family proof. Unknown replies cannot clear a hold. */
export async function readDriveSingleFamily({ base, adminKey, source, id, request = fetch, assertOwned }) {
  assertOwned?.();
  const response = await request(`${base}/api/admin/brain/drive-family`, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey },
    body: JSON.stringify({ source, file_id: id }), signal: AbortSignal.timeout(30_000),
  });
  assertOwned?.();
  if (!response.ok) throw Object.assign(new Error('Drive family readback failed; the accepted family remains held.'), { ...(response.status >= 500 ? { driveItemFailure:true } : {}), status:response.status });
  const body = await response.json();
  return body?.source === source && body.file_id === id && body.base_doc_uid === `${source}:${id}` &&
    body.same_identity_single_part === true;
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
