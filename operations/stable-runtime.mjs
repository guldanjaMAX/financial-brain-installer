import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { localToolEnvironment } from "../doctor.mjs";
import { privateRuntimeInventory } from "./private-update-runtime.mjs";
import { publishDirectoryWithRetrySync, replaceFileWithRetrySync } from "./rename-retry.mjs";
import { readStableSelection, stableEntries, stableEntryPath } from "./stable-launcher.mjs";
import { withWindowsTaskMutationLock } from "./windows-task-contract.mjs";
import { createNativeDailyRefreshAdapter } from "./daily-refresh-scheduler.mjs";

const launcherSource = fileURLToPath(new URL("./stable-launcher.mjs", import.meta.url));
const productRoot = dirname(dirname(launcherSource));

export function stableLauncherBin({ platform = process.platform, environment = process.env, home } = {}) {
  if (platform !== "darwin" && platform !== "win32") return null;
  const ownerHome = home ?? (platform === "win32" ? environment.USERPROFILE : environment.HOME) ?? homedir();
  return isAbsolute(ownerHome) ? join(ownerHome, ".brain", "bin") : null;
}

export function findStableLauncher(options) {
  const bin = stableLauncherBin(options);
  if (!bin) return null;
  const launcher = join(bin, "brain.mjs");
  try {
    // Keep a previously migrated binding recognizable even if the pointer or
    // selected runtime later needs repair. Never fall back to a moving path.
    if (!lstatSync(bin).isDirectory() || !lstatSync(dirname(bin)).isDirectory()) return null;
    if (lstatSync(join(bin, "current-version.json"), { throwIfNoEntry: false })) return launcher;
    const prototype = readFileSync(launcherSource);
    const existing = lstatSync(launcher, { throwIfNoEntry: false });
    if (existing?.isFile() && existing.size === prototype.length && readFileSync(launcher).equals(prototype)) return launcher;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return null;
}

export function stableLauncherTarget(launcher, entry) {
  const bin = dirname(launcher);
  const selection = readStableSelection(bin);
  return selection ? stableEntryPath(bin, selection.current, entry) : null;
}

function requireOwnerDirectory(stat) {
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) {
    throw new Error("the Brain launcher needs an owner-controlled directory");
  }
}

function ensureDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  requireOwnerDirectory(lstatSync(path));
}

function publishFile(path, bytes, revalidate) {
  const staging = `${path}.${randomBytes(12).toString("hex")}.tmp`;
  try {
    writeFileSync(staging, bytes, { flag: "wx", mode: 0o600, flush: true });
    replaceFileWithRetrySync(staging, path, { revalidate });
    if (!readFileSync(path).equals(bytes)) throw new Error("the Brain launcher readback did not match");
  } finally {
    rmSync(staging, { force: true });
  }
}

function publishSelection(bin, before, after) {
  publishFile(join(bin, "current-version.json"), Buffer.from(`${JSON.stringify(after)}\n`), () => {
    if (JSON.stringify(readStableSelection(bin)) !== JSON.stringify(before)) {
      throw new Error("the Brain launcher changed during update");
    }
  });
}

function withSelectionLock(bin, task) {
  return withWindowsTaskMutationLock(dirname(dirname(bin)), { id: "stable-launcher" }, task, {
    busyMessage: "the Brain tools selection is already being changed",
  });
}

function inspectLauncher(launcher) {
  const source = readFileSync(launcherSource);
  const existing = lstatSync(launcher, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1 ||
      existing.size !== source.length || !readFileSync(launcher).equals(source))) {
    throw Object.assign(new Error("the Brain launcher path is already occupied by different tools"), {
      code: "STABLE_LAUNCHER_MISMATCH",
    });
  }
  return existing ? null : source;
}

function ensureLauncher(bin) {
  const launcher = join(bin, "brain.mjs");
  const source = inspectLauncher(launcher);
  if (source) {
    publishFile(launcher, source, () => {
      if (lstatSync(launcher, { throwIfNoEntry: false })) throw new Error("the Brain launcher path is already occupied");
    });
  }
  return launcher;
}

function checkedNode(args, { environment = process.env, nodePath = process.execPath } = {}) {
  return runLocalCheck(spawnSync, nodePath, args, {
    env: localToolEnvironment(environment, { BRAIN_NO_WRANGLER_LOGIN: "1" }),
    encoding: "utf8", windowsHide: true, timeout: LOCAL_CHECK_MS, maxBuffer: 16_384,
  });
}

function smokeRuntime(cli, version, options) {
  const result = checkedNode([cli, "--version"], options);
  if (result.status !== 0 || result.stdout.trim() !== version) throw new Error("the staged Brain tools did not start at the expected version");
}

// Both update delivery routes reach this with an installed npm package. Source
// checkouts are deliberately kept outside the owner launcher's version store.
function installedLauncherBin(runtimeRoot, options) {
  if (basename(runtimeRoot) !== "brain-installer" || basename(dirname(runtimeRoot)) !== "node_modules") return null;
  return stableLauncherBin(options);
}

export function checkStableRuntimeLauncher({ runtimeRoot = productRoot, ...options } = {}) {
  const bin = installedLauncherBin(runtimeRoot, options);
  if (!bin) return "not_applicable";
  for (const path of [dirname(bin), bin]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return "absent";
    requireOwnerDirectory(stat);
  }
  return inspectLauncher(join(bin, "brain.mjs")) ? "absent" : "match";
}

function storeRelease(bin, runtimeRoot, expectedRevision) {
  const source = realpathSync(runtimeRoot);
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (pkg.name !== "brain-installer" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(pkg.version)) {
    throw new Error("the staged Brain package identity is invalid");
  }
  const inventory = privateRuntimeInventory(source);
  const revision = `${pkg.version}-${createHash("sha256").update(inventory).digest("hex")}`;
  if (expectedRevision && revision !== expectedRevision) throw new Error("the previous Brain tools do not match the reviewed release");
  const releases = join(bin, "releases");
  const target = join(releases, revision);
  // Power that goes out right after the copy can leave empty files in it.
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing) requireOwnerDirectory(existing);
  const damaged = existing && privateRuntimeInventory(target) !== inventory;
  if (damaged || !existing) {
    const staging = mkdtempSync(join(releases, ".stage-"));
    try {
      cpSync(source, staging, { recursive: true, verbatimSymlinks: true });
      if (privateRuntimeInventory(staging) !== inventory) throw new Error("the copied Brain tools did not match the installed package");
      if (damaged) {
        withSelectionLock(bin, () => {
          const current = lstatSync(target);
          requireOwnerDirectory(current);
          if (privateRuntimeInventory(target) === inventory) return;
          if (current.dev !== existing.dev || current.ino !== existing.ino) {
            throw new Error("the Brain launcher changed during update");
          }
          const retained = `${target}.damaged-${randomBytes(6).toString("hex")}`;
          publishDirectoryWithRetrySync(target, retained);
          try { publishDirectoryWithRetrySync(staging, target); }
          catch (error) {
            if (!lstatSync(target, { throwIfNoEntry: false })) publishDirectoryWithRetrySync(retained, target);
            throw error;
          }
        });
      } else {
        try { publishDirectoryWithRetrySync(staging, target); }
        catch (error) { if (!lstatSync(target, { throwIfNoEntry: false })) throw error; }
      }
    } finally {
      rmSync(staging, { force: true, recursive: true });
    }
  }
  if (privateRuntimeInventory(target) !== inventory) throw new Error("the stored Brain tools did not match the installed package");
  return { revision, pkg };
}

export function activateStableRuntime({ runtimeRoot = productRoot, initializeOnly = false, stageOnly = false, rollbackPackage, ...options } = {}) {
  const bin = installedLauncherBin(runtimeRoot, options);
  if (!bin) return null;
  for (const dir of [dirname(bin), bin, join(bin, "releases")]) ensureDirectory(dir);
  const before = readStableSelection(bin);
  if (initializeOnly && before) return withSelectionLock(bin, () => ensureLauncher(bin));
  // The first activation can have a directly packaged predecessor. Verify
  // its entire tree before copying it. Nothing in that tree runs here.
  const prior = !before && rollbackPackage && process.platform === "win32"
    ? storeRelease(bin, rollbackPackage, "0.4.80-2e751b0c049870c01e9ed415f24e9277188915c8c26dc772e1f907726b1dfe96").revision
    : null;
  const { revision, pkg } = storeRelease(bin, runtimeRoot);
  const cli = stableEntryPath(bin, revision, "cli");
  for (const entry of Object.keys(stableEntries).filter(entry => entry !== "cli")) {
    if (checkedNode(["--check", stableEntryPath(bin, revision, entry)], options).status !== 0) {
      throw new Error("a staged Brain entry could not be parsed");
    }
  }
  smokeRuntime(cli, pkg.version, options);
  // The checked copy waits beside the selected one. Nothing starts it yet.
  if (stageOnly) return null;
  return withSelectionLock(bin, () => {
    const selected = readStableSelection(bin);
    if (selected?.current === revision) return ensureLauncher(bin);
    const launcher = ensureLauncher(bin);
    publishSelection(bin, before, { current: revision, previous: before?.current ?? prior });
    return launcher;
  });
}

// Local executable rollback only. The existing update recovery flow owns all
// remote state and scheduler fences. Retained bytes must still match their pin.
export function rollbackStableRuntime(bin, before = readStableSelection(bin), { platform = process.platform, adapter } = {}) {
  if (!before?.previous) throw new Error("there is no previous Brain launcher version");
  const cli = stableEntryPath(bin, before.previous, "cli");
  const [version, digest] = before.previous.split("-");
  if (createHash("sha256").update(privateRuntimeInventory(dirname(cli))).digest("hex") !== digest) {
    throw new Error("the previous Brain tools no longer match their recorded identity");
  }
  smokeRuntime(cli, version);
  withSelectionLock(bin, () => {
    if (platform === "win32") {
      const operations = join(dirname(cli), "operations");
      const isFile = name => lstatSync(join(operations, name), { throwIfNoEntry: false })?.isFile() === true;
      const keepHost = isFile("daily-refresh-host.js");
      // An older version cannot read a task that starts again on the same day.
      const contract = "windows-task-contract.mjs";
      const readsTask = !isFile(contract) || readFileSync(join(operations, contract), "utf8").includes("DAILY_CATCHUP_REPETITION");
      if (!keepHost || !readsTask) {
        (adapter ?? createNativeDailyRefreshAdapter({ platform, home: dirname(dirname(bin)) }))
          .prepareLegacyDailyRollback(join(bin, "brain.mjs"), ...(keepHost ? [{ keepHost }] : []));
      }
    }
    publishSelection(bin, before, { current: before.previous, previous: before.current });
  });
}
