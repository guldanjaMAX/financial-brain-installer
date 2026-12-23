/** The recovery job survives both a paused daily task and an interrupted npm.
 * It uses the existing schedule transaction as its only pending-work record. */
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withBrainLifecycleLockWait } from "./brain-lifecycle-lock.mjs";
import { createNativeDailyRefreshAdapter, dailyRefreshUpdateTransactionPath, installDailyRefreshSchedule, readDailyRefreshUpdateTransaction } from "./daily-refresh-scheduler.mjs";
import { recoverPrivateUpdateSchedule } from "./private-update-recovery.mjs";
import { recoverPrivateRuntime, saveRecoveryCode } from "./private-update-swap.mjs";
import { restrictWindowsDirectoryToCurrentUser } from "./current-user-file.mjs";

export function updateRecoveryIdentity(identity) {
  return { ...identity, id: `v1-${createHash("sha256").update(`update-recovery:${identity.id}`).digest("hex").slice(0, 32)}` };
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
  const context = { identity: plan.identity, home: resolve(home), platform, brainPath,
    ...(options.machineLockRoot ? { machineLockRoot: options.machineLockRoot } : {}) };
  const entry = join(code, "run.mjs");
  writeFileSync(entry, 'import { runPendingUpdateRecovery } from "./operations/pending-update-recovery.mjs";\n' +
    `try { await runPendingUpdateRecovery(process.argv[3], ${JSON.stringify(context)}); }\n` +
    'catch { console.error("The saved update will retry automatically at the next scheduled run."); process.exitCode = 1; }\n',
  { mode: 0o600, flag: "wx" });
  const recoveryPlan = { ...plan, identity: updateRecoveryIdentity(plan.identity), ready: true, enabled: true,
    cron: plan.cron || plan.snapshot?.definition?.cron || "0 9 * * *", timezone: plan.timezone || "UTC",
    max_runtime_minutes: 45, sources: [] };
  const native = { ...options, runnerPath: entry, brainPath, windowsHostPath };
  const installed = installDailyRefreshSchedule(recoveryPlan, native);
  if (!installed.verified || !installed.enabled) throw new Error("the update recovery job did not read back enabled");
  return { kind: options.kind ?? "update", brain_path: native.brainPath, entry,
    ...(options.swapJournal ? { swap_journal: options.swapJournal } : {}) };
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

/** A source lease never doubles as update authority. Recover first under the
 * canonical update lease, then re-plan/re-validate the daily run separately. */
export async function runPendingUpdateRecovery(manifestPath, options = {}) {
  const home = options.home ?? homedir(), platform = options.platform ?? process.platform;
  const transactionOptions = { home, platform, manifestPath, machineLockRoot: options.machineLockRoot };
  if (!options.identity) throw new TypeError("the pending update identity is required");
  const readTransaction = options.readTransaction ?? readDailyRefreshUpdateTransaction;
  const detected = readTransaction(options.identity, transactionOptions);
  // A foreign user's fence or incomplete old receipt cannot authorize repair.
  // Ordinary daily admission below still sees that fence and defers all writes.
  if (!detected || !detected.snapshot || detected.shared_fence) return { recovered: false };
  const lockOptions = { home, platform, machineLockRoot: options.machineLockRoot,
    ...options.lifecycleLockOptions, manifestPath, operation: "update", recoverDeadHolder: true,
    waitMs: options.waitMs ?? 55_000, retryMs: 500 };
  let entered = false;
  const recover = async lease => {
    entered = true;
    lease.assertOwned();
    const pending = readTransaction(options.identity, transactionOptions);
    if (!pending) return { recovered: false };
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
      const brain = options.brainModule ?? await import(pathToFileURL(privateCode(brainPath)));
      const updateOptions = options.updateOptions ?? {};
      await brain.cmdUpdate(manifestPath, { ...updateOptions, interactive: false,
        // Production imports still perform the installed owner's full update
        // checks. Explicit test adapters retain their existing orchestration.
        pendingUpdateRecovery: options.updateOptions === undefined,
        lifecycleLockHeld: true, assertOwned: () => lease.assertOwned(),
        installedManifestOptions: { home, ...updateOptions.installedManifestOptions },
        lifecycleLockOptions: lockOptions,
        dailyRefreshOptions: { home, platform, ...updateOptions.dailyRefreshOptions,
          schedulerOptions: { home, machineLockRoot: options.machineLockRoot, ...updateOptions.dailyRefreshOptions?.schedulerOptions } },
      });
    }
    lease.assertOwned();
    if (readDailyRefreshUpdateTransaction(options.identity, transactionOptions)) {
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
