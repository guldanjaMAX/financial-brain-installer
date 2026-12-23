/** New Gmail between daily runs: one small Mac task per Brain, every half hour.
 *
 * It runs only the newest-first Gmail pass that the daily already runs first.
 * The daily keeps the history position, deletions and every check. This run
 * gives way to anything else that wants the Brain, and it never fails loudly. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { withBrainLifecycleLock } from "./brain-lifecycle-lock.mjs";
import { dailyRefreshIdentity, dailyRefreshPrincipal } from "./daily-refresh-plan.mjs";
import { buildDailyRefreshDefinition, escapeTaskXml, readDailyRefreshUpdateTransaction } from "./daily-refresh-scheduler.mjs";

/** Set to false to turn this off for every owner: each next daily removes its task. */
export const MAIL_REFRESH_ON = true;
const OWNER_MARKER = "financial-brain-mail-refresh-v1";
const MINUTE = 60_000;
const RUN_LIMIT_MS = 5 * MINUTE;
const LOG_LIMIT_BYTES = 128 * 1024; // and one older file of the same size
// The fixed sentence brain.mjs gives when the Gmail or shared Google lease is held (operations/source-ingest-lock.mjs).
const GOOGLE_BUSY = "Gmail ingest is already running on this computer. Wait for it to finish, then re-run the same command.";

const labelOf = identity => `com.financialbrain.mail.${identity.id}`;
const identityOf = (m, options) => dailyRefreshIdentity(m,
  dailyRefreshPrincipal(Number.isInteger(options.uid) ? { uid: options.uid } : {}));

/** Why this Brain should have no mail runs, or null. */
function switchedOff(m, manifestPath, on = MAIL_REFRESH_ON) {
  if (!on || existsSync(join(dirname(resolve(manifestPath)), ".brain-mail-refresh-off"))) return "off";
  if (m.operations?.daily_refresh?.enabled === false) return "daily_off";
  if (m.corpora?.gmail?.enabled !== true) return "no_gmail";
  return m.operations?.cloud_google_enabled === true ? "cloud" : null;
}

export function buildMailRefreshTask(m, manifestPath, options = {}) {
  const identity = identityOf(m, options);
  const path = resolve(manifestPath);
  // The daily's own builder picks the Node and the launcher, so both tasks
  // survive an update the same way.
  const daily = buildDailyRefreshDefinition({ identity, manifest_path: path, max_runtime_minutes: 45,
    cron: m.operations?.daily_refresh?.cron ?? "0 9 * * *" }, { ...(options.home ? { home: options.home } : {}), platform: "darwin" });
  const { hour, minute } = daily.native_contract;
  const minutes = [(minute + 15) % 60, (minute + 45) % 60].sort((a, b) => a - b);
  const label = labelOf(identity);
  const command = [daily.node_path, daily.runner_path, "run", path, "--mail-definition-hash"];
  const definitionHash = `sha256:${createHash("sha256").update(JSON.stringify([OWNER_MARKER, label, command, minutes])).digest("hex")}`;
  const program = [...command, definitionHash];
  const serialized = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${escapeTaskXml(label)}</string>
<key>ProgramArguments</key><array>${program.map(arg => `<string>${escapeTaskXml(arg)}</string>`).join("")}</array>
<key>StartCalendarInterval</key><array>${minutes.map(at => `<dict><key>Minute</key><integer>${at}</integer></dict>`).join("")}</array>
<key>RunAtLoad</key><false/>
<key>ProcessType</key><string>Background</string>
<!-- ${OWNER_MARKER}:${identity.id} -->
</dict></plist>
`;
  return { identity, label, program, minutes, daily_at: hour * 60 + minute, definition_hash: definitionHash, serialized };
}

// ---- the Mac task ----------------------------------------------------------

function macTask(identity, options) {
  const home = resolve(options.home || homedir());
  const label = labelOf(identity);
  const domain = `gui/${options.uid ?? process.getuid()}`;
  const file = join(home, "Library", "LaunchAgents", `${label}.plist`);
  const launchctl = (...args) => (options.spawn ?? spawnSync)("/bin/launchctl", args,
    { encoding: "utf8", timeout: 30_000, env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } });
  const info = lstatSync(file, { throwIfNoEntry: false });
  const text = info?.isFile() && info.nlink === 1 ? readFileSync(file, "utf8") : null;
  return { file, label, domain, launchctl, service: `${domain}/${label}`, exists: Boolean(info), text,
    // Only a file that carries our own mark is ever changed.
    foreign: Boolean(info) && !text?.includes(`<!-- ${OWNER_MARKER}:${identity.id} -->`) };
}

export function removeMailRefreshSchedule(identity, options = {}) {
  try {
    if ((options.platform ?? process.platform) !== "darwin") return { state: "not_on_this_computer" };
    const task = macTask(identity, options);
    if (!task.exists) return { state: "absent" };
    if (task.foreign) return { state: "foreign" };
    task.launchctl("bootout", task.service);
    rmSync(task.file);
    return { state: "removed" };
  } catch { return { state: "failed" }; }
}

/** Put the task in place, repair it, or take it away. Runs after a scheduled daily and never throws. */
export function ensureMailRefreshSchedule(manifestPath, plan, options = {}) {
  let state;
  try { state = ensureTask(manifestPath, plan, options); } catch { state = "failed"; }
  try {
    clearMailRefreshWait(plan.identity, options);
    if (!["unchanged", "absent", "not_on_this_computer"].includes(state)) writeLog(plan.identity, `task ${state}`, options);
  } catch { /* The log is a help, never a condition. */ }
  return { state };
}

function ensureTask(manifestPath, plan, options) {
  if ((options.platform ?? process.platform) !== "darwin") return "not_on_this_computer";
  const m = JSON.parse(readFileSync(manifestPath, "utf8"));
  const dailyReadsGmail = plan.sources.some(source => source.run_key === "gmail" && source.class === "machine-pull" &&
    source.owner === "daily-task" && source.selection !== "held");
  if (!dailyReadsGmail || switchedOff(m, manifestPath, options.on)) return removeMailRefreshSchedule(plan.identity, options).state;
  const wanted = buildMailRefreshTask(m, manifestPath, options);
  const task = macTask(wanted.identity, options);
  if (task.foreign) return "foreign";
  const disabled = task.launchctl("print-disabled", task.domain);
  if (disabled?.status !== 0) return "unknown";
  // macOS through 26 prints "=> true" for a disabled service; macOS 27 prints "=> disabled".
  if (new RegExp(`"?${task.label.replaceAll(".", "\\.")}"?\\s*=>\\s*(?:true|disabled)\\b`, "u").test(disabled.stdout)) return "disabled";
  const live = task.launchctl("print", task.service);
  if (live?.status === 0 && task.text === wanted.serialized) return "unchanged";
  if (live?.status === 0) {
    // Stopping a run would leave the Brain locked. The next daily tries again.
    if (/^\s*state = running\s*$/mu.test(live.stdout)) return "running";
    task.launchctl("bootout", task.service);
  }
  mkdirSync(dirname(task.file), { recursive: true, mode: 0o700 });
  const staged = `${task.file}.tmp-${process.pid}`;
  writeFileSync(staged, wanted.serialized, { mode: 0o600 });
  renameSync(staged, task.file);
  task.launchctl("bootstrap", task.domain, task.file);
  return task.launchctl("print", task.service)?.status === 0 ? "installed" : "not_loaded";
}

// ---- local notes: one line per run, and when to try again after a failure ---

function noteFiles(identity, options) {
  const directory = join(resolve(options.home || homedir()), ".brain", "mail-refresh");
  return { directory, log: join(directory, `${identity.id}.log`), wait: join(directory, `${identity.id}.json`) };
}

function writeLog(identity, line, options) {
  const { directory, log } = noteFiles(identity, options);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if ((lstatSync(log, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT_BYTES) renameSync(log, `${log}.1`);
  appendFileSync(log, `${new Date((options.now ?? Date.now)()).toISOString()} ${line}\n`, { mode: 0o600 });
}

export function clearMailRefreshWait(identity, options = {}) {
  rmSync(noteFiles(identity, options).wait, { force: true });
}

function readWait(identity, options) {
  try { return JSON.parse(readFileSync(noteFiles(identity, options).wait, "utf8")); } catch { return { failures: 0, not_before: 0 }; }
}

function waitLonger(identity, startedAt, options) {
  const failures = readWait(identity, options).failures + 1;
  // 30 minutes, then 1, 2, 4 ... up to 24 hours. Two minutes less, so the
  // start that is due at that time is not turned away by a few seconds.
  const delay = Math.min(24 * 60, 30 * 2 ** (failures - 1)) * MINUTE - 2 * MINUTE;
  const { directory, wait } = noteFiles(identity, options);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(wait, JSON.stringify({ failures, not_before: startedAt + delay }), { mode: 0o600 });
}

// ---- one run ---------------------------------------------------------------

/** Never throws. The result word and counts also go to the local log. */
export async function runMailRefresh(manifestPath, options = {}) {
  const now = options.now ?? Date.now;
  const startedAt = now();
  let identity;
  let outcome;
  try {
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    identity = identityOf(m, options);
    outcome = await refreshMail(m, resolve(manifestPath), identity, startedAt, { ...options, now });
  } catch { outcome = { result: "failed" }; }
  try {
    if (["failed", "slow_down"].includes(outcome.result)) waitLonger(identity, startedAt, options);
    if (["idle", "saved"].includes(outcome.result)) clearMailRefreshWait(identity, options);
    writeLog(identity, `${outcome.result} saved=${outcome.saved ?? 0} seconds=${Math.round((now() - startedAt) / 1000)}`, options);
  } catch { /* No readable settings, or no room for a note: nothing else to do. */ }
  return { status: "mail_refresh", ...outcome };
}

async function refreshMail(m, manifestPath, identity, startedAt, options) {
  const { now, expectedHash, sleep = ms => new Promise(done => setTimeout(done, ms)) } = options;
  const off = switchedOff(m, manifestPath, options.on);
  if (off) return { result: off };
  const task = buildMailRefreshTask(m, manifestPath, options);
  if (task.definition_hash !== expectedHash) return { result: "stale" };
  try {
    if ((options.readTransaction ?? readDailyRefreshUpdateTransaction)(identity, { ...options.lockOptions, home: options.home, manifestPath })) return { result: "update" };
  } catch { return { result: "update" }; }
  if (startedAt < readWait(identity, options).not_before) return { result: "waiting" };
  const clock = new Date(startedAt);
  const minute = clock.getHours() * 60 + clock.getMinutes() + clock.getSeconds() / 60;
  const untilDaily = (task.daily_at - minute + 1440) % 1440;
  if (untilDaily <= 12 || untilDaily >= 1438) return { result: "daily_soon" };
  // A start this late follows sleep or sign-in. A daily that woke at the same
  // moment takes the Brain first.
  if (Math.min(...task.minutes.map(at => (minute - at + 1440) % 60)) > 2) await sleep(90_000);

  let entered = false;
  try {
    // Loaded before the Brain is taken, so a quiet run holds it only for the one mailbox list.
    const brain = options.brainModule ?? await import("../brain.mjs");
    return await withBrainLifecycleLock({ ...options.lockOptions, manifestPath, operation: "ingest" }, async lease => {
      entered = true;
      const run = await brain.cmdIngestRemote(m, manifestPath, { from: "gmail" }, {
        recentOnly: true, dailyRecent: true, ingestDeadlineAt: now() + RUN_LIMIT_MS, deferGmailRemovals: true, allowPartialRefresh: true,
        // The same step-aside signal a typed Gmail import reads.
        lifecycleYieldRequested: () => lease.lock?.yieldRequested?.() === true,
        assertOwned: () => lease.assertOwned(),
      });
      if (run.recent_only) return { result: run.recent_only };
      return { saved: run.gmail_bodies_saved ?? (run.created + run.updated),
        result: run.gmail_quota_paused || run.cause ? "slow_down" : run.gmail_yielded_to_daily ? "stepped_aside"
          // A message that could not be saved waits for the daily. The log must not call that run "saved".
          : run.held_for_retry || run.gmail_review_count ? "held" : "saved" };
    });
  } catch (error) {
    if (!entered) return { result: error?.code === "brain_lifecycle_busy" ? "busy" : /^brain_lifecycle_/u.test(error?.code || "") ? "update" : "failed" };
    // Another Google reader on this computer has the shared sign-in. That is a busy Brain, not a failure.
    if (error?.message === GOOGLE_BUSY) return { result: "busy" };
    return { result: error?.sourceCause?.issue_code === "NETWORK_UNREACHABLE" ? "offline" : "failed" };
  }
}
