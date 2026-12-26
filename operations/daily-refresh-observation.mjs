/** Bounded local run evidence. Never retain source output or raw exceptions. */
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeSync, chmodSync, unlinkSync } from "node:fs";
import { validSourceProgress } from "./source-progress-policy.mjs";
import { homedir } from "node:os";
import { dailyProcessStartIdentity, processStartedAfter } from "./brain-lifecycle-lock.mjs";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { restrictWindowsDirectoryToCurrentUser, restrictWindowsFileToCurrentUser } from "./current-user-file.mjs";
import { replaceFileWithRetrySync } from "./rename-retry.mjs";
import { removalReviewFacts, removalOwnerSentence } from "./load-removal-review.mjs";
import { WINDOWS_DAILY_TOOLS_MISSING, WINDOWS_DAILY_TOOLS_MISSING_EXIT } from "./windows-runtime-context.mjs";
import { HELP_VERSION, gmailStopFields } from "../help-intake-contract.mjs";

export const DAILY_LOG_MAX_BYTES = 64 * 1024;
const PRIVATE_DIRECTORY = Symbol("private daily log directory");
const RESULTS = new Set(["running", "complete", "partial", "failed", "deferred", "waiting_for_owner"]);
export const DAILY_RUN_ERROR = "Daily refresh failed before completion. Inspect the schedule and source authorization.";
export const DAILY_REENABLE = "Needs you: turn daily imports back on";
const OWNER_REVIEW = "A source needs your review.";
const ERRORS = new Set([DAILY_RUN_ERROR, "One or more daily sources failed or did not prove freshness.", "Daily refresh was deferred by another operation or recovery.", "A source is waiting for owner approval of removals.", OWNER_REVIEW]);
export const DAILY_CATCHUP_REASONS = Object.freeze({
  daily_update_finishing: "The update was finishing. Sources will be checked at the next scheduled run.",
  daily_no_source_check: "No source check was confirmed in this run.",
  daily_clock_rewind: "The clock moved back. The last update finished. The next scheduled update will check again.",
  daily_slot_already_checked: "Every eligible source was already checked for this daily slot.",
  daily_slot_retry_cooldown: "The daily slot was attempted recently and is eligible again after a 15-minute cooldown.",
  daily_lock_pid_reused: "The previous daily run's process ID was reused. No sources ran. The next scheduled run will check the lock again. You can also retry with brain daily run after the lock recovery window.",
});

// A folder stop is one of these closed words, so the owner reads what to do
// while the path and the raw error stay out of the daily record.
export const DAILY_FOLDER_STOPS = Object.freeze({
  folder_missing: "there is no such folder on this computer. Put it back, or ask your installer to use its new place.",
  folder_unread: "the folder could not be read completely. Check that your Brain is allowed to open it on this computer, then run the refresh again.",
});

export function dailySourceAttention({ source, issue_code, attention, cause }) {
  if (attention) return attention;
  if (cause?.stage === "approved_root" && issue_code === "REMOTE_PERMISSION_DENIED") {
    return "Restore access to the approved Google Drive folder so the change check can finish.";
  }
  if (cause?.stage === "approved_root" && issue_code === "NETWORK_UNREACHABLE") {
    return "Checking access to approved Google Drive folders timed out. Check folder access and try again.";
  }
  const message = DAILY_FOLDER_STOPS[cause?.stage] || {
    AUTH_DENIED: "needs you to reconnect your account, then run the refresh again.",
    AUTH_EXPIRED: "needs you to reconnect your account, then run the refresh again.",
    AUTH_REQUIRED: "needs you to reconnect your account, then run the refresh again.",
    REMOTE_PERMISSION_DENIED: "could not get permission. Check the account access and try again.",
    REMOTE_UNAVAILABLE: "could not reach the service. Try again later.",
    GMAIL_CONTINUATION: "continues on the next scheduled update.",
    DAILY_SOURCE_DEFERRED: "will try again on the next scheduled update.",
    DAILY_SOURCE_PARTIAL: "finished checking with some items left to review.",
    DAILY_SOURCE_UNAVAILABLE: "could not be checked. Review its connection and try again.",
    BANK_SYNC_NEEDS_ATTENTION: "needs a check. Open Connections in your Brain.",
    INSTALL_DRIVE_SPACE_LOW: "needs more free disk space to continue.",
    RATE_LIMITED: "the provider asked us to slow down. The next scheduled update will try again.",
    NETWORK_UNREACHABLE: "could not connect. Check the network and try again.",
    SAFETY_REVIEW_REQUIRED: "is waiting for an owner review.",
  }[issue_code] || "could not finish updating. Try this source again.";
  return `${source}: ${message}`;
}

export function dailyOwnerAttention(issues) {
  return issues.filter(issue => !["DAILY_SOURCE_PARTIAL", "GMAIL_CONTINUATION", "DAILY_SOURCE_DEFERRED"].includes(issue.issue_code))
    .map(issue => issue.issue_code === "UNKNOWN" && !issue.attention
      ? `${issue.source}: the last update did not finish. Newer records may be missing.`
      : dailySourceAttention(issue));
}

function reviewFields(record, options) {
  if (record.removal_reviews === undefined) return {};
  if (!Array.isArray(record.removal_reviews) || record.removal_reviews.length > 32) throw new Error("invalid daily removal reviews");
  const reviews = record.removal_reviews.map(review => removalReviewFacts(review, record.source, options));
  if (reviews.some(review => !review)) throw new Error("invalid daily removal review");
  return { status: "waiting_for_owner", reason_code: "removal_review", removal_reviews: reviews };
}

export function driveStopFields(stage) {
  return ["first_load_error", "file_failed", "file_refused", "decision_read_failed", "decision_read_pending", "recovery_blocked", "window_stopped"]
    .includes(stage) ? { drive_stop_reason: stage } : {};
}

function failureFields(record, options) {
  const fields = reviewFields(record, options);
  // Only a command rebuilt from validated review facts can exceed the diagnostic cap.
  if (record.issue_code === "SAFETY_REVIEW_REQUIRED" && fields.removal_reviews?.length) {
    return { ...fields, detail: fields.removal_reviews[0].apply_command };
  }
  if (typeof record.detail !== "string" || !record.detail || record.detail.length > 200 ||
      /[\u0000-\u001f\u007f]/u.test(record.detail)) throw new Error("invalid daily source failure detail");
  // Bind progress to one local sync attempt. Legacy observations lack this proof.
  const runId = ["GMAIL_CONTINUATION", "SOURCE_PROGRESS_STALLED"].includes(record.issue_code) && typeof record.gmail_run_id === "string" &&
    /^sync_[a-f0-9]{32}$/u.test(record.gmail_run_id) ? record.gmail_run_id : null;
  return { ...fields, ...gmailStopFields(record.gmail_stop), detail: record.detail, ...driveStopFields(record.drive_stop_reason), ...(runId ? { gmail_run_id: runId } : {}) };
}

export function dailyLogPaths(identity, { home = homedir() } = {}) {
  if (!/^v1-[a-z0-9]+$/u.test(String(identity?.id || ""))) throw new Error("the daily log identity is invalid");
  const directory = join(resolve(home), ".brain", "logs", identity.id);
  return { directory, log_path: join(directory, "daily.log"), history_path: join(directory, "daily.log.1") };
}

// Available before JSON, source planning or Windows SID discovery. Keep only a
// digest of the invocation path; malformed manifests cannot supply an identity.
export function dailyEntryIdentity(manifestPath) {
  return { id: `v1-entry${createHash("sha256").update(resolve(manifestPath)).digest("hex").slice(0, 32)}` };
}

function statIfPresent(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function assertOwner(info, platform) {
  if (info.isSymbolicLink() || (platform !== "win32" && typeof process.getuid === "function" && Number(info.uid) !== process.getuid())) {
    throw new Error("the daily log path is not owned safely");
  }
}

function assertFile(path, options) {
  const info = statIfPresent(path);
  if (info) {
    assertOwner(info, options.platform);
    if (!info.isFile() || info.nlink !== 1) throw new Error("the daily log must be a regular unlinked file");
  }
  return info;
}

function prepare(identity, options, preparedDirectory) {
  const paths = dailyLogPaths(identity, options);
  const home = resolve(options.home || homedir());
  for (const directory of [join(home, ".brain"), join(home, ".brain", "logs"), paths.directory]) {
    const prior = statIfPresent(directory);
    if (!prior) mkdirSync(directory, { mode: 0o700 });
    const info = lstatSync(directory, { bigint: true });
    assertOwner(info, options.platform);
    if (!info.isDirectory()) throw new Error("the daily log directory is unsafe");
    // Only tighten this Brain's directory. Shared log parents may serve other
    // local schedulers, but no descendant may resolve through a symbolic link.
    if (directory === paths.directory) {
      const alreadyPrivate = preparedDirectory?.path === directory &&
        preparedDirectory.dev === info.dev && preparedDirectory.ino === info.ino &&
        preparedDirectory.birthtimeNs === info.birthtimeNs;
      if (!alreadyPrivate) {
        if (options.platform === "win32") restrictWindowsDirectoryToCurrentUser(directory, options);
        else chmodSync(directory, 0o700);
      }
      Object.defineProperty(paths, PRIVATE_DIRECTORY, {
        value: { path: directory, dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs },
      });
    }
  }
  return paths;
}

function dailyStateStore(identity, options, preparedDirectory, filename, maxBytes, validRecord) {
  const settings = { ...options, platform: options.platform ?? process.platform };
  return {
    read() {
      try {
        const { directory } = dailyLogPaths(identity, settings);
        const home = resolve(settings.home || homedir());
        for (const parent of [join(home, ".brain"), join(home, ".brain", "logs"), directory]) {
          const info = lstatSync(parent);
          assertOwner(info, settings.platform);
          if (!info.isDirectory()) return null;
        }
        const path = join(directory, filename);
        const info = assertFile(path, settings);
        if (!info || info.size > maxBytes) return null;
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        try {
          const opened = fstatSync(fd);
          assertOwner(opened, settings.platform);
          if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev) return null;
          const bytes = Buffer.alloc(maxBytes + 1);
          const count = readSync(fd, bytes, 0, bytes.length, 0);
          const record = count <= maxBytes ? JSON.parse(bytes.subarray(0, count).toString("utf8")) : null;
          return validRecord(record) ? record : null;
        } finally { closeSync(fd); }
      } catch { return null; }
    },
    write(record, { assertOwned = () => {} } = {}) {
      assertOwned();
      if (!validRecord(record) || Buffer.byteLength(JSON.stringify(record) + "\n") > maxBytes) {
        throw new Error("invalid daily local state");
      }
      const { directory } = prepare(identity, settings, preparedDirectory());
      const path = join(directory, filename);
      assertFile(path, settings);
      const temporary = join(directory, `${filename}-${randomUUID()}.tmp`);
      const fd = openSync(temporary, "wx", 0o600);
      try {
        try {
          // New files inherit the owner-only DACL of this directory. The
          // replacement is a rename within that same directory and volume.
          writeComplete(fd, Buffer.from(JSON.stringify(record) + "\n"));
          fsyncSync(fd);
        } finally { closeSync(fd); }
        replaceFileWithRetrySync(temporary, path, { ...settings, revalidate: () => {
          assertOwned();
          assertFile(path, settings);
        } });
      } finally {
        try { unlinkSync(temporary); } catch {}
      }
    },
  };
}

export function dailyCatchupAttemptStore(identity, options = {}, preparedDirectory = () => undefined) {
  return dailyStateStore(identity, options, preparedDirectory, "catchup.json", 1024, record => {
    const digest = /^sha256:[a-f0-9]{64}$/u;
    return record?.identity === identity.id && Object.keys(record).length === 6 &&
      digest.test(record.definition_hash) && digest.test(record.source_plan_hash) &&
      validTime(record.slot) && validTime(record.attempted_at) && record.slot <= record.attempted_at &&
      ["started", "incomplete", "complete"].includes(record.outcome);
  });
}

/** Progress metadata shares the private, atomic daily-state boundary. */
// Only an exact, single active source can be named after a hard stop.
// This observation never grants ownership or proves a successful read.
export function dailyActiveStore(identity, options = {}, preparedDirectory = () => undefined) {
  return dailyStateStore(identity, options, preparedDirectory, "active.json", 1024, record =>
    record?.identity === identity.id && validTime(record.started_at) && validTime(record.observed_at) &&
    (record.source === null || (typeof record.source === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(record.source))));
}

export function dailySourceProgressStore(identity, options = {}, preparedDirectory = () => undefined) {
  return dailyStateStore(identity, options, preparedDirectory, "progress.json", 64 * 1024, record =>
    record?.schema_version === 1 && record.identity === identity.id &&
    Object.keys(record).length === (Object.hasOwn(record, "stalled_days") ? 4 : 3) &&
    record.sources && typeof record.sources === "object" && !Array.isArray(record.sources) &&
    (!Object.hasOwn(record, "stalled_days") ||
      record.stalled_days && typeof record.stalled_days === "object" && !Array.isArray(record.stalled_days) &&
      Object.entries(record.stalled_days).every(([key, day]) => Object.hasOwn(record.sources, key) &&
        typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(day) && Number.isFinite(Date.parse(day)) &&
        new Date(day).toISOString().startsWith(day))) &&
    Object.keys(record.sources).length <= 128 && Object.entries(record.sources).every(([key, value]) =>
      /^sha256:[a-f0-9]{64}$/u.test(key) && validSourceProgress(value)));
}

export function dailyHelpProbeStore(identity, options = {}, preparedDirectory = () => undefined) {
  return dailyStateStore(identity, options, preparedDirectory, "help-intake.json", 512, record =>
    record?.identity === identity.id && Object.keys(record).length === 5 && validTime(record.at) &&
    /^\d{4}-\d{2}-\d{2}$/u.test(record.day) && typeof record.version === "string" && HELP_VERSION.test(record.version) &&
    ["pending", "confirmed", "rejected", "unconfirmed"].includes(record.status));
}

/** Ordering hints only. Neither a turn nor a local timestamp proves freshness. */
export function dailyRefreshTurnStore(identity, options = {}, preparedDirectory = () => undefined) {
  return dailyStateStore(identity, options, preparedDirectory, "turns.json", 16 * 1024, record => {
    const digest = /^sha256:[a-f0-9]{64}$/u;
    return record?.schema_version === 1 && record.identity === identity.id && Object.keys(record).length === 5 &&
      digest.test(record.plan_hash) && validTime(record.updated_at) && Array.isArray(record.order) &&
      record.order.length <= 128 && record.order.every(key => typeof key === "string" && digest.test(key)) &&
      new Set(record.order).size === record.order.length;
  });
}

function withLogAppendLock(directory, options, append) {
  const path = join(directory, "daily.lock");
  const prior = assertFile(path, options);
  if (prior) {
    if (prior.size > 32) throw new Error("the daily log lock is invalid");
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    let pid;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== prior.dev || opened.ino !== prior.ino || opened.size !== prior.size) throw new Error("the daily log lock changed");
      const bytes = Buffer.alloc(33);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      const value = bytes.subarray(0, count).toString("ascii");
      // A daily that stops between creating this file and writing its number
      // leaves it empty. No later daily could ever clear a lock without a number.
      if (count !== 0 && !/^[1-9][0-9]{0,9}\n$/u.test(value)) throw new Error("the daily log lock is invalid");
      pid = count === 0 ? null : Number(value.trim());
    } finally { closeSync(fd); }
    const alive = options.processAlive || ((ownerPid) => {
      try { process.kill(ownerPid, 0); return true; }
      catch (error) { return error.code !== "ESRCH"; }
    });
    // A live writer saves its number at once, so ten seconds is ample.
    const age = (options.lockNow ?? Date.now)() - prior.mtimeMs;
    // A write takes moments. A lock this old whose number now belongs to a
    // process that began later was left behind, and would block every daily.
    const reused = () => options.platform === "win32" && age > 60_000 &&
      processStartedAfter((options.identifyProcess ?? dailyProcessStartIdentity)(pid, { platform: options.platform }), prior.mtimeMs);
    const held = pid === null ? Math.abs(age) <= 10_000 : alive(pid) !== false && !reused();
    if (held) throw new Error("another writer owns the daily log");
    const current = lstatSync(path);
    if (current.dev !== prior.dev || current.ino !== prior.ino || current.mtimeMs !== prior.mtimeMs || current.size !== prior.size) {
      throw new Error("the daily log lock changed");
    }
    unlinkSync(path);
  }
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
  const owned = fstatSync(fd);
  try {
    writeSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
    // A suspended writer may have lost its empty file before the PID write.
    const published = lstatSync(path);
    if (published.dev !== owned.dev || published.ino !== owned.ino) throw new Error("the daily log lock changed");
    return append();
  } finally {
    closeSync(fd);
    const current = statIfPresent(path);
    if (current?.dev === owned.dev && current?.ino === owned.ino) unlinkSync(path);
  }
}

function validRunReason(record) {
  if (record.reason_code === undefined) return true;
  if (record.reason_code === "definition_obsolete") return record.result === "failed" && record.error === DAILY_RUN_ERROR;
  return record.result === "deferred" && record.error === null && Object.hasOwn(DAILY_CATCHUP_REASONS, record.reason_code);
}

export function appendDailyObservation(identity, record, options = {}) {
  const settings = { ...options, platform: options.platform ?? process.platform };
  if (!RESULTS.has(record.result) || !validTime(record.started_at) ||
      (record.completed_at !== null && !validTime(record.completed_at)) ||
      (record.error !== null && !ERRORS.has(record.error)) ||
      !validRunReason(record)) throw new Error("invalid daily observation");
  const bytes = Buffer.from(`${JSON.stringify({ schema_version: 1, started_at: record.started_at,
    completed_at: record.completed_at, result: record.result, error: record.error,
    ...(record.reason_code ? { reason_code: record.reason_code } : {}) })}\n`);
  return appendDailyRecord(identity, bytes, settings);
}

/** Persist one bounded, already-redacted source failure beside the run result. */
export function appendDailySourceFailure(identity, record, options = {}) {
  const settings = { ...options, platform: options.platform ?? process.platform };
  if (!validTime(record.observed_at) || typeof record.source !== "string" ||
      !record.source || record.source.length > 128 || /[\u0000-\u001f\u007f]/u.test(record.source) ||
      !/^[A-Z][A-Z0-9_]{0,63}$/u.test(String(record.issue_code || "")) ||
      (record.attention !== null && record.attention !== undefined &&
        (typeof record.attention !== "string" || !record.attention || record.attention.length > 400 ||
          /[\u0000-\u001f\u007f]/u.test(record.attention)))) {
    throw new Error("invalid daily source failure");
  }
  const bytes = Buffer.from(`${JSON.stringify({
    schema_version: 1,
    kind: "source_failure",
    observed_at: record.observed_at,
    source: record.source,
    issue_code: record.issue_code,
    ...(Number.isInteger(record.http_status) && record.http_status >= 400 && record.http_status <= 599 ? { http_status: record.http_status } : {}),
    ...(record.attention ? { attention: record.attention } : {}),
    ...failureFields(record, settings),
  })}\n`);
  return appendDailyRecord(identity, bytes, settings);
}

function writeComplete(fd, bytes) {
  for (let offset = 0; offset < bytes.length;) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!count) throw new Error("daily record write made no progress");
    offset += count;
  }
}

// Only an unterminated final fragment of our own JSON-line format is
// recoverable. Never skip a malformed closed line or rewrite a valid record.
function tornTail(text) {
  if (!text || text.endsWith("\n")) return false;
  const tail = text.slice(text.lastIndexOf("\n") + 1);
  const prefix = '{"schema_version":1,';
  if (!(tail.startsWith(prefix) || prefix.startsWith(tail))) return false;
  try { JSON.parse(tail); return false; } catch { return true; }
}

function repairTail(path, prior, settings) {
  if (!prior?.size || prior.size > DAILY_LOG_MAX_BYTES) return prior;
  const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW || 0));
  try {
    const file = fstatSync(fd);
    assertOwner(file, settings.platform);
    if (file.ino !== prior.ino || file.dev !== prior.dev || !file.isFile() || file.nlink !== 1 ||
        file.size !== prior.size) throw new Error("the daily log changed before recovery");
    const last = Buffer.alloc(1);
    if (readSync(fd, last, 0, 1, file.size - 1) !== 1) throw new Error("short daily log read");
    if (last[0] === 10) return file;
    const data = Buffer.alloc(file.size);
    if (readSync(fd, data, 0, file.size, 0) !== file.size) throw new Error("short daily log read");
    const offset = data.lastIndexOf(10) + 1;
    const tail = data.subarray(offset).toString("utf8");
    if (tornTail(tail)) ftruncateSync(fd, offset);
    else {
      JSON.parse(tail);
      if (file.size === DAILY_LOG_MAX_BYTES || writeSync(fd, Buffer.from("\n"), 0, 1, file.size) !== 1)
        throw new Error("cannot close daily record");
    }
    fsyncSync(fd);
    return fstatSync(fd);
  } finally { closeSync(fd); }
}

function appendDailyRecord(identity, bytes, settings) {
  const paths = prepare(identity, settings);
  return withLogAppendLock(paths.directory, settings, () => {
    const prior = repairTail(paths.log_path, assertFile(paths.log_path, settings), settings);
    const history = assertFile(paths.history_path, settings);
    if (history && history.size > DAILY_LOG_MAX_BYTES) throw new Error("the daily log history exceeded its size contract");
    if (history) {
      if (settings.platform === "win32") restrictWindowsFileToCurrentUser(paths.history_path, settings);
      else chmodSync(paths.history_path, 0o600);
    }
    if (prior && prior.size + bytes.length > DAILY_LOG_MAX_BYTES) {
      // A fixed active file and one fixed history file bound retention. No glob
      // or source-provided path can participate in rotation.
      if (prior.size > DAILY_LOG_MAX_BYTES) throw new Error("the daily log exceeded its size contract");
      renameSync(paths.log_path, paths.history_path);
    }
    const fd = openSync(paths.log_path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o600);
    try {
      const info = fstatSync(fd);
      assertOwner(info, settings.platform);
      if (!info.isFile() || info.nlink !== 1 || info.size + bytes.length > DAILY_LOG_MAX_BYTES) throw new Error("the daily log changed before append");
      if (settings.platform === "win32") restrictWindowsFileToCurrentUser(paths.log_path, settings);
      else fchmodSync(fd, 0o600);
      writeComplete(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return paths;
  });
}

function validTime(value) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) && Number.isFinite(Date.parse(value));
}

export function readDailyObservation(identity, options = {}) {
  const paths = dailyLogPaths(identity, options);
  try {
    // A status request must neither create a log nor follow a planted link.
    const directory = statIfPresent(paths.directory);
    if (!directory) return { ...paths, record: null, last_error: null };
    for (const path of [join(resolve(options.home || homedir()), ".brain"), join(resolve(options.home || homedir()), ".brain", "logs"), paths.directory]) {
      const info = lstatSync(path);
      assertOwner(info, options.platform ?? process.platform);
      if (!info.isDirectory()) throw new Error("unsafe log directory");
    }
    const records = [];
    let sourceFailures = [];
    let interrupted = false;
    let gmailCheckpoint;
    for (const path of [paths.history_path, paths.log_path]) {
      const info = assertFile(path, { platform: options.platform ?? process.platform });
      if (!info) continue;
      if (info.size > DAILY_LOG_MAX_BYTES) throw new Error("oversized log");
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let text;
      try {
        const opened = fstatSync(fd);
        assertOwner(opened, options.platform ?? process.platform);
        if (!opened.isFile() || opened.nlink !== 1 || opened.size > DAILY_LOG_MAX_BYTES) throw new Error("unsafe log file");
        const bytes = Buffer.alloc(DAILY_LOG_MAX_BYTES + 1);
        const count = readSync(fd, bytes, 0, bytes.length, 0);
        if (count !== opened.size || count > DAILY_LOG_MAX_BYTES) throw new Error("incomplete log read");
        text = bytes.subarray(0, count).toString("utf8");
      } finally { closeSync(fd); }
      if (path === paths.log_path && tornTail(text)) {
        interrupted = true;
        text = text.slice(0, text.lastIndexOf("\n") + 1);
      }
      for (const line of text.trim().split("\n").filter(Boolean)) {
        const record = JSON.parse(line);
        if (record.kind === "source_failure") {
          if (record.schema_version !== 1 || !validTime(record.observed_at) ||
              typeof record.source !== "string" || !record.source || record.source.length > 128 ||
              /[\u0000-\u001f\u007f]/u.test(record.source) ||
              !/^[A-Z][A-Z0-9_]{0,63}$/u.test(String(record.issue_code || "")) ||
              (record.attention !== undefined &&
                (typeof record.attention !== "string" || !record.attention || record.attention.length > 400 ||
                  /[\u0000-\u001f\u007f]/u.test(record.attention)))) {
            throw new Error("invalid source failure record");
          }
          sourceFailures.push({
            ...(record.removal_reviews ? {} : { observed_at: record.observed_at }),
            source: record.source,
            issue_code: record.issue_code,
            ...(Number.isInteger(record.http_status) && record.http_status >= 400 && record.http_status <= 599 ? { http_status: record.http_status } : {}),
            ...(record.attention ? { attention: record.attention } : {}),
            ...failureFields(record, options),
          });
          if (record.source === "gmail") gmailCheckpoint = undefined;
          continue;
        }
        if (record.schema_version !== 1 || !RESULTS.has(record.result) || !validTime(record.started_at) ||
            (record.completed_at !== null && !validTime(record.completed_at)) ||
            (record.error !== null && !ERRORS.has(record.error)) ||
            !validRunReason(record)) throw new Error("invalid log record");
        if (record.result === "running") sourceFailures = [];
        // A failed launch can supersede a partial daily without attempting
        // Gmail. Keep the completed run's proof separate from process issues.
        if (record.result === "complete") gmailCheckpoint = undefined;
        if (record.result === "partial" && record.completed_at && records.at(-1)?.result === "running" &&
            records.at(-1).started_at === record.started_at) {
          const gmail = sourceFailures.filter(issue => issue.source === "gmail");
          const issue = gmail.length === 1 ? gmail[0] : null;
          if (issue?.issue_code === "GMAIL_CONTINUATION" && issue.gmail_run_id && !issue.http_status) {
            gmailCheckpoint = { started_at: record.started_at, gmail_run_id: issue.gmail_run_id, attention: dailySourceAttention(issue) };
          }
        }
        records.push({ started_at: record.started_at, completed_at: record.completed_at, result: record.result, error: record.error,
          ...(record.reason_code ? { reason_code: record.reason_code } : {}) });
      }
    }
    const record = interrupted && records.at(-1)?.result !== "running" ? null : records.at(-1) ?? null;
    return {
      ...paths,
      record,
      last_error: record?.result === "complete" ? null : record?.error ?? null,
      ...(interrupted ? { unreadable: true, last_error: "The final daily log entry was interrupted." } : {}),
      ...(sourceFailures.length ? { source_failures: sourceFailures } : {}),
      ...(!interrupted && gmailCheckpoint ? { gmail_checkpoint: gmailCheckpoint } : {}),
    };
  } catch {
    return { ...paths, record: null, last_error: "Daily run diagnostics could not be read safely.", unreadable: true };
  }
}

export async function observeDailyRun(identity, run, options = {}) {
  const now = options.now || (() => new Date());
  const started_at = now().toISOString();
  const write = options.appendObservation || appendDailyObservation;
  let began = false;
  let preparedDirectory;
  const begin = () => {
    if (began) return;
    const paths = write(identity, { started_at, completed_at: null, result: "running", error: null }, options);
    if (write === appendDailyObservation) preparedDirectory = paths[PRIVATE_DIRECTORY];
    began = true;
  };
  if (!options.expectedDefinitionHash) begin();
  try {
    const result = await run(begin, () => preparedDirectory, started_at);
    if (Object.hasOwn(DAILY_CATCHUP_REASONS, result?.reason_code)) {
      write(identity, { started_at, completed_at: now().toISOString(), result: "deferred",
        error: null, reason_code: result.reason_code }, options);
      return result;
    }
    if (!began && result?.duplicate === true) return result;
    if (!began && result?.reason_code === "brain_lifecycle_busy") {
      write(identity, { started_at, completed_at: now().toISOString(), result: "deferred",
        error: "Daily refresh was deferred by another operation or recovery." }, options);
      return result;
    }
    begin();
    const status = RESULTS.has(result?.status) && result.status !== "running" ? result.status : "failed";
    write(identity, { started_at, completed_at: now().toISOString(), result: status,
      // Verified partial coverage is an outcome, not a process failure.
      error: status === "complete" || status === "partial" ? null : status === "waiting_for_owner"
        ? (result.reason_code === "drive_owner_review" ? OWNER_REVIEW : "A source is waiting for owner approval of removals.") : status === "deferred"
        ? "Daily refresh was deferred by another operation or recovery."
        : "One or more daily sources failed or did not prove freshness." }, options);
    return result;
  } catch (error) {
    begin();
    write(identity, { started_at, completed_at: now().toISOString(), result: "failed", error: DAILY_RUN_ERROR,
      ...(error?.code === "daily_schedule_definition_obsolete" ? { reason_code: "definition_obsolete" } : {}) }, options);
    throw error;
  }
}

export function dailyObservationStatus(plan, schedule, runtime, runnerUsable, options = {}) {
  const settings = { ...options, manifestPath: plan.manifest_path };
  let observed = readDailyObservation(plan.identity, settings);
  const checkpoint = observed.gmail_checkpoint;
  if (plan.manifest_path) {
    const entry = readDailyObservation(dailyEntryIdentity(plan.manifest_path), settings);
    if (entry.record && (!observed.record || Date.parse(entry.record.completed_at || entry.record.started_at) >
        Date.parse(observed.record.completed_at || observed.record.started_at))) observed = entry;
  }
  const row = observed.record;
  const nativeTime = validTime(runtime?.last_run_at) ? runtime.last_run_at : null;
  const newerNativeRun = nativeTime && (!row || Date.parse(nativeTime) > Date.parse(row.completed_at || row.started_at));
  let result = newerNativeRun ? "unknown" : row?.result || (Number.isInteger(runtime?.exit_code) ? "unknown" : "never");
  let error = observed.last_error === OWNER_REVIEW ? null : observed.last_error;
  if (result === "running" && runtime?.running !== true) result = "unknown";
  if (runtime?.running === true) result = "running";
  else if (runtime?.known === false) { result = "unknown"; error = "Native daily run information could not be inspected."; }
  else if (Number.isInteger(runtime?.signal) && runtime.signal > 0) {
    result = "failed"; error = `Daily process terminated with signal ${runtime.signal}.`;
  }
  else if (Number.isInteger(runtime?.exit_code) && runtime.exit_code !== 0) {
    result = "failed";
    error = runtime.exit_code === WINDOWS_DAILY_TOOLS_MISSING_EXIT && (options.platform ?? process.platform) === "win32"
      ? WINDOWS_DAILY_TOOLS_MISSING : `Daily process exited with code ${runtime.exit_code}.`;
  }
  if (observed.unreadable && result !== "failed") result = "unknown";
  if (runnerUsable === false || schedule.registered_node_usable === false) {
    result = "failed";
    error = runnerUsable === false
      ? ((options.platform ?? process.platform) === "win32" ? WINDOWS_DAILY_TOOLS_MISSING : "The registered daily runner is missing or unreadable.")
      : "The registered Node binary is missing or not executable.";
  }
  // This is the next planned local clock slot. Native Windows task info can
  // supply a more exact time; powered-off/logged-out machines cannot promise it.
  let next = validTime(runtime?.next_run_at) ? runtime.next_run_at : null;
  if (!next && schedule.enabled && schedule.plan_matches_registered_definition && plan.timezone === (options.localTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone)) {
    const [minute, hour] = plan.cron.split(" ").map(Number);
    const now = (options.now || (() => new Date()))();
    // Native triggers use local wall time, including slots after midnight.
    const slots = schedule.catch_up ? [0, 2, 4, 6, 8] : [0];
    next = new Date(Math.min(...slots.map(offset => {
      const date = new Date(now);
      const localHour = (hour + offset) % 24;
      date.setHours(localHour, minute, 0, 0);
      if (date <= now) {
        date.setDate(date.getDate() + 1);
        date.setHours(localHour, minute, 0, 0);
      }
      return date.getTime();
    }))).toISOString();
  }
  const latestIssues = newerNativeRun ? [] : observed.source_failures || [];
  if (!newerNativeRun && row?.result === "running" && runtime?.known === true && runtime.running === false) {
    const active = dailyActiveStore(plan.identity, settings).read();
    if (active?.source && active.started_at === row.started_at && Date.parse(active.observed_at) >= Date.parse(row.started_at) &&
        !latestIssues.some(issue => issue.source === active.source)) {
      latestIssues.push({ source: active.source, observed_at: active.observed_at, issue_code: "COMMAND_FAILED",
        detail: "The daily process stopped during this source check.",
        attention: "The daily check stopped before it finished. Newer records may be missing." });
    }
  }
  const sourceIssues = latestIssues.map(({ attention, http_status, ...issue }) => issue);
  const scheduleAttention = [...new Set(latestIssues.map(dailySourceAttention))];
  // A native nonzero exit can replace the last error line. Keep the remedy
  // separate until readback proves the registration now covers this plan.
  const obsolete = row?.reason_code === "definition_obsolete" && plan.enabled && !schedule.plan_matches_registered_definition;
  return { log_path: observed.log_path, last_run_at: newerNativeRun ? nativeTime : row?.started_at || nativeTime,
    ...(result === "waiting_for_owner" ? { status: result, reason_code: row?.error === OWNER_REVIEW ? "drive_owner_review" : "removal_review" } : {}),
    ...(result === "deferred" && row?.reason_code ? { reason_code: row.reason_code } : {}),
    ...(result === "failed" && checkpoint && !latestIssues.some(issue => issue.source === "gmail") &&
      Date.parse(checkpoint.started_at) < Date.parse(newerNativeRun ? nativeTime : row?.started_at)
      ? { gmail_checkpoint: checkpoint } : {}),
    last_result: result, next_run_at: schedule.enabled ? next : null,
    next_run: !schedule.enabled ? "not scheduled" : next || (schedule.plan_matches_registered_definition
      ? `${plan.cron} ${plan.timezone} (planned)` : "unknown (schedule needs repair)"),
    last_error_line: error, registered_runner_usable: runnerUsable,
    ...(sourceIssues.length ? { schedule_attention: scheduleAttention, owner_attention: dailyOwnerAttention(latestIssues), source_issues: sourceIssues } : {}),
    ...(obsolete ? { reason_code: "definition_obsolete", owner_attention: [DAILY_REENABLE], schedule_attention: [DAILY_REENABLE] } : {}),
  };
}

export function renderDailyObservation(schedule, log) {
  const driveReview = schedule.last_result === "waiting_for_owner" && schedule.reason_code === "drive_owner_review";
  log(`Last daily run: ${schedule.last_run_at || "unknown or never"}`);
  const result = driveReview ? "needs your review" : schedule.last_result === "partial"
    ? "some updates finished; see each source below" : schedule.last_result || "unknown";
  log(`Last daily result: ${result}`);
  if (Object.hasOwn(DAILY_CATCHUP_REASONS, schedule.reason_code)) log(DAILY_CATCHUP_REASONS[schedule.reason_code]);
  log(`Next daily run: ${schedule.next_run || "not scheduled"}`);
  if (!driveReview) log(`Last daily error: ${schedule.last_error_line || "none recorded"}`);
  for (const attention of schedule.owner_attention || schedule.schedule_attention || []) {
    log(attention === DAILY_REENABLE ? attention : `Daily attention: ${attention}`);
  }
  for (const issue of schedule.source_issues || []) {
    // The exact issue code and detail remain in the private diagnostic record.
    if (issue.removal_reviews?.length) log("Needs you: Review the proposed removals with your installer.");
  }
  if (schedule.log_path) log(`Daily log: ${schedule.log_path}`);
}
