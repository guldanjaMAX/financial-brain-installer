/** The recovery job survives both a paused daily task and an interrupted npm.
 * It uses the existing schedule transaction as its only pending-work record. */
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withBrainLifecycleLockWait } from "./brain-lifecycle-lock.mjs";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, dailyRefreshUpdateTransactionPath, installDailyRefreshSchedule, readDailyRefreshUpdateTransaction } from "./daily-refresh-scheduler.mjs";
import { observeRepeatingTask, repeatWindowsTask } from "./windows-repeating-task.mjs";
import { recoverPrivateUpdateSchedule } from "./private-update-recovery.mjs";
import { recoverPrivateRuntime, saveRecoveryCode } from "./private-update-swap.mjs";
import { mayRunUpdateAgain } from "./patient-update-reads.mjs";
import { restrictWindowsDirectoryToCurrentUser } from "./current-user-file.mjs";

export function updateRecoveryIdentity(identity) {
  return { ...identity, id: `v1-${createHash("sha256").update(`update-recovery:${identity.id}`).digest("hex").slice(0, 32)}` };
}

function recoveryAdapter(options) {
  return options.adapter ?? createNativeDailyRefreshAdapter({ ...options, taskSpec: { observe: observeRepeatingTask } });
}

/** Register before disabling any importer. The executable's static closure is
 * outside the package directories npm and the atomic runtime swap can move. */
export function preparePendingUpdateRecovery(plan, options = {}) {
  if (!/^v1-[a-f0-9]{8,64}$/u.test(String(plan?.identity?.id))) throw new TypeError("a valid update recovery identity is required");
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const directory = join(resolve(home), ".brain", "update-recovery", plan.identity.id);
  let parent = resolve(home);
  for (const part of [".brain", "update-recovery", plan.identity.id]) {
    parent = join(parent, part);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const state = lstatSync(parent);
    if (!state.isDirectory() || state.isSymbolicLink() ||
        (process.platform !== "win32" && state.uid !== process.getuid())) throw new Error("the update recovery directory is unsafe");
    if (process.platform !== "win32") chmodSync(parent, 0o700);
  }
  if (process.platform === "win32") {
    (options.restrictDirectory ?? restrictWindowsDirectoryToCurrentUser)(directory, { environment: options.environment });
  }
  const code = mkdtempSync(join(directory, "code-"));
  saveRecoveryCode(code, [fileURLToPath(import.meta.url)]);
  // The Windows task starts this script before Node, so it needs the same safe
  // place. Without it the job ends silently while the package folder is away.
  const windowsHostPath = join(code, "operations", "daily-refresh-host.js");
  if (platform === "win32") copyFileSync(new URL("./daily-refresh-host.js", import.meta.url), windowsHostPath);
  const brainPath = options.brainPath || fileURLToPath(new URL("../brain.mjs", import.meta.url));
  // An older pending receipt can exist before this attempt adds its metadata.
  // Keep the verified updater locator in the registered entry as well, so a
  // kill in that adoption window does not resolve inside the small code copy.
  const context = { identity: plan.identity, home: resolve(home), platform, brainPath, triesAgain: true,
    ...(options.machineLockRoot ? { machineLockRoot: options.machineLockRoot } : {}) };
  const entry = join(code, "run.mjs");
  const recoveryPlan = { ...plan, identity: updateRecoveryIdentity(plan.identity), ready: true, enabled: true,
    cron: plan.cron || plan.snapshot?.definition?.cron || "0 9 * * *", timezone: plan.timezone || "UTC",
    max_runtime_minutes: 45, sources: [] };
  const native = { ...options, runnerPath: entry, brainPath, windowsHostPath, windowsCatchUp: false, macCatchUp: false };
  if (platform === "win32") {
    // Unlike RunAtLoad, a Windows logon trigger won't run at registration.
    // An independent trigger also survives a crash of the helper itself.
    const task = repeatWindowsTask(buildDailyRefreshDefinition(recoveryPlan, { ...native, includeOwnerLogon: true }), "PT10M");
    native.adapter = recoveryAdapter(native);
    native.buildScheduleDefinition = () => task;
    context.task = { hash: task.definition_hash, native: task.native_definition_hash };
  }
  writeFileSync(entry, 'import { runSavedUpdateRecovery } from "./operations/pending-update-recovery.mjs";\n' +
    `process.exitCode = await runSavedUpdateRecovery(process.argv[3], { ...${JSON.stringify({ ...context, entry })}, macHash: process.argv[5] });\n`,
  { mode: 0o600, flag: "wx" });
  const installed = installDailyRefreshSchedule(recoveryPlan, native);
  if (!installed.verified || !installed.enabled) throw new Error("the update recovery job did not read back enabled");
  return { kind: options.kind ?? "update", brain_path: native.brainPath, entry,
    ...(options.swapJournal ? { swap_journal: options.swapJournal } : {}) };
}

/** End the helper's rest and say whether it is really there to work: its own
 * job is registered and enabled, and its code still has work to do. Helpers from
 * before 0.4.84 start only once a day, so a new try needs a new one. A Mac can
 * keep the file of a job while the job is not loaded, or an older one still is. */
export function wakePendingUpdateRecovery(plan, recovery, options = {}) {
  try {
    const code = dirname(recovery.entry);
    if (existsSync(join(code, "done")) ||
        !readFileSync(recovery.entry, "utf8").includes("runSavedUpdateRecovery")) return false;
    rmSync(join(code, "stopped.txt"), { force: true });
    const saved = recoveryAdapter(options).read(updateRecoveryIdentity(plan.identity));
    return saved?.owned === true && saved.enabled === true &&
      saved.loaded !== false && saved.loaded_definition_matches !== false &&
      String(saved.definition?.serialized).includes(basename(code));
  } catch { return false; }
}

/** The owner starts an unfinished update again. Its helper must work again too. */
export function renewPendingUpdateRecovery(plan, recovery, { keep = false, ...options } = {}) {
  try {
    if (!wakePendingUpdateRecovery(plan, recovery, options)) {
      // The private package parent restores its files through the saved entry.
      return keep ? recovery : preparePendingUpdateRecovery(plan, { ...options, kind: recovery.kind, swapJournal: recovery.swap_journal });
    }
    // The Mac job runs only at its load and once a day. Let it watch this try.
    if (options.platform === "darwin") startPendingUpdateRecovery(plan, options);
  } catch { /* The update goes on. Without a helper the owner is told to start it again. */ }
  return recovery;
}

/** A busy update also asks for an immediate start. */
export function startPendingUpdateRecovery(plan, options = {}) {
  const adapter = recoveryAdapter(options);
  const identity = updateRecoveryIdentity(plan.identity);
  const saved = adapter.read(identity);
  if (saved?.owned !== true || saved.enabled !== true) return false;
  adapter.start(identity, { expected: saved });
  return true;
}

// Caller holds the canonical lifecycle lease through registration and retirement.
// A local receipt without its fence also needs review, even though it cannot
// authorize automatic update work.
export function assertNoUpdateRecovery(plan, options, assertOwned) {
  assertOwned();
  if (lstatSync(dailyRefreshUpdateTransactionPath(plan.identity, options), { throwIfNoEntry: false }) ||
      readDailyRefreshUpdateTransaction(plan, options)) {
    throw new Error("An update recovery record remains. Ask your installer to finish the update.");
  }
}

export function retireIdleUpdateRecovery(plan, options, assertOwned) {
  if (options.platform !== "darwin") throw new Error("Recovery retirement requires macOS.");
  return (options.adapter ?? createNativeDailyRefreshAdapter(options)).retireIdleRecovery(updateRecoveryIdentity(plan.identity), plan,
    () => assertNoUpdateRecovery(plan, options, assertOwned));
}

function privateCode(path) {
  if (!isAbsolute(path)) throw new Error("the saved update executable path is invalid");
  const state = lstatSync(path);
  if (!state.isFile() || state.isSymbolicLink() || state.nlink !== 1 ||
      (process.platform !== "win32" && state.uid !== process.getuid())) {
    throw new Error("the saved update executable is unsafe");
  }
  return path;
}

// A round that failed rests before the next one. The owner is told to look
// again in an hour, so the first rest leaves room for a second round in it.
// Each further rest doubles: up to an hour while the Brain was only out of
// reach, up to three hours when the update itself was refused. The Mac starts
// this helper only at sign-in and once a day, so there the rest stays short.
const REST_MS = 20 * 60_000;
const LONGEST_REST_MS = { passing: 60 * 60_000, refused: 3 * 60 * 60_000 };

function savedRest(stopped) {
  try {
    const [, at, rest, rounds] = /^(\d+) (\d+) (\d+)$/mu.exec(readFileSync(stopped, "utf8")).map(Number);
    return { at, rest: Math.min(rest, LONGEST_REST_MS.refused), rounds };
  } catch { return null; }
}

function rests(saved, now) {
  // After the clock was set back the saved time lies ahead. That is no rest.
  return saved !== null && now >= saved.at && now - saved.at < saved.rest;
}

function stillPending(manifestPath, options) {
  try {
    return (options.readTransaction ?? readDailyRefreshUpdateTransaction)(options.identity, {
      home: options.home ?? homedir(), platform: options.platform, manifestPath, machineLockRoot: options.machineLockRoot,
    }) !== null;
  } catch { return true; }
}

// A saved helper can outlive its registration. Never remove another update's
// task, even if its name and owner are the same.
export async function runSavedUpdateRecovery(manifestPath, options) {
  const stopped = join(dirname(options.entry), "stopped.txt");
  const done = join(dirname(options.entry), "done");
  const now = options.retryNow ?? Date.now;
  const last = savedRest(stopped);
  // A person may have finished the update meanwhile. Then only the cleanup is left.
  let status = !existsSync(done) && rests(last, now()) && stillPending(manifestPath, options) ? 1 : 0;
  if (!status && !existsSync(done)) {
    try {
      const result = await runPendingUpdateRecovery(manifestPath, options);
      if (result.deferred) return 0;
      // RunAtLoad may still be registered when the Mac helper itself
      // finished the update. Its next launch must not take an idle lease.
      writeFileSync(done, "", { mode: 0o600, flag: "wx" });
    } catch (error) {
      const line = "The update did not finish. This computer will try again by itself.";
      console.error(line);
      status = 1;
      const rounds = (last?.rounds ?? 0) + 1;
      const rest = options.task ? Math.min(REST_MS * 2 ** Math.min(rounds - 1, 10),
        LONGEST_REST_MS[mayRunUpdateAgain(error) ? "passing" : "refused"]) : REST_MS;
      try {
        writeFileSync(stopped + ".new", `${line}\n${now()} ${rest} ${rounds}\n`, { mode: 0o600 });
        renameSync(stopped + ".new", stopped);
      } catch { /* The next trigger is the only wait left. The job must stay. */ }
    }
  }
  if (!options.task) {
    if (!status && options.platform === "darwin" && options.macHash) {
      recoveryAdapter(options).retireFinishedRecovery(updateRecoveryIdentity(options.identity),
        options.entry, manifestPath, options.macHash);
    }
    return status;
  }
  // The job is the only thing that can finish an update nobody watches.
  if (status) return status;
  const adapter = recoveryAdapter(options);
  const identity = updateRecoveryIdentity(options.identity);
  const current = adapter.read(identity);
  if (!current?.owned || current.definition?.definition_hash !== options.task.hash ||
      current.definition.native_definition_hash !== options.task.native) return status;
  adapter.remove(identity, { expected: current });
  if (adapter.read(identity)?.exists) throw new Error("The saved task could not be checked.");
  return status;
}

// Waiting for the updater costs no update attempt. Once an update starts,
// the same retry count and time budget apply. The daily still tries once.
const CHECK_AGAIN_MS = 10 * 60_000;
const TRY_AGAIN_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000];
const LAST_TRY_STARTS_MS = 40 * 60_000;

/** A source lease never doubles as update authority. Recover first under the
 * canonical update lease, then re-plan/re-validate the daily run separately. */
export async function runPendingUpdateRecovery(manifestPath, options = {}) {
  const now = options.retryNow ?? Date.now;
  const started = now();
  let tried = 0, program;
  for (;;) {
    let entered = false;
    try {
      return await recoverPendingUpdateOnce(manifestPath, options,
        path => { program ??= { path, hash: programHash(path) }; }, () => { entered = true; });
    } catch (error) {
      const occupied = error?.code === "brain_lifecycle_busy" && !entered;
      if (!options.triesAgain || !mayRunUpdateAgain(error) ||
          (error?.code === "brain_lifecycle_busy" && entered)) throw error;
      // A Windows trigger gives the next check a fresh process and its full
      // hour. RunAtLoad is the only early Mac start, so wait outside the lease.
      if (occupied && !tried && options.task) return { recovered: false, deferred: true };
      const wait = occupied ? CHECK_AGAIN_MS : TRY_AGAIN_MS[tried++];
      const watching = occupied && !tried && options.entry && options.platform === "darwin";
      if (wait === undefined || (!watching && now() - started + wait > LAST_TRY_STARTS_MS)) throw error;
      await (options.retrySleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(wait);
      // This process keeps the program it loaded. After a person installed
      // another version meanwhile, its old commands must not run any more.
      if (program && programHash(program.path) !== program.hash) throw error;
    }
  }
}

function programHash(path) {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; }
}

async function recoverPendingUpdateOnce(manifestPath, options, loadsProgram, onEnter) {
  const home = options.home ?? homedir(), platform = options.platform ?? process.platform;
  const transactionOptions = { home, platform, manifestPath, machineLockRoot: options.machineLockRoot };
  if (!options.identity) throw new TypeError("the pending update identity is required");
  const readTransaction = options.readTransaction ?? readDailyRefreshUpdateTransaction;
  const detected = readTransaction(options.identity, transactionOptions);
  // A foreign user's fence or incomplete old receipt cannot authorize repair.
  // Ordinary daily admission below still sees that fence and defers all writes.
  // The registered entry can start before its live updater publishes the
  // receipt. Only that entry waits for publication under the same lease.
  if (detected ? !detected.snapshot || detected.shared_fence : !options.entry) return { recovered: false };
  const lockOptions = { home, platform, machineLockRoot: options.machineLockRoot,
    ...options.lifecycleLockOptions, manifestPath, operation: "update", recoverDeadHolder: true,
    waitMs: options.waitMs ?? 55_000, retryMs: 500 };
  let entered = false;
  const recover = async lease => {
    entered = true;
    onEnter();
    lease.assertOwned();
    const pending = readTransaction(options.identity, transactionOptions);
    if (!pending) return { recovered: false };
    if (options.entry && pending.recovery?.entry && options.entry !== pending.recovery.entry) return { recovered: false };
    if (!pending.snapshot || pending.shared_fence) throw new Error("the saved update lacks its local scheduler snapshot");
    const previousHash = pending.authorized_definition?.definition_hash ?? pending.snapshot.definition?.definition_hash;
    const recovery = pending.recovery;
    if (recovery?.kind === "private-package" && pending.remote_mutation_may_have_started === false) {
      // npm has not dispatched a remote update. Restore exact old executable
      // bytes (if a swap began), then the captured tasks, before lifting fences.
      if (recovery.swap_journal && existsSync(recovery.swap_journal)) {
        // The dead child persisted remote intent before every dispatch. Under
        // its reclaimed lease, an explicit false record proves local rollback
        // safe even if it died just after taking the executable handoff.
        await recoverPrivateRuntime(recovery.swap_journal, { lifecycleLease: lease, lifecycleLockOptions: lockOptions,
          platform, preDispatchTransaction: pending });
      }
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      await recoverPrivateUpdateSchedule(manifest, manifestPath, { HOME: home }, {
        home, platform, principal: options.identity.principal, ...options.scheduleOptions,
      }, lockOptions);
    } else {
      const brainPath = recovery?.brain_path ?? options.brainPath ?? fileURLToPath(new URL("../brain.mjs", import.meta.url));
      if (!options.brainModule) loadsProgram(privateCode(brainPath));
      const brain = options.brainModule ?? await import(pathToFileURL(brainPath));
      const updateOptions = options.updateOptions ?? {};
      await brain.cmdUpdate(manifestPath, { ...updateOptions, interactive: false,
        // Production imports still perform the installed owner's full update
        // checks. Explicit test adapters retain their existing orchestration.
        pendingUpdateRecovery: options.updateOptions === undefined,
        startsRecovery: options.triesAgain !== true,
        lifecycleLockHeld: true, assertOwned: () => lease.assertOwned(),
        installedManifestOptions: { home, ...updateOptions.installedManifestOptions },
        lifecycleLockOptions: lockOptions,
        dailyRefreshOptions: { home, platform, ...updateOptions.dailyRefreshOptions,
          schedulerOptions: { home, machineLockRoot: options.machineLockRoot, ...updateOptions.dailyRefreshOptions?.schedulerOptions } },
      });
    }
    lease.assertOwned();
    if (readTransaction(options.identity, transactionOptions)) {
      throw new Error("the saved update did not finish exact scheduler reconciliation");
    }
    return { recovered: true, previous_definition_hash: previousHash };
  };
  try {
    return await (options.withLock ?? withBrainLifecycleLockWait)(lockOptions, recover);
  } catch (error) {
    // RunAtLoad can see a transaction that clears while the updater still
    // holds the lease for finish checks. Never mask a failure inside recovery.
    if (options.scheduledDaily && !entered && error?.code === "brain_lifecycle_busy" &&
        readTransaction(options.identity, transactionOptions) === null) {
      return { recovered: false, deferred: true };
    }
    throw error;
  }
}
