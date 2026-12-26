/** New Gmail between daily runs: one small task per Brain, every half hour.
 *
 * It runs only the newest-first Gmail pass that the daily already runs first,
 * then reads older attachments in what is left of its five minutes. The daily
 * keeps the history position, deletions and every check. This run gives way to
 * anything else that wants the Brain, and it never fails loudly.
 *
 * On every computer the scheduled daily gives its own left-over minutes to
 * older attachments too (readFilesAfterDaily). */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { withBrainLifecycleLock } from "./brain-lifecycle-lock.mjs";
import { dailyRefreshIdentity, dailyRefreshPrincipal } from "./daily-refresh-plan.mjs";
import { buildDailyRefreshDefinition, escapeTaskXml, readDailyRefreshUpdateTransaction } from "./daily-refresh-scheduler.mjs";
import { buildWindowsMailTask, reconcileWindowsMailTask } from "./windows-mail-refresh.mjs";

/** Set to false to turn this off for every owner: each next daily removes its task. */
export const MAIL_REFRESH_ON = true;
const OWNER_MARKER = "financial-brain-mail-refresh-v1";
const MINUTE = 60_000;
const RUN_LIMIT_MS = 5 * MINUTE;
const NEW_MAIL_MS = 30 * MINUTE;
const LOG_LIMIT_BYTES = 128 * 1024; // and one older file of the same size
// The fixed sentence brain.mjs gives when the Gmail or shared Google lease is held (operations/source-ingest-lock.mjs).
const GOOGLE_BUSY = "Gmail ingest is already running on this computer. Wait for it to finish, then re-run the same command.";

const labelOf = identity => `com.financialbrain.mail.${identity.id}`;
const platformOf = options => options.platform ?? (Number.isInteger(options.uid) ? "darwin" : process.platform);
const identityOf = (m, options) => dailyRefreshIdentity(m, dailyRefreshPrincipal({ ...options, platform: platformOf(options) }));
const windowsOwner = identity => /^sid:S-1-\d+(?:-\d+)+$/u.test(identity?.principal);
const dailyReadsGmail = plan => plan.sources.some(source => source.run_key === "gmail" && source.class === "machine-pull" &&
  source.owner === "daily-task" && source.selection !== "held");

/** Why this Brain should have no mail runs, or null. */
function switchedOff(m, manifestPath, on = MAIL_REFRESH_ON) {
  if (!on || existsSync(join(dirname(resolve(manifestPath)), ".brain-mail-refresh-off"))) return "off";
  if (m.operations?.daily_refresh?.enabled === false) return "daily_off";
  if (m.corpora?.gmail?.enabled !== true) return "no_gmail";
  // A prior timer and spare daily time must both honor the current selection.
  const selection = m.operations?.daily_refresh?.sources;
  if (selection !== undefined && selection?.gmail?.state !== "selected") return "held";
  return m.operations?.cloud_google_enabled === true ? "cloud" : null;
}

export function buildMailRefreshTask(m, manifestPath, options = {}) {
  const identity = identityOf(m, options);
  const path = resolve(manifestPath);
  if (platformOf(options) === "win32") return buildWindowsMailTask(identity, path, m.operations?.daily_refresh?.cron ?? "0 9 * * *", options);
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
    if (platformOf(options) === "win32" && windowsOwner(identity)) return { state: reconcileWindowsMailTask(identity, null, options) };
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
  const windows = platformOf(options) === "win32" && windowsOwner(plan.identity);
  if (!windows && platformOf(options) !== "darwin") return "not_on_this_computer";
  const m = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!dailyReadsGmail(plan) || switchedOff(m, manifestPath, options.on)) return removeMailRefreshSchedule(plan.identity, options).state;
  const wanted = buildMailRefreshTask(m, manifestPath, options);
  if (windows) return wanted.identity.id === plan.identity.id ? reconcileWindowsMailTask(plan.identity, wanted, options) : "foreign";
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
    writeLog(identity, `${outcome.result} saved=${outcome.saved ?? 0}${outcome.older_files ? ` older_files=${outcome.older_files}` : ""} ` +
      (outcome.gmail_older_waiting ? `older_waiting=${outcome.gmail_older_waiting} ` : "") +
      (outcome.held_for_retry ? `held_for_retry=${outcome.held_for_retry} ` : "") +
      (outcome.gmail_review_count ? `in_review=${outcome.gmail_review_count} ` : "") +
      `seconds=${Math.round((now() - startedAt) / 1000)}`, options);
  } catch { /* No readable settings, or no room for a note: nothing else to do. */ }
  return { status: "mail_refresh", ...outcome };
}

/** What every Gmail run here gets: its end, and the same step-aside signal a typed Gmail import reads. */
const gmailTurn = (lease, ingestDeadlineAt) => ({ ingestDeadlineAt,
  lifecycleYieldRequested: () => lease.lock?.yieldRequested?.() === true,
  assertOwned: () => lease.assertOwned() });

/** The newest-first pass: it saves new mail and its files, and nothing else. */
const readNewMail = (brain, m, manifestPath, turn) => brain.cmdIngestRemote(m, manifestPath, { from: "gmail" }, {
  recentOnly: true, dailyRecent: true, deferGmailRemovals: true, allowPartialRefresh: true, ...turn });

// Match the two local clock minutes used by Task Scheduler. A ten-minute
// daily followed by attachment work must not restart the half-hour clock.
function nextMailSlot(m, time) {
  const at = new Date(time);
  const offset = Number.parseInt(m.operations?.daily_refresh?.cron ?? "0", 10) + 15;
  const minutes = (offset - at.getMinutes() + 60) % 30 || 30;
  return time + minutes * MINUTE - at.getSeconds() * 1000 - at.getMilliseconds();
}

/** The timer yields to a running daily. Between resumable source windows
 * the daily itself can use its lease and quota for the missed newest pass.
 * Never run two readers at once or extend a source's share of the daily. */
export function checkMailDuringDaily(run, m, path, plan, { brain, gmailQuota, now, settings }) {
  const gmail = plan.sources.find(source => source.run_key === "gmail");
  if (!dailyReadsGmail(plan) || gmail?.status !== "ready" || switchedOff(m, path, settings.on)) return run;
  let due = nextMailSlot(m, now());
  const check = async lease => {
    const started = now();
    // A reader can stop just short of its deadline to save its checkpoint.
    if (started < due - MINUTE || lease.deadlineAt <= started) return;
    due = nextMailSlot(m, Math.max(due, started));
    lease.assertOwned();
    try {
      if (!lease.canRetry(gmail) || switchedOff(m, path, settings.on) ||
          started < readWait(plan.identity, settings).not_before) return;
      const recent = await readNewMail(brain, m, path, { ...gmailTurn(lease, Math.min(lease.deadlineAt, started + RUN_LIMIT_MS)),
        gmailQuota, mailCheckStartedAt: started });
      if (recent.gmail_quota_paused || recent.cause) due = Infinity;
    } catch { due = Infinity; } // The daily still owns its normal source checks.
    lease.assertOwned();
  };
  return async (source, lease) => {
    await check(lease);
    const resumable = source.run_key === "gmail" || source.run_key === "google_drive";
    const result = await run(source, resumable ? { ...lease, deadlineAt: Math.min(due, lease.deadlineAt) } : lease);
    if (source.run_key === "gmail" && (result?.gmail_quota_paused || result?.cause || result?.failed ||
        result?.unavailable || result?.entries?.some(entry => entry.cause || entry.status === "failed"))) due = Infinity;
    await check(lease);
    return result;
  };
}

/** Older attachments, as long as the list that a daily began is unfinished.
 * What stops this pass says nothing about new mail, so it never counts as a
 * failed run: the next turn goes on where this one saved its place. */
async function readOlderFiles(brain, m, manifestPath, turn, now) {
  try {
    if (turn.ingestDeadlineAt - now() < MINUTE || turn.lifecycleYieldRequested()) return 0;
    const { readGmailCounts } = await import("../help-evidence.mjs");
    const counts = readGmailCounts(join(dirname(manifestPath), ".brain-ingest-gmail.json"));
    if (!counts?.older && !counts?.gmail_attachments.waiting) return 0;
    const run = await brain.cmdIngestRemote(m, manifestPath, { from: "gmail", "attachments-only": true }, turn);
    return run.created + run.updated;
  } catch { return 0; }
}

/** The minutes a scheduled daily has left over go to older attachments. The
 * daily is finished and reported by now, and has let go of the Brain: this pass
 * takes its own turn, ends when the daily's time is over, and never throws. An
 * owner can give the daily hours: new mail still comes in every half hour. */
export async function readFilesAfterDaily(manifestPath, daily, options = {}) {
  const now = options.now ?? Date.now;
  try {
    if (daily?.kind !== "daily_refresh" || daily.duplicate ||
        ["brain_lifecycle_busy", "daily_lock_pid_reused", "update_recovery_required", "daily_clock_rewind"].includes(daily.reason_code)) return 0;
    // A mailbox that needs a new sign-in, or that wants a pause, is left alone.
    if (daily.sources.some(source => source.source === "gmail" && (source.issue_code || source.cause || source.status === "failed" ||
        ["source_progress_provider_cooldown", "source_progress_authorization"].includes(source.reason_code)))) return 0;
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (switchedOff(m, manifestPath, options.on)) return 0;
    const path = resolve(manifestPath);
    const until = Date.parse(daily.started_at) + (m.operations?.daily_refresh?.max_runtime_minutes ?? 45) * MINUTE;
    if (!(until - now() >= 2 * MINUTE)) return 0;
    const brain = options.brainModule ?? await import("../brain.mjs");
    return await withBrainLifecycleLock({ ...options.lockOptions, manifestPath: path, operation: "ingest" }, async lease => {
      let files = 0, end;
      do {
        // Trouble with this one check waits for the next one, or for the next daily.
        if (end) await readNewMail(brain, m, path, gmailTurn(lease, Math.min(until, now() + RUN_LIMIT_MS))).catch(() => {});
        end = Math.min(until, platformOf(options) === "win32" ? nextMailSlot(m, Math.max(end ?? 0, now())) : now() + NEW_MAIL_MS);
        files += await readOlderFiles(brain, m, path, gmailTurn(lease, end), now);
      } while (now() >= end - MINUTE && until - now() >= 2 * MINUTE && lease.lock?.yieldRequested?.() !== true);
      return files;
    });
  } catch { return 0; }
}

async function refreshMail(m, manifestPath, identity, startedAt, options) {
  const { now, expectedHash, sleep = ms => new Promise(done => setTimeout(done, ms)) } = options;
  const off = switchedOff(m, manifestPath, options.on);
  if (off) return { result: off };
  const task = buildMailRefreshTask(m, manifestPath, options);
  if (task.definition_hash !== expectedHash) return { result: "stale" };
  const updating = () => {
    try {
      return (options.readTransaction ?? readDailyRefreshUpdateTransaction)(identity,
        { ...options.lockOptions, home: options.home, manifestPath });
    } catch { return true; }
  };
  if (updating()) return { result: "update" };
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
      // Sign-in and wake can race a change to the saved plan or an update.
      // Check again after the delay, while no other writer can start.
      if (platformOf(options) === "win32") {
        if (updating()) return { result: "update" };
        const current = JSON.parse(readFileSync(manifestPath, "utf8"));
        const offNow = switchedOff(current, manifestPath, options.on);
        if (offNow) return { result: offNow };
        if (JSON.stringify(current) !== JSON.stringify(m)) return { result: "stale" };
      }
      const turn = gmailTurn(lease, now() + RUN_LIMIT_MS);
      const run = await readNewMail(brain, m, manifestPath, { ...turn, mailCheckStartedAt: startedAt });
      const outcome = run.recent_only ? { result: run.recent_only } : { saved: run.gmail_bodies_saved ?? (run.created + run.updated),
        result: run.gmail_quota_paused || run.cause ? "slow_down" : run.gmail_yielded_to_daily ? "stepped_aside"
          // A message that could not be saved waits for the daily. The log must not call that run "saved".
          : (run.recent_held ?? (run.held_for_retry || run.gmail_review_count)) ? "held" : "saved" };
      // Report what this turn saved alongside the daily's outstanding work.
      if (run.gmail_older_waiting) outcome.gmail_older_waiting = run.gmail_older_waiting;
      if (run.held_for_retry) outcome.held_for_retry = run.held_for_retry;
      if (run.gmail_review_count) outcome.gmail_review_count = run.gmail_review_count;
      if (!run.bodies_only && ["idle", "saved"].includes(outcome.result)) outcome.older_files = await readOlderFiles(brain, m, manifestPath, turn, now);
      return outcome;
    });
  } catch (error) {
    if (!entered) return { result: error?.code === "brain_lifecycle_busy" ? "busy" : /^brain_lifecycle_/u.test(error?.code || "") ? "update" : "failed" };
    // Another Google reader on this computer has the shared sign-in. That is a busy Brain, not a failure.
    if (error?.message === GOOGLE_BUSY) return { result: "busy" };
    return { result: error?.sourceCause?.issue_code === "NETWORK_UNREACHABLE" ? "offline" : "failed" };
  }
}
