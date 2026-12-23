import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { withBrainLifecycleLockWait } from "./brain-lifecycle-lock.mjs";
import { clearDailyRefreshUpdateTransaction, readDailyRefreshUpdateTransaction } from "./daily-refresh-scheduler.mjs";
import { dailyRefreshIdentity, dailyRefreshPrincipal } from "./daily-refresh-plan.mjs";
import { installerDigest, parseFrame } from "./installer-session.mjs";
import { readStableSelection, stableReleasePath } from "./stable-launcher.mjs";
import { activateStableRuntime, checkStableRuntimeLauncher } from "./stable-runtime.mjs";
import { secureWindowsUpgradeBookmarkPath } from "./upgrade-bookmark.mjs";
import { withWindowsTaskMutationLock } from "./windows-task-contract.mjs";
import { verifyWindowsPublicUpdateShadows } from "./windows-update-shadow.mjs";
import { checkBase, checkIdle, checkLogs, checkPointer, checkReceipts, checkVersion, exists, locations,
  nativeOwner, physical, read, readGrant, record, requireProof, sha, treeDigest, verifiedArchive } from "./setup-first-proof.mjs";

const idOf = path => {
  const stat = lstatSync(physical(path), { bigint: true });
  return sha([stat.dev, stat.ino, stat.birthtimeNs].join("/"));
};
const mcp = root => join(root, "components", "brain-mcp.mjs");
const write = (path, bytes) => writeFileSync(path, bytes, { flag: "wx", flush: true, mode: 0o600 });
const sourceScope = m => installerDigest({ corpora: m.corpora ?? {}, daily: m.operations?.daily_refresh });
const owner = (paths, settings) => (settings.deps.setupOwner ?? nativeOwner)(paths, settings);

function snapshots(paths, settings) {
  const { home, run, bin, state } = paths;
  const files = [join(home, ".claude.json"), join(settings.environment.APPDATA, "Claude", "claude_desktop_config.json"),
    join(run, ".mcp.json"), join(run, "CLAUDE.md"), join(run, "AGENTS.md"), join(bin, "brain.mjs"),
    join(bin, "current-version.json"), ...["brain", "brain.cmd", "brain.ps1"].map(n => join(dirname(state), n)),
    paths.manifest, paths.pointer];
  const images = files.map(path => {
    if (!exists(path)) return null;
    const bytes = read(path, 8 * 1024 * 1024);
    if (path.endsWith(".json")) parseFrame(bytes);
    return bytes;
  });
  // Keep the original owner, group and DACL with the private before-images.
  // The public evidence and journal contain only a digest of these descriptors.
  const present = files.filter((_, i) => images[i]);
  const script = "$ErrorActionPreference='Stop'\n" +
    "foreach ($path in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) { " +
    "[Console]::WriteLine([IO.File]::GetAccessControl($path).GetSecurityDescriptorSddlForm('Owner,Group,Access')) }";
  const { SystemRoot } = settings.environment;
  const result = runLocalCheck(spawnSync, join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      input: JSON.stringify(present), env: { SystemRoot }, timeout: LOCAL_CHECK_MS, windowsHide: true });
  requireProof(result.status === 0 && result.stdout.toString().trim().split(/\r?\n/u).length === present.length, "snapshot_acl");
  images.push(result.stdout);
  return images;
}

function checkShadows(paths) {
  verifyWindowsPublicUpdateShadows({ args: [mcp(paths.root)] }, [], { localAppData: paths.local });
}

function attempt(paths) {
  if (!exists(paths.attempts)) return null;
  const entries = readdirSync(physical(paths.attempts));
  requireProof(entries.length === 1 && /^[a-f0-9]{32}$/u.test(entries[0]), "journal");
  const directory = physical(join(paths.attempts, entries[0]));
  const file = join(directory, "journal.json"), saved = record(file);
  requireProof(saved.schema === 1 && saved.id === entries[0] && saved.path === sha(paths.manifest) &&
    saved.prefix === sha(paths.prefix) && saved.stage === sha(join(directory, "stage")), "journal");
  return { directory, file, saved };
}

function publish(a, phase, fields = {}) {
  const previous = JSON.stringify(a.saved);
  const next = { ...a.saved, ...fields, phase };
  const bytes = Buffer.from(JSON.stringify(next));
  const temp = join(a.directory, randomBytes(16).toString("hex") + ".tmp");
  write(temp, bytes);
  if (a.saved.phase) {
    requireProof(read(a.file).toString() === previous, "journal_changed");
    renameSync(temp, a.file);
  } else {
    requireProof(!exists(a.file), "journal_race");
    renameSync(temp, a.file);
  }
  requireProof(read(a.file).equals(bytes), "journal_readback");
  a.saved = next;
}

function verifyPrefix(paths, saved) {
  requireProof(idOf(paths.prefix) === saved.claim && treeDigest(paths.root) === saved.release.runtime &&
    read(join(paths.prefix, ".brain-package-sha256")).toString() === saved.release.sha256, "target_changed");
  requireProof(readdirSync(join(paths.prefix, "node_modules")).join() === "brain-installer" &&
    readdirSync(paths.prefix).every(name => [".brain-package-sha256", "node_modules", saved.checkpoint].includes(name)),
  "foreign_prefix");
}

function selection(paths, release, settings) {
  const selected = readStableSelection(paths.bin);
  const file = join(paths.bin, "current-version.json");
  requireProof(selected?.current.startsWith(release.version + "-") && selected.previous === null &&
    checkStableRuntimeLauncher({ ...settings, runtimeRoot: paths.root }) === "match" &&
    treeDigest(stableReleasePath(paths.bin, selected.current)) === release.runtime, "selection");
  checkVersion(join(paths.bin, "brain.mjs"), release.version, settings);
  return sha(read(file));
}

export function committedSetup(pin, runtime, settings) {
  const paths = locations(settings, pin.manifest.brain.version);
  const saved = attempt(paths)?.saved;
  requireProof(saved?.phase === "complete" && saved.updated === pin.fingerprint &&
    runtime === mcp(paths.root) && saved.pointer === checkPointer(pin, paths, settings) &&
    saved.owner === owner(paths, settings) && saved.scope === sourceScope(pin.manifest), "completion");
  const grant = readGrant(paths, settings.deps, pin.manifest.brain.version, true);
  requireProof(saved.grant === installerDigest(grant) && saved.owner === grant.principal &&
    installerDigest(saved.release) === installerDigest(grant.release) &&
    checkReceipts(pin, grant, settings.deps.readFolderId) === saved.receipts, "completion_binding");
  verifyPrefix(paths, saved);
  checkShadows(paths);
  const selected = record(join(paths.bin, "current-version.json"));
  requireProof(Object.keys(selected).length === 2 && selected.previous === null, "selection");
  requireProof(selection(paths, saved.release, settings) === saved.selection &&
    sha(read(join(paths.prefix, saved.checkpoint))) === saved.checkpointHash, "completion_readback");
  return { layout: "npm Windows", root: paths.root, prefix: paths.prefix, committed: true };
}

// This value is diagnostic only. Apply calls the entire compatibility reader
// again, including the common Worker, ledger, native task and assistant checks.
export async function inspectSetupFirst(pin, runtime, settings, evidence, explicit) {
  const { deps, platform, environment, home, lease, claim } = settings;
  requireProof(platform === "win32" && process.platform === "win32" && process.arch === "x64" &&
    environment.USERPROFILE === home && environment.LOCALAPPDATA === join(home, "AppData", "Local"), "machine");
  const paths = locations(settings, deps.version);
  const pointer = checkPointer(pin, paths, settings, explicit);
  requireProof(evidence.receipts.setup_finished === false && pin.manifest.brain.version === "0.4.36" &&
    evidence.credential_store === "dpapi_current_user" && pin.manifest.operations?.daily_refresh?.enabled === true,
  "installation");
  checkIdle(paths, settings, lease);
  checkShadows(paths);
  if (claim) {
    requireProof(attempt(paths)?.saved.id === claim.id, "claim");
    verifyPrefix(paths, claim);
  } else requireProof(!exists(paths.attempts) && !exists(paths.prefix), "existing_target");
  const grant = readGrant(paths, deps, deps.version);
  checkLogs(paths, settings, grant);
  requireProof(owner(paths, settings) === grant.principal && grant.principal === evidence.native_principal &&
    pin.fingerprint === grant.manifest, "grant_binding");
  const receipts = checkReceipts(pin, grant, deps.readFolderId);
  const scope = sourceScope(pin.manifest);
  requireProof(grant.scope === scope && grant.ownership === installerDigest(evidence.source_ownership), "source_ownership");
  requireProof(runtime === mcp(join(paths.run, "package")), "assistant_runtime");
  checkBase(paths.run, settings);
  await deps.setupHealth(pin);
  verifiedArchive(paths, grant.release);
  const images = snapshots(paths, settings);
  if (settings.setupTask) images.push(Buffer.from(JSON.stringify(settings.setupTask)));
  const proof = {
    reason: "witnessed_finish", owner: grant.principal, identity: grant.manifestIdentity,
    source: grant.baseRuntime, target: grant.release.sha256, scope, receipts, pointer,
    manifest: pin.fingerprint, file: idOf(pin.target), grant: installerDigest(grant),
    before: images.map(b => b && sha(b)),
  };
  proof.snapshot = installerDigest({ proof, bindings: evidence.bindings, ledger: evidence.d1_ledger,
    resource: evidence.resource, tasks: evidence.daily_tasks, ownership: evidence.source_ownership });
  requireProof(checkPointer(pin, paths, settings, explicit) === pointer &&
    checkReceipts(pin, grant, deps.readFolderId) === receipts &&
    installerDigest(readGrant(paths, deps, deps.version)) === proof.grant, "closing_pin");
  if (!claim) requireProof(!exists(paths.prefix) && !exists(paths.attempts), "prefix_race");
  deps.captureSetup?.(images);
  return proof;
}

function stage(paths, grant, proof, images, settings) {
  const rows = verifiedArchive(paths, grant.release, true);
  const id = randomBytes(16).toString("hex");
  const directory = join(paths.attempts, id), stage = join(directory, "stage");
  mkdirSync(paths.attempts, { mode: 0o700 });
  (settings.deps.setupAcl ?? secureWindowsUpgradeBookmarkPath)(paths.attempts, { directory: true });
  mkdirSync(directory, { mode: 0o700 });
  const a = { directory, file: join(directory, "journal.json"), saved: {
    schema: 1, id, ...proof, path: sha(paths.manifest), prefix: sha(paths.prefix),
    prior: null, stage: sha(stage), release: grant.release,
  } };
  mkdirSync(stage);
  publish(a, "staging", { claim: idOf(stage) });
  images.forEach((image, index) => {
    if (image) write(join(directory, "before-" + index), image);
  });
  write(join(stage, ".brain-package-sha256"), grant.release.sha256);
  const root = join(stage, "node_modules", "brain-installer");
  for (const row of rows) {
    const path = join(root, row.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    write(path, row.content);
  }
  requireProof(treeDigest(root) === grant.release.runtime, "stage");
  requireProof(idOf(stage) === a.saved.claim, "stage_changed");
  publish(a, "staged");
  return a;
}

// No writer has been dispatched at these phases. Remove only the directory
// whose NTFS identity survived promotion, and only if every byte still agrees.
function rollback(paths, a, pin, settings) {
  const { saved, directory, file } = a;
  const stage = join(directory, "stage");
  requireProof(["staging", "staged", "claimed"].includes(saved.phase) && saved.manifest === pin.fingerprint &&
    saved.file === idOf(pin.target) && saved.pointer === checkPointer(pin, paths, settings) &&
    !exists(join(paths.bin, "current-version.json")), "rollback");
  const images = snapshots(paths, settings);
  requireProof(images.every((b, i) => (b && sha(b)) === saved.before[i]), "edited");
  const claimed = !exists(stage);
  if (saved.phase === "staging") {
    requireProof(!claimed && idOf(stage) === saved.claim, "partial_stage");
    const rows = verifiedArchive(paths, saved.release);
    const expected = new Map(rows.map(row => ["node_modules/brain-installer/" + row.path, row.sha256]));
    expected.set(".brain-package-sha256", sha(saved.release.sha256));
    function inspect(dir, prefix) {
      for (const name of readdirSync(physical(dir))) {
        const child = join(dir, name), relative = prefix + name;
        if (lstatSync(child).isDirectory()) {
          requireProof([...expected.keys()].some(path => path.startsWith(relative + "/")), "unexpected_directory");
          inspect(child, relative + "/");
        } else requireProof(sha(read(child, 128 * 1024 * 1024)) === expected.get(relative), "edited_stage");
      }
    }
    inspect(stage, "");
  } else if (claimed) verifyPrefix(paths, saved);
  else verifyPrefix({ prefix: stage, root: join(stage, "node_modules", "brain-installer") }, saved);
  requireProof(read(file).toString() === JSON.stringify(saved), "journal_changed");
  for (const [index, hash] of saved.before.entries()) {
    const backup = join(directory, "before-" + index);
    if (hash && (saved.phase !== "staging" || exists(backup))) requireProof(sha(read(backup, 8 * 1024 * 1024)) === hash, "backup");
  }
  if (claimed) renameSync(paths.prefix, stage);
  requireProof(idOf(stage) === saved.claim, "claim");
  rmSync(stage, { recursive: true });
  saved.before.forEach((hash, i) => {
    const backup = join(directory, "before-" + i);
    if (hash && exists(backup)) unlinkSync(backup);
  });
  unlinkSync(file);
  rmdirSync(directory);
  rmdirSync(paths.attempts);
  return { status: "rolled-back" };
}

function checkBinding(paths, a, settings, lease) {
  lease.assertOwned();
  const { deps } = settings, saved = a.saved;
  const pin = deps.pin(paths.manifest);
  // The one-day limit is for starting. This journal names the exact grant it
  // started with, so an update that stopped can go on with it on a later day.
  const grant = readGrant(paths, deps, deps.version, true);
  checkLogs(paths, settings, grant);
  requireProof(read(a.file).toString() === JSON.stringify(saved) && saved.grant === installerDigest(grant) &&
    saved.owner === owner(paths, settings) && saved.owner === grant.principal &&
    saved.pointer === checkPointer(pin, paths, settings) && saved.receipts === checkReceipts(pin, grant, deps.readFolderId) &&
    saved.scope === sourceScope(pin.manifest) && installerDigest(saved.release) === installerDigest(grant.release), "changed");
  checkShadows(paths);
  return pin;
}

async function complete(paths, a, settings, lease, product, options, daily) {
  const pin = checkBinding(paths, a, settings, lease);
  const { deps } = settings;
  requireProof(pin.manifest.brain.version === deps.version, "version");
  const identity = dailyRefreshIdentity(pin.manifest, dailyRefreshPrincipal(settings));
  const transaction = { home: paths.home, platform: "win32", manifestPath: pin.target,
    machineLockRoot: options.dailyRefreshOptions?.schedulerOptions?.machineLockRoot };
  const pending = () => readDailyRefreshUpdateTransaction(identity, transaction);
  const fence = pending();
  const recovering = a.saved.phase === "verified";
  requireProof(recovering ? (a.saved.updated === pin.fingerprint && (!fence || fence.transaction_id === a.saved.fence)) :
    (daily?.id === identity.id && fence && !fence.shared_fence && fence.remote_mutation_may_have_started), "daily_fence");
  verifyPrefix(paths, a.saved);
  const progress = product.targetUpdateProgress(paths.manifest, options.updateProgressOptions);
  requireProof(progress.has("remote_complete") && progress.has("daily_complete") &&
    progress.has("assistants_complete") && progress.has("local_complete"), "readback");
  await deps.setupHealth(pin);
  const scheduler = options.dailyRefreshOptions ?? {};
  const checkpoint = { receiptRoot: paths.prefix, agentOptions: { serverPath: mcp(paths.root) },
    dailyOptions: { ...scheduler, schedulerOptions: { ...scheduler.schedulerOptions,
      brainPath: join(paths.root, "brain.mjs"), runnerPath: join(paths.root, "operations", "daily-refresh-run.mjs") } } };
  requireProof(await product.windowsPublicUpdateCheckpoint(pin.target, { ...checkpoint, complete: !recovering }), "checkpoint");
  const files = readdirSync(paths.prefix).filter(n => /^\.brain-update-[a-f0-9]{64}$/u.test(n));
  requireProof(files.length === 1 && (!recovering || (files[0] === a.saved.checkpoint &&
    sha(read(join(paths.prefix, files[0]))) === a.saved.checkpointHash)), "checkpoint");
  if (!recovering) publish(a, "verified", { updated: pin.fingerprint, fence: fence.transaction_id,
    checkpoint: files[0], checkpointHash: sha(read(join(paths.prefix, files[0]))) });
  settings.event?.("verified");
  checkBinding(paths, a, settings, lease);
  verifyPrefix(paths, a.saved);
  // The saved recovery task may have finished this update and selected these
  // tools already. The check below accepts only this exact release.
  if (!readStableSelection(paths.bin)) activateStableRuntime({ runtimeRoot: paths.root, home: paths.home });
  settings.event?.("selected");
  const selected = selection(paths, a.saved.release, settings);
  requireProof(await product.windowsPublicUpdateCheckpoint(pin.target, checkpoint), "restart");
  await deps.setupHealth(pin);
  deps.revalidate(pin, "first update completion");
  checkBinding(paths, a, settings, lease);
  if (fence) {
    requireProof(pending()?.transaction_id === a.saved.fence, "daily_changed");
    clearDailyRefreshUpdateTransaction(identity, transaction);
  }
  publish(a, "complete", { selection: selected });
  return { status: "complete" };
}

export async function applySetupFirst(explicit, settings, options, inspect) {
  const { deps } = settings;
  const paths = locations(settings, deps.version);
  const existing = attempt(paths);
  let images;
  const plan = async (lease, claim) => {
    const report = await inspect(explicit, { ...deps, captureSetup: value => { images = value; } },
      { ...settings, lease, claim });
    const proof = report.evidence.setup_0436_first;
    requireProof(report.verdict === "READY" && proof, report.evidence.setup_guard ?? report.step ?? "setup_hold");
    return proof;
  };
  let initial;
  if (!existing) {
    initial = await plan();
    settings.event?.("verified-target");
    requireProof((await plan()).snapshot === initial.snapshot, "changed");
  } else {
    const pin = deps.pin(paths.manifest);
    requireProof(["staging", "staged", "claimed", "applying", "remote", "verified"].includes(existing.saved.phase), "recovery");
    requireProof(existing.saved.owner === owner(paths, settings) && existing.saved.pointer === checkPointer(pin, paths, settings, explicit) &&
      existing.saved.grant === installerDigest(readGrant(paths, deps, deps.version, true)), "recovery_owner");
    if (["applying", "remote", "verified"].includes(existing.saved.phase)) verifyPrefix(paths, existing.saved);
  }
  return withBrainLifecycleLockWait({ ...options.lifecycleLockOptions, manifestPath: paths.manifest,
    operation: "update", recoverDeadHolder: true }, lease =>
    withWindowsTaskMutationLock(paths.home, { id: "setup-first-update" }, async () => {
      let a = existing;
      if (!a) {
        const proof = await plan(lease);
        requireProof(proof.snapshot === initial.snapshot, "changed");
        settings.event?.("rechecked");
        const grant = readGrant(paths, deps, deps.version);
        requireProof(installerDigest(grant) === proof.grant, "grant_changed");
        a = stage(paths, grant, proof, images, settings);
        try {
          settings.event?.("staged");
          checkBinding(paths, a, settings, lease);
          requireProof(!exists(paths.prefix), "prefix_race");
          renameSync(join(a.directory, "stage"), paths.prefix);
          publish(a, "claimed");
          settings.event?.("claimed");
          requireProof((await plan(lease, a.saved)).snapshot === initial.snapshot, "changed");
        } catch (error) {
          rollback(paths, a, deps.pin(paths.manifest), settings);
          throw error;
        }
      } else {
        const pin = checkBinding(paths, a, settings, lease);
        if (["staging", "staged", "claimed"].includes(a.saved.phase)) return rollback(paths, a, pin, settings);
        requireProof(["applying", "remote", "verified"].includes(a.saved.phase), "recovery");
      }
      verifyPrefix(paths, a.saved);
      const cli = join(paths.root, "brain.mjs");
      checkVersion(cli, deps.version, settings);
      const product = await import(pathToFileURL(cli));
      const pin = checkBinding(paths, a, settings, lease);
      const manifestFile = idOf(pin.target);
      const updateProgressOptions = { home: paths.home, ...options.updateProgressOptions };
      const productOptions = { ...options, updateProgressOptions };
      if (a.saved.phase === "verified") return complete(paths, a, settings, lease, product, productOptions);
      requireProof(pin.fingerprint === a.saved.manifest || (a.saved.phase === "remote" &&
        pin.manifest.brain.version === deps.version), "recovery_manifest");
      if (a.saved.phase === "claimed") publish(a, "applying");
      settings.event?.("applying");
      // The verified package owns migration, acceptance, manifest writes,
      // scheduler recovery and assistant reconciliation under this one lease.
      const cutover = {
        beforeRemote() {
          const current = checkBinding(paths, a, settings, lease);
          requireProof(current.fingerprint === pin.fingerprint && manifestFile === idOf(current.target), "manifest_changed");
          verifyPrefix(paths, a.saved);
          publish(a, "remote");
        },
        async finish(daily) {
          await complete(paths, a, settings, lease, product, productOptions, daily);
        },
      };
      await product.cmdUpdate(paths.manifest, { ...productOptions, setupCutover: cutover, windowsPublicUpdate: false,
        lifecycleLockHeld: true, assertOwned: lease.assertOwned, interactive: false,
        preDiscoveredInstalled: { source: "remembered", path: paths.manifest } });
      requireProof(a.saved.phase === "complete", "incomplete");
      return { status: "complete" };
    }));
}
