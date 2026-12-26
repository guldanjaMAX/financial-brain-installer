import { gmailStopFields } from '../help-intake-contract.mjs';
import { isStorageFull, STORAGE_FULL, storageLine } from "../worker/src/lib/storage.js";
import { LocalCheckTimeout } from "./local-check.mjs";
import { olderMailLine, attachmentCount, brainNotReadyMessage, CLOUD_OWNED_REFRESH_REASON, driveBacklogMessage, driveFirstLoadContinuing, inventoryOwnerSourceStatus, localReadFailureMessage, bankAttentionMessage, ownerSourceStatus, ownerStatusLine, SMALL_SET_ASIDE_LIMIT } from "../worker/src/lib/owner-source-status.js";
import { recoverManifestDailyTransaction } from "./manifest-daily-transaction.mjs";
import { runPendingUpdateRecovery } from "./pending-update-recovery.mjs";
import { sourceProgress, sourceRetryPermitted, SOURCE_PROGRESS_ACTION } from './source-progress-policy.mjs';
import { readSourceCheckpoint } from './source-progress-checkpoint.mjs';
import { reportDailyHealth } from './health-causes.mjs';
import { ensureWindowsBrainDirectoryAccess, WINDOWS_BRAIN_FOLDER_ACCESS, WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE } from "./current-user-file.mjs";
import { configuredGmailLaptopBridge } from './gmail-refresh-bridge.mjs';
import { configuredCalendarLaptopBridge } from './calendar-refresh-bridge.mjs';
import {createConfiguredDriveHistoryBridge} from './drive-history-refresh-bridge.mjs';
import {createConfiguredDriveBridge} from './drive-refresh-bridge.mjs';
import { configuredRefreshClient, laptopOwnershipRunner } from "./refresh-ownership.mjs";
/** Sequential execution and per-source proof for the daily machine-pull plan. */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { LOCAL_FILE_LOCKED, replaceFileWithRetrySync } from "./rename-retry.mjs";
import { dailyRefreshIdentity, dailyRefreshPrincipal, registeredDailyPlan } from "./daily-refresh-plan.mjs";
import { dailyActiveStore, dailySourceProgressStore, appendDailySourceFailure, DAILY_CATCHUP_REASONS, DAILY_FOLDER_STOPS, dailyCatchupAttemptStore, dailyEntryIdentity, dailyHelpProbeStore, dailyRefreshTurnStore, dailySourceAttention, driveStopFields, observeDailyRun } from "./daily-refresh-observation.mjs";
import { runDailyHelpIntake } from "./daily-help-intake.mjs";
import { dailySlotCovered, decideDailyCatchup } from "./daily-catchup.mjs";
import { acquireBrainLifecycleLock } from "./brain-lifecycle-lock.mjs";
import { DriveRemovalReviewRequired } from "./drive-removal-plan.mjs";
import { createGmailQuota, GMAIL_QUOTA_PAUSE } from "./gmail-quota.mjs";
import { GMAIL_REVIEW_ACTION } from "./gmail-failure.mjs";
import { removalReviewFacts, removalOwnerSentence } from "./load-removal-review.mjs";
import { SUPPORT_ERROR_CODES } from "../support-journal.mjs";
import { renderCliCommands } from "./cli-guidance.mjs";
import { SOURCE_INVENTORY_HELP_URL, sourceInventoryAction, sourceInventoryDiagnostic } from "./source-inventory-pages.mjs";
import { bankRequestFailure } from "./bank-feed-daily.mjs";
import { quotePosixArgument, quotePowerShellArgument } from "./command-display.mjs";
import {
  driveFileAttentionPresentation, normalizeSourceFailureEvidence,
  mergeProviderWithheldReasons,
  gmailSetAsideFields,
  googleRefreshRecovery,
  normalizeGmailSetAside,
  onlyPartlyRead,
  providerNoChangeCheckAt,
  providerWithheldCheckAt,
  localReadProgressAt,
  providerWithheldReason,
} from "../worker/src/lib/source-receipt.js";
import { redactAll, sanitizeSensitiveLinks, scan } from "../worker/src/lib/secret-scan.js";
import {
  buildDailyRefreshDefinition,
  readDailyRefreshUpdateTransaction,
  statusDailyRefreshSchedule,
} from "./daily-refresh-scheduler.mjs";

const DAILY_LOCK_RETRY_INTERVAL_MS = 2_000;
const DAILY_LOCK_WAIT_LIMIT_MS = 55_000;
const BANK_READBACK_CLOCK_SKEW_MS = 5_000;
const DAILY_PEER_RESERVE_MS = 5 * 60_000;

const turnDigest = value => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
const turnKey = source => turnDigest([source.key, source.run_key, source.source_names || []]);

function dailyPeerReserve(remainingMs, waiting, isGmail, turn, pairedTurns, scheduled, driveBeforeCalendar) {
  // In scheduled runs split the time available to Drive and Gmail evenly.
  // Cap a busy source before or between them too, or it could take the share
  // reserved for the second provider. Short slots are shared proportionally.
  if (scheduled && pairedTurns.length && turn <= Math.max(...pairedTurns)) {
    const peer = Math.min(DAILY_PEER_RESERVE_MS, Math.floor(remainingMs / (waiting + 1)));
    const providers = pairedTurns.filter(index => index >= turn).length;
    const available = remainingMs - (waiting + 1 - providers) * peer;
    return remainingMs - (pairedTurns.includes(turn) ? Math.ceil(available / providers) : peer);
  }
  // Gmail always leaves time for peers, capped at half its remaining slot.
  const limit = isGmail ? Math.floor(remainingMs / 2) : remainingMs;
  const waitingPair = pairedTurns.filter(index => index > turn).length;
  // Gmail may already cover this slot. Reserve Calendar time even then.
  // In manual runs keep the shared deadline for multiple remaining peers,
  // but protect the final Calendar turn after Drive.
  if (!waitingPair && !isGmail) return driveBeforeCalendar && (scheduled || waiting === 1)
    ? Math.min(DAILY_PEER_RESERVE_MS, Math.floor(remainingMs / (waiting + 1))) : 0;
  if (!pairedTurns.length) return Math.min(limit, waiting * DAILY_PEER_RESERVE_MS);

  // Set aside five minutes for each pending Gmail or Drive turn, including
  // this one. Intervening sources share the rest. If five minutes each
  // won't fit, split the remaining slot evenly within Gmail's existing cap.
  const pairCount = waitingPair + Number(pairedTurns.includes(turn));
  const others = waiting + 1 - pairCount;
  const spare = remainingMs - pairCount * DAILY_PEER_RESERVE_MS;
  const otherShare = Math.min(DAILY_PEER_RESERVE_MS, Math.floor(spare / Math.max(1, others)));
  if (otherShare <= 0) return Math.min(limit, Math.floor(remainingMs * waiting / (waiting + 1)));
  return Math.min(limit, waitingPair * DAILY_PEER_RESERVE_MS + (waiting - waitingPair) * otherShare);
}

function dailyTurnOrder(plan, eligible, saved, checkedAt) {
  const keys = eligible.map(turnKey);
  const planHash = turnDigest([plan.identity.id, plan.manifest_path, plan.manifest_content_hash,
    plan.source_plan_hash, keys]);
  const age = checkedAt - Date.parse(saved?.updated_at);
  // Exact membership is mandatory. Never intersect a foreign/stale queue with
  // a new selection: readiness, holds and scheduler ownership come from plan.
  const valid = saved?.schema_version === 1 && saved.identity === plan.identity.id && saved.plan_hash === planHash &&
    Number.isFinite(age) && age >= 0 && age <= 7 * 24 * 60 * 60_000 &&
    Array.isArray(saved.order) && saved.order.length === keys.length && new Set(saved.order).size === keys.length &&
    saved.order.every(key => keys.includes(key));
  return { schema_version: 1, identity: plan.identity.id, plan_hash: planHash,
    updated_at: new Date(checkedAt).toISOString(), order: valid ? [...saved.order] : keys };
}

function lockClockMilliseconds(lockNow) {
  const value = lockNow();
  const milliseconds = value instanceof Date ? value.getTime() : value;
  if (!Number.isFinite(milliseconds)) throw new TypeError("the daily lifecycle-lock clock is invalid");
  return milliseconds;
}

function elapsedLockWaitMilliseconds(startedAt, scheduledWaitMs, lockNow) {
  return Math.max(scheduledWaitMs, Math.ceil(lockClockMilliseconds(lockNow) - startedAt), 0);
}

function timestamp(now) {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new TypeError("the daily refresh clock is invalid");
  return value.toISOString();
}

function validTimestamp(value) {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value))
    ? value
    : null;
}

function closedDailySourceCause(cause) {
  if (!SUPPORT_ERROR_CODES.includes(cause?.issue_code)) return null;
  const status = cause.http_status;
  return { issue_code: cause.issue_code, ...gmailStopFields(cause.gmail_stop),
    ...(Object.hasOwn(DAILY_FOLDER_STOPS, cause.stage) ? { stage: cause.stage } : {}),
    ...(Number.isInteger(status) && status >= 400 && status <= 599 ? { http_status: status } : {}) };
}

function dailyIssueCode(error) {
  if (error instanceof DriveRemovalReviewRequired) return "SAFETY_REVIEW_REQUIRED";
  const declaredCode = typeof error?.supportCode === "string" ? error.supportCode : error?.code;
  const typedCode = typeof declaredCode === "string" ? declaredCode.trim().toUpperCase() : "";
  if (SUPPORT_ERROR_CODES.includes(typedCode)) return typedCode;
  const message = String(error?.message || "");
  if (error?.credentialSource !== "wrangler-session" &&
      /\b9109\b/u.test(message) && /(?:invalid access token|failed \((?:401|403)\))/iu.test(message)) {
    return "CLOUDFLARE_TOKEN_NOT_ACTIVE";
  }
  if (/PDF.*tim(?:e|ed) out/iu.test(message)) return "PDF_PROCESS_TIMEOUT";
  if (/PDF.*process/iu.test(message)) return "PDF_PROCESS_FAILED";
  if (/timed out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND/iu.test(`${declaredCode} ${message}`)) return "NETWORK_UNREACHABLE";
  if (/rate.?limit|\b429\b/iu.test(message)) return "RATE_LIMITED";
  if (/\b401\b|expired.*(?:auth|token)|reauthori[sz]/iu.test(message)) return "AUTH_EXPIRED";
  if (/\b403\b|forbidden|permission denied|not permitted/iu.test(message)) return "REMOTE_PERMISSION_DENIED";
  if (/admin key|credential.*(?:missing|required)|token is not set|sign.?in|required.*auth|Keychain.*(?:missing|empty)/iu.test(message)) {
    return "AUTH_REQUIRED";
  }
  if (/not found|\b404\b/iu.test(message)) return "REMOTE_NOT_FOUND";
  if (/extract/iu.test(message)) return "EXTRACTION_FAILED";
  if (/needs --|no such folder|could not read manifest|usage:|must be one of|invalid|does not match/iu.test(message)) {
    return "CONFIG_INVALID";
  }
  return "UNKNOWN";
}

const FIXED_SENSITIVE_DIAGNOSTIC = "the source refresh failed; sensitive diagnostic text was redacted";

function redactAndScanDiagnostic(value) {
  // Every transform comes back through both layers. A later canonicalization
  // must not create a scanner-visible credential after the earlier pass ran.
  const sanitized = sanitizeSensitiveLinks(String(value));
  const redacted = redactAll(sanitized);
  return scan(redacted).shouldFlag ? null : redacted;
}

function transformDiagnostic(value, transform) {
  return redactAndScanDiagnostic(transform(value));
}

function failureSummary(error) {
  // The scanner cannot tell an ordinary sentence from a private subject.
  const scrubbed = safeDiagnosticText(error.auto_apply_error?.message || error?.message || error);
  const markers = new Set(scrubbed.match(/\[REDACTED:(?:path|openai_legacy_key|private_value)\]/gu));
  return ["The source refresh failed.", ...markers].join(" ");
}

function safeDiagnosticText(value, maxLength = 200) {
  let detail = redactAndScanDiagnostic(String(value || "the source refresh failed"));
  const failClosed = () => FIXED_SENSITIVE_DIAGNOSTIC.slice(0, maxLength);
  if (detail === null) return failClosed();

  // Format and bidi controls can split one credential into scanner-clean
  // fragments. Remove them before any text is eligible for persistence.
  detail = transformDiagnostic(detail, (text) => text.replace(
    /[\p{Cf}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    "",
  ));
  if (detail === null) return failClosed();

  const beforeLineJoin = detail;
  detail = transformDiagnostic(detail, (text) => text.replace(
    /(?<=[A-Za-z0-9_+./=\-])[ \t]*[\r\n\u2028\u2029]+[ \t]*(?=[A-Za-z0-9_+./=\-])/gu,
    "",
  ));
  if (detail === null) return failClosed();

  // Also scan the aggressive join view. It is deliberately not persisted
  // because joining ordinary prose damages the diagnostic; a credential found
  // only in that view is ambiguous, so the fixed text is safer than attempting
  // to map its span back across line boundaries.
  const joinedView = beforeLineJoin.replace(/[\r\n\u2028\u2029]+[ \t]*/gu, "");
  const joinedSanitized = sanitizeSensitiveLinks(joinedView);
  const joinedRedacted = redactAll(joinedSanitized);
  if (joinedRedacted !== joinedSanitized || scan(joinedRedacted).shouldFlag) return failClosed();

  // Diagnostic paths have no schema of their own. Bound unquoted values by a
  // line or punctuation delimiter, never by whitespace, so a path containing
  // spaces cannot leave its tail behind in the journal.
  for (const [pattern, replacement] of [
    [/file:\/\/\/[^,;\r\n)\]}'"`]*/giu, "[REDACTED:path]"],
    [/(^|[\s("'`])(?:[A-Za-z]:\\|\\\\)[^,;\r\n)\]}'"`]*/gu, "$1[REDACTED:path]"],
    [/(^|[\s("'`])\/(?!\/)[^,;\r\n)\]}'"`]*/gu, "$1[REDACTED:path]"],
  ]) {
    detail = transformDiagnostic(detail, (text) => text.replace(pattern, replacement));
    if (detail === null) return failClosed();
  }

  for (const transform of [
    (text) => text.replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){2,}\b/gu, "[REDACTED:private_value]"),
    (text) => text.replace(/[\u0000-\u001f\u007f]+/gu, " "),
    (text) => text.replace(/\s+/gu, " "),
    (text) => text.trim(),
  ]) {
    detail = transformDiagnostic(detail, transform);
    if (detail === null) return failClosed();
  }
  if (!detail) detail = "the source refresh failed";
  detail = transformDiagnostic(detail, (text) => text.slice(0, maxLength));
  return detail === null || !detail ? failClosed() : detail;
}

function safeRemovalReview(error, source, options) {
  const reviews = (error.removal_reviews || [error.removal_review])
    .map(review => removalReviewFacts(review, source, options)).filter(Boolean);
  const failure = error.auto_apply_error ? ` Automatic removal stopped: ${safeDiagnosticText(error.auto_apply_error.message)}.` : "";
  return {
    reason: (reviews.length ? reviews.map(removalOwnerSentence).join(" ") : removalOwnerSentence(null)) + failure,
    attention: `${source}: waiting for owner approval of a removal review.`,
    reviews,
  };
}

function sourceFreshness(inventory, source) {
  const names = source.source_names?.length ? source.source_names : [source.key];
  return Object.fromEntries(names.map((name) => [name, validTimestamp(inventory?.[name]?.last_successful_run_at)]));
}

function compareFreshness(before, after) {
  const missing = [];
  const notAdvanced = [];
  for (const name of Object.keys(after)) {
    if (!after[name]) missing.push(name);
    else if (before[name] && Date.parse(after[name]) <= Date.parse(before[name])) notAdvanced.push(name);
  }
  return Object.freeze({
    advanced: missing.length === 0 && notAdvanced.length === 0,
    missing: Object.freeze(missing),
    notAdvanced: Object.freeze(notAdvanced),
  });
}

function dailyWithheldAggregate(latestRuns, withheldBySource) {
  const reasonMaps = [];
  let declaredCount = 0;
  for (let index = 0; index < latestRuns.length; index++) {
    const run = latestRuns[index];
    const count = run?.docs_withheld;
    if (count === undefined || count === null) continue;
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(declaredCount + count)) return null;
    declaredCount += count;
    if (count === 0) {
      if (run?.withheld_reasons !== undefined && run?.withheld_reasons !== null) return null;
      continue;
    }
    if (!withheldBySource[index]) return null;
    reasonMaps.push(run.withheld_reasons);
  }
  if (declaredCount === 0) return { count: 0, reasons: null };
  const aggregate = mergeProviderWithheldReasons(reasonMaps);
  return aggregate?.count === declaredCount ? aggregate : null;
}

// A finished load window that saved records did some of its work, even when a
// later window stops. A failed or refused window never counts.
function windowSavedRecords(result, entry) {
  if (!entry || result.failed || result.unavailable || ["failed", "refused"].includes(result.status)) return false;
  return (Array.isArray(entry.counts) ? entry.counts : []).some(row =>
    [row?.created, row?.updated].some(count => Number.isSafeInteger(count) && count > 0));
}

export async function runDailyRefresh({
  plan,
  validatePlan = (currentPlan) => currentPlan,
  acquireLock = (options) => acquireBrainLifecycleLock(options),
  runSource,
  runBankFeed,
  readFreshness,
  writeReceipt = () => {},
  now = () => new Date(),
  lockNow = () => performance.now(),
  sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds)),
  home = homedir(),
  platform = process.platform,
  recoveryRequired = () => false,
  scheduleAttention = [],
  writeFailureLog = () => {},
  scheduledCatchup,
  scheduledInvocation = Boolean(scheduledCatchup),
  beginObservation = () => {},
  turnStore = { read: () => null, write: () => {} },
  progressStore = { read: () => null, write: () => {} },
  readCheckpoint = source => readSourceCheckpoint(plan, source),
  checkHelpIntake,
} = {}) {
  if (!plan?.ready || !plan?.enabled) throw new Error("the daily refresh plan is not enabled and ready");
  if (typeof runSource !== "function" || typeof readFreshness !== "function" || typeof writeReceipt !== "function") {
    throw new TypeError("daily refresh needs source, freshness, and receipt dependencies");
  }
  if (typeof lockNow !== "function" || typeof sleep !== "function") {
    throw new TypeError("daily refresh needs lifecycle-lock clock and sleep dependencies");
  }
  const startedAt = timestamp(now);
  const runtimeMinutes = Number.isInteger(plan.max_runtime_minutes) && plan.max_runtime_minutes > 0
    ? plan.max_runtime_minutes
    : 45;
  const deadlineAt = Date.parse(startedAt) + runtimeMinutes * 60_000;
  let lock;
  let lockError = null;
  let lockWaitMs = 0;
  let scheduledWaitMs = 0;
  const lockWaitStartedAt = lockClockMilliseconds(lockNow);
  for (;;) {
    try {
      lock = acquireLock({ manifestPath: plan.manifest_path, operation: "daily-refresh", home, platform });
      break;
    } catch (error) {
      const duplicate = scheduledInvocation && error?.liveDailyRefresh === true;
      if (error?.code !== "brain_lifecycle_busy" || duplicate || error.reusedDailyPid ||
          (platform !== "darwin" && !(platform === "win32" && scheduledCatchup))) {
        lockError = error;
        break;
      }
      // The existing acquire path rechecks owner liveness and stale reclaim on
      // every attempt. A scheduled Windows slot gets the same bounded wait
      // as macOS when the holder has not been identified as another daily run.
      lockWaitMs = elapsedLockWaitMilliseconds(lockWaitStartedAt, scheduledWaitMs, lockNow);
      const remainingMs = DAILY_LOCK_WAIT_LIMIT_MS - lockWaitMs;
      if (remainingMs <= 0) {
        lockError = error;
        break;
      }
      const sleepMs = Math.min(DAILY_LOCK_RETRY_INTERVAL_MS, remainingMs);
      await sleep(sleepMs);
      scheduledWaitMs += sleepMs;
      lockWaitMs = elapsedLockWaitMilliseconds(lockWaitStartedAt, scheduledWaitMs, lockNow);
    }
  }
  if (lockError) {
    const error = lockError;
    if (!new Set(["brain_lifecycle_busy", "brain_lifecycle_recovery_required"]).has(error?.code)) throw error;
    const duplicate = scheduledInvocation && error.code === "brain_lifecycle_busy" && error.liveDailyRefresh === true;
    const reasonCode = error.reusedDailyPid ? "daily_lock_pid_reused" :
      error.code === "brain_lifecycle_recovery_required" ? "update_recovery_required" : "brain_lifecycle_busy";
    const receipt = Object.freeze({
      schema_version: 1,
      kind: "daily_refresh",
      identity: plan.identity.id,
      status: "deferred",
      ...(duplicate ? { duplicate: true } : {}),
      started_at: startedAt,
      completed_at: timestamp(now),
      lock_wait_ms: lockWaitMs,
      reason_code: reasonCode,
      reason: DAILY_CATCHUP_REASONS[reasonCode] || (error.code === "brain_lifecycle_recovery_required"
        ? "a prior update still requires verified schedule recovery"
        : "another Brain lifecycle operation owns the manifest lock"),
      schedule_attention: Object.freeze([...scheduleAttention]),
      sources: [],
    });
    if (!duplicate) await writeReceipt(receipt);
    return receipt;
  }

  // Turns, progress and the failure log are this computer's own notes. When one
  // cannot be written (for example during a virus scan), only the note is lost: the
  // other sources still get their turn. A lost lease still ends the run here.
  const keepNote = async write => {
    lock.assertOwned();
    try { await write(); } catch (error) {
      // An attended run must surface a failed atomic reservation. For the
      // scheduled job only, keep going after an advisory note fails.
      if (!scheduledInvocation || ["brain_lifecycle_lost", "ENOSPC", "EDQUOT", "storage_full"].includes(error?.code)) throw error;
    }
    lock.assertOwned();
  };
  const noteFailure = record => keepNote(() => writeFailureLog(record));
  const sourceResults = [];
  let savedWork = false;
  let attentionEntries = [...scheduleAttention];
  try {
    lock.assertOwned();
    // A folder action may finish while acquisition waits. Only a snapshot
    // approved under this lease may supply the source legs and receipts.
    plan = await validatePlan(plan);
    lock.assertOwned();
    attentionEntries = [...scheduleAttention];
    if (await recoveryRequired()) {
      const receipt = Object.freeze({
        schema_version: 1,
        kind: "daily_refresh",
        identity: plan.identity.id,
        status: "deferred",
        started_at: startedAt,
        completed_at: timestamp(now),
        lock_wait_ms: lockWaitMs,
        reason_code: "update_recovery_required",
        reason: "a prior update still requires verified schedule recovery",
        schedule_attention: Object.freeze([...attentionEntries]),
        sources: [],
      });
      await writeReceipt(receipt);
      return receipt;
    }
    if (checkHelpIntake) {
      await checkHelpIntake(plan, lock.assertOwned);
      lock.assertOwned();
    }
    // Inventory is evidence about a run, not permission to start an approved
    // ingest leg. Keep outages separate from source/removal refusals.
    const observeFreshness = async (source) => {
      try { return { inventory: await readFreshness(source), unavailable: false }; }
      catch (error) { return { inventory: null, unavailable: true, diagnostic: sourceInventoryDiagnostic(error) }; }
    };
    let runnable = plan.sources.filter((source) =>
      source.class === "machine-pull" && source.owner === "daily-task" && source.status === "ready"
    );
    const eligible = runnable;
    let checkBanks = plan.sources.some(source => source.key === "bank_feed" && source.enabled && source.class === "server-managed");
    let baselineObservation;
    let attempt;
    const savedProgress = await progressStore.read();
    let previouslyCovered = false;
    if (scheduledCatchup) {
      const sourceNames = runnable.flatMap(source => source.source_names?.length ? source.source_names : [source.key]);
      if (checkBanks) sourceNames.push("bank_activity");
      baselineObservation = await observeFreshness();
      lock.assertOwned();
      const localChecks = new Map();
      for (const source of runnable.filter(entry => entry.local_folder_check)) {
        const progress = savedProgress?.identity === plan.identity.id ? savedProgress.sources?.[turnKey(source)] : null;
        for (const name of source.source_names) {
          localChecks.set(name, progress?.reason_code === "current" ? progress.last_provider_check_at : null);
        }
      }
      const decision = decideDailyCatchup({
        localChecks,
        plan, definitionHash: scheduledCatchup.definitionHash, inventory: baselineObservation.inventory,
        sourceNames, attempt: await scheduledCatchup.attemptStore.read(), now,
        coverageBlocked: plan.sources.some(source => source.class === "machine-pull" &&
          source.owner === "daily-task" && source.status !== "ready"),
      });
      lock.assertOwned();
      const reportHeldSources = decision.reason === "daily_slot_already_checked" &&
        plan.sources.some(source => source.class === "held");
      if (decision.reason && !reportHeldSources) return Object.freeze({
        schema_version: 1, kind: "daily_refresh", identity: plan.identity.id,
        status: "deferred", reason_code: decision.reason,
        started_at: startedAt, completed_at: timestamp(now), lock_wait_ms: lockWaitMs,
        schedule_attention: Object.freeze([...attentionEntries]), sources: [],
      });
      if (reportHeldSources) {
        // Durable coverage suppresses provider work but still leaves owner review to report.
        previouslyCovered = true;
        runnable = [];
        checkBanks = false;
      } else {
        attempt = decision.metadata;
        // The loader operates on whole run keys. Skip it only when every
        // constituent receipt covers the slot.
        const requiredRuns = runnable.length;
        runnable = runnable.filter(source => !(source.source_names?.length ? source.source_names : [source.key])
          .every(name => decision.coveredNames.has(name)));
        previouslyCovered = runnable.length < requiredRuns || (checkBanks && decision.coveredNames.has("bank_activity"));
        checkBanks &&= !decision.coveredNames.has("bank_activity");
      }
    }
    beginObservation();
    if (attempt) await keepNote(() => scheduledCatchup.attemptStore.write(attempt));
    if (checkBanks) {
      lock.assertOwned();
      let bankResult;
      try { bankResult=typeof runBankFeed==='function' ? await runBankFeed({assertOwned:lock.assertOwned}) : {complete:false}; }
      catch (error) { bankResult={complete:false,...bankRequestFailure(error)}; }
      lock.assertOwned();
      let needsSlotProof = false;
      if (attempt && bankResult.complete) {
        const after = await observeFreshness("bank_activity");
        lock.assertOwned();
        // The Worker stamps the receipt. Allow small clock differences after a
        // successful wake while keeping preflight and the slot start strict.
        needsSlotProof = !dailySlotCovered("bank_activity", after.inventory?.bank_activity,
          Date.parse(attempt.slot), now().getTime() + BANK_READBACK_CLOCK_SKEW_MS);
      }
      const bankComplete = bankResult.complete && !needsSlotProof;
      const bankCheckedAt = timestamp(now);
      // A bank that loads for the first time, or is asked again by itself, has nothing to show the owner yet.
      const banksToReview = (bankResult.bank_status?.connections ?? [])
        .filter(bank => bank?.needs_attention && !bank.first_load && !bank.try_again).length;
      const receipt=Object.freeze({schema_version:1,kind:'daily_refresh_source',identity:plan.identity.id,
        ...(!bankComplete && !needsSlotProof ? closedDailySourceCause(bankResult) : {}),
        source:'bank_activity',status:bankComplete ? 'complete':'partial',started_at:startedAt,
        completed_at:bankCheckedAt,freshness_advanced:false,
        // A complete result means that every bank was read back without an open problem.
        ...(bankComplete ? { check_verified:true, last_check_at_after:bankCheckedAt } : {}),
        ...(!bankComplete && banksToReview ? { banks_to_review:banksToReview } : {}),
        reason_code:needsSlotProof ? "bank_slot_unverified" : bankComplete ? "bank_safety_net_checked" : "bank_sync_needs_attention",
        reason:needsSlotProof ? "A successful bank sync for this daily slot has not been verified."
          : bankResult.message || 'Your bank update needs a check. Open Connections in your Brain.',
        overdue_detected:bankResult.overdue_detected || 0,
        // SimpleFIN did not answer, and the Worker asks again by itself.
        ...(bankResult.try_again ? { reason_code:"bank_sync_retrying" } : {})});
      sourceResults.push(receipt);
      await writeReceipt(receipt);
    }
    baselineObservation ??= await observeFreshness();
    const baseline = baselineObservation.inventory;
    // A sole eligible source cannot starve a peer. Keep the original lease
    // path when there is no ordering IO to guard.
    let turns = null;
    if (eligible.length > 1) {
      lock.assertOwned();
      turns = dailyTurnOrder(plan, eligible, await turnStore.read(), Date.parse(startedAt));
      lock.assertOwned();
      const byTurn = new Map(runnable.map(source => [turnKey(source), source]));
      runnable = turns.order.filter(key => byTurn.has(key)).map(key => byTurn.get(key));
    }
    for (const source of plan.sources.filter((entry) => entry.class === "held")) {
      const receipt = Object.freeze({
        schema_version: 1,
        kind: "daily_refresh_source",
        identity: plan.identity.id,
        source: source.source_names?.[0] || source.key,
        status: "held",
        started_at: startedAt,
        completed_at: timestamp(now),
        freshness_advanced: false,
        reason_code: "source_held",
        reason: source.hold_reason,
      });
      sourceResults.push(receipt);
      await writeReceipt(receipt);
    }
    for (const source of plan.sources.filter((entry) =>
      entry.class === "machine-pull" && entry.owner === "daily-task" && entry.status !== "ready"
    )) {
      const receipt = Object.freeze({
        schema_version: 1,
        kind: "daily_refresh_source",
        identity: plan.identity.id,
        source: source.source_names?.[0] || source.key,
        status: source.status === "skipped" ? "skipped" : "unavailable",
        started_at: startedAt,
        completed_at: timestamp(now),
        freshness_advanced: false,
        reason_code: source.local_connection_required ? "local_google_connection_required" : source.status === "skipped" ? "source_not_ready" : "source_unavailable",
        ...(source.local_connection_required ? {issue_code:"AUTH_REQUIRED", reason:source.reason,
          attention:`${source.source_names?.[0] || source.key}: ${source.reason}`} : {}),
      });
      sourceResults.push(receipt);
      await writeReceipt(receipt);
    }
    const progressLedger = { schema_version: 1, identity: plan.identity.id,
      sources: savedProgress?.identity === plan.identity.id ? Object.fromEntries(eligible.map(turnKey)
        .filter(key => savedProgress.sources?.[key]).map(key => [key,savedProgress.sources[key]])) : {} };
    // Local calendar days belong to the daily runner. Cloud jobs retain
    // their own cadence and the shared receipt stays unchanged.
    const dayFormat = new Intl.DateTimeFormat("sv-SE", {
      timeZone: plan.timezone, calendar: "iso8601", numberingSystem: "latn",
      year: "numeric", month: "2-digit", day: "2-digit",
    });
    const stalledDays = progressLedger.stalled_days = Object.fromEntries(
      Object.keys(progressLedger.sources).filter(key => savedProgress.stalled_days?.[key])
        .map(key => [key, savedProgress.stalled_days[key]]));
    // Only reserve turns that can run in this slot, in saved rotation order.
    const turnsByProvider = ["gmail", "google_drive"].map(key => runnable.findIndex(source =>
      source.run_key === key && sourceRetryPermitted(progressLedger.sources[turnKey(source)], deadlineAt - 1)));
    const pairedTurns = turnsByProvider.includes(-1) ? [] : turnsByProvider;
    const calendarTurn = runnable.findIndex(source => source.run_key === "calendar" &&
      sourceRetryPermitted(progressLedger.sources[turnKey(source)], deadlineAt - 1));
    for (const [turn, source] of runnable.entries()) {
      lock.assertOwned();
      const sourceStartedAt = timestamp(now);
      if (Date.parse(sourceStartedAt) >= deadlineAt) {
        const receipt = Object.freeze({
          schema_version: 1,
          kind: "daily_refresh_source",
          identity: plan.identity.id,
          source: source.source_names?.[0] || source.key,
          status: "deferred",
          started_at: sourceStartedAt,
          completed_at: sourceStartedAt,
          freshness_advanced: false,
          reason_code: "daily_runtime_budget",
          reason: `the ${runtimeMinutes}-minute daily runtime budget was exhausted before this source started`,
        });
        sourceResults.push(receipt);
        await writeReceipt(receipt);
        continue;
      }
      const beforeBySource = sourceFreshness(baseline, source);
      // Reserve the next turn before provider work, so process loss during a
      // long continuation cannot monopolize the next invocation. A failed
      // atomic write retains the previous queue and checkpoints.
      if (turns) {
        const key = turnKey(source);
        turns = { ...turns, updated_at: sourceStartedAt, order: [...turns.order.filter(entry => entry !== key), key] };
        await keepNote(() => turnStore.write(turns, { assertOwned: lock.assertOwned }));
      }
      const progressKey = turnKey(source);
      const priorProgress = progressLedger.sources[progressKey];
      if (!sourceRetryPermitted(priorProgress, Date.parse(sourceStartedAt))) {
        const receipt = Object.freeze({ schema_version:1, kind:"daily_refresh_source", identity:plan.identity.id,
          source:source.source_names?.[0] || source.key, status:"deferred", started_at:sourceStartedAt,
          completed_at:sourceStartedAt, freshness_advanced:false, reason_code:"source_progress_" + priorProgress.reason_code,
          reason:priorProgress.reason_code === "provider_cooldown" ? GMAIL_QUOTA_PAUSE : SOURCE_PROGRESS_ACTION, progress:priorProgress });
        sourceResults.push(receipt); await writeReceipt(receipt); continue;
      }
      const checkpointBefore = await readCheckpoint(source);
      let runResult;
      let gmailProgressSeen = false;
      let gmailBudgetOnly = true;
      const recordSourceReceipt = async receipt => {
        // Cloud ownership has its own durable policy; laptop deferral is not an attempt.
        if (runResult?.refresh_owner_deferred === true) return writeReceipt(receipt);
        const checkpointAfter = runResult?.progress_checkpoint ?? await readCheckpoint(source);
        const beforeCheckpoint = runResult?.progress_before ?? checkpointBefore;
        const selected = runResult?.entries?.find(entry => entry.key === source.run_key || entry.manifestKey === source.key);
        // A bound local root hold is known missing coverage, not a stalled
        // provider cursor. Keep its healthy sibling legs runnable on replays.
        const gmailBudget = receipt.reason_code === "gmail_continuation_budget" && gmailBudgetOnly;
        const hold = receipt.status === "waiting_for_owner" || runResult?.review_required ? "deletion_review"
          : runResult?.gmail_quota_paused || receipt.issue_code === "RATE_LIMITED" ? "provider_cooldown"
          : ["AUTH_EXPIRED", "REMOTE_PERMISSION_DENIED"].includes(receipt.issue_code) ? "authorization"
          : storageLine(selected?.storage_wait) ? "storage_wait"
          : (!gmailBudget && (selected?.gmail_unreadable_count || receipt.gmail_unreadable_count || runResult?.gmail_review_count) > 0) ||
            (selected?.key === 'chosen_folders' && selected.chosen_holds > 0) ||
            ["local_read_failed", "drive_backlog", "drive_file_errors"].includes(receipt.reason_code) ? "unreadable" : null;
        const day = dayFormat.format(new Date(sourceStartedAt));
        const repeatedDay = day <= stalledDays[progressKey];
        let progress = sourceProgress(priorProgress, { ...checkpointAfter,
          ...(gmailBudget ? { work_advanced: gmailProgressSeen } : {}),
          advanced:receipt.budget_continuation != null || (beforeCheckpoint?.checkpoint_revision != null &&
            checkpointAfter?.checkpoint_revision != null && beforeCheckpoint.checkpoint_revision !== checkpointAfter.checkpoint_revision),
          provider_check_complete:receipt.check_verified === true, unfinished:receipt.more_history === true,
          hold, retry_at:runResult?.retry_at }, Date.parse(receipt.completed_at));
        if (progress.no_progress_count === 0) {
          delete stalledDays[progressKey];
        } else if (repeatedDay) {
          // The provider still gets its turn. Do not add another missed day
          // or restart an expired six-hour pause on this day's later attempts.
          progress = Object.freeze({ ...progress, no_progress_count: priorProgress.no_progress_count,
            next_retry_at: null, reason_code: progress.checkpoint_revision ? "retry" : "checkpoint_unavailable" });
        } else {
          stalledDays[progressKey] = day;
        }
        progressLedger.sources[progressKey] = progress;
        await keepNote(() => progressStore.write(progressLedger, { assertOwned:lock.assertOwned }));
        const stalled = progress.next_retry_at !== null && ["stalled","checkpoint_unavailable"].includes(progress.reason_code);
        const deferStall = stalled && (!scheduledInvocation || receipt.status !== "failed");
        const observedGmail = gmailBudget && (progress.reason_code === "progress" || deferStall) &&
          !receipt.issue_code && !receipt.cause && !runResult.failed && !runResult.unavailable &&
          !runResult.review_required && !runResult.gmail_review_count && /^sync_[a-f0-9]{32}$/u.test(selected?.gmail_run_id);
        const updated = Object.freeze({ ...receipt, progress,
          ...(observedGmail ? { gmail_run_id: selected.gmail_run_id } : {}), ...(deferStall ? {
          status:"deferred", reason_code:"source_progress_" + progress.reason_code, reason:SOURCE_PROGRESS_ACTION } : {}) });
        const index = sourceResults.indexOf(receipt);
        if (index >= 0) sourceResults[index] = updated;
        await writeReceipt(updated);
      };
      let outcome = "complete";
      let reason = null;
      // One per source and invocation, shared only across its leased windows.
      const driveTurn = source.run_key === "google_drive" ? { failed: new Set(), streak: 0, read: 0 } : undefined;
      try {
        const isGmail = source.key === "gmail";
        const isDrive = !isGmail && source.run_key === "google_drive";
        const sourceDeadlineAt = deadlineAt - dailyPeerReserve(deadlineAt - Date.parse(sourceStartedAt),
          runnable.length - turn - 1, isGmail, turn, pairedTurns, scheduledInvocation, isDrive && calendarTurn > turn);
        let recent = null;
        let windows = 0;
        let gmailUnreadable = 0;
        let gmailSetAside = {};
        let gmailCause = null;
        let budgetContinuation;
        let driveTimeout = false;
        let brainNotReady = false;
        let driveRead = 0, driveCaughtUp = false, driveFileErrors = false, driveWindowStopped = false, driveBacklog;
        const gmailReadAttempts = isGmail ? new Set() : undefined;
        const gmailAttachmentTurn = isGmail ? {} : undefined;
        let windowCheckpoint = checkpointBefore, idle = 0;
        do {
          const dailyRecent = windows === 0 && (isGmail || isDrive);
          if (isGmail) gmailAttachmentTurn.last = windows === 31;
          try {
            runResult = await runSource(source, { assertOwned: lock.assertOwned, deadlineAt: sourceDeadlineAt,
              canRetry: entry => sourceRetryPermitted(progressLedger.sources[turnKey(entry)], Date.parse(timestamp(now))),
              dailyRecent, driveTurn, gmailReadAttempts, gmailAttachmentTurn });
          } catch (error) {
            // The windows before this one are saved and measured. Only a stop
            // without a name of its own ends the day here with their counts. A
            // first window that cannot start is still a failed update.
            const stop = error.entry_failures?.find(entry => entry.key === source.run_key)?.cause;
            if (!isDrive || !driveBacklog || runResult?.more_history !== true || error.failedSource ||
                stop?.issue_code !== "INGEST_FAILED" || stop.stage || [401, 403, 410, 429].includes(stop.http_status)) throw error;
            lock.assertOwned();
            driveWindowStopped = true;
            break;
          }
          if (runResult?.refresh_owner_deferred === true) break;
          windows++;
          const selected = runResult?.entries?.find(entry => entry.key === source.run_key || entry.manifestKey === source.key);
          savedWork ||= windowSavedRecords(runResult, selected);
          if (isDrive) {
            driveBacklog = selected?.drive_backlog;
            // Count earlier windows even when there was no backlog yet.
            driveRead += driveBacklog?.read ?? (Array.isArray(selected?.counts) ? selected.counts : [])
              .reduce((sum, row) => sum + (row.created || 0) + (row.updated || 0), 0);
            if (driveBacklog) {
              driveCaughtUp ||= driveBacklog.feed_caught_up;
              driveFileErrors ||= driveBacklog.file_errors;
            }
          }
          // Capture accepted work before another history receipt supersedes
          // it. Never borrow a previous run's timestamp or certify a sweep.
          if (dailyRecent && selected?.recent_pass && /^sync_[a-f0-9]{32}$/u.test(selected.recent_run_id) &&
              selected.status === "partial" && runResult.more_history === true && !baselineObservation.unavailable &&
              !runResult.failed && !runResult.unavailable && !["failed", "refused"].includes(runResult.status) &&
              !selected.cause && !selected.review_required) {
            const name = source.source_names?.[0] || source.key;
            const row = (await observeFreshness(source)).inventory?.[name];
            const run = row?.latest_run;
            const after = validTimestamp(row?.last_successful_run_at);
            const before = beforeBySource[name];
            if (row?.kind === (isGmail ? "gmail" : "drive") && run?.run_id === selected.recent_run_id &&
                run.metrics_version === 1 && run.outcome === "partial" && run.docs_failed === 0 &&
                run.docs_refused === 0 && [run.docs_added, run.docs_updated, run.docs_unchanged]
                  .every(count => Number.isSafeInteger(count) && count >= 0) &&
                (run.docs_added > 0 || run.docs_updated > 0) &&
                after && after === run.finished_at && (!before || Date.parse(after) > Date.parse(before)) &&
                Date.parse(run.started_at) >= Date.parse(sourceStartedAt) &&
                Date.parse(after) >= Date.parse(run.started_at) && Date.parse(after) <= Date.parse(timestamp(now))) {
              recent = { last_successful_run_at_before: before, last_successful_run_at_after: after,
                freshness_advanced: true, check_verified: false };
            }
          }
          budgetContinuation = selected?.budget_continuation;
          const nextCheckpoint = runResult?.progress_checkpoint ?? await readCheckpoint(source);
          const previousCheckpoint = runResult?.progress_before ?? windowCheckpoint;
          const unchangedCheckpoint = previousCheckpoint?.checkpoint_revision != null &&
            previousCheckpoint.checkpoint_revision === nextCheckpoint?.checkpoint_revision;
          windowCheckpoint = nextCheckpoint;
          if (isGmail) {
            gmailBudgetOnly &&= ["progress", "pending"].includes(selected?.gmail_budget_state);
            gmailProgressSeen ||= selected?.gmail_budget_state === "progress";
            gmailCause = closedDailySourceCause(selected?.cause);
            gmailUnreadable = selected?.gmail_unreadable_count ?? gmailUnreadable;
            const measured = selected ?? runResult;
            gmailSetAside = gmailSetAsideFields(normalizeGmailSetAside(measured?.gmail_set_aside_reasons));
          }
          lock.assertOwned();
          driveTimeout = isDrive && selected?.cause?.stage === "brain_request_timeout";
          // One wait for the whole source is enough. The next update tries again.
          brainNotReady = selected?.brain_getting_ready === true;
          if (budgetContinuation || driveTimeout || brainNotReady) break;
          idle = unchangedCheckpoint ? idle + 1 : 0;
          // An older file can use up one turn. Give the open list its next turn.
          if (runResult?.more_history === true && unchangedCheckpoint && !(dailyRecent && selected?.recent_pass) &&
              !(driveBacklog?.open_list && idle < 2)) break;
        } while ((isDrive || (isGmail && !gmailCause && runResult?.gmail_quota_paused !== true && runResult?.gmail_window_stalled !== true && windows < 32)) && runResult?.more_history === true &&
          Date.parse(timestamp(now)) < sourceDeadlineAt);
        if (runResult?.refresh_owner_deferred === true) {
          const receipt = Object.freeze({ schema_version: 1, kind: "daily_refresh_source", identity: plan.identity.id,
            source: source.source_names?.[0] || source.key, status: "deferred", started_at: sourceStartedAt,
            completed_at: timestamp(now), freshness_advanced: false, reason_code: runResult.progress ? "source_progress_" + runResult.progress.reason_code : "refresh_owner_held",
            ...(runResult.progress ? { progress:runResult.progress } : {}),
            reason: runResult.progress ? (runResult.progress.reason_code === "provider_cooldown" ? GMAIL_QUOTA_PAUSE : SOURCE_PROGRESS_ACTION) : runResult.owner_code === "cloud_owner" ? CLOUD_OWNED_REFRESH_REASON
              : "This source needs its compatible saved-checkpoint bridge before laptop refresh can continue." });
          sourceResults.push(receipt); await recordSourceReceipt(receipt); continue;
        }
        const remaining = isGmail && runResult?.entries?.find(entry =>
          entry.key === source.run_key || entry.manifestKey === source.key)?.gmail_older_waiting;
        const gmailOmissions = { ...gmailSetAside, ...(remaining ? {gmail_older_waiting:remaining} : {}), ...(gmailUnreadable > 0 ? { gmail_unreadable_count: gmailUnreadable } : {}) };
        const needsGmailReview = isGmail && runResult?.gmail_review_count > 0;
        const gmailReview = needsGmailReview ? { gmail_review_count: runResult.gmail_review_count } : {};
        if (budgetContinuation && !runResult.failed && !runResult.unavailable && !runResult.review_required &&
            !["failed", "refused"].includes(runResult.status)) {
          const receipt = Object.freeze({ schema_version: 1, kind: "daily_refresh_source",
            identity: plan.identity.id, source: source.source_names?.[0] || source.key,
            status: "deferred", started_at: sourceStartedAt, completed_at: timestamp(now),
            check_verified: false, freshness_advanced: false, more_history: true,
            reason_code: "source_continuation_budget", retry_policy: "next_scheduled_daily_run",
            budget_continuation: budgetContinuation });
          sourceResults.push(receipt);
          await recordSourceReceipt(receipt);
          continue;
        }
        // The last retry window must not erase confirmed work from this
        // invocation. A quiet terminal page also proves the feed was read.
        const streak = driveBacklog?.failure_streak;
        const quietDrive = driveCaughtUp && !driveFileErrors && !runResult?.more_history;
        const backlog = driveBacklog && (driveRead > 0 || quietDrive || streak) &&
          !runResult.failed && !runResult.unavailable && !runResult.review_required;
        // A queue still making progress without any retry errors keeps its
        // ordinary continuation status. Both outcomes show the remaining count.
        const partialDrive = !brainNotReady && backlog && (driveFileErrors || driveBacklog.retries > 0 || !runResult.more_history);
        if ((isDrive || isGmail) && (runResult?.more_history === true || partialDrive)) {
          const cause = partialDrive && driveFileErrors ? { issue_code: "INGEST_FAILED", stage: "file_failed" } :
            isDrive && runResult.entries?.find(entry =>
            ["approved_root", "recovery_blocked"].includes(entry.cause?.stage))?.cause;
          const completedAt = timestamp(now);
          const storage = isDrive && storageLine(runResult.entries?.find(entry => entry.key === source.run_key)?.storage_wait);
          const { waiting = 0, held = 0, reviews = 0, tried_last: last } = backlog && !storage ? driveBacklog : {};
          const open = waiting + held > 0, more = open && (driveBacklog.more === true || !driveCaughtUp);
          const writeRetry = driveFileErrors && driveTurn?.onlyWriteFailures === true && driveRead > 0 &&
            waiting > 0 && !held && !reviews && !streak;
          const continuationReason = brainNotReady ? brainNotReadyMessage(isDrive ? "Google Drive" : "Gmail") : open ? driveBacklogMessage(driveRead, waiting, driveFileErrors && !writeRetry, undefined, { more, reviews, held, streak, last }) : storage || (driveTimeout ? "Still loading. Progress was saved. The next scheduled update will continue." :
            cause ? dailySourceAttention({ source: source.source_names?.[0] || source.key, issue_code: cause.issue_code, cause }) : gmailCause ? "Gmail could not check saved messages. Ask your installer to check it." :
            isGmail && runResult.gmail_quota_paused ? GMAIL_QUOTA_PAUSE :
            remaining && gmailBudgetOnly && !needsGmailReview ? olderMailLine(remaining) :
            isGmail && runResult.gmail_window_stalled ? "Gmail could not finish this window and will retry from its saved checkpoint." :
            isGmail && !(gmailBudgetOnly && gmailProgressSeen) ? "Gmail has more mail to check. The next scheduled run will retry." :
            isDrive ? "Drive is still loading. The next scheduled update will continue from the saved checkpoint." :
            "Bounded Gmail progress was saved; the next scheduled daily run resumes its checkpoint.");
          const receipt = Object.freeze({ schema_version: 1, kind: "daily_refresh_source",
            identity: plan.identity.id, source: source.source_names?.[0] || source.key,
            status: streak && !driveRead ? "failed" : partialDrive ? "partial" : "deferred", started_at: sourceStartedAt, completed_at: completedAt,
            ...(streak ? { drive_failure_streak: streak } : {}),
            ...(writeRetry ? { drive_save_retry: true } : {}),
            ...(last ? { drive_tried_last: true } : {}),
            ...(open ? { drive_files_read: driveRead, drive_waiting: waiting,
              ...(held ? { drive_held: held } : {}), ...(more ? { drive_more: true } : {}),
              ...(reviews ? { drive_removal_reviews: reviews } : {}) } : {}),
            ...gmailCause, ...gmailOmissions, ...gmailReview,
            freshness_advanced: false, ...recent, more_history: true, windows_completed: windows,
            reason_code: brainNotReady ? "brain_getting_ready" : partialDrive ? (driveFileErrors ? "drive_file_errors" : "drive_backlog") :
              driveTimeout ? "brain_request_timeout" : isDrive ? "drive_continuation_budget" : "gmail_continuation_budget",
            ...(partialDrive ? { check_verified: false } : isDrive ? { check_verified: false, drive_stop_reason: cause?.stage ??
              (driveTimeout ? "brain_request_timeout" : Date.parse(completedAt) >= sourceDeadlineAt ? "budget" : "checkpoint_unchanged") } : {}),
            ...(driveWindowStopped ? { drive_stop_reason: "window_stopped" } : {}),
            retry_policy: "next_scheduled_daily_run",
            ...(cause && (!partialDrive || driveFileErrors) ? { cause, issue_code: cause.issue_code } : {}),
            reason: needsGmailReview ? `${continuationReason} ${GMAIL_REVIEW_ACTION}` : continuationReason });
          sourceResults.push(receipt);
          await recordSourceReceipt(receipt);
          continue;
        }
        if (isGmail && (needsGmailReview || runResult?.gmail_progress_deferred)) {
          const receipt = Object.freeze({ schema_version: 1, kind: "daily_refresh_source",
            identity: plan.identity.id, source: source.source_names?.[0] || source.key,
            status: "partial", started_at: sourceStartedAt, completed_at: timestamp(now),
            ...gmailCause, ...gmailOmissions, ...gmailReview,
            freshness_advanced: false, reason_code: needsGmailReview ? "gmail_read_review" : "gmail_proof_deferred",
            reason: needsGmailReview
              ? GMAIL_REVIEW_ACTION
              : gmailCause ? "Gmail could not check saved messages. Ask your installer to check it."
              : "The next refresh will continue checking saved Gmail messages." });
          sourceResults.push(receipt);
          await recordSourceReceipt(receipt);
          continue;
        }
        const selectedEntries = Array.isArray(runResult?.entries) ? runResult.entries.filter(entry =>
          entry.key === source.run_key || entry.manifestKey === source.key) : null;
        if (scheduledInvocation && selectedEntries?.length === 1 && selectedEntries[0].status === "skipped" &&
            !runResult.failed && !runResult.unavailable && !["failed", "refused"].includes(runResult.status)) {
          // The loader probes readiness again after the approved plan was read.
          const receipt = Object.freeze({ schema_version: 1, kind: "daily_refresh_source", identity: plan.identity.id,
            source: source.source_names?.[0] || source.key, status: "skipped", started_at: sourceStartedAt,
            completed_at: timestamp(now), freshness_advanced: false, reason_code: "source_not_ready",
            reason: "this source was skipped at the loader's readiness check" });
          sourceResults.push(receipt);
          await writeReceipt(receipt);
          continue;
        }
        // Gmail removal reviews retain copies. They do not veto a completed
        // source check; the measured Worker receipt below remains mandatory.
        lock.assertOwned();
        const afterObservation = await observeFreshness(source);
        const afterInventory = afterObservation.inventory;
        const freshnessUnknown = baselineObservation.unavailable || afterObservation.unavailable;
        const freshnessDiagnostic = afterObservation.unavailable ? afterObservation.diagnostic : baselineObservation.diagnostic;
        const afterBySource = sourceFreshness(afterInventory, source);
        const freshness = compareFreshness(beforeBySource, afterBySource);
        const afterValues = Object.values(afterBySource).filter(Boolean).sort();
        const beforeValues = Object.values(beforeBySource).filter(Boolean).sort();
        const after = afterValues.at(-1) || null;
        const before = beforeValues.at(-1) || null;
        const latestRuns = Object.keys(afterBySource).map((name) => afterInventory?.[name]?.latest_run);
        const checkedAt = timestamp(now);
        // cmdLoad reports unselected manifest entries as skipped. Only the
        // selected leg's outcome can establish that this invocation ran.
        const selectedRan = selectedEntries ? selectedEntries.length === 1 &&
          ["loaded", "partial"].includes(selectedEntries[0].status) : !runResult?.skipped;
        const executionComplete = (runResult?.status === undefined || ["complete", "partial"].includes(runResult.status)) && selectedRan &&
          !runResult?.failed && !runResult?.unavailable;
        const gmailContinuation = isGmail && windows > 1;
        const noChangeBySource = Object.keys(afterBySource).map((name) => {
          const row = afterInventory?.[name];
          const check = providerNoChangeCheckAt(row?.kind, row?.latest_run);
          const prior = validTimestamp(baseline?.[name]?.latest_run?.finished_at) || beforeBySource[name];
          // A stale/replayed receipt, a future clock, or a borrowed ingest date
          // cannot certify this invocation. Every leg needs its own new proof.
          // A folder check proves this folder invocation, never a provider
          // refresh whose inventory unexpectedly reports an upload receipt.
          const matchingFolder = row?.kind !== "upload" || ["upload", "local_folder", "chosen_folders"].includes(source.run_key);
          // Earlier windows can advance accepted work before a quiet window proves the current cursor.
          const terminalContinuation = (isDrive && windows > 1) ||
            (gmailContinuation && row?.kind === "gmail" && row.latest_run?.provider_check_complete === true);
          return matchingFolder && executionComplete && (runResult?.loaded > 0 || runResult?.status === "complete") &&
            check !== null && Date.parse(row.latest_run.started_at) >= Date.parse(sourceStartedAt) &&
            Date.parse(check) <= Date.parse(checkedAt) && (!prior || Date.parse(check) > Date.parse(prior)) &&
            (beforeBySource[name] === afterBySource[name] || terminalContinuation);
        });
        const localChecks = selectedEntries?.[0]?.local_checks || [];
        // A whole walk may save good files beside a few it could not read. Match
        // every folder to its exact durable run before giving credit. This never
        // verifies the check, so the same daily slot stays open for a retry.
        const legNames = Object.keys(afterBySource);
        const readFailures = legNames.map((name, index) => {
          const proof = localChecks.find(item => item.source === name && item.failedReads > 0);
          const row = afterInventory?.[name], run = latestRuns[index];
          const progressAt = proof && localReadProgressAt(row?.kind, run);
          const priorCheck = baseline?.[name]?.last_check_at;
          const prior = validTimestamp(priorCheck) || beforeBySource[name];
          if (!progressAt || freshnessUnknown || !executionComplete || row.status !== "error" ||
              run.run_id !== proof.run_id || run.docs_failed !== proof.failedReads ||
              Date.parse(run.started_at) < Date.parse(sourceStartedAt) || Date.parse(progressAt) > Date.parse(checkedAt) ||
              (prior && Date.parse(progressAt) <= Date.parse(prior))) return null;
          // An older cloud version keeps the earlier check time even though it
          // accepted the good files. Explain that run without claiming freshness.
          const checked = row.last_check_at === progressAt;
          return checked || (row.last_check_at ?? null) === (priorCheck ?? null)
            ? { files: run.docs_failed, checkedAt: checked ? progressAt : null } : null;
        });
        const withheldBySource = Object.keys(afterBySource).map((name) => {
          const row = afterInventory?.[name];
          const check = providerWithheldCheckAt(row?.kind, row?.latest_run);
          if (row?.kind === "upload") {
            const proof = localChecks.find(item => item.source === name);
            if (!proof || row.status !== "ready" || row.latest_run?.run_id !== proof.run_id ||
                providerWithheldReason(proof.reasons) !== providerWithheldReason(row.latest_run.withheld_reasons)) return null;
          }
          const prior = validTimestamp(baseline?.[name]?.last_check_at) ||
            validTimestamp(baseline?.[name]?.latest_run?.finished_at) || beforeBySource[name];
          return check && Date.parse(row.latest_run.started_at) >= Date.parse(sourceStartedAt) &&
            Date.parse(check) <= Date.parse(checkedAt) && (!prior || Date.parse(check) > Date.parse(prior)) ? check : null;
        });
        const withheldAggregate = dailyWithheldAggregate(latestRuns, withheldBySource);
        const withholdingEvidenceInvalid = withheldAggregate === null || localChecks.some(proof => proof.failedReads > 0
          ? !readFailures[legNames.indexOf(proof.source)]
          : afterInventory?.[proof.source]?.kind !== "upload" || !withheldBySource[legNames.indexOf(proof.source)]);
        const docsWithheld = withholdingEvidenceInvalid ? null : withheldAggregate.count;
        const docsRefused = latestRuns.every((run) => Number.isSafeInteger(run?.docs_refused))
          ? latestRuns.reduce((sum, run) => sum + run.docs_refused, 0) : null;
        const failedRun = latestRuns.some((run) => ["failed", "refused"].includes(run?.outcome) || run?.docs_failed > 0);
        const failedGoogle = Object.keys(afterBySource).find(name => {
          const row = afterInventory?.[name];
          const prior = Date.parse(baseline?.[name]?.latest_run?.finished_at);
          const finished = Date.parse(row?.latest_run?.finished_at);
          return row?.state === "broken" && row.repair_action && row.latest_run?.outcome === "failed" &&
            Date.parse(row.latest_run.started_at) >= Date.parse(sourceStartedAt) &&
            finished <= Date.parse(checkedAt) && (!Number.isFinite(prior) || finished > prior);
        });
        const googleFailure = failedGoogle ? afterInventory[failedGoogle] : null;
        // Reject measured zero work even when an older server advanced its date.
        const unverifiedBySource = latestRuns.map((run, index) => !withheldBySource[index] &&
          !(gmailContinuation && noChangeBySource[index]) && (run?.outcome === "empty" ||
          ((run?.metrics_version === 1 || (Number.isSafeInteger(run?.docs_refused) &&
            Number.isSafeInteger(run?.docs_failed))) &&
            ![run?.docs_added, run?.docs_updated, run?.docs_unchanged]
              .some((count) => Number.isSafeInteger(count) && count > 0))));
        const loaderRefused = ["failed", "refused"].includes(runResult?.status);
        const unverifiedRun = withholdingEvidenceInvalid || unverifiedBySource.some(Boolean);
        const freshnessAdvanced = !freshnessUnknown && !loaderRefused && executionComplete && freshness.advanced && !failedRun && !unverifiedRun;
        // Either missing observation leaves this invocation's evidence unknown,
        // even if the other read contains a completed provider check.
        const legVerified = index => {
          if (noChangeBySource[index] || withheldBySource[index]) return true;
          const name = legNames[index];
          return compareFreshness({ [name]: beforeBySource[name] }, { [name]: afterBySource[name] }).advanced &&
            !unverifiedBySource[index];
        };
        const legCheckedAt = index => noChangeBySource[index] ? afterInventory[legNames[index]].latest_run.finished_at
          : withheldBySource[index] || afterBySource[legNames[index]];
        const checkVerified = !freshnessUnknown && !withholdingEvidenceInvalid && executionComplete && !failedRun &&
          latestRuns.every((_run, index) => legVerified(index));
        // Every other folder must still carry its own full proof. One folder
        // with a few unreadable files never excuses another that did not load.
        const partlyRead = !loaderRefused && !withholdingEvidenceInvalid && readFailures.some(Boolean) &&
          latestRuns.every((run, index) => readFailures[index] ||
            (!["failed", "refused"].includes(run?.outcome) && !(run?.docs_failed > 0) && legVerified(index)));
        const unreadFiles = partlyRead ? readFailures.reduce((sum, item) => sum + (item?.files || 0), 0) : 0;
        const readCheckedAt = partlyRead && readFailures.every(item => !item || item.checkedAt)
          ? legNames.map((_name, index) => readFailures[index]?.checkedAt || legCheckedAt(index)).sort().at(-1) : null;
        const docsExcluded = Number.isSafeInteger(runResult?.excluded) ? runResult.excluded : null;
        // Certified Drive set-asides and mail/calendar credential omissions allow a
        // completed daily check while keeping the omitted count visible.
        // A stored file with an unreadable part is named on the source's own line.
        const partlyReadOnly = latestRuns.map((run, i) => onlyPartlyRead(afterInventory?.[legNames[i]]?.kind, run));
        const localPolicyCheck = ["upload", "local_folder", "chosen_folders"].includes(source.run_key) &&
          localChecks.length > 0 && !withholdingEvidenceInvalid &&
          latestRuns.every((run, i) => withheldBySource[i] || partlyReadOnly[i] ||
            (run?.docs_refused === 0 && (noChangeBySource[i] || run.outcome === "completed")));
        const policyCheck = localPolicyCheck || ((isDrive || ["gmail", "calendar"].includes(source.key)) &&
          withheldBySource.length > 0 && withheldBySource.every(Boolean));
        if (checkVerified && !policyCheck && (latestRuns.some((run, i) => run?.outcome === "partial" && !partlyReadOnly[i]) ||
            runResult?.partial > 0 || docsExcluded > 0)) outcome = "partial";
        if (!checkVerified) {
          outcome = "failed";
          reason = withholdingEvidenceInvalid ? "the latest source receipt has invalid or mismatched withholding evidence"
            : unverifiedRun ? "the latest source receipt verified no accepted or unchanged documents"
            : failedRun ? "the latest source receipt reports a failed or refused run"
            : freshness.missing.length
            ? "the source claimed success, but one or more freshness receipts were missing or invalid"
            : "the source claimed success, but last_successful_run_at did not advance for every source leg";
        }
        if (freshnessUnknown) {
          outcome = "unavailable";
          reason = "source freshness is unknown because the source inventory could not be read";
        }
        // An explicit loader refusal remains a failure even when its freshness
        // observation is unavailable. Inventory fallback never approves removal.
        if (loaderRefused || (freshnessUnknown && (failedRun || unverifiedRun))) {
          outcome = "failed";
          reason = "the source refresh failed or refused its work";
        }
        // The folder was checked and its good files are saved. Say what is left
        // instead of calling the whole folder failed.
        if (partlyRead) {
          outcome = "partial";
          reason = localReadFailureMessage(unreadFiles);
        }
        // A current checked feed with measured holds advances only its check
        // freshness. Accepted-work and complete-coverage dates stay separate.
        let driveCheckedAt = null;
        if (isDrive && executionComplete && !freshnessUnknown && !loaderRefused) {
          const attention = Object.keys(afterBySource).map(name => {
            const row = afterInventory?.[name], run = row?.latest_run;
            const priorCheck = validTimestamp(baseline?.[name]?.last_check_at) ||
              validTimestamp(baseline?.[name]?.latest_run?.finished_at) || beforeBySource[name];
            if (row?.kind !== "drive" || row.status !== "error" || row.state !== "review" || !run?.run_id ||
                run.run_id === baseline?.[name]?.latest_run?.run_id ||
                Date.parse(run.started_at) < Date.parse(sourceStartedAt) ||
                (priorCheck && Date.parse(run.finished_at) <= Date.parse(priorCheck))) return null;
            try {
              const evidence = normalizeSourceFailureEvidence(row.last_failure, {status:"error", kind:"drive",
                metricsVersion:run.metrics_version, measuredDocsFailed:run.docs_failed, measuredDocsRefused:run.docs_refused});
              const counts = evidence?.reason_counts;
              const review = driveFileAttentionPresentation(evidence, {...run,error:"INGEST_FAILED"},Date.parse(checkedAt));
              // A verified removal review can coexist with a failed file. Show
              // that check and its retained copies. The run stays partial.
              return counts?.item_retry && !(counts.removal_hold || counts.removal_kept) ? null : review;
            } catch { return null; }
          });
          if (attention.length && attention.every(value=>value?.state === "review")) {
            outcome = "partial";
            reason = attention.map(value=>value.reason).join(" ");
            driveCheckedAt = attention.map(value=>value.checked_at).sort().at(-1);
          }
        }
        // A missing final observation cannot erase confirmed file readbacks,
        // and readbacks alone never certify a provider check.
        const unconfirmedDrive = driveTurn?.read > 0 && outcome === "failed" && !failedRun && !loaderRefused &&
          executionComplete && !freshnessUnknown && !withholdingEvidenceInvalid && !checkVerified;
        const receipt = Object.freeze({
          schema_version: 1,
          kind: "daily_refresh_source",
          identity: plan.identity.id,
          source: source.source_names?.[0] || source.key,
          status: unconfirmedDrive ? "partial" : outcome,
          ...(driveTurn?.unreadHeld && executionComplete && !failedRun && !loaderRefused && !freshnessUnknown &&
            !withholdingEvidenceInvalid ? {drive_held:driveTurn.unreadHeld, drive_waiting:0, drive_files_read:driveTurn.read,
              ...(!checkVerified ? {reason_code:"drive_check_unverified"} : {})} : {}),
          ...(unconfirmedDrive ? { drive_files_read: driveTurn.read, reason_code: "drive_check_unverified" } : {}),
          started_at: sourceStartedAt,
          completed_at: timestamp(now),
          last_successful_run_at_before: before,
          last_successful_run_at_after: after,
          freshness_advanced: freshnessAdvanced || driveCheckedAt !== null || readCheckedAt !== null || ((isDrive || localPolicyCheck) && policyCheck && checkVerified),
          ...(freshnessUnknown ? {
            freshness_state: "unknown",
            reason_code: "source_inventory_unavailable",
            ...(freshnessDiagnostic ? { freshness_diagnostic: freshnessDiagnostic } : {}),
            help: SOURCE_INVENTORY_HELP_URL,
          } : {}),
          check_verified: checkVerified || driveCheckedAt !== null,
          no_change: checkVerified && !freshness.advanced && noChangeBySource.every(Boolean),
          last_check_at_before: Object.keys(beforeBySource).map(name => baseline?.[name]?.last_check_at || beforeBySource[name])
            .filter(Boolean).sort().at(-1) || null,
          last_check_at_after: driveCheckedAt || readCheckedAt || (checkVerified ? legNames.map((_name, index) => legCheckedAt(index)).sort().at(-1) : null),
          ...gmailOmissions,
          docs_refused: docsRefused,
          ...(source.key === "gmail" && runResult?.pending_removals > 0
            ? { pending_removals: runResult.pending_removals } : {}),
          docs_withheld: docsWithheld,
          ...(withheldAggregate?.reasons ? { withheld_reasons: Object.freeze(withheldAggregate.reasons) } : {}),
          docs_excluded: docsExcluded,
          ...(partlyRead ? { reason_code: "local_read_failed", issue_code: "EXTRACTION_FAILED", docs_failed: unreadFiles } : {}),
          ...(outcome === "failed" && googleFailure ? {
            issue_code: googleFailure.reason_code,
            repair_action: googleFailure.repair_action,
          } : {}),
          missing_freshness_sources: freshness.missing,
          unadvanced_freshness_sources: freshness.notAdvanced,
          reason,
          // The change list was read to its end and only new files failed. The
          // day stays failed, but say what is missing, not that nothing was checked.
          ...(outcome === "failed" && driveBacklog && driveCaughtUp && driveFileErrors && executionComplete && !freshnessUnknown && !loaderRefused ? {
            drive_files_read: driveRead, drive_waiting: driveBacklog.waiting, reason_code: "drive_file_errors",
            issue_code: "INGEST_FAILED", cause: { issue_code: "INGEST_FAILED", stage: "file_failed" },
            reason: driveBacklogMessage(driveRead, driveBacklog.waiting, true) } : {}),
          ...(runResult?.auto_applied_removals?.length ? { auto_applied_removals: runResult.auto_applied_removals } : {}),
        });
        sourceResults.push(receipt);
        await recordSourceReceipt(receipt);
      } catch (error) {
        const failures = error.entry_failures?.filter(entry =>
          entry.key === source.run_key || entry.manifestKey === source.key) || [];
        const failedName = failures[0]?.source ?? error.failedSource;
        const sourceName = source.source_names?.includes(failedName) ? failedName : source.source_names?.[0] || source.key;
        const safeSource = safeDiagnosticText(sourceName, 128);
        if (isStorageFull(error)) {
          try {
            await noteFailure({ observed_at: timestamp(now), source: safeSource,
              issue_code: "INDEX_WRITE_FAILED", detail: "Brain storage is full." });
          } catch { /* A full disk may also prevent writing the local journal. */ }
          throw error;
        }
        const entryCause = failures[0]?.cause;
        const driveStop = source.run_key === "google_drive" ? driveStopFields(entryCause?.stage) : {};
        const cause = (error.driveCause?.stage === "approved_root" ? error.driveCause : null) || closedDailySourceCause(entryCause ?? (source.key === "gmail" ? error.sourceCause : error.folderCause));
        const httpStatus = cause?.http_status;
        const issueCode = cause?.issue_code || dailyIssueCode(error);
        const repairAction = googleRefreshRecovery(source.key === "google_drive" ? "drive" : source.key, "broken", issueCode);
        const savedDrive = driveTurn?.read > 0 && ["AUTH_EXPIRED", "AUTH_DENIED", "AUTH_REQUIRED", "REMOTE_PERMISSION_DENIED",
          "RATE_LIMITED", "REMOTE_UNAVAILABLE"].includes(issueCode);
        const removalReview = issueCode === "SAFETY_REVIEW_REQUIRED"
          ? safeRemovalReview(error, safeSource, { manifestPath: plan.manifest_path, platform }) : null;
        const attention = dailySourceAttention({ source: safeSource, issue_code: issueCode,
          attention: removalReview?.attention, cause });
        const detail = removalReview?.reviews[0]?.apply_command ??
          (cause ? (attention + (httpStatus ? ` (HTTP ${httpStatus})` : "")).slice(0, 200) :
            failureSummary(error));
        attentionEntries.push(attention);
        const receipt = Object.freeze({
          schema_version: 1,
          kind: "daily_refresh_source",
          identity: plan.identity.id,
          source: sourceName,
          status: removalReview && !error.other_source_failures ? "waiting_for_owner" : savedDrive ? "partial" : "failed",
          ...(savedDrive ? { check_verified: false, drive_files_read: driveTurn.read, drive_waiting: driveTurn.queue?.waiting,
            ...(driveTurn.queue?.last ? { drive_tried_last: true } : {}) } : {}),
          started_at: sourceStartedAt,
          completed_at: timestamp(now),
          freshness_advanced: false,
          ...(source.run_key === "calendar" ? { check_verified: false } : {}),
          issue_code: issueCode,
          ...driveStop,
          ...(repairAction && !removalReview ? { repair_action: repairAction } : {}),
          ...(httpStatus ? { http_status: httpStatus } : {}),
          detail,
          reason_code: removalReview ? "removal_review" : "source_execution_failed",
          reason: removalReview?.reason || (cause ? attention : "the source refresh failed; retry this source or inspect its private local diagnostics"),
          ...(cause ? { cause } : {}),
          ...(removalReview ? { removal_reviews: removalReview.reviews } : {}),
          ...(error.auto_applied_removals?.length ? { auto_applied_removals: error.auto_applied_removals } : {}),
        });
        sourceResults.push(receipt);
        await noteFailure({
          observed_at: validTimestamp(failures[0]?.observed_at) || receipt.completed_at,
          ...(source.key === "gmail" ? gmailStopFields(cause?.gmail_stop) : {}),
          source: safeSource,
          issue_code: issueCode,
          ...driveStop,
          ...(httpStatus ? { http_status: httpStatus } : {}),
          detail,
          ...(cause ? { attention } : {}),
          ...(removalReview ? { attention: removalReview.attention, removal_reviews: removalReview.reviews } : {}),
        });
        for (const failure of failures.slice(1)) {
          const fields = closedDailySourceCause(failure.cause);
          if (!fields || !source.source_names?.includes(failure.source)) continue;
          const issue = { ...fields, source: safeDiagnosticText(failure.source, 128) };
          const attention = dailySourceAttention({ ...issue, cause: fields });
          await noteFailure({ ...issue, observed_at: validTimestamp(failure.observed_at) || receipt.completed_at,
            detail: attention.slice(0, 200), attention });
        }
        await recordSourceReceipt(receipt);
      }
    }
    // Journal source gaps that produced a receipt without throwing. Use bounded
    // owner copy here, since loader and inventory details may contain private data.
    for (const entry of sourceResults) {
      if (driveFirstLoadContinuing(entry) || (entry.issue_code && entry.reason_code === "source_execution_failed") ||
          ["removal_review", "source_continuation_budget"].includes(entry.reason_code) || ["complete", "held"].includes(entry.status)) continue;
      const issue = {
        source: safeDiagnosticText(entry.source, 128),
        ...(entry.gmail_run_id ? { gmail_run_id: entry.gmail_run_id } : {}),
        issue_code: entry.issue_code || ((entry.source === "gmail" || entry.gmail_run_id) && ["source_progress_stalled", "source_progress_checkpoint_unavailable"].includes(entry.reason_code)
          ? "SOURCE_PROGRESS_STALLED" : entry.reason_code === "gmail_continuation_budget" ? "GMAIL_CONTINUATION"
          : ["bank_sync_needs_attention", "bank_sync_retrying", "bank_slot_unverified"].includes(entry.reason_code) ? "BANK_SYNC_NEEDS_ATTENTION" : {
          deferred: "DAILY_SOURCE_DEFERRED", partial: "DAILY_SOURCE_PARTIAL",
          skipped: "DAILY_SOURCE_UNAVAILABLE", unavailable: "DAILY_SOURCE_UNAVAILABLE",
        }[entry.status] || "DAILY_SOURCE_INCOMPLETE"),
      };
      const fixedReason = ["brain_getting_ready", "local_read_failed", "drive_backlog", "drive_file_errors", "brain_request_timeout", "drive_owner_review", "bank_slot_unverified", "gmail_read_review", "gmail_proof_deferred", "gmail_continuation_budget", "source_progress_stalled", "source_progress_checkpoint_unavailable", "source_progress_provider_cooldown"].includes(entry.reason_code);
      const ownerReason = ["brain_getting_ready", "local_read_failed", "drive_backlog", "drive_file_errors", "drive_owner_review", "bank_slot_unverified"].includes(entry.reason_code) ? entry.reason : issue.source + ": " + entry.reason;
      const ownerAttention = entry.reason_code === "local_google_connection_required" ? entry.attention
        : ["drive_owner_review", "bank_slot_unverified"].includes(entry.reason_code) ? entry.reason
        : entry.reason_code === "source_inventory_unavailable"
          ? `${issue.source}: ${entry.status === "failed"
            ? "The source refresh failed or refused its work. Try this source again. Freshness is unknown. " : ""
          }${sourceInventoryAction(entry.freshness_diagnostic)}` : undefined;
      const attention = dailySourceAttention({ ...issue, cause: entry.cause, attention: fixedReason ? ownerReason : ownerAttention });
      attentionEntries.push(attention);
      await noteFailure({ ...issue, observed_at: entry.completed_at,
        ...driveStopFields(entry.drive_stop_reason),
        ...gmailStopFields(entry.gmail_stop ?? entry.cause?.gmail_stop),
        ...(entry.http_status ? { http_status: entry.http_status } : {}),
        detail: (entry.http_status ? attention + " (HTTP " + entry.http_status + ")" : attention).slice(0, 200),
        ...((fixedReason && entry.reason_code !== "bank_slot_unverified") || (ownerAttention && entry.reason_code === "source_inventory_unavailable") || (entry.status === "deferred" && entry.cause?.stage === "approved_root") ? { attention } : {}) });
    }
    const mixedCoverage = (previouslyCovered || sourceResults.some(entry => entry.status === "complete" || entry.check_verified)) &&
      sourceResults.some(entry => entry.status !== "complete");
    const resumesAfterBudget = sourceResults.some(entry => entry.more_history === true &&
      ["brain_getting_ready", "brain_request_timeout", "drive_continuation_budget", "drive_owner_review", "source_continuation_budget"].includes(entry.reason_code));
    // An unattended slot can end before any source proves freshness. Keep its
    // receipts and retry eligibility without turning that gap into a failed task.
    const failed = scheduledInvocation ? sourceResults.some(entry => entry.status === "failed")
      : sourceResults.length === 0 || sourceResults.some(entry => !["complete", "partial", "held", "waiting_for_owner"].includes(entry.status) &&
        !(entry.status === "deferred" && (entry.more_history === true ||
          (resumesAfterBudget && entry.reason_code === "daily_runtime_budget"))));
    const noSourceCheck = scheduledInvocation && !previouslyCovered && sourceResults.every(entry =>
      entry.more_history !== true && (["held", "skipped", "unavailable", "deferred"].includes(entry.status) ||
        (entry.source === "bank_activity" && entry.reason_code === "bank_slot_unverified")));
    // "Failed" is kept for a run in which nothing worked. A partly loaded source
    // or a saved window did work. A bank that needs attention proves nothing.
    savedWork ||= sourceResults.some(entry => entry.status === "partial" && entry.source !== "bank_activity");
    const status = mixedCoverage || (failed && savedWork) ? "partial"
      : failed ? "failed"
      : sourceResults.some(entry => entry.status === "waiting_for_owner") ? "waiting_for_owner"
      : noSourceCheck ? "deferred"
      : sourceResults.some(entry => entry.status !== "complete") ? "partial" : "complete";
    const result = Object.freeze({
      schema_version: 1,
      kind: "daily_refresh",
      identity: plan.identity.id,
      status,
      ...(status === "deferred" ? { reason_code: "daily_no_source_check" } : {}),
      ...(status === "waiting_for_owner" ? {
        reason_code: sourceResults.some(entry => entry.status === "waiting_for_owner" && entry.reason_code === "removal_review")
          ? "removal_review" : "drive_owner_review",
      } : {}),
      started_at: startedAt,
      completed_at: timestamp(now),
      lock_wait_ms: lockWaitMs,
      schedule_attention: Object.freeze([...attentionEntries]),
      sources: Object.freeze(sourceResults),
    });
    await writeReceipt(result);
    if (attempt) {
      await keepNote(() => scheduledCatchup.attemptStore.write({ ...attempt, outcome: status === "complete" ? "complete" : "incomplete" }));
    }
    return result;
  } finally {
    lock.release();
  }
}

function freshnessMap(inventory) {
  return Object.fromEntries((inventory?.sources || []).map((row) => [row.name, {
    // The state of this source as every other place says it. The report below prints the same line.
    ...(row?.freshness?.load_state ? { row } : {}),
    kind: row.kind,
    documents: row.storage?.physical_documents,
    documents_with_searchable_text: row.storage?.readable_documents,
    status: row?.receipt?.status || null,
    last_check_at: row?.receipt?.last_check_at || null,
    last_successful_run_at: row?.receipt?.last_successful_run_at || null,
    state: row?.freshness?.state || null,
    coverage: row?.freshness?.coverage || null,
    repair_action: row?.freshness?.repair_action || null,
    reason_code: row?.freshness?.reason_code || null,
    latest_run: row?.receipt?.latest_run || null,
    last_failure: row?.last_failure || null,
  }]));
}

// Owners read these lines on this computer, so show its own time of day.
function checkedCopy(value, timeZone) {
  const at = new Date(value);
  const options = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
  let text;
  try { text = at.toLocaleString("en-US", { ...options, timeZone }); } catch { text = at.toLocaleString("en-US", options); }
  return ` Checked ${text.replace(/\s+/gu, " ")}.`;
}

function dailyReceiptWriter(plan, { home = homedir() } = {}) {
  const directory = join(resolve(home), ".brain", "daily-receipts");
  const path = join(directory, `${plan.identity.id}.json`);
  return async (receipt) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const staged = `${path}.tmp-${process.pid}`;
    // Our own left-over of an earlier failed write must not stop this one.
    rmSync(staged, { force: true });
    try {
      writeFileSync(staged, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      // A virus scan or a backup can hold the receipt open for a moment.
      replaceFileWithRetrySync(staged, path);
    } catch (error) {
      // A source's receipt is only a step: the closing receipt names every source again and
      // replaces it. A lock on the step must not cost the later sources their turn.
      if (receipt.kind !== "daily_refresh_source" || error?.supportCode !== LOCAL_FILE_LOCKED) throw error;
      return;
    } finally { rmSync(staged, { force: true }); }
    chmodSync(path, 0o600);
  };
}

function dailyRefreshRecoveryCommand(manifestPath, platform = process.platform) {
  const quotePath = platform === "win32" ? quotePowerShellArgument : quotePosixArgument;
  return renderCliCommands(`brain daily on ${quotePath(resolve(manifestPath))}`, { platform });
}

async function startMacDeferredUpdate(manifestPath) {
  // On macOS the update calls launchctl bootout on this job. The update must
  // have its own process group before it can pause the current LaunchAgent.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "finish-queued-update", manifestPath], {
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
}

export async function runDailyRefreshCli(manifestPath, options = {}) {
  (options.ensureBrainDirectoryAccess ?? ensureWindowsBrainDirectoryAccess)({ home: options.home });
  const path = resolve(String(manifestPath || ""));
  let m;
  let identity;
  try {
    try { m = JSON.parse(readFileSync(path, "utf8")); } catch (error) {
      throw new Error(`the daily refresh manifest could not be read: ${error.message}`);
    }
    if (m?.brain?.domain || m?.brain?.worker_name || m?.infrastructure?.cloudflare?.d1_database_id || m?.client?.slug) {
      identity = dailyRefreshIdentity(m, options.principal ?? (options.resolvePrincipal ?? dailyRefreshPrincipal)({
        platform: options.platform ?? process.platform, home: options.home,
      }));
    }
  } catch (error) {
    return observeDailyRun(dailyEntryIdentity(path), async () => { throw error; }, options);
  }
  let outcome;
  try {
    outcome = identity
      ? await observeDailyRun(identity, (...observation) => executeDailyRefreshCli(path, m, options, ...observation), options)
      : await executeDailyRefreshCli(path, m, options);
    return outcome;
  } catch (error) {
    outcome = error;
    throw error;
  } finally {
    await reportDailyHealth(path, m, outcome, options);
  }
}

async function executeDailyRefreshCli(path, m, options, beginObservation, preparedDirectory, observationStart) {
  const brain = options.brainModule ?? await import("../brain.mjs");
  const buildPlan = options.buildPlan ?? brain.buildConfiguredDailyPlan;
  if (typeof buildPlan !== "function") throw new TypeError("the shared daily plan builder is unavailable");
  const planOptions = {
    platform: options.platform ?? process.platform,
    ...(options.principal ? { principal: options.principal } : {}),
    ...(options.localTimezone ? { localTimezone: options.localTimezone } : {}),
    ...(options.planLoad ? { planLoad: options.planLoad } : {}),
    ...(options.existingSchedulerOwners !== undefined
      ? { existingSchedulerOwners: options.existingSchedulerOwners }
      : {}),
    ...(options.planOptions || {}),
  };
  const recovered = await recoverManifestDailyTransaction(path, { sleep: options.sleep, dailyRefreshOptions: {
    ...planOptions, home: options.home, buildPlan,
    schedulerOptions: { ...(options.definitionOptions || {}),
      ...(options.schedulerAdapter ? { adapter: options.schedulerAdapter } : {}) },
  } });
  if (recovered.recovered) {
    m = JSON.parse(readFileSync(path, "utf8"));
    // Only the exact old invocation named by a verified recovery can inherit
    // its rebound hash. Every unrelated obsolete invocation still fails below.
    if (options.expectedDefinitionHash === recovered.previous_definition_hash) {
      options = { ...options, expectedDefinitionHash: recovered.definition_hash };
    }
  }
  // The registered definition can be disabled or obsolete precisely because
  // the update was interrupted. Settle its durable intent before applying
  // ordinary daily admission, without admitting any source under that fence.
  let plan = await buildPlan(m, path, planOptions);
  const pendingRecovery = await runPendingUpdateRecovery(path, {
    identity: plan.identity, home: options.home, platform: options.platform,
    machineLockRoot: options.machineLockRoot, brainModule: options.brainModule,
    readTransaction: options.readUpdateTransaction,
    scheduledDaily: Boolean(options.expectedDefinitionHash),
    ...options.updateRecoveryOptions,
  });
  if (pendingRecovery.deferred) {
    return { status: "deferred", reason_code: "daily_update_finishing", sources: [], schedule_attention: [] };
  }
  if (pendingRecovery.recovered) {
    m = JSON.parse(readFileSync(path, "utf8"));
    plan = await buildPlan(m, path, planOptions);
    if (options.expectedDefinitionHash === pendingRecovery.previous_definition_hash) {
      const definition = buildDailyRefreshDefinition(plan, {
        platform: options.platform ?? process.platform, ...options.definitionOptions,
        includeOwnerLogon: options.definitionOptions?.includeOwnerLogon !== false,
      });
      options = { ...options, expectedDefinitionHash: definition.definition_hash };
    }
  }
  const execute = async (begin, getPreparedDirectory, runStart) => {
    const receiptWriter = options.writeReceipt ?? dailyReceiptWriter(plan, options);
    const readUpdateTransaction = options.readUpdateTransaction ?? readDailyRefreshUpdateTransaction;
    const expectedDefinitionHash = options.expectedDefinitionHash || null;
    const scheduleAttention = [];
    const definitionOptions = {
      platform: options.platform ?? process.platform,
      ...(options.definitionOptions || {}),
      includeOwnerLogon: options.definitionOptions?.includeOwnerLogon !== false,
    };
    const inspectSchedule = currentPlan => (options.inspectSchedule ?? statusDailyRefreshSchedule)(currentPlan, {
      ...definitionOptions,
      ...(options.schedulerAdapter ? { adapter: options.schedulerAdapter } : {}),
    });
    const validateDefinition = async (currentPlan) => {
      if (!expectedDefinitionHash) return;
      const obsoleteDefinition = () => Object.assign(new Error(
        "the manifest or source plan changed after daily refresh registration; next run: " +
          dailyRefreshRecoveryCommand(path, options.platform ?? process.platform),
      ), { code: "daily_schedule_definition_obsolete" });
      const schedule = await inspectSchedule(currentPlan);
      if (!currentPlan.enabled || !schedule?.installed || schedule.enabled !== true ||
          schedule.state?.owned === false || schedule.state?.definition?.definition_hash !== expectedDefinitionHash) {
        throw obsoleteDefinition();
      }
      if (schedule.registered_node_usable === false) {
        const missing = schedule.registered_node_present === false;
        const error = new Error(missing
          ? "the registered Node binary is missing; run brain daily on <manifest> to repair the daily schedule"
          : "the registered Node binary is not executable; run brain daily on <manifest> to repair the daily schedule");
        error.code = missing ? "daily_schedule_node_missing" : "daily_schedule_node_unusable";
        throw error;
      }
      if (schedule.plan_matches_registered_definition !== true) {
        throw obsoleteDefinition();
      }
      const definition = buildDailyRefreshDefinition(currentPlan, definitionOptions);
      if (definition.definition_hash !== expectedDefinitionHash) {
        if (schedule.node_path_changed !== true) {
          throw obsoleteDefinition();
        }
        if (!scheduleAttention.includes("daily schedule needs refresh (Node changed)")) {
          scheduleAttention.push("daily schedule needs refresh (Node changed)");
        }
      }
      return Boolean(definition.logon_trigger || definition.native_contract?.catch_up);
    };
    if (expectedDefinitionHash) plan = registeredDailyPlan(plan);
    const supportsCatchup = await validateDefinition(plan);
    if (!plan.ready) throw new Error(plan.configuration_error || "the daily refresh plan is not ready");
    // Finish an approved update before loading more records. The updater owns
    // its lifecycle lock and can replace this exact daily job while finishing.
    const launchAgent = (options.platform ?? process.platform) === "darwin";
    if (expectedDefinitionHash && await brain.finishDeferredQueueUpdate?.(path, { checkOnly: launchAgent })) {
      if (launchAgent) await (options.startMacDeferredUpdate ?? startMacDeferredUpdate)(path);
      if (!options.silent) (options.log || console.log)(launchAgent
        ? "The saved Brain update has started. This daily run is leaving the source refresh to the next run."
        : "The saved Brain update finished. Source refresh will use the updated daily schedule.");
      return { status: "deferred", sources: [], schedule_attention: [] };
    }
    const readSourceEvidence = options.readFreshness ?? (async () => freshnessMap(await (brain.readSourceFreshness ?? brain.cmdSources)(path, {
      flags: { json: true },
      silent: true,
    })));
    let displayInventory = {};
    let displayBaseline = null;
    const readFreshness = async (...args) => {
      const inventory = await readSourceEvidence(...args);
      displayBaseline ??= inventory;
      displayInventory = inventory || {};
      return inventory;
    };
    const gmailQuota = createGmailQuota();
    const legacyRunSource = options.runSource ?? (async (source, lease) => {
      let quickBooksCaptureResults;
      if (source.run_key === "upload" && (options.platform ?? process.platform) === "win32" &&
          m.operations?.quickbooks_desktop_reader?.enabled === true) {
        const { captureDailyQuickBooks } = await import("./qbd-reader/daily-capture.mjs");
        quickBooksCaptureResults = await captureDailyQuickBooks(m, { sourceNames: source.source_names,
          timezone: plan.timezone, privateSpool: getPreparedDirectory(), deadlineAt: lease.deadlineAt,
          assertOwned: lease.assertOwned, now: options.now }, options.quickBooksReader);
      }
      const loaded = await brain.cmdLoad(path, {
        flags: { only: source.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true, deferGmailRemovals: true,
        ...(source.run_key === "upload" && !options.silent ? { dailyOwnerSummary: true } : {}),
        dailyNow: options.now, ingestDeadlineAt: lease.deadlineAt, dailyRecent: lease.dailyRecent, driveTurn: lease.driveTurn, gmailReadAttempts: lease.gmailReadAttempts, gmailAttachmentTurn: lease.gmailAttachmentTurn, gmailQuota, assertOwned: lease.assertOwned,
        ...(source.run_key === 'chosen_folders' && options.chosenFolderPreviews
          ? { chosenFolderPreviews: options.chosenFolderPreviews } : {}),
        ...(quickBooksCaptureResults ? { quickBooksCaptureResults, quickBooksCaptureManifest: JSON.stringify(m) } : {}),
      });
      if (source.run_key === 'chosen_folders') options.onChosenOriginals?.(loaded.entries
        ?.filter(entry => entry.key === 'chosen_folders').flatMap(entry => entry.original_files ?? []) ?? []);
      return loaded;
    });
    let savedRefreshClient=options.refreshClient;
    const managedClient=()=>savedRefreshClient??=configuredRefreshClient(path,m,options.refreshAccess);
    const refreshClient=options.refreshClient??Object.fromEntries(['read','claimLaptop','coverLaptop','finishLaptop','historyProgress','verifyHistoryParts'].map(method=>
      [method,async(...args)=>(await managedClient())[method](...args)]));
    const refreshNow=options.now?()=>options.now().getTime():Date.now;
    const managedRunSource = laptopOwnershipRunner({ client: refreshClient,
      bridges: options.refreshBridges ?? {
        gmail: configuredGmailLaptopBridge({client:refreshClient,manifest:m,access:options.gmailRefreshAccess}),
        calendar: configuredCalendarLaptopBridge({client:refreshClient,manifest:m,access:options.calendarRefreshAccess}),
      },
      legacy: legacyRunSource,
      bridgeFactory:state=>createConfiguredDriveBridge({manifest:m,client:refreshClient,state,
        ...options.driveRefresh,now:refreshNow}) ?? createConfiguredDriveHistoryBridge({manifest:m,client:refreshClient,state,
        ...options.driveRefresh,now:refreshNow}),
      now: refreshNow });
    let runSource = (source, lease) => m.operations?.cloud_google_enabled === true ||
      (source.run_key === 'calendar' && m.operations?.cloud_google_sources?.calendar)
      ? managedRunSource(source, lease) : legacyRunSource(source, lease);
    if (expectedDefinitionHash && options.mailRefresh && (options.platform ?? process.platform) === "win32")
      runSource = (await import("./mail-refresh.mjs")).checkMailDuringDaily(runSource, m, path, plan,
        { brain, gmailQuota, now: refreshNow, settings: options.mailRefresh });
    const active = dailyActiveStore(plan.identity, options, getPreparedDirectory);
    const observeSource = async (source, run, assertOwned) => {
      const mark = name => {
        try {
          active.write({identity:plan.identity.id, started_at:runStart, source:name,
            observed_at:timestamp(options.now ?? (() => new Date()))}, {assertOwned});
        } catch { /* A failed diagnostic write must never stop an approved source. */ }
      };
      mark(source);
      assertOwned();
      try { return await run(); } finally { mark(null); }
    };
    let result = await runDailyRefresh({
      plan,
      validatePlan: async () => {
        if (!expectedDefinitionHash) return plan;
        let currentManifest;
        try { currentManifest = JSON.parse(readFileSync(path, "utf8")); } catch (error) {
          throw new Error(`the daily refresh manifest could not be read: ${error.message}`);
        }
        const currentPlan = registeredDailyPlan(await buildPlan(currentManifest, path, planOptions));
        await validateDefinition(currentPlan);
        if (!currentPlan.ready) throw new Error(currentPlan.configuration_error || "the daily refresh plan is not ready");
        plan = currentPlan;
        m = currentManifest;
        return plan;
      },
      acquireLock: options.acquireLock,
      runSource: (source, lease) => observeSource(source.source_names?.length === 1 ? source.source_names[0]
        : source.source_names?.length ? null : source.key, () => runSource(source, lease), lease.assertOwned),
      runBankFeed: lease => observeSource("bank_activity",
        options.runBankFeed ?? (() => brain.refreshDailyBankFeed(path)), lease.assertOwned),
      readFreshness,
      writeReceipt: receiptWriter,
      progressStore: options.progressStore ?? dailySourceProgressStore(plan.identity, options, getPreparedDirectory),
      readCheckpoint: options.readCheckpoint,
      turnStore: options.turnStore ?? dailyRefreshTurnStore(plan.identity, options, getPreparedDirectory),
      checkHelpIntake: options.checkHelpIntake && expectedDefinitionHash ? async (currentPlan, assertOwned) => {
        try {
          await runDailyHelpIntake(currentPlan, dailyHelpProbeStore(currentPlan.identity, options, getPreparedDirectory), {
            assertOwned, now: options.now,
          });
        } catch {
          if (!options.silent) (options.log || console.log)("The daily help note check could not save a local result.");
        }
      } : undefined,
      scheduledCatchup: supportsCatchup ? {
        definitionHash: expectedDefinitionHash,
        attemptStore: options.catchupAttemptStore ?? dailyCatchupAttemptStore(plan.identity, options, getPreparedDirectory),
      } : undefined,
      scheduledInvocation: Boolean(expectedDefinitionHash),
      beginObservation: begin,
      now: options.now,
      lockNow: options.lockNow,
      sleep: options.sleep,
      home: options.home,
      platform: options.platform,
      scheduleAttention,
      writeFailureLog: options.writeFailureLog ?? ((record) => appendDailySourceFailure(plan.identity, record,
        { ...options, manifestPath: plan.manifest_path })),
      recoveryRequired: () => Boolean(readUpdateTransaction(plan.identity, {
        home: options.home,
        manifestPath: path,
        platform: options.platform ?? process.platform,
        machineLockRoot: options.machineLockRoot,
      })),
    });
    // runDailyRefresh has released its lifecycle lease before the one proof attempt.
    const finishedSourcePass = result.status !== "deferred" || result.reason_code === "daily_no_source_check";
    const routeRetryAllowed = finishedSourcePass || result.reason_code === "daily_slot_already_checked";
    if (routeRetryAllowed && brain.recheckPendingUpdateFinishChecks) {
      try {
        const check = await brain.recheckPendingUpdateFinishChecks(path, {home: options.home,
          ...options.updateFinishRecheckOptions});
        // Only the no-pending fast path can schedule maintenance. A real
        // finish observation gets the entire run to itself.
        if (finishedSourcePass && !check?.observed && check?.pending === false && check.state === 'passed' && brain.cmdDedupe) {
          const log = options.silent ? () => {} : options.log || console.log;
          try { await brain.cmdDedupe(path,{daily:true,confirm:true,log}); }
          catch { log('Duplicate cleanup deferred until the next daily run.'); }
        }
      }
      catch { /* An unfinished observation never changes the daily source outcome. */ }
    }
    if (routeRetryAllowed && brain.resumeClaudeRouteAfterCommand) {
      try { await brain.resumeClaudeRouteAfterCommand("daily", ["run", path]); }
      catch {
        if (!options.silent) (options.log || console.log)("The pending Claude answer check could not run.");
      }
    }
    if (finishedSourcePass && (process.platform === "darwin" || options.imessageRepair)) {
      const { repairImessageCapture } = await import("./imessage-capture-repair.mjs");
      const capture = await repairImessageCapture({
        manifestPath: path,
        manifest: m,
        platform: options.platform ?? process.platform,
        native: { home: options.home, ...options.imessageSchedulerOptions },
        lifecycle: { platform: options.platform, machineLockRoot: options.machineLockRoot },
      }, options.imessageRepair);
      if (capture) result = { ...result, imessage_capture: capture };
    }
    // New mail between daily runs. The owner does nothing: each scheduled daily
    // puts the small task in place, repairs it, or takes it away.
    if (options.mailRefresh && expectedDefinitionHash) try {
      const { ensureMailRefreshSchedule } = await import("./mail-refresh.mjs");
      ensureMailRefreshSchedule(path, plan, {
        platform: options.platform,
        ...(options.mailRefresh === true ? {} : options.mailRefresh),
      });
    } catch { /* The mail task is an extra. It never changes what the daily did or reports. */ }
    if (!options.silent) {
      const log = options.log || console.log;
      const continuing = result.sources.some(source => source.more_history === true);
      if (continuing) {
        // Continuations return before the runner's final freshness comparison.
        // Read their saved progress for the owner line only. A failed display
        // read cannot change execution, verification, receipts, or exit state.
        try { displayInventory = await readSourceEvidence() || {}; } catch { /* Keep the known baseline. */ }
      }
      let dailyScheduled = Boolean(expectedDefinitionHash) && !scheduleAttention.length;
      if (!expectedDefinitionHash && plan.enabled && (continuing || result.sources.some(source =>
        source.issue_code === "RATE_LIMITED" || source.reason_code === "gmail_proof_deferred"))) {
        try {
          const schedule = await inspectSchedule(plan);
          dailyScheduled = schedule?.installed === true && schedule.enabled === true &&
            schedule.plan_matches_registered_definition === true && schedule.registered_node_usable === true &&
            schedule.registered_runner_usable === true && !schedule.needs_refresh;
        } catch { /* A manual run cannot promise automatic continuation without scheduler readback. */ }
      }
      const capture = result.imessage_capture;
      if (capture?.message) log(capture.message + (capture.withheld ? ` (${capture.withheld} unresolved item(s))` : ""));
      const displayRows = result.sources.map(source => {
        const entry = plan.sources.find(row => row.key === source.source || row.source_names?.includes(source.source));
        if (source.reason_code === "local_read_failed") return { tier: "needs_you", label: "Needs you", sentence: source.reason };
        if (["bank_sync_needs_attention", "bank_slot_unverified"].includes(source.reason_code)) {
          return { ...(source.banks_to_review ? { tier: "needs_you", label: "Needs you" } : { tier: "catching_up", label: "Catching up" }),
            sentence: bankAttentionMessage(source.banks_to_review) };
        }
        if (source.gmail_review_count > 0 && !source.issue_code) {
          const messages = source.gmail_review_count === 1 ? "message needs" : "messages need";
          return { tier: "needs_you", label: "Needs you",
            sentence: `${source.gmail_review_count} Gmail ${messages} review. ${GMAIL_REVIEW_ACTION}` };
        }
        if (source.reason && ["source_held", "removal_review", "drive_owner_review"].includes(source.reason_code)) {
          return { tier: "needs_you", label: "Needs you", sentence: `${source.source}: ${source.reason}` };
        }
        // A delay with an automatic retry is no instruction to the owner.
        if (source.reason_code === "bank_sync_retrying") {
          return { tier: "needs_you", label: "Needs you", delayed: true, sentence: source.reason };
        }
        if (expectedDefinitionHash && source.reason_code === "daily_runtime_budget" && dailyScheduled) {
          return { tier: "catching_up", label: "Catching up",
            sentence: `${source.source}: The daily time limit was reached before this source started. It will try again on the next scheduled update.` };
        }
        if (expectedDefinitionHash && source.reason === CLOUD_OWNED_REFRESH_REASON) {
          return { tier: null, label: "Held", sentence: `${source.source}: Cloud refresh runs this source.` };
        }
        const kind = displayInventory[source.source]?.kind || (entry?.run_key === "google_drive" ? "drive" : entry?.key) || source.source;
        const saved = displayInventory[source.source] || {};
        const displayNow = (options.now ? options.now() : new Date()).getTime();
        const nextByItself = entry?.owner === "worker-cron" || (entry?.owner === "daily-task" && dailyScheduled);
        if (saved.row) return inventoryOwnerSourceStatus(saved.row, { now: displayNow, scheduled: nextByItself, run: source });
        const checkedAt = Date.parse(saved.latest_run?.finished_at);
        const priorCheck = Date.parse(displayBaseline?.[source.source]?.latest_run?.finished_at);
        // A newly checked Drive feed can have only typed file holds while the
        // conservative finish record still says failed. Replayed or unrelated
        // holds cannot explain a newer operational failure. Project only;
        // never change that finish record or its check_verified decision.
        let manyHolds = null;
        if (kind === "drive" && entry?.run_key === "google_drive" && (entry.source_names?.length ?? 1) === 1 &&
            saved.last_failure?.error_class === "file_attention" &&
            !source.issue_code && !source.cause && source.reason_code !== "source_inventory_unavailable" &&
            ["failed", "partial", "complete"].includes(source.status) &&
            Date.parse(saved.latest_run?.started_at) >= Date.parse(source.started_at) &&
            checkedAt <= Date.parse(source.completed_at) && (!Number.isFinite(priorCheck) || checkedAt > priorCheck)) {
          const checked = inventoryOwnerSourceStatus({ kind, last_failure: saved.last_failure,
            storage: { physical_documents: saved.documents, readable_documents: saved.documents_with_searchable_text },
            freshness: { state: saved.state, coverage: saved.coverage },
            receipt: { status: saved.status, latest_run: saved.latest_run,
              last_successful_run_at: saved.last_successful_run_at } }, { now: displayNow });
          const reasons = saved.last_failure.reason_counts;
          if (checked.tier === "ok" || (source.check_verified && (reasons?.removal_hold || reasons?.removal_kept))) return checked;
          if (Object.values(reasons ?? {}).reduce((sum, n) => sum + n, 0) > SMALL_SET_ASIDE_LIMIT) manyHolds = checked;
        }
        const told = ownerSourceStatus({ ...source, kind,
          documents: saved.documents, documents_with_searchable_text: saved.documents_with_searchable_text,
          state: source.check_verified ? "ok" : saved.state,
          coverage: saved.coverage,
          last_good_run_at: saved.last_successful_run_at,
          ...(kind === "gmail" ? { unread_attachments: attachmentCount(null, source.unread_inputs ?? saved.latest_run?.unread_inputs, source.gmail_set_aside_reasons) } : {}),
          ...(source.check_verified && onlyPartlyRead(kind, saved.latest_run)
            ? { only_partly_read: true, unread_inputs: saved.latest_run.unread_inputs } : {}),
        }, { now: displayNow, scheduled: nextByItself });
        // The line above knows nothing of these files. It must not call Drive OK while the status page asks for a review.
        return manyHolds && told.tier === "ok" ? manyHolds : told;
      });
      const tier = result.reason_code === "daily_clock_rewind" && !scheduleAttention.length ? "Catching up"
        : scheduleAttention.length || displayRows.some(row => row.tier === "needs_you" && !row.delayed) ? "Needs you"
        : displayRows.some(row => row.tier === "catching_up" || row.delayed) ? "Catching up" : displayRows.length ? "OK" : "Needs you";
      const headline = result.reason_code === "brain_lifecycle_busy" ? "Catching up"
        : result.reason_code === "daily_slot_already_checked" && !displayRows.length && !scheduleAttention.length ? "Already checked"
        : result.reason_code === "daily_no_source_check" && !displayRows.length ? "No sources scheduled"
        : result.reason_code === "daily_no_source_check" && displayRows.every(row => row.label === "Held") ? "No laptop updates"
        : tier;
      log(`Daily update: ${headline}.`);
      if (result.reason_code === "brain_lifecycle_busy") log("Another Brain operation is running; retry after it finishes. No new source check was confirmed.");
      else if (result.reason_code === "update_recovery_required") log("A prior update needs recovery. Finish or retry the update before daily imports.");
      else if (DAILY_CATCHUP_REASONS[result.reason_code]) log(DAILY_CATCHUP_REASONS[result.reason_code]);
      else if (!displayRows.length) log("Ask your installer to check the daily refresh; no source update was confirmed.");
      if (scheduleAttention.length) log("Needs you: Ask your installer to check the daily refresh schedule.");
      for (const [index, row] of displayRows.entries()) {
        const source = result.sources[index];
        if (source.reason_code === "source_inventory_unavailable") {
          const action = sourceInventoryAction(source.freshness_diagnostic);
          const failure = source.status === "failed" ? "The source refresh failed or refused its work. Try this source again. " : "";
          log(`Needs you: ${source.source}. ${failure}${action} | source_inventory_unavailable: source freshness could not be read. Help: ${SOURCE_INVENTORY_HELP_URL}`);
        } else {
          const line = ownerStatusLine(row) + (source.check_verified ? checkedCopy(source.last_check_at_after, plan.timezone) : "");
          log(renderCliCommands(line, { platform: options.platform ?? process.platform }));
        }
      }
    }
    return result;
  };
  return beginObservation ? execute(beginObservation, preparedDirectory, observationStart) : observeDailyRun(plan.identity, execute, options);
}

async function main(argv = process.argv.slice(2)) {
  const [command, manifestPath, flag, expectedDefinitionHash] = argv;
  if (command === "finish-queued-update" && manifestPath && argv.length === 2) {
    const { finishDeferredQueueUpdate } = await import("../brain.mjs");
    return { status: await finishDeferredQueueUpdate(manifestPath) ? "complete" : "deferred" };
  }
  if (command === "run" && manifestPath && flag === "--mail-definition-hash" && argv.length === 4) {
    // Whatever happens, one mail run never holds the Brain into the daily's time.
    // An ordinary exit lets go of it, also when the Mac stops this task.
    setTimeout(() => process.exit(0), 8 * 60_000).unref();
    process.once("SIGTERM", () => process.exit(0));
    const { runMailRefresh } = await import("./mail-refresh.mjs");
    return runMailRefresh(manifestPath, { expectedHash: expectedDefinitionHash });
  }
  if (command !== "run" || !manifestPath || (flag !== undefined && flag !== "--definition-hash")) {
    throw new Error("usage: node operations/daily-refresh-run.mjs run <manifest> [--definition-hash <sha256>]");
  }
  const result = await runDailyRefreshCli(manifestPath, { expectedDefinitionHash, checkHelpIntake: true, mailRefresh: true });
  if (expectedDefinitionHash) await (await import("./mail-refresh.mjs")).readFilesAfterDaily(manifestPath, result);
  return result;
}

const IS_MAIN = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (IS_MAIN) {
  main().then((result) => {
    if (result.status === "failed") process.exitCode = 1;
  }).catch((error) => {
    // Only this typed failure may expose a concrete command. Rebuild it from
    // the entry arguments; arbitrary exception text stays private.
    console.error(isStorageFull(error) ? STORAGE_FULL : error instanceof LocalCheckTimeout ? error.message
      : error?.code === WINDOWS_BRAIN_FOLDER_ACCESS ? WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE
      : error?.code === "daily_schedule_definition_obsolete"
      ? `Daily refresh did not run: its approved definition is out of date. Next run: ${dailyRefreshRecoveryCommand(process.argv[3])}`
      : new Set(["daily_schedule_node_missing", "daily_schedule_node_unusable"]).has(error?.code)
        ? `Daily refresh did not run: the registered Node binary is ${error.code === "daily_schedule_node_missing" ? "missing" : "not executable"}. Turn daily imports on again from the normal Brain terminal to repair the schedule.`
        : "Daily refresh failed: daily_refresh_failed. Inspect the private local diagnostics, then retry.");
    process.exitCode = 1;
  });
}
