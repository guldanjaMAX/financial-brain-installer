#!/usr/bin/env node
/**
 * Unattended connector scheduling for macOS, with Google Drive ingest as the
 * first and default connector.
 *
 * A LaunchAgent is machine-local product infrastructure, not an instance-specific
 * artifact. Its label and paths are derived from the client slug, while the
 * schedule comes from that client's manifest.
 *
 * The plist deliberately contains no credentials. The child uses the normal
 * Google token store and brain's normal resolveAdminKey behavior. Cloudflare
 * deployment credentials are removed from the child environment because an
 * ingest against a configured brain.domain does not need them.
 *
 * GENERALIZED FOR A SECOND CONNECTOR (WP-06), CAREFULLY. Everything hardened
 * here — atomic plist staging with rollback, the native lockf single-instance
 * lock, bounded symlink/hardlink-refusing log rotation, and the config-hash
 * guard that stops a stale LaunchAgent from reading credentials against an
 * edited manifest — now runs for ANY connector through a small spec object
 * (label kind, cron source, manifest validation, child argv/environment).
 * The Drive spec below reproduces the original behavior byte for byte: the
 * same label, the same paths, the same messages, and the exact same config
 * hash payload, so an already-installed Drive LaunchAgent keeps validating
 * after this refactor. Every previously exported Drive-named function remains
 * exported with identical behavior; the generic names are the same functions
 * with the spec parameter left open. See operations/imessage-scheduler.mjs
 * for the first second consumer.
 */

import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { printGuidance } from "./cli-guidance.mjs";
import { recordSupportEvent } from "../support-journal.mjs";
import {
  parseAdminKeySecretReference,
  readAdminKeyFromKeychain,
} from "./admin-key-persistence.mjs";

export { parseAdminKeySecretReference };

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BRAIN_PATH = resolve(HERE, "..", "brain.mjs");
const DEFAULT_SCHEDULER_PATH = fileURLToPath(import.meta.url);
const MAX_CALENDAR_INTERVALS = 512;
const MAX_INSTALLED_PLIST_BYTES = 256 * 1024;
const MAX_INSTALLED_PLIST_JSON_BYTES = 1024 * 1024;
const MAX_INSTALLED_PROGRAM_ARGUMENTS = 16;
const MAX_INSTALLED_ARGUMENT_BYTES = 16 * 1024;
const LOCKF_PATH = "/usr/bin/lockf";
const LOCK_BUSY_EXIT = 75; // EX_TEMPFAIL from sysexits(3)

/**
 * Launchd appends to StandardOutPath and StandardErrorPath forever. Five MiB is
 * enough to retain a long failure without allowing an unattended install to
 * consume the owner's disk. Two exact history files keep a useful audit trail
 * while making the upper bound obvious: after each retention pass, at most
 * 15 MiB per stream, and normally less because the active file is truncated
 * after a large run.
 */
export const DRIVE_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DRIVE_LOG_HISTORY_FILES = 2;

export const CLOUDFLARE_CREDENTIAL_ENV = Object.freeze([
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_API_USER_SERVICE_KEY",
  "CLOUDFLARE_EMAIL",
  "CF_API_TOKEN",
  "CF_API_KEY",
  "WRANGLER_R2_SQL_AUTH_TOKEN",
]);

const CRON_FIELDS = Object.freeze([
  { name: "minute", launchd: "Minute", min: 0, max: 59 },
  { name: "hour", launchd: "Hour", min: 0, max: 23 },
  { name: "day of month", launchd: "Day", min: 1, max: 31 },
  { name: "month", launchd: "Month", min: 1, max: 12 },
  { name: "weekday", launchd: "Weekday", min: 0, max: 7, normalize: (n) => n === 7 ? 0 : n, cardinality: 7 },
]);

/** How a cron expression is named in error text, per connector. */
const DRIVE_CRON_LABELS = Object.freeze({
  key: "operations.ingest_cron",
  noun: "ingest cron",
});

function integer(value, label, cronNoun = DRIVE_CRON_LABELS.noun) {
  if (!/^\d+$/.test(String(value))) throw new Error(`invalid ${label} "${value}" in ${cronNoun}`);
  return Number(value);
}

function expandCronField(text, spec, cronNoun = DRIVE_CRON_LABELS.noun) {
  const raw = String(text || "").trim();
  if (!raw) throw new Error(`missing ${spec.name} in ${cronNoun}`);
  const values = new Set();

  for (const segment of raw.split(",")) {
    const pieces = segment.split("/");
    if (pieces.length > 2) throw new Error(`invalid ${spec.name} "${segment}" in ${cronNoun}`);
    const base = pieces[0];
    const step = pieces.length === 2 ? integer(pieces[1], `${spec.name} step`, cronNoun) : 1;
    if (step < 1) throw new Error(`${spec.name} step must be at least 1 in ${cronNoun}`);

    let start;
    let end;
    if (base === "*") {
      start = spec.min;
      end = spec.max;
    } else if (base.includes("-")) {
      const range = base.split("-");
      if (range.length !== 2) throw new Error(`invalid ${spec.name} range "${base}" in ${cronNoun}`);
      start = integer(range[0], spec.name, cronNoun);
      end = integer(range[1], spec.name, cronNoun);
    } else {
      start = integer(base, spec.name, cronNoun);
      end = pieces.length === 2 ? spec.max : start;
    }

    if (start < spec.min || start > spec.max || end < spec.min || end > spec.max || start > end) {
      throw new Error(`${spec.name} "${base}" is outside ${spec.min}-${spec.max} in ${cronNoun}`);
    }
    for (let n = start; n <= end; n += step) values.add(spec.normalize ? spec.normalize(n) : n);
  }

  const ordered = [...values].sort((a, b) => a - b);
  const cardinality = spec.cardinality || spec.max - spec.min + 1;
  return {
    ...spec,
    // Cron's day-of-month/weekday OR rule depends on whether the field was
    // written as a star, not merely whether its expansion covers every value.
    cronWildcard: raw.startsWith("*"),
    fullDomain: ordered.length === cardinality,
    values: ordered,
  };
}

function cartesianCalendar(fields, cronNoun = DRIVE_CRON_LABELS.noun) {
  let intervals = [{}];
  for (const field of fields) {
    if (field.fullDomain) continue;
    if (intervals.length * field.values.length > MAX_CALENDAR_INTERVALS) {
      throw new Error(
        `${cronNoun} expands to more than ${MAX_CALENDAR_INTERVALS} launchd calendar entries; use a simpler schedule`
      );
    }
    intervals = intervals.flatMap((entry) => field.values.map((value) => ({ ...entry, [field.launchd]: value })));
  }
  return intervals;
}

/**
 * Translate a five-field cron expression into launchd StartCalendarInterval
 * dictionaries. Lists, ranges and steps are supported. Cron's special OR rule
 * for restricted day-of-month plus weekday is preserved by emitting a union.
 */
export function cronToCalendarIntervals(expression, cronLabels = DRIVE_CRON_LABELS) {
  const pieces = String(expression || "").trim().split(/\s+/).filter(Boolean);
  if (pieces.length !== 5) {
    throw new Error(`${cronLabels.key} must be a five-field cron expression, received "${expression || ""}"`);
  }
  const fields = pieces.map((part, index) => expandCronField(part, CRON_FIELDS[index], cronLabels.noun));
  const [minute, hour, day, month, weekday] = fields;

  let intervals;
  if (!day.cronWildcard && !weekday.cronWildcard) {
    // Traditional cron fires when EITHER syntactically restricted day field
    // matches. Expressing the two branches separately avoids a day-by-weekday
    // cartesian expansion while preserving that OR behavior.
    intervals = [
      ...cartesianCalendar([minute, hour, day, month], cronLabels.noun),
      ...cartesianCalendar([minute, hour, month, weekday], cronLabels.noun),
    ];
  } else {
    intervals = cartesianCalendar(fields, cronLabels.noun);
  }

  const seen = new Set();
  const unique = intervals.filter((entry) => {
    const key = JSON.stringify(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (unique.length > MAX_CALENDAR_INTERVALS) {
    throw new Error(
      `${cronLabels.noun} expands to more than ${MAX_CALENDAR_INTERVALS} launchd calendar entries; use a simpler schedule`
    );
  }
  return unique;
}

/**
 * Return the longest nominal gap between firings of a five-field cron.
 *
 * Freshness must not use the shortest or average interval. A weekday-only job,
 * for example, has a three-day Friday-to-Monday gap that is still on schedule.
 * We evaluate one complete 400-year Gregorian cycle, whose dates and weekdays
 * repeat exactly, so month lengths, leap years and cron's day-of-month/weekday
 * OR rule are all represented without guessing.
 *
 * The value is expressed in nominal calendar seconds. DST can move a local
 * firing by one hour, which is already inside freshness's separate 1.5x grace.
 */
export function expectedRefreshSecondsForCron(expression, cronLabels = DRIVE_CRON_LABELS) {
  // Keep the freshness calculator inside the same accepted cron contract as
  // the LaunchAgent renderer, including its expansion-size safety limit.
  cronToCalendarIntervals(expression, cronLabels);
  const pieces = String(expression || "").trim().split(/\s+/).filter(Boolean);
  const [minute, hour, day, month, weekday] = pieces.map((part, index) =>
    expandCronField(part, CRON_FIELDS[index], cronLabels.noun)
  );

  const minuteValues = new Set(minute.values);
  const hourValues = new Set(hour.values);
  const dayValues = new Set(day.values);
  const monthValues = new Set(month.values);
  const weekdayValues = new Set(weekday.values);
  const times = [];
  for (let h = 0; h < 24; h++) {
    if (!hourValues.has(h)) continue;
    for (let m = 0; m < 60; m++) {
      if (minuteValues.has(m)) times.push((h * 60 + m) * 60);
    }
  }

  const DAY_SECONDS = 86_400;
  const CYCLE_DAYS = 146_097; // 400 Gregorian years, exactly divisible by 7.
  const cycleStart = Date.UTC(2000, 0, 1);
  const firstTime = times[0];
  const lastTime = times[times.length - 1];
  let firstOccurrence = null;
  let previousLast = null;
  let lastOccurrence = null;
  let maximum = 0;

  for (let i = 1; i < times.length; i++) {
    maximum = Math.max(maximum, times[i] - times[i - 1]);
  }

  for (let dayIndex = 0; dayIndex < CYCLE_DAYS; dayIndex++) {
    const date = new Date(cycleStart + dayIndex * DAY_SECONDS * 1000);
    if (!monthValues.has(date.getUTCMonth() + 1)) continue;
    const domMatches = dayValues.has(date.getUTCDate());
    const dowMatches = weekdayValues.has(date.getUTCDay());
    const calendarDayMatches = !day.cronWildcard && !weekday.cronWildcard
      ? domMatches || dowMatches
      : domMatches && dowMatches;
    if (!calendarDayMatches) continue;

    const dayFirst = dayIndex * DAY_SECONDS + firstTime;
    const dayLast = dayIndex * DAY_SECONDS + lastTime;
    if (firstOccurrence === null) firstOccurrence = dayFirst;
    if (previousLast !== null) maximum = Math.max(maximum, dayFirst - previousLast);
    previousLast = dayLast;
    lastOccurrence = dayLast;
  }

  if (firstOccurrence === null || lastOccurrence === null) {
    throw new Error(`${cronLabels.key} "${expression || ""}" has no valid calendar firing`);
  }
  maximum = Math.max(maximum, CYCLE_DAYS * DAY_SECONDS + firstOccurrence - lastOccurrence);
  return maximum;
}

function readManifest(manifestPath, read = readFileSync) {
  const path = resolve(manifestPath || "");
  let manifest;
  try {
    manifest = JSON.parse(read(path, "utf-8"));
  } catch (error) {
    throw new Error(`could not read manifest at ${path}: ${error.message}`);
  }
  return { path, manifest };
}

function clientSlugOf(manifest) {
  const slug = String(manifest?.client?.slug || "");
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) {
    throw new Error("the manifest needs a valid client.slug before a Drive scheduler can be installed");
  }
  return slug;
}

/**
 * Everything connector-specific about a scheduler, in one reviewed object.
 * The hardened machinery below (staging, rollback, locks, rotation, the
 * config-hash guard) is connector-agnostic and reads only from here.
 *
 * The Drive spec is the DEFAULT everywhere, and its every string and its
 * config-hash payload are byte-identical to the pre-generalization code, so
 * existing installed Drive LaunchAgents keep validating and every existing
 * test keeps passing without edits.
 */
export const DRIVE_SCHEDULER_SPEC = Object.freeze({
  kind: "drive-ingest",
  schedulerNoun: "Drive scheduler",
  activityNoun: "Drive ingest",
  cronLabels: DRIVE_CRON_LABELS,
  cronOf: (manifest) => manifest?.operations?.ingest_cron || null,
  cronMissingError: "the manifest needs operations.ingest_cron before its Drive scheduler can be installed",
  requireEnabled(manifest) {
    if (manifest?.corpora?.google_drive?.enabled !== true) {
      throw new Error("corpora.google_drive.enabled must be true before its scheduler can be installed");
    }
  },
  domainMissingError:
    "brain.domain is required for unattended Drive ingest because the scheduled child intentionally receives no Cloudflare deployment token",
  platformError: (platform) =>
    `unattended Drive scheduling is currently implemented with macOS LaunchAgents; this machine reports ${platform}`,
  defaultSchedulerPath: () => DEFAULT_SCHEDULER_PATH,
  referenceExtrasOf: (manifest) => ({
    googleTokenStore: String(manifest?.operations?.google_token_store || "auto").toLowerCase(),
  }),
  validateExtras(reference) {
    if (!["auto", "keychain", "file"].includes(reference.googleTokenStore)) {
      throw new Error("operations.google_token_store must be auto, keychain or file");
    }
  },
  // NEVER change this payload's keys or shapes: the hash is baked into every
  // installed plist's argv, and a computation change strands them all on
  // "configuration changed; reinstall".
  configHashPayloadOf: (reference) => ({
    version: 1,
    slug: reference.slug,
    manifest_path: reference.path,
    brain_path: reference.brainPath,
    domain: reference.manifest.brain.domain,
    ingest_cron: reference.cron,
    admin_key_secret: reference.manifest?.operations?.admin_key_secret || null,
    google_token_store: reference.googleTokenStore,
  }),
  childArgumentsOf: (plan) => ["ingest", plan.path, "--from", "drive"],
  childEnvironmentOf: (plan, environment) => {
    const child = safeIngestEnvironment(environment);
    if (plan.googleTokenStore === "auto") delete child.BRAIN_GOOGLE_TOKEN_STORE;
    else child.BRAIN_GOOGLE_TOKEN_STORE = plan.googleTokenStore;
    return child;
  },
  configChangedError:
    "the manifest's scheduled Drive configuration changed after this LaunchAgent was installed; reinstall the scheduler before it may read credentials",
  busyReason: "Drive ingest is already running",
});

const specOf = (options = {}) => options.spec || DRIVE_SCHEDULER_SPEC;

function assertMac(platform = process.platform, spec = DRIVE_SCHEDULER_SPEC) {
  if (platform !== "darwin") {
    throw new Error(spec.platformError(platform));
  }
}

/**
 * Version managers put the running Node version INSIDE its own path, so the
 * absolute interpreter baked into the plist stops existing the moment the
 * owner upgrades Node. launchd then fails the job forever with a spawn error
 * nobody reads, and the only symptom is that a source quietly stops updating.
 *
 * The absolute path is kept deliberately: resolving `node` through PATH at run
 * time would hand the choice of interpreter to whatever ambient environment
 * launchd happens to pass, which is the ambient authority the sanitized child
 * environment exists to remove. So this is made DETECTABLE rather than
 * "resilient": named at install time, named again by `--status` the moment the
 * interpreter is gone, and caught downstream by per-source freshness, which
 * fails the acceptance run when the source stops refreshing.
 */
const VERSION_PINNED_INTERPRETER =
  /(?:\/\.nvm\/versions\/node\/|\/\.fnm\/|\/\.volta\/|\/\.asdf\/|\/n\/versions\/node\/|\/node[@-]?v?\d+(?:\.\d+)*\/)/;

export function isVersionPinnedInterpreter(nodePath) {
  return VERSION_PINNED_INTERPRETER.test(String(nodePath || "").replace(/\\/g, "/"));
}

function versionPinnedInterpreterWarning(nodePath, spec = DRIVE_SCHEDULER_SPEC) {
  if (!isVersionPinnedInterpreter(nodePath)) return null;
  return (
    `the ${spec.schedulerNoun} will run ${nodePath}, whose path contains a Node version. ` +
    "Upgrading or removing that Node version will stop every scheduled run without any " +
    "other symptom; reinstall the schedule after a Node upgrade, and check " +
    "`brain schedule <manifest> --status` if a source stops refreshing."
  );
}

export function schedulerIdentity(manifestPath, options = {}) {
  const spec = specOf(options);
  const { path, manifest } = readManifest(manifestPath, options.readFile);
  const slug = clientSlugOf(manifest);
  const requestedHome = resolve(options.home || homedir());
  const home = existsSync(requestedHome) ? realpathSync.native(requestedHome) : requestedHome;
  const label = `com.brain-installer.${slug}.${spec.kind}`;
  const launchAgentsDir = join(home, "Library", "LaunchAgents");
  const runtimeDir = join(home, ".brain");
  return {
    spec,
    path,
    manifest,
    slug,
    home,
    label,
    plistPath: join(launchAgentsDir, `${label}.plist`),
    logsDir: join(runtimeDir, "logs"),
    stdoutPath: join(runtimeDir, "logs", `${slug}-${spec.kind}.out.log`),
    stderrPath: join(runtimeDir, "logs", `${slug}-${spec.kind}.err.log`),
    locksDir: join(runtimeDir, "locks"),
    lockPath: join(runtimeDir, "locks", `${slug}-${spec.kind}.lock`),
  };
}

function lstatIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function currentUserId() {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function assertCurrentUserOwner(st, path, description) {
  const uid = currentUserId();
  if (uid !== null && st.uid !== uid) {
    throw new Error(`${description} is not owned by the current user: ${path}`);
  }
}

function assertPrivateDirectory(path) {
  if (!lstatIfPresent(path)) mkdirSync(path, { mode: 0o700 });
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`scheduler runtime path is not a private directory: ${path}`);
  }
  assertCurrentUserOwner(st, path, "scheduler runtime directory");
  chmodSync(path, 0o700);
}

function assertHomeDirectory(path) {
  if (!lstatIfPresent(path)) mkdirSync(path, { mode: 0o700 });
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`scheduler home path is not a real directory: ${path}`);
  }
  assertCurrentUserOwner(st, path, "scheduler home directory");
}

function noFollowFlag() {
  // O_NOFOLLOW is available on the target platform (macOS). The lstat checks
  // retain the same behavior on test platforms that do not expose the flag.
  return fsConstants.O_NOFOLLOW || 0;
}

function assertRegularLogPath(path, { allowMissing = true } = {}) {
  const st = lstatIfPresent(path);
  if (!st) {
    if (allowMissing) return null;
    throw new Error(`scheduler log does not exist: ${path}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to follow a symbolic link at scheduler log path: ${path}`);
  }
  if (!st.isFile()) {
    throw new Error(`scheduler log path is not a regular file: ${path}`);
  }
  assertCurrentUserOwner(st, path, "scheduler log file");
  if (currentUserId() !== null && st.nlink !== 1) {
    throw new Error(`refusing a scheduler log path with multiple hard links: ${path}`);
  }
  return st;
}

function assertOpenedRegularLog(fd, path) {
  const st = fstatSync(fd);
  if (!st.isFile()) {
    throw new Error(`scheduler log path is not a regular file: ${path}`);
  }
  assertCurrentUserOwner(st, path, "scheduler log file");
  if (currentUserId() !== null && st.nlink !== 1) {
    throw new Error(`refusing a scheduler log path with multiple hard links: ${path}`);
  }
  return st;
}

function assertRegularLockPath(path, { allowMissing = true } = {}) {
  const st = lstatIfPresent(path);
  if (!st) {
    if (allowMissing) return null;
    throw new Error(`scheduler lock does not exist: ${path}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to follow a symbolic link at scheduler lock path: ${path}`);
  }
  if (!st.isFile()) {
    throw new Error(`scheduler lock path is not a regular file: ${path}`);
  }
  assertCurrentUserOwner(st, path, "scheduler lock file");
  if (currentUserId() !== null && st.nlink !== 1) {
    throw new Error(`refusing a scheduler lock path with multiple hard links: ${path}`);
  }
  return st;
}

function preparePrivateLockFile(path) {
  assertRegularLockPath(path);
  let fd;
  try {
    fd = openSync(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollowFlag(),
      0o600
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`scheduler lock path is not a regular file: ${path}`);
    }
    assertCurrentUserOwner(st, path, "scheduler lock file");
    if (currentUserId() !== null && st.nlink !== 1) {
      throw new Error(`refusing a scheduler lock path with multiple hard links: ${path}`);
    }
    fchmodSync(fd, 0o600);
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw new Error(`refusing to follow a symbolic link at scheduler lock path: ${path}`);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function assertSchedulerLockDirectory(plan) {
  const runtimeDir = dirname(plan.locksDir);
  if (resolve(runtimeDir) !== resolve(plan.home, ".brain") ||
      resolve(plan.locksDir) !== resolve(runtimeDir, "locks") ||
      resolve(dirname(plan.lockPath)) !== resolve(plan.locksDir)) {
    throw new Error("scheduler lock paths must stay inside the per-user .brain runtime directory");
  }
  assertHomeDirectory(plan.home);
  assertPrivateDirectory(runtimeDir);
  assertPrivateDirectory(plan.locksDir);
}

function openPrivateLog(path, flags) {
  assertRegularLogPath(path);
  let fd;
  try {
    fd = openSync(path, flags | noFollowFlag(), 0o600);
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw new Error(`refusing to follow a symbolic link at scheduler log path: ${path}`);
    }
    throw error;
  }
  try {
    const st = assertOpenedRegularLog(fd, path);
    fchmodSync(fd, 0o600);
    return { fd, st };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function privateHistoryPaths(path, historyFiles) {
  return Array.from({ length: historyFiles }, (_, index) => `${path}.${index + 1}`);
}

function renamePrivateLog(from, to) {
  assertRegularLogPath(from, { allowMissing: false });
  if (assertRegularLogPath(to)) {
    throw new Error(`scheduler log rotation target unexpectedly exists: ${to}`);
  }
  renameSync(from, to);
}

function writePrivateSnapshot(path, bytes) {
  const prior = assertRegularLogPath(path);
  if (prior) unlinkSync(path);
  let fd;
  try {
    fd = openSync(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
      0o600
    );
    assertOpenedRegularLog(fd, path);
    let written = 0;
    while (written < bytes.length) {
      const count = writeSync(fd, bytes, written, bytes.length - written);
      if (!count) throw new Error(`scheduler log snapshot could not be written: ${path}`);
      written += count;
    }
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
    if (assertRegularLogPath(path)) unlinkSync(path);
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function trimPrivateLogTail(path, maxBytes) {
  if (!assertRegularLogPath(path)) return null;
  const opened = openPrivateLog(path, fsConstants.O_RDWR);
  const { fd } = opened;
  if (opened.st.size <= maxBytes) {
    closeSync(fd);
    return opened.st.size;
  }
  const bytes = Buffer.allocUnsafe(maxBytes);
  let read = 0;
  try {
    assertOpenedRegularLog(fd, path);
    while (read < maxBytes) {
      const count = readSync(
        fd,
        bytes,
        read,
        maxBytes - read,
        opened.st.size - maxBytes + read
      );
      if (!count) throw new Error(`scheduler history changed while it was being retained: ${path}`);
      read += count;
    }
    assertOpenedRegularLog(fd, path);
    ftruncateSync(fd, 0);
    let written = 0;
    while (written < bytes.length) {
      const count = writeSync(fd, bytes, written, bytes.length - written, written);
      if (!count) throw new Error(`scheduler history could not be retained: ${path}`);
      written += count;
    }
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    return maxBytes;
  } finally {
    closeSync(fd);
  }
}

function rotateOneSchedulerLog(path, { maxBytes, historyFiles }) {
  const history = privateHistoryPaths(path, historyFiles);
  for (const historyPath of history) {
    trimPrivateLogTail(historyPath, maxBytes);
  }

  const opened = openPrivateLog(
    path,
    // This descriptor snapshots and truncates the active file; it never
    // appends. Windows rejects ftruncate on an O_APPEND descriptor, while
    // launchd's separate append-mode descriptor remains valid across this
    // in-place truncation on macOS.
    fsConstants.O_RDWR | fsConstants.O_CREAT
  );
  const { fd } = opened;
  const beforeBytes = opened.st.size;
  if (beforeBytes <= maxBytes) {
    closeSync(fd);
    return { path, rotated: false, beforeBytes, afterBytes: beforeBytes, history };
  }

  const keptBytes = Math.min(beforeBytes, maxBytes);
  const snapshot = Buffer.allocUnsafe(keptBytes);
  const offset = beforeBytes - keptBytes;
  let read = 0;
  try {
    assertOpenedRegularLog(fd, path);
    while (read < keptBytes) {
      const count = readSync(fd, snapshot, read, keptBytes - read, offset + read);
      if (!count) throw new Error(`scheduler log changed while it was being retained: ${path}`);
      read += count;
    }

    // A fixed staging name is deliberate. It prevents a killed rotation from
    // leaving an unbounded family of temp files. Only this exact path is ever
    // removed; no directory scan or glob participates in retention.
    const staged = `${path}.rotate.tmp`;
    writePrivateSnapshot(staged, snapshot);
    try {
      const oldest = history.at(-1);
      if (assertRegularLogPath(oldest)) unlinkSync(oldest);
      for (let index = history.length - 2; index >= 0; index--) {
        if (assertRegularLogPath(history[index])) {
          renamePrivateLog(history[index], history[index + 1]);
        }
      }
      renamePrivateLog(staged, history[0]);
    } catch (error) {
      // The staged path is ours and exact. If it was already renamed, it no
      // longer exists; if history movement failed, remove only this one file.
      if (assertRegularLogPath(staged)) unlinkSync(staged);
      throw error;
    }

    // Launchd opens its log streams in append mode. Truncating the same regular
    // file keeps the already-open descriptor valid, so the current scheduled
    // process and its child continue in the bounded active file.
    assertOpenedRegularLog(fd, path);
    ftruncateSync(fd, 0);
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    return { path, rotated: true, beforeBytes, afterBytes: 0, history };
  } finally {
    closeSync(fd);
  }
}

/**
 * Bound both scheduler streams without scanning the directory or following a
 * link. Installation and removal call it while the service is stopped; a
 * lock-owning scheduled run calls it after its ingest child exits.
 */
export function rotateDriveSchedulerLogs(plan, options = {}) {
  const maxBytes = options.logMaxBytes ?? DRIVE_LOG_MAX_BYTES;
  const historyFiles = options.logHistoryFiles ?? DRIVE_LOG_HISTORY_FILES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("scheduler logMaxBytes must be a positive integer");
  }
  if (!Number.isSafeInteger(historyFiles) || historyFiles < 1 || historyFiles > 5) {
    throw new Error("scheduler logHistoryFiles must be an integer from 1 to 5");
  }
  const runtimeDir = dirname(plan.logsDir);
  if (resolve(runtimeDir) !== resolve(plan.home, ".brain") ||
      resolve(plan.logsDir) !== resolve(runtimeDir, "logs") ||
      resolve(dirname(plan.stdoutPath)) !== resolve(plan.logsDir) ||
      resolve(dirname(plan.stderrPath)) !== resolve(plan.logsDir)) {
    throw new Error("scheduler log paths must stay inside the per-user .brain runtime directory");
  }
  assertHomeDirectory(plan.home);
  assertPrivateDirectory(runtimeDir);
  assertPrivateDirectory(plan.logsDir);
  return [plan.stdoutPath, plan.stderrPath].map((path) =>
    rotateOneSchedulerLog(path, { maxBytes, historyFiles })
  );
}

function buildSchedulerReference(manifestPath, options = {}) {
  const spec = specOf(options);
  assertMac(options.platform, spec);
  const identity = schedulerIdentity(manifestPath, options);
  const { manifest } = identity;
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : null);
  if (!Number.isInteger(uid) || uid < 0) throw new Error("could not determine the macOS user id for launchd");

  const nodePath = resolve(options.nodePath || spec.nodePathOf?.(identity) || process.execPath);
  const schedulerPath = resolve(options.schedulerPath || spec.defaultSchedulerPath());
  const brainPath = resolve(options.brainPath || DEFAULT_BRAIN_PATH);
  const timeZone = manifest?.client?.timezone || null;
  const localTimeZone = options.localTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  const warnings = [];
  if (timeZone && localTimeZone && timeZone !== localTimeZone) {
    warnings.push(
      `LaunchAgent calendar times use this Mac's ${localTimeZone} timezone, while the manifest says ${timeZone}`
    );
  }
  const interpreterPin = versionPinnedInterpreterWarning(nodePath, spec);
  if (interpreterPin) warnings.push(interpreterPin);

  return {
    ...identity,
    ...(spec.referenceExtrasOf ? spec.referenceExtrasOf(manifest) : {}),
    cron: spec.cronOf(manifest),
    uid,
    domain: `gui/${uid}`,
    service: `gui/${uid}/${identity.label}`,
    nodePath,
    schedulerPath,
    brainPath,
    timeZone,
    localTimeZone,
    warnings,
  };
}

function validateSchedulerReference(reference) {
  const spec = reference.spec;
  spec.requireEnabled(reference.manifest);
  if (typeof reference.cron !== "string" || !reference.cron.trim()) {
    throw new Error(spec.cronMissingError);
  }
  if (typeof reference.manifest?.brain?.domain !== "string" || !reference.manifest.brain.domain.trim()) {
    throw new Error(spec.domainMissingError);
  }
  if (spec.validateExtras) spec.validateExtras(reference);
  const intervals = cronToCalendarIntervals(reference.cron, spec.cronLabels);
  const expectedRefreshSeconds = expectedRefreshSecondsForCron(reference.cron, spec.cronLabels);
  const configHash = createHash("sha256")
    .update(JSON.stringify(spec.configHashPayloadOf(reference)))
    .digest("hex");
  return {
    ...reference,
    intervals,
    expectedRefreshSeconds,
    configHash,
    programArguments: [
      reference.nodePath,
      reference.schedulerPath,
      // A provider scheduler has to name its provider in its own argv, or a
      // later run cannot tell which connector the installed job belongs to.
      // Guarded, because the Drive, iMessage, folder, WhatsApp and curated
      // specs define no schedulerArgumentsOf and their plists must stay
      // byte-identical: the config hash is baked into every installed argv.
      ...(spec.schedulerArgumentsOf ? spec.schedulerArgumentsOf(reference) : []),
      "run",
      reference.path,
      "--brain",
      reference.brainPath,
      "--config-hash",
      configHash,
    ],
  };
}

export function buildSchedulerPlan(manifestPath, options = {}) {
  return validateSchedulerReference(buildSchedulerReference(manifestPath, options));
}

export const buildDriveSchedulerPlan = buildSchedulerPlan;

function xml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function renderCalendarEntry(entry) {
  const keys = ["Minute", "Hour", "Day", "Month", "Weekday"];
  const body = keys
    .filter((key) => Object.hasOwn(entry, key))
    .map((key) => `      <key>${key}</key><integer>${entry[key]}</integer>`)
    .join("\n");
  return body ? `    <dict>\n${body}\n    </dict>` : "    <dict/>";
}

export function renderLaunchAgentPlist(plan, { registrationOnly = false } = {}) {
  const args = plan.programArguments.map((arg) => `      <string>${xml(arg)}</string>`).join("\n");
  const intervals = plan.intervals.map(renderCalendarEntry).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(plan.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(dirname(plan.path))}</string>
  <key>StartCalendarInterval</key>
  <array>
${intervals}
  </array>
  <!--
    Ordinary installation catches up at load. Update registration suppresses
    that trigger until a later calendar firing, after local acceptance.

    launchd coalesces a calendar firing missed while the Mac is asleep, but a
    firing missed while the Mac is powered off or the owner is logged out is
    dropped and never made up. On a laptop with a fixed daily time that is not
    an occasional miss: if the machine is routinely off at that hour, the job
    NEVER runs, the source silently stops updating, and the brain keeps
    answering from whatever it last saw.

    The cost is one extra run per login. It is bounded (the lockf wrapper below
    still allows only one run at a time, ingest is incremental, and
    ThrottleInterval caps the rate) and it is the same run the schedule would
    have performed anyway. Deliberately NOT conditioned on a "last run" marker:
    a coalescing window wide enough to be worth having is also wide enough to
    swallow a real firing on an irregular cron, and skipping a scheduled sync
    to save a little work is the exact failure this whole change exists to fix.
  -->
  <key>RunAtLoad</key>
  <${registrationOnly ? "false" : "true"}/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>Nice</key>
  <integer>10</integer>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${xml(plan.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(plan.stderrPath)}</string>
</dict>
</plist>
`;
}

function stageAtomicWrite(path, text) {
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    chmodSync(temp, 0o600);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
  let pending = true;
  return {
    commit() {
      if (!pending) return;
      renameSync(temp, path);
      pending = false;
    },
    discard() {
      if (!pending) return;
      pending = false;
      try { unlinkSync(temp); } catch {}
    },
  };
}

function atomicWrite(path, text) {
  const staged = stageAtomicWrite(path, text);
  try { staged.commit(); } finally { staged.discard(); }
}

function defaultLaunchctl(args) {
  return spawnSync("/bin/launchctl", args, {
    encoding: "utf-8",
    env: launchctlChildEnvironment(),
  });
}

function safeInstalledDefinitionStat(st, path, uid) {
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`the installed scheduler definition is not a regular file: ${path}`);
  }
  if (st.nlink !== 1) {
    throw new Error(`the installed scheduler definition has multiple links: ${path}`);
  }
  if (!Number.isInteger(uid) || st.uid !== uid) {
    throw new Error(`the installed scheduler definition is not owned by the current user: ${path}`);
  }
  const mode = st.mode & 0o7777;
  if ((mode & 0o7000) !== 0 || (mode & 0o177) !== 0 || (mode & 0o400) === 0) {
    throw new Error(`the installed scheduler definition does not have a safe owner-only mode: ${path}`);
  }
  if (!Number.isSafeInteger(st.size) || st.size < 1 || st.size > MAX_INSTALLED_PLIST_BYTES) {
    throw new Error(`the installed scheduler definition has an unsafe size: ${path}`);
  }
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

function readInstalledDefinitionBytes(path, options = {}) {
  const uid = options.currentUid ?? currentUserId();
  const before = lstatSync(path);
  safeInstalledDefinitionStat(before, path, uid);
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | noFollowFlag());
    const opened = fstatSync(fd);
    safeInstalledDefinitionStat(opened, path, uid);
    if (!sameFileIdentity(before, opened)) {
      throw new Error(`the installed scheduler definition changed while it was opened: ${path}`);
    }
    const bytes = readFileSync(fd);
    const afterRead = fstatSync(fd);
    const afterPath = lstatSync(path);
    safeInstalledDefinitionStat(afterRead, path, uid);
    safeInstalledDefinitionStat(afterPath, path, uid);
    if (!sameFileIdentity(opened, afterRead) || !sameFileIdentity(afterRead, afterPath) || bytes.length !== afterRead.size) {
      throw new Error(`the installed scheduler definition changed while it was read: ${path}`);
    }
    return bytes;
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw new Error(`the installed scheduler definition is a symbolic link: ${path}`);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseInstalledPlist(bytes, options = {}) {
  if (typeof options.parseInstalledPlist === "function") return options.parseInstalledPlist(bytes);
  const result = runLocalCheck(options.plistSpawn || spawnSync,
    "/usr/bin/plutil",
    ["-convert", "json", "-o", "-", "--", "-"],
    {
      input: bytes,
      encoding: "utf8",
      env: { LC_ALL: "C" },
      timeout: LOCAL_CHECK_MS,
      maxBuffer: MAX_INSTALLED_PLIST_JSON_BYTES,
    },
  );
  if (!result || result.status !== 0 || result.error || result.signal) {
    throw new Error("the installed scheduler definition is not a readable property list");
  }
  let parsed;
  try { parsed = JSON.parse(String(result.stdout || "")); } catch {}
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error("the installed scheduler definition is not a property-list dictionary");
  }
  return parsed;
}

function boundedInstalledArguments(plist) {
  if (Object.keys(plist).length < 2 || Object.keys(plist).length > 32 ||
      typeof plist.Label !== "string" || !Array.isArray(plist.ProgramArguments) ||
      plist.ProgramArguments.length < 1 || plist.ProgramArguments.length > MAX_INSTALLED_PROGRAM_ARGUMENTS) {
    throw new Error("the installed scheduler definition has an unsafe property-list shape");
  }
  let total = 0;
  for (const argument of plist.ProgramArguments) {
    if (typeof argument !== "string") {
      throw new Error("the installed scheduler definition has a non-string program argument");
    }
    const size = Buffer.byteLength(argument, "utf8");
    if (size < 1 || size > MAX_INSTALLED_ARGUMENT_BYTES) {
      throw new Error("the installed scheduler definition has an unsafe program argument");
    }
    total += size;
  }
  if (total > 64 * 1024) throw new Error("the installed scheduler definition has oversized program arguments");
  return plist.ProgramArguments;
}

// Compare both existing identities symmetrically. macOS can preserve a caller's
// case spelling in realpath, so text equality alone does not prove a new home.
function sameExistingPath(left, right) {
  if (left === right) return true;
  if (!isAbsolute(left) || !isAbsolute(right) || resolve(left) !== left || resolve(right) !== right) return false;
  try {
    const a = statSync(left), b = statSync(right);
    return a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
}

function ownedSpecRuntime(reference, actual) {
  const expected = reference.spec.nodePathOf?.(reference);
  if (!expected) return false;
  if (actual === expected) return true;
  // Only the home spelling may differ. Keep the exact spec-owned suffix and
  // reject traversal, copies, another physical home and interpreter overrides.
  const suffix = expected.slice(reference.home.length);
  if (!expected.startsWith(reference.home + "/") || !actual.endsWith(suffix) || resolve(actual) !== actual) return false;
  const actualHome = actual.slice(0, -suffix.length);
  return sameExistingPath(actualHome, reference.home) && sameExistingPath(actual, expected);
}

function validateInstalledArgumentContract(reference, plist) {
  const args = boundedInstalledArguments(plist);
  const schedulerArguments = reference.spec.schedulerArgumentsOf
    ? reference.spec.schedulerArgumentsOf(reference)
    : [];
  const runIndex = 2 + schedulerArguments.length;
  // Older definitions use node; a spec may also pin an exact, differently named runtime.
  if (plist.Label !== reference.label || plist.WorkingDirectory !== dirname(reference.path) ||
      args.length !== 8 + schedulerArguments.length ||
      !isAbsolute(args[0]) || (basename(args[0]) !== "node" && !ownedSpecRuntime(reference, args[0])) ||
      !isAbsolute(args[1]) || basename(args[1]) !== basename(reference.spec.defaultSchedulerPath()) ||
      schedulerArguments.some((argument, index) => args[2 + index] !== argument) ||
      args[runIndex] !== "run" || args[runIndex + 1] !== reference.path ||
      args[runIndex + 2] !== "--brain" || !isAbsolute(args[runIndex + 3]) ||
      basename(args[runIndex + 3]) !== basename(reference.brainPath) ||
      args[runIndex + 4] !== "--config-hash" || !/^[a-f0-9]{64}$/u.test(args[runIndex + 5])) {
    throw new Error("the installed scheduler definition does not match the stable owner argument contract");
  }
  return args;
}

export const UPDATE_SCHEDULER_FOREIGN = "Ask your installer to review the other app's refresh setting before updating your Brain.";
const foreignUpdateScheduler = options => Object.assign(new Error(UPDATE_SCHEDULER_FOREIGN, options), { ownerMessage: UPDATE_SCHEDULER_FOREIGN });
const savedDefinitionBytes = file => {
  if (typeof file.serialized !== "string" || (file.encoding !== undefined && file.encoding !== "base64")) throw foreignUpdateScheduler();
  const bytes = Buffer.from(file.serialized, file.encoding ?? "utf8");
  if (bytes.length < 1 || bytes.length > MAX_INSTALLED_PLIST_BYTES || bytes.toString(file.encoding ?? "utf8") !== file.serialized) throw foreignUpdateScheduler();
  return bytes;
};

// Replacement authority is narrower than execution authority. An older owned
// runner may have no hash flag, but must still bind this exact manifest, job
// family and home. Never run its argv while repairing it.
function repairableInstalledArguments(reference, plist) {
  const args = boundedInstalledArguments(plist);
  const extra = reference.spec.schedulerArgumentsOf?.(reference) ?? [];
  const run = 2 + extra.length;
  const ours = (path, expected) => typeof path === "string" && isAbsolute(path) &&
    (path === expected || (path.startsWith(`${resolve(reference.home)}/`) && !path.split("/").includes("..")));
  if (plist.Label !== reference.label || plist.WorkingDirectory !== dirname(reference.path) ||
      !isAbsolute(args[0] ?? "") || (basename(args[0]) !== "node" && !ownedSpecRuntime(reference, args[0])) ||
      !ours(args[1], reference.schedulerPath) || basename(args[1]) !== basename(reference.spec.defaultSchedulerPath()) ||
      extra.some((arg, index) => args[index + 2] !== arg) || args[run] !== "run" || args[run + 1] !== reference.path ||
      args[run + 2] !== "--brain" || !ours(args[run + 3], reference.brainPath) || basename(args[run + 3]) !== "brain.mjs") {
    throw foreignUpdateScheduler();
  }
  return args;
}

function updateSavedDefinitions(reference, options) {
  const directory = dirname(reference.plistPath);
  const definitions = [];
  for (const path of [dirname(directory), directory]) {
    const stat = lstatIfPresent(path);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== (options.currentUid ?? currentUserId()))) throw foreignUpdateScheduler();
  }
  if (!existsSync(directory)) return definitions;
  if (realpathSync(directory) !== join(realpathSync(reference.home), "Library", "LaunchAgents")) throw foreignUpdateScheduler();
  const files = readdirSync(directory).filter(name => name.endsWith(".plist")).sort();
  if (files.length > 4096) throw foreignUpdateScheduler();
  for (const name of files) {
    const path = join(directory, name);
    let bytes, plist;
    try {
      bytes = readInstalledDefinitionBytes(path, options);
      plist = parseInstalledPlist(bytes, options);
    } catch (error) {
      if (path === reference.plistPath) throw Object.assign(foreignUpdateScheduler({ cause: error }), { ownershipProof: "saved definition" });
      continue;
    }
    if (path !== reference.plistPath && plist.Label !== reference.label) continue;
    const text = bytes.toString("utf8");
    const encoding = Buffer.from(text).equals(bytes) ? undefined : "base64";
    const serialized = encoding ? bytes.toString(encoding) : text;
    try { repairableInstalledArguments(reference, plist); }
    catch (error) { throw Object.assign(foreignUpdateScheduler({ cause: error }), { ownershipProof: "manifest binding" }); }
    definitions.push({ path, serialized, ...(encoding ? { encoding } : {}) });
  }
  return definitions;
}

function parseLoadedArguments(output) {
  const text = String(output || "");
  if (Buffer.byteLength(text, "utf8") > MAX_INSTALLED_PLIST_JSON_BYTES) {
    throw new Error("the loaded scheduler definition is too large to inspect safely");
  }
  const lines = text.split(/\r?\n/u);
  const starts = lines.reduce((matches, line, index) =>
    /^\s*arguments\s*=\s*\{\s*$/u.test(line) ? [...matches, index] : matches, []);
  if (starts.length !== 1) throw new Error("the loaded scheduler arguments could not be inspected exactly");
  const values = [];
  let closed = false;
  for (let index = starts[0] + 1; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*\}\s*$/u.test(line)) { closed = true; break; }
    const raw = line.trim();
    if (!raw) continue;
    if (values.length >= MAX_INSTALLED_PROGRAM_ARGUMENTS) {
      throw new Error("the loaded scheduler has too many program arguments");
    }
    let value = raw;
    if (raw.startsWith('"') || raw.endsWith('"')) {
      try { value = JSON.parse(raw); } catch {
        throw new Error("the loaded scheduler arguments could not be decoded exactly");
      }
    }
    if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_INSTALLED_ARGUMENT_BYTES) {
      throw new Error("the loaded scheduler has an unsafe program argument");
    }
    values.push(value);
  }
  if (!closed || !values.length) throw new Error("the loaded scheduler arguments could not be inspected exactly");
  return values;
}

function loadedDefinitionPath(output) {
  const matches = [...String(output || "").matchAll(/^\s*path\s*=\s*(.+?)\s*$/gmu)];
  if (matches.length !== 1) throw new Error("the loaded scheduler definition path could not be inspected exactly");
  return matches[0][1];
}

/**
 * Capture the exact installed owner definition without asking the current
 * renderer whether those older bytes are still current. This is read-only;
 * update supplies the returned snapshot explicitly to pause and restore.
 */
export function captureInstalledSchedulerDefinition(manifestPath, options = {}) {
  const reference = buildSchedulerReference(manifestPath, options);
  const launchctl = options.launchctl || defaultLaunchctl;
  let result;
  try { result = launchctl(["print", reference.service]); } catch {
    throw new Error(`the installed ${reference.spec.schedulerNoun} launch state could not be inspected`);
  }
  if (!result || result.error || result.signal || !Number.isInteger(result.status)) {
    throw new Error(`the installed ${reference.spec.schedulerNoun} launch state could not be inspected`);
  }
  const loaded = result.status === 0;
  const notLoaded = !loaded && (result.status === 113 ||
    /could not find service|not found|not loaded/iu.test(String(result.stderr || "")));
  if (!loaded && !notLoaded) {
    throw new Error(`the installed ${reference.spec.schedulerNoun} launch state could not be inspected`);
  }
  const runtime = loaded ? parseLaunchctlStatus(result.stdout) : null;
  if (loaded && (!runtime?.state || runtime.running || runtime.pid !== null)) {
    const error = new Error(`the installed ${reference.spec.schedulerNoun} is running or its run state is unknown`);
    if (runtime?.running) error.code = "scheduler_running";
    throw error;
  }

  const savedDefinitions = options.repairOwned ? updateSavedDefinitions(reference, options) : null;
  let loadedPath = loaded ? loadedDefinitionPath(result.stdout) : null;
  if (savedDefinitions && loaded) {
    const definition = savedDefinitions.find(file => sameExistingPath(file.path, loadedPath));
    if (!definition || JSON.stringify(parseLoadedArguments(result.stdout)) !==
        JSON.stringify(parseInstalledPlist(savedDefinitionBytes(definition), options).ProgramArguments)) {
      throw Object.assign(foreignUpdateScheduler(), { ownershipProof: "loaded definition" });
    }
    // Retain the inspected saved file's path for rollback after repair moves
    // definitions. The loaded alias has already proved the same physical file.
    loadedPath = definition.path;
  }
  const repairSnapshot = savedDefinitions ? { savedDefinitions, loadedPath, repairRequired: true } : {};
  const present = lstatIfPresent(reference.plistPath);
  if (!present) {
    if (loaded && !savedDefinitions) throw new Error(`the loaded ${reference.spec.schedulerNoun} has no readable installed definition`);
    return Object.freeze({
      exists: false,
      wasLoaded: loaded,
      path: reference.plistPath,
      service: reference.service,
      ...repairSnapshot,
    });
  }

  const bytes = readInstalledDefinitionBytes(reference.plistPath, options);
  const serialized = savedDefinitions?.find(file => file.path === reference.plistPath)?.serialized ?? bytes.toString("utf8");
  if (!options.repairOwned && !Buffer.from(serialized, "utf8").equals(bytes)) {
    throw new Error(`the installed ${reference.spec.schedulerNoun} definition is not valid UTF-8`);
  }
  const plist = parseInstalledPlist(bytes, options);
  const installedArguments = options.repairOwned ? repairableInstalledArguments(reference, plist) : validateInstalledArgumentContract(reference, plist);
  if (loaded && !savedDefinitions) {
    if (!sameExistingPath(loadedDefinitionPath(result.stdout), reference.plistPath) ||
        JSON.stringify(parseLoadedArguments(result.stdout)) !== JSON.stringify(installedArguments)) {
      throw new Error(`the loaded ${reference.spec.schedulerNoun} does not match its installed definition`);
    }
  }
  return Object.freeze({
    exists: true,
    wasLoaded: loaded,
    path: reference.plistPath,
    service: reference.service,
    serialized,
    ...repairSnapshot,
    ...(options.includeRuntime ? { runtime } : {}),
  });
}

function launchctlError(action, result) {
  const detail = String(result?.stderr || result?.stdout || "unknown launchctl failure").trim();
  return new Error(`${action} failed: ${detail}`);
}

function restorePreviousScheduler(plan, priorPlist, wasLoaded, launchctl) {
  const failures = [];
  try {
    const current = launchctl(["print", plan.service]);
    if (current?.status === 0) {
      const stopped = launchctl(["bootout", plan.service]);
      if (stopped?.status !== 0) failures.push(launchctlError("unloading the failed replacement", stopped).message);
    }
  } catch (error) {
    failures.push(`checking the failed replacement failed: ${error.message}`);
  }
  try {
    if (priorPlist === null) {
      if (existsSync(plan.plistPath)) unlinkSync(plan.plistPath);
    } else {
      atomicWrite(plan.plistPath, priorPlist);
    }
  } catch (error) {
    failures.push(`restoring the previous plist failed: ${error.message}`);
  }
  if (wasLoaded && priorPlist !== null && failures.length === 0) {
    const restored = launchctl(["bootstrap", plan.domain, plan.plistPath]);
    if (restored?.status !== 0) failures.push(launchctlError(`reloading the previous ${plan.spec.schedulerNoun}`, restored).message);
  }
  return failures;
}

function failedReplacement(action, result, plan, priorPlist, wasLoaded, launchctl) {
  const primary = launchctlError(action, result);
  const rollbackFailures = restorePreviousScheduler(plan, priorPlist, wasLoaded, launchctl);
  if (rollbackFailures.length) {
    throw new Error(`${primary.message}; rollback also failed: ${rollbackFailures.join("; ")}`);
  }
  throw primary;
}

export function installScheduler(manifestPath, options = {}) {
  const plan = buildSchedulerPlan(manifestPath, options);
  plan.spec.prepareRuntime?.(plan, options);
  const launchctl = options.launchctl || defaultLaunchctl;
  mkdirSync(dirname(plan.plistPath), { recursive: true, mode: 0o700 });
  assertSchedulerLockDirectory(plan);

  const priorPlist = existsSync(plan.plistPath) ? readFileSync(plan.plistPath) : null;
  // Stage and chmod the complete definition before touching a working service.
  // A disk-full or permissions failure therefore cannot unload the old job.
  const stagePlist = options.stagePlist || stageAtomicWrite;
  const staged = stagePlist(plan.plistPath, renderLaunchAgentPlist(plan, options));
  let priorStatus;
  try {
    priorStatus = launchctl(["print", plan.service]);
  } catch (error) {
    staged.discard();
    throw error;
  }
  if (priorStatus?.error) {
    staged.discard();
    throw launchctlError(`checking the existing ${plan.spec.schedulerNoun}`, priorStatus);
  }
  const wasLoaded = priorStatus?.status === 0;
  if (wasLoaded && parseLaunchctlStatus(priorStatus.stdout).running) {
    staged.discard();
    throw new Error(`${plan.spec.activityNoun} is currently running; wait for it to finish before replacing its scheduler`);
  }
  try {
    // Prepare and bound the exact files before launchd can open them. Check only
    // after proving an existing job is idle, so a refused replacement does not
    // truncate the log of a run that is still active.
    rotateDriveSchedulerLogs(plan, options);
  } catch (error) {
    staged.discard();
    throw error;
  }
  if (wasLoaded) {
    const stopped = launchctl(["bootout", plan.service]);
    if (stopped?.status !== 0) {
      staged.discard();
      throw launchctlError(`stopping the previous ${plan.spec.schedulerNoun}`, stopped);
    }
  }

  try {
    staged.commit();
  } catch (error) {
    staged.discard();
    const rollbackFailures = restorePreviousScheduler(plan, priorPlist, wasLoaded, launchctl);
    if (rollbackFailures.length) {
      throw new Error(`writing the staged ${plan.spec.schedulerNoun} failed: ${error.message}; rollback also failed: ${rollbackFailures.join("; ")}`);
    }
    throw new Error(`writing the staged ${plan.spec.schedulerNoun} failed: ${error.message}`);
  }
  // Update can move an unloaded definition without briefly starting its
  // RunAtLoad ingest. Preserve that intent before exposing the new runtime.
  if (options.enabled === false) {
    const disabled = launchctl(["disable", plan.service]);
    if (disabled?.status !== 0) {
      failedReplacement(`keeping the ${plan.spec.schedulerNoun} paused`, disabled, plan, priorPlist, wasLoaded, launchctl);
    }
    const readback = launchctl(["print", plan.service]);
    if (readback?.status !== 113 || readback.error ||
        readFileSync(plan.plistPath, "utf8") !== renderLaunchAgentPlist(plan, options)) {
      failedReplacement(`verifying the paused ${plan.spec.schedulerNoun}`, readback, plan, priorPlist, wasLoaded, launchctl);
    }
    return { ...plan, installed: true, loaded: false, replaced: priorPlist !== null };
  }
  const enabled = launchctl(["enable", plan.service]);
  if (enabled?.status !== 0) {
    failedReplacement(`enabling the ${plan.spec.schedulerNoun}`, enabled, plan, priorPlist, wasLoaded, launchctl);
  }
  const started = launchctl(["bootstrap", plan.domain, plan.plistPath]);
  if (started?.status !== 0) {
    failedReplacement(`loading the ${plan.spec.schedulerNoun}`, started, plan, priorPlist, wasLoaded, launchctl);
  }

  return { ...plan, installed: true, loaded: true, replaced: priorPlist !== null };
}

export const installDriveScheduler = installScheduler;

function parseLaunchctlStatus(output) {
  const text = String(output || "");
  const state = text.match(/\bstate\s*=\s*([^\n]+)/)?.[1]?.trim() || null;
  const pidText = text.match(/\bpid\s*=\s*(\d+)/)?.[1];
  const runsText = text.match(/\bruns\s*=\s*(\d+)/)?.[1];
  const exitText = text.match(/\blast exit code\s*=\s*(-?\d+)/i)?.[1];
  const lastExitCode = exitText === undefined ? null : Number(exitText);
  const properties = [...text.matchAll(/^\s*properties\s*=\s*([^\r\n]*)$/gmu)];
  const runAtLoad = properties.length === 1
    ? properties[0][1].split("|").some(value => value.trim().toLowerCase() === "runatload")
    : null;
  return {
    state,
    pid: pidText ? Number(pidText) : null,
    running: state === "running",
    runs: runsText ? Number(runsText) : null,
    lastExitCode,
    runAtLoad,
    lastRunSucceeded: lastExitCode === null ? null : lastExitCode === 0,
  };
}

export function statusScheduler(manifestPath, options = {}) {
  const reference = buildSchedulerReference(manifestPath, options);
  const launchctl = options.launchctl || defaultLaunchctl;
  const result = launchctl(["print", reference.service]);
  const loaded = result?.status === 0;
  let scheduleError = null;
  let plan = reference;
  try { plan = validateSchedulerReference(reference); } catch (error) { scheduleError = error.message; }
  const installed = existsSync(plan.plistPath);
  let definitionMatches = false;
  if (installed && !scheduleError) {
    try {
      const saved = readFileSync(plan.plistPath, "utf-8");
      definitionMatches = [renderLaunchAgentPlist(plan), renderLaunchAgentPlist(plan, { registrationOnly: true })].includes(saved);
    } catch {}
  }
  // A LaunchAgent whose interpreter has been upgraded away is loaded, matches
  // the manifest, and cannot run. Nothing else in this report would say so.
  const interpreterPresent = existsSync(plan.nodePath);
  const warnings = [...(plan.warnings || [])];
  if (!interpreterPresent) {
    warnings.push(
      `the ${plan.spec.schedulerNoun} is configured to run ${plan.nodePath}, which no longer exists. ` +
      "Every scheduled run is failing to start. Reinstall the schedule with " +
      "`brain schedule <manifest> --install` to pin the interpreter you use now."
    );
  }
  return {
    ...plan,
    warnings,
    interpreterPath: plan.nodePath,
    interpreterPresent,
    interpreterVersionPinned: isVersionPinnedInterpreter(plan.nodePath),
    installed,
    loaded,
    scheduleError,
    definitionMatches,
    definitionDrift: installed && !definitionMatches,
    ...(loaded ? parseLaunchctlStatus(result.stdout) : {
      state: null, pid: null, running: false, runs: null, lastExitCode: null, lastRunSucceeded: null,
    }),
  };
}

export const statusDriveScheduler = statusScheduler;

/**
 * Pause one verified installer-owned LaunchAgent without deleting its plist.
 * Update holds the manifest lifecycle lease before calling this, so a running
 * child indicates an older/uncoordinated owner and must stop the update.
 */
export function pauseScheduler(manifestPath, options = {}) {
  if (options.authorizedSnapshot?.savedDefinitions) return pauseUpdateScheduler(manifestPath, options);
  const status = statusScheduler(manifestPath, options);
  if (!status.installed) {
    return Object.freeze({ exists: false, wasLoaded: false, path: status.plistPath, service: status.service });
  }
  let authorizedSnapshot = null;
  if (options.authorizedSnapshot?.exists === true) {
    authorizedSnapshot = captureInstalledSchedulerDefinition(manifestPath, options);
    if (authorizedSnapshot.path !== options.authorizedSnapshot.path ||
        authorizedSnapshot.service !== options.authorizedSnapshot.service ||
        authorizedSnapshot.wasLoaded !== options.authorizedSnapshot.wasLoaded ||
        authorizedSnapshot.serialized !== options.authorizedSnapshot.serialized) {
      throw new Error(`the owned ${status.spec.schedulerNoun} changed after its pre-update capture`);
    }
  }
  if ((!status.definitionMatches && !authorizedSnapshot) || status.scheduleError) {
    throw new Error(`the owned ${status.spec.schedulerNoun} definition does not match this manifest; update cannot pause it safely`);
  }
  if (status.running) {
    throw new Error(`the owned ${status.spec.schedulerNoun} is still running; update did not begin`);
  }
  const serialized = readFileSync(status.plistPath, "utf8");
  const launchctl = options.launchctl || defaultLaunchctl;
  const disabled = launchctl(["disable", status.service]);
  if (disabled?.status !== 0) throw launchctlError(`persistently pausing the ${status.spec.schedulerNoun}`, disabled);
  if (status.loaded) {
    const stopped = launchctl(["bootout", status.service]);
    if (stopped?.status !== 0) {
      try { launchctl(["enable", status.service]); } catch {}
      throw launchctlError(`pausing the ${status.spec.schedulerNoun}`, stopped);
    }
  }
  const readback = statusScheduler(manifestPath, options);
  const pausedCapture = authorizedSnapshot
    ? captureInstalledSchedulerDefinition(manifestPath, options)
    : null;
  if (!readback.installed || readback.loaded ||
      (pausedCapture && (pausedCapture.wasLoaded || pausedCapture.path !== authorizedSnapshot.path ||
        pausedCapture.service !== authorizedSnapshot.service || pausedCapture.serialized !== serialized)) ||
      (!authorizedSnapshot && !readback.definitionMatches) ||
      readFileSync(readback.plistPath, "utf8") !== serialized) {
    throw new Error(`the ${status.spec.schedulerNoun} pause did not pass exact readback`);
  }
  return Object.freeze({
    exists: true,
    wasLoaded: status.loaded,
    path: status.plistPath,
    service: status.service,
    serialized,
  });
}

export function restoreScheduler(manifestPath, snapshot, options = {}) {
  if (snapshot?.savedDefinitions) return restoreUpdateScheduler(manifestPath, snapshot, options);
  if (!snapshot?.exists) return Object.freeze({ restored: false, verified: true });
  const status = statusScheduler(manifestPath, options);
  const captured = captureInstalledSchedulerDefinition(manifestPath, options);
  if (!status.installed || (captured.wasLoaded && !snapshot.wasLoaded) || captured.path !== snapshot.path || captured.service !== snapshot.service ||
      captured.serialized !== snapshot.serialized || readFileSync(status.plistPath, "utf8") !== snapshot.serialized) {
    throw new Error(`the owned ${status.spec.schedulerNoun} changed while update held it paused`);
  }
  const launchctl = options.launchctl || defaultLaunchctl;
  const enabled = launchctl([snapshot.wasDisabled === true ? "disable" : "enable", status.service]);
  if (enabled?.status !== 0) throw launchctlError(`persistently restoring the ${status.spec.schedulerNoun}`, enabled);
  if (snapshot.wasLoaded && !status.loaded) {
    const restored = launchctl(["bootstrap", status.domain, status.plistPath]);
    if (restored?.status !== 0) throw launchctlError(`restoring the ${status.spec.schedulerNoun}`, restored);
  }
  const readback = statusScheduler(manifestPath, options);
  const restoredCapture = captureInstalledSchedulerDefinition(manifestPath, options);
  if (!readback.installed || restoredCapture.wasLoaded !== snapshot.wasLoaded ||
      restoredCapture.path !== snapshot.path || restoredCapture.service !== snapshot.service ||
      restoredCapture.serialized !== snapshot.serialized ||
      readFileSync(readback.plistPath, "utf8") !== snapshot.serialized) {
    throw new Error(`the ${status.spec.schedulerNoun} restore did not pass exact readback`);
  }
  return Object.freeze({ restored: true, verified: true, loaded: readback.loaded });
}

function sameSavedDefinitions(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function pauseUpdateScheduler(manifestPath, options) {
  const snapshot = options.authorizedSnapshot;
  const current = captureInstalledSchedulerDefinition(manifestPath, { ...options, repairOwned: true });
  if (!sameSavedDefinitions(current.savedDefinitions, snapshot.savedDefinitions) || current.wasLoaded !== snapshot.wasLoaded) {
    throw new Error("The refresh setting changed while the update was starting; please try updating again.");
  }
  const launchctl = options.launchctl || defaultLaunchctl;
  if (launchctl(["disable", snapshot.service])?.status !== 0 ||
      (current.wasLoaded && launchctl(["bootout", snapshot.service])?.status !== 0)) throw new Error("The refresh could not be paused; please try updating again.");
  const paused = captureInstalledSchedulerDefinition(manifestPath, { ...options, repairOwned: true });
  if (paused.wasLoaded || !sameSavedDefinitions(paused.savedDefinitions, snapshot.savedDefinitions)) throw new Error("The refresh pause could not be verified.");
  return snapshot;
}

// The durable update transaction carries all original bytes, including duplicate
// plists. Restore accepts only those bytes or the current manifest renderer,
// so a later foreign edit can never be overwritten using an old receipt.
function restoreUpdateScheduler(manifestPath, snapshot, options) {
  const plan = buildSchedulerReference(manifestPath, options);
  if (snapshot.path !== plan.plistPath || snapshot.service !== plan.service) throw foreignUpdateScheduler();
  if (!Array.isArray(snapshot.savedDefinitions) || snapshot.savedDefinitions.length > 4096 || new Set(snapshot.savedDefinitions.map(file => file.path)).size !== snapshot.savedDefinitions.length ||
      (snapshot.wasLoaded && !snapshot.savedDefinitions.some(file => file.path === snapshot.loadedPath))) throw foreignUpdateScheduler();
  for (const saved of snapshot.savedDefinitions) {
    if (dirname(saved.path) !== dirname(plan.plistPath) || !saved.path.endsWith(".plist")) throw foreignUpdateScheduler();
    repairableInstalledArguments(plan, parseInstalledPlist(savedDefinitionBytes(saved), options));
  }
  const current = captureInstalledSchedulerDefinition(manifestPath, { ...options, repairOwned: true });
  const desired = (() => { try { return renderLaunchAgentPlist(validateSchedulerReference(plan), { registrationOnly: true }); } catch { return null; } })();
  for (const file of current.savedDefinitions) {
    if (!snapshot.savedDefinitions.some(saved => saved.path === file.path && saved.serialized === file.serialized) &&
        !(file.path === plan.plistPath && file.serialized === desired)) throw foreignUpdateScheduler();
  }
  const launchctl = options.launchctl || defaultLaunchctl;
  if (launchctl(["disable", plan.service])?.status !== 0 ||
      (current.wasLoaded && launchctl(["bootout", plan.service])?.status !== 0)) throw new Error("The saved refresh could not be restored.");
  for (const file of current.savedDefinitions) if (!snapshot.savedDefinitions.some(saved => saved.path === file.path)) unlinkSync(file.path);
  for (const saved of snapshot.savedDefinitions) atomicWrite(saved.path, savedDefinitionBytes(saved));
  if (launchctl([snapshot.wasDisabled ? "disable" : "enable", plan.service])?.status !== 0 ||
      (snapshot.wasLoaded && launchctl(["bootstrap", plan.domain, snapshot.loadedPath ?? snapshot.path])?.status !== 0)) throw new Error("The saved refresh could not be restored.");
  const restored = captureInstalledSchedulerDefinition(manifestPath, { ...options, repairOwned: true });
  if (restored.wasLoaded !== snapshot.wasLoaded || !sameSavedDefinitions(restored.savedDefinitions, snapshot.savedDefinitions)) throw new Error("The saved refresh did not pass exact readback.");
  return Object.freeze({ restored: true, verified: true, loaded: restored.wasLoaded });
}

export const pauseDriveScheduler = pauseScheduler;
export const restoreDriveScheduler = restoreScheduler;

/** Probe the native advisory lock without starting an ingest child. */
export function schedulerLockHeld(plan, options = {}) {
  if (!plan?.lockPath || !existsSync(plan.lockPath)) return false;
  const spawn = options.lockProbeSpawn || spawnSync;
  const result = spawn(
    LOCKF_PATH,
    ["-k", "-s", "-t", "0", plan.lockPath, "/usr/bin/true"],
    {
      cwd: dirname(plan.path),
      env: launchctlChildEnvironment(options.environment || process.env),
      stdio: "ignore",
    },
  );
  if (result?.error) throw result.error;
  if (result?.status === LOCK_BUSY_EXIT) return true;
  if (result?.status === 0) return false;
  throw new Error(`the ${plan.spec.schedulerNoun} lock could not be checked safely`);
}

export function removeScheduler(manifestPath, options = {}) {
  // Removal must remain reachable after the operator disables the connector
  // or deletes its schedule. Requiring the declaration that they are trying
  // to turn off would strand the already-loaded LaunchAgent.
  const plan = buildSchedulerReference(manifestPath, options);
  const launchctl = options.launchctl || defaultLaunchctl;
  const probe = launchctl(["print", plan.service]);
  const wasLoaded = probe?.status === 0;
  if (wasLoaded) {
    const stopped = launchctl(["bootout", plan.service]);
    if (stopped?.status !== 0) throw launchctlError(`stopping the ${plan.spec.schedulerNoun}`, stopped);
  }
  if (options.persistDisable) {
    const disabled = launchctl(["disable", plan.service]);
    if (disabled?.status !== 0) throw launchctlError(`recording the stopped ${plan.spec.schedulerNoun}`, disabled);
  }
  // The service is stopped, so cap its final output before preserving the
  // audit trail. Histories stay beside the active logs and are never globbed.
  const retained = rotateDriveSchedulerLogs(plan, options);
  const removed = existsSync(plan.plistPath);
  if (removed) unlinkSync(plan.plistPath);
  return {
    ...plan,
    installed: false,
    loaded: false,
    removed,
    logsPreserved: retained.flatMap((entry) =>
      [entry.path, ...entry.history].filter((path) => lstatIfPresent(path)?.isFile())
    ),
  };
}

export const removeDriveScheduler = removeScheduler;

const SAFE_INGEST_ENV = new Set([
  "HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "SHELL",
  "BRAIN_DEBUG", "BRAIN_GOOGLE_TOKEN_STORE",
  "BRAIN_QUICKBOOKS_TOKEN_STORE", "BRAIN_SLACK_TOKEN_STORE", "BRAIN_NOTION_TOKEN_STORE",
  "BRAIN_MICROSOFT_TOKEN_STORE", "BRAIN_DROPBOX_TOKEN_STORE", "BRAIN_HUBSPOT_TOKEN_STORE",
]);

export function safeIngestEnvironment(environment = process.env) {
  const clean = {};
  for (const [name, value] of Object.entries(environment || {})) {
    if ((SAFE_INGEST_ENV.has(name) || name.startsWith("LC_")) && value !== undefined) clean[name] = value;
  }
  if (!clean.PATH) clean.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  return clean;
}

/** Service management needs the same OS basics as ingest, never desktop keys. */
export function launchctlChildEnvironment(environment = process.env) {
  return safeIngestEnvironment(environment);
}

/**
 * Resolve an optional scheduled-run admin key without mutating process.env.
 * No reference means brain's normal ADMIN_KEY / adjacent-file fallback remains
 * authoritative. The Keychain value is never included in an error message.
 */
export function resolveScheduledAdminKey(manifest, options = {}) {
  const reference = manifest?.operations?.admin_key_secret;
  if (!reference) return null;
  if ((options.platform || process.platform) !== "darwin") {
    throw new Error("keychain:// admin key references require macOS");
  }
  const locator = parseAdminKeySecretReference(reference);
  const child = options.runChild ?? (options.runSecurity
    ? (_command, args, childOptions) => options.runSecurity(args, childOptions)
    : undefined);
  const key = readAdminKeyFromKeychain(locator, {
    ...(child ? { runChild: child } : {}),
    environment: options.environment,
    timeoutMs: options.timeoutMs,
  });
  if (!key) {
    throw new Error(
      `could not read the scheduled admin key from macOS Keychain item ${locator.service}/${locator.account}; it may be missing or inaccessible`
    );
  }
  return key;
}

export function runScheduledIngest(manifestPath, options = {}) {
  const plan = buildSchedulerPlan(manifestPath, options);
  if (options.expectedConfigHash && options.expectedConfigHash !== plan.configHash) {
    throw new Error(plan.spec.configChangedError);
  }
  const spawn = options.spawn || spawnSync;
  const startedAt = new Date().toISOString();
  assertSchedulerLockDirectory(plan);
  preparePrivateLockFile(plan.lockPath);
  const sourceEnvironment = options.env || process.env;
  const childEnvironment = plan.spec.childEnvironmentOf(plan, sourceEnvironment);
  const result = spawn(
    LOCKF_PATH,
    ["-k", "-s", "-t", "0", plan.lockPath, plan.nodePath, plan.brainPath, ...plan.spec.childArgumentsOf(plan)],
    {
      cwd: dirname(plan.path),
      env: childEnvironment,
      // The brain child resolves its manifest-declared Keychain, DPAPI, or
      // owner-only file itself. Never duplicate the admin key into lockf/node
      // process metadata, and never accept a pipe as an unattended key source.
      stdio: ["ignore", "inherit", "inherit"],
    }
  );
  if (result?.error) throw result.error;
  if (result?.status === LOCK_BUSY_EXIT) {
    // Another process owns the ingest lock and is still writing these files.
    // Leave its active logs untouched; that owner caps them when it exits.
    return { ...plan, status: "skipped", code: 0, reason: plan.spec.busyReason };
  }
  // The lock-holding child has exited, so no scheduled ingest is writing now.
  // This catches a single unusually noisy parser or network failure immediately.
  rotateDriveSchedulerLogs(plan, options);
  const code = Number.isInteger(result?.status) ? result.status : 1;
  return {
    ...plan,
    status: code === 0 ? "complete" : "failed",
    code,
    signal: result?.signal || null,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

export const runDriveIngest = runScheduledIngest;

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function cliSummary(result) {
  const summary = {
    label: result.label,
    manifest: result.path,
    cron: result.cron,
    expected_refresh_seconds: result.expectedRefreshSeconds,
    installed: result.installed,
    loaded: result.loaded,
    running: result.running,
    runs: result.runs,
    last_exit_code: result.lastExitCode,
    last_run_succeeded: result.lastRunSucceeded,
    schedule_error: result.scheduleError,
    definition_matches_manifest: result.definitionMatches,
    definition_drift: result.definitionDrift,
    interpreter: result.interpreterPath,
    interpreter_present: result.interpreterPresent,
    interpreter_version_pinned: result.interpreterVersionPinned,
    plist: result.plistPath,
    stdout_log: result.stdoutPath,
    stderr_log: result.stderrPath,
    lock: result.lockPath,
  };
  for (const [key, value] of Object.entries(summary)) if (value === undefined) delete summary[key];
  return summary;
}

/** Record wrapper failures that happen before the child brain CLI can run. */
export function recordDriveSchedulerFailure(_error, {
  action = "run",
  journalOptions = {},
  productRelativeLocation = "operations/drive-scheduler.mjs#main",
} = {}) {
  try {
    const event = recordSupportEvent({
      command: "schedule",
      source: "scheduler",
      errorCode: action === "install" ? "SCHEDULE_INSTALL_FAILED" : "SCHEDULE_RUN_FAILED",
      productRelativeLocation,
    }, journalOptions);
    return event.event_id;
  } catch {
    // The journal must never hide or replace the scheduler's actual failure.
    return null;
  }
}

export function recordDriveSchedulerResult(result, options = {}) {
  // A normal nonzero child exit is already journaled by brain.mjs. The wrapper
  // owns only abnormal signal termination, where the child cannot reliably
  // finish its own failure handler. Spawn and pre-child failures throw and are
  // recorded by main's catch below.
  if (!result?.signal) return null;
  return recordDriveSchedulerFailure(null, { action: "run", ...options });
}

function printDriveSchedulerSupportReceipt(eventId) {
  if (!eventId) return;
  console.error(`Private issue note ${eventId} was saved locally. The installer did not upload or send this issue note.`);
  printGuidance("Review the exact safe record with: brain support --preview");
}

async function main(argv = process.argv.slice(2)) {
  const [command, manifestPath] = argv;
  if (!command || !manifestPath || !["install", "status", "remove", "run"].includes(command)) {
    console.log("usage: node operations/drive-scheduler.mjs <install|status|remove|run> <manifest> [--brain <brain.mjs>]");
    return 1;
  }
  const brainPath = optionValue(argv, "--brain") || undefined;
  const expectedConfigHash = optionValue(argv, "--config-hash") || undefined;
  const options = { brainPath, expectedConfigHash };
  if (command === "run") {
    const result = runDriveIngest(manifestPath, options);
    const message = result.reason || `Drive ingest ${result.status}`;
    console.log(`[${new Date().toISOString()}] ${message}`);
    printDriveSchedulerSupportReceipt(recordDriveSchedulerResult(result));
    return result.code;
  }
  const result = command === "install"
    ? installDriveScheduler(manifestPath, options)
    : command === "status"
      ? statusDriveScheduler(manifestPath, options)
      : removeDriveScheduler(manifestPath, options);
  console.log(JSON.stringify(cliSummary(result), null, 2));
  for (const warning of result.warnings || []) console.log(`warning: ${warning}`);
  return 0;
}

const IS_MAIN = process.argv[1] && resolve(process.argv[1]) === DEFAULT_SCHEDULER_PATH;
if (IS_MAIN) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`Drive scheduler failed: ${error.message}`);
    const eventId = recordDriveSchedulerFailure(error, { action: process.argv[2] });
    printDriveSchedulerSupportReceipt(eventId);
    process.exitCode = 1;
  });
}
