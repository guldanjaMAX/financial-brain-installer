import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as brain from "../brain.mjs";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { preparePendingUpdateRecovery, runPendingUpdateRecovery, updateRecoveryIdentity } from "../operations/pending-update-recovery.mjs";
import { acquireBrainLifecycleLock, readBrainRecoveryFence } from "../operations/brain-lifecycle-lock.mjs";
import { dailyManifestContentHash, dailyRefreshIdentity } from "../operations/daily-refresh-plan.mjs";
import { buildDailyRefreshDefinition, readDailyRefreshUpdateTransaction, writeDailyRefreshUpdateTransaction } from "../operations/daily-refresh-scheduler.mjs";
import { isolatedLifecycleOptions, isolatedUpdateSchedulerOptions, memoryRecoveryScheduler } from "./fixtures/isolated-update-schedulers.mjs";
import { preparePrivateRuntimeSwap } from "../operations/private-update-swap.mjs";
import { privateOfferTarget } from "../operations/private-update-offer.mjs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { preparePrivateUpdateSchedule } from "../operations/private-update-recovery.mjs";

const PRODUCT_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;

async function fixture(run) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "update-auto-")));
  const manifestPath = join(home, "brain.manifest.json");
  const manifest = { client: { slug: "fixture", timezone: "UTC" }, brain: { domain: "brain.example.invalid", version: "0.4.46" },
    infrastructure: { cloudflare: { storage: "d1", account_id: "1".repeat(32), d1_database_id: "11111111-2222-4333-8444-555555555555" } },
    operations: { daily_refresh: { enabled: true, timezone: "UTC" } } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const identity = dailyRefreshIdentity(manifest, `uid:${process.getuid?.() ?? 501}`);
  const machineLockRoot = join(home, "machine-locks");
  const native = { home, platform: "darwin", machineLockRoot, nodePath: process.execPath,
    brainPath: new URL("../brain.mjs", import.meta.url).pathname,
    runnerPath: new URL("../operations/daily-refresh-run.mjs", import.meta.url).pathname };
  const plan = () => ({ schema_version: 1, identity, manifest_path: manifestPath, manifest_path_hash: "sha256:path",
    manifest_content_hash: dailyManifestContentHash(JSON.parse(readFileSync(manifestPath))), source_plan_hash: "sha256:sources",
    platform: "darwin", enabled: true, ready: true, cron: "0 9 * * *", timezone: "UTC", max_runtime_minutes: 45,
    sources: [{ key: "imessage", class: "machine-pull", owner: "daily-task", status: "ready", run_key: "imessage", source_names: ["imessage"] }] });
  const snapshot = { identity, exists: true, enabled: true, definition: buildDailyRefreshDefinition(plan(), native) };
  let state = { ...snapshot, owned: true, loaded: true }, upgrades = 0, sources = 0, inventory = {};
  const adapter = { read: () => state, setEnabled: (_id, enabled) => { state = { ...state, enabled, loaded: enabled }; },
    install: definition => { state = { exists: true, owned: true, enabled: true, loaded: true, definition }; } };
  const lifecycle = isolatedLifecycleOptions(home, { machineLockRoot, platform: "darwin" });
  const updateOptions = {
    home, installedManifestOptions: { home }, discoverInstalledManifest: () => ({ path: manifestPath, source: "remembered" }),
    interactive: false, readUpdateBacklog: async () => ({ pending: 0 }), adoptCloudflareAuthProfile: async () => {},
    withCloudflareControl: action => action(), cmdVerify: async () => {}, lifecycleLockOptions: lifecycle,
    cmdUpgrade: async () => { upgrades++; manifest.brain.version = PRODUCT_VERSION;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      return { updated: true, daily_final_state: { active: true, query_ready: true, pending: 0 } }; },
    dailyRefreshOptions: isolatedUpdateSchedulerOptions(home, { platform: "darwin", planDailyRefresh: async () => plan(), existingSchedulerOwners: [],
      schedulerAdapter: adapter, schedulerOptions: native, syncSourceExpectations: false }),
    reconcileExistingOwnerAgents: null, writeClaudeWorkspaceGuideAfterUpdate: null, writeCodexWorkspaceGuideAfterUpdate: null,
    installTechnicianSkills: () => [], reportSkillRefreshWarning() {}, reportUpdateFinish() {},
  };
  const options = { home, platform: "darwin", machineLockRoot, brainModule: brain, buildPlan: async () => plan(),
    definitionOptions: native, schedulerAdapter: adapter, expectedDefinitionHash: snapshot.definition.definition_hash,
    updateRecoveryOptions: { lifecycleLockOptions: lifecycle, updateOptions },
    acquireLock: request => acquireBrainLifecycleLock({ ...lifecycle, ...request }),
    now: () => new Date("2026-12-12T12:00:00Z"), silent: true,
    runSource: async () => { assert.equal(readDailyRefreshUpdateTransaction(identity, { home, manifestPath, machineLockRoot }), null);
      sources++; inventory = { imessage: { kind: 'imessage', last_successful_run_at: '2026-12-12T12:00:00Z',
        latest_run: { outcome: 'completed', started_at: '2026-12-12T12:00:00Z', finished_at: '2026-12-12T12:00:00Z', docs_added: 1, docs_failed: 0, docs_refused: 0 } } }; return { status: "complete" }; },
    readFreshness: async () => structuredClone(inventory), writeReceipt() {}, imessageRepair: { readWatermark: () => 0, run: () => ({ reason: "full_disk_access_denied" }) },
    imessageSchedulerOptions: updateOptions.dailyRefreshOptions.legacySchedulerOptions,
  };
  const persist = (remote = true) => {
    writeDailyRefreshUpdateTransaction({ plan: plan(), snapshot, phase: "paused", remoteMutationMayHaveStarted: remote },
      { home, manifestPath, machineLockRoot, platform: "darwin", now: () => new Date("2026-12-11T12:00:00Z") });
    state = { ...state, enabled: false, loaded: false };
  };
  try { await run({ home, manifestPath, identity, machineLockRoot, native, plan, snapshot, adapter, lifecycle, updateOptions, options, persist,
    counts: () => ({ upgrades, sources }), state: () => state }); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

test("the scheduled entry finishes a fenced update before definition admission or source work", () => fixture(async f => {
  f.persist();
  const result = await runDailyRefreshCli(f.manifestPath, f.options);
  assert.equal(result.status, "complete");
  assert.deepEqual(f.counts(), { upgrades: 1, sources: 1 });
  assert.equal(f.state().enabled, true);
  assert.equal(readBrainRecoveryFence({ ...f.lifecycle, manifestPath: f.manifestPath }), null);
}));

test("a failed recovery keeps custody and no import; the next scheduled invocation finishes it", () => fixture(async f => {
  f.persist();
  const upgrade = f.updateOptions.cmdUpgrade;
  let decisions = 0;
  f.updateOptions.cmdUpgrade = async (...args) => { if (++decisions === 1) throw new Error("fixture transport interrupted"); return upgrade(...args); };
  await assert.rejects(runDailyRefreshCli(f.manifestPath, f.options), /fixture transport interrupted/);
  assert.equal(decisions, 1);
  assert.equal(f.counts().sources, 0);
  assert.ok(readBrainRecoveryFence({ ...f.lifecycle, manifestPath: f.manifestPath }));
  assert.equal((await runDailyRefreshCli(f.manifestPath, f.options)).status, "complete");
  assert.equal(decisions, 2);
  assert.deepEqual(f.counts(), { upgrades: 1, sources: 1 });
}));

test("a live updater keeps its lease and a scheduled recovery cannot dispatch", () => fixture(async f => {
  f.persist();
  const lock = acquireBrainLifecycleLock({ ...f.lifecycle, manifestPath: f.manifestPath, operation: "update" });
  let attempts = 0;
  try {
    await assert.rejects(runPendingUpdateRecovery(f.manifestPath, { ...f.options.updateRecoveryOptions, ...f.lifecycle,
      identity: f.identity, waitMs: 0, withLock: async (options, action) => {
        attempts++; const { withBrainLifecycleLockWait } = await import("../operations/brain-lifecycle-lock.mjs");
        return withBrainLifecycleLockWait(options, action);
      } }), error => error.code === "brain_lifecycle_busy");
    assert.equal(attempts, 1);
    assert.deepEqual(f.counts(), { upgrades: 0, sources: 0 });
    lock.assertOwned();
  } finally { lock.release(); }
}));

test("the companion reads back enabled and its saved static closure restores a pre-dispatch package pause", () => fixture(async f => {
  const actor = preparePendingUpdateRecovery(f.plan(), { ...f.native, ...memoryRecoveryScheduler(), kind: "private-package" });
  assert.ok(existsSync(actor.entry));
  assert.notEqual(updateRecoveryIdentity(f.identity).id, f.identity.id);
  writeDailyRefreshUpdateTransaction({ plan: f.plan(), snapshot: f.snapshot, phase: "paused", remoteMutationMayHaveStarted: false, recovery: actor },
    { home: f.home, manifestPath: f.manifestPath, machineLockRoot: f.machineLockRoot, platform: "darwin" });
  f.adapter.setEnabled(f.identity, false);
  const saved = await import(pathToFileURL(join(actor.entry, "../operations/pending-update-recovery.mjs")));
  const result = await saved.runPendingUpdateRecovery(f.manifestPath, { ...f.lifecycle, identity: f.identity, scheduleOptions: { adapter: f.adapter } });
  assert.equal(result.recovered, true);
  assert.equal(f.state().enabled, true);
  assert.deepEqual(f.state().definition, f.snapshot.definition);
  assert.deepEqual(f.counts(), { upgrades: 0, sources: 0 });
}));

test("the next owner update also completes an existing interrupted transaction", () => fixture(async f => {
  f.persist();
  const result = await brain.cmdUpdate(f.manifestPath, f.updateOptions);
  assert.equal(result.updated, true);
  assert.deepEqual(f.counts(), { upgrades: 1, sources: 0 });
  assert.equal(f.state().enabled, true);
  assert.equal(readBrainRecoveryFence({ ...f.lifecycle, manifestPath: f.manifestPath }), null);
}));

test("a dead child with proved pre-dispatch intent restores the exact prior executable before enabling its task", () => fixture(async f => {
  const parent = join(f.home, "node_modules");
  const runtimeRoot = join(parent, "brain-installer");
  mkdirSync(runtimeRoot, { recursive: true });
  writeFileSync(join(runtimeRoot, "package.json"), '{"name":"brain-installer","version":"0.4.46"}');
  writeFileSync(join(runtimeRoot, "brain.mjs"), "// old executable\n");
  const staging = mkdtempSync(join(parent, ".brain-private-update-"));
  const candidate = join(staging, "candidate");
  mkdirSync(candidate);
  writeFileSync(join(candidate, "package.json"), JSON.stringify({ name: "brain-installer", version: PRODUCT_VERSION }));
  writeFileSync(join(candidate, "brain.mjs"), "// new executable\n");
  const actor = preparePendingUpdateRecovery(f.plan(), { ...f.native, ...memoryRecoveryScheduler(), kind: "private-package" });
  const raw = readFileSync(f.manifestPath);
  const swap = preparePrivateRuntimeSwap({ staging, runtimeRoot, candidate, manifestPath: f.manifestPath,
    lifecycleLockOptions: f.lifecycle, binding: { target: privateOfferTarget(JSON.parse(raw)), fingerprint: createHash("sha256").update(raw).digest("hex") } });
  swap.forward(); swap.phase("child_started");
  writeDailyRefreshUpdateTransaction({ plan: f.plan(), snapshot: f.snapshot, phase: "paused", remoteMutationMayHaveStarted: false,
    recovery: { ...actor, swap_journal: join(staging, "swap.json") } },
  { home: f.home, manifestPath: f.manifestPath, machineLockRoot: f.machineLockRoot, platform: "darwin" });
  f.adapter.setEnabled(f.identity, false);
  const setEnabled = f.adapter.setEnabled;
  let decisions = 0;
  f.adapter.setEnabled = (identity, enabled) => {
    decisions++;
    assert.equal(readFileSync(join(runtimeRoot, "brain.mjs"), "utf8"), "// old executable\n");
    return setEnabled(identity, enabled);
  };
  const saved = await import(pathToFileURL(join(actor.entry, "../operations/pending-update-recovery.mjs")));
  assert.equal((await saved.runPendingUpdateRecovery(f.manifestPath, { ...f.lifecycle, identity: f.identity,
    scheduleOptions: { adapter: f.adapter } })).recovered, true);
  assert.equal(decisions, 1);
  assert.equal(f.state().enabled, true);
  assert.equal(readFileSync(join(runtimeRoot, "brain.mjs"), "utf8"), "// old executable\n");
}));

test("the saved entry retains its updater locator if adoption dies before adding metadata to an old pending record", () => fixture(async f => {
  f.persist();
  const locator = join(f.home, "fixture-updater.mjs"), called = join(f.home, "updater-call.json");
  writeFileSync(locator, `import { clearDailyRefreshUpdateTransaction } from ${JSON.stringify(new URL("../operations/daily-refresh-scheduler.mjs", import.meta.url).href)};
    import {writeFileSync} from 'node:fs';
    export async function cmdUpdate(path, options) {
      options.assertOwned();
      writeFileSync(${JSON.stringify(called)}, JSON.stringify({owner_checks:options.pendingUpdateRecovery,interactive:options.interactive,lease:options.lifecycleLockHeld}));
      clearDailyRefreshUpdateTransaction(${JSON.stringify(f.identity)}, {home:${JSON.stringify(f.home)},manifestPath:path,platform:'darwin',machineLockRoot:${JSON.stringify(f.machineLockRoot)}});
    }`);
  const actor = preparePendingUpdateRecovery(f.plan(), { ...f.native, ...memoryRecoveryScheduler(), brainPath: locator });
  const child = spawnSync(process.execPath, [actor.entry, "run", f.manifestPath], {
    env: { PATH: process.env.PATH, HOME: f.home, TMPDIR: f.home, BRAIN_NO_WRANGLER_LOGIN: "1" }, encoding: "utf8", timeout: 15_000,
  });
  assert.equal(child.status, 0, `the saved entry must resolve the existing updater: ${child.stderr}`);
  assert.ok(existsSync(called), "the updater handoff decision was reached in the fresh process");
  assert.deepEqual(JSON.parse(readFileSync(called)), { owner_checks: true, interactive: false, lease: true });
  assert.equal(readBrainRecoveryFence({ ...f.lifecycle, manifestPath: f.manifestPath }), null);
}));

test("an interrupted update with no local import jobs still has a scheduled recovery actor", () => fixture(async f => {
  const manifest = JSON.parse(readFileSync(f.manifestPath));
  manifest.operations = {};
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  Object.assign(f.state(), { exists: false, enabled: false, loaded: false, definition: null });
  const actor = memoryRecoveryScheduler();
  f.updateOptions.dailyRefreshOptions.recoverySchedulerOptions = actor;
  f.updateOptions.dailyRefreshOptions.planDailyRefresh = async () => ({ ...f.plan(), enabled: false, sources: [] });
  let dispatches = 0;
  f.updateOptions.cmdUpgrade = async (_path, options) => {
    dispatches++; options.beforeRemoteMutation(); throw new Error("fixture dispatched update interrupted");
  };
  await assert.rejects(brain.cmdUpdate(f.manifestPath, f.updateOptions), /fixture dispatched update interrupted/);
  assert.equal(dispatches, 1, "the real update reached remote dispatch without any local importer");
  const pending = readDailyRefreshUpdateTransaction(f.identity, { ...f.lifecycle, manifestPath: f.manifestPath });
  assert.ok(pending, "cloud-only updates need the same durable pending record");
  assert.equal(pending.snapshot.exists, false);
  assert.equal(actor.adapter.read(updateRecoveryIdentity(f.identity))?.enabled, true);
  f.updateOptions.cmdUpgrade = async () => {
    dispatches++; const m = JSON.parse(readFileSync(f.manifestPath)); m.brain.version = PRODUCT_VERSION;
    writeFileSync(f.manifestPath, JSON.stringify(m));
    return { updated: true, daily_final_state: { active: true, query_ready: true, pending: 0 } };
  };
  assert.equal((await runPendingUpdateRecovery(f.manifestPath, { ...f.lifecycle, identity: f.identity,
    brainModule: brain, updateOptions: f.updateOptions })).recovered, true);
  assert.equal(dispatches, 2);
  assert.equal(f.state().exists, false, "recovery does not invent an ordinary import task");
  assert.equal(readBrainRecoveryFence({ ...f.lifecycle, manifestPath: f.manifestPath }), null);
}));

test("a private-package pause without local tasks registers recovery before leaving a fence", () => fixture(async f => {
  Object.assign(f.state(), { exists: false, enabled: false, loaded: false, definition: null });
  const actor = memoryRecoveryScheduler();
  const lease = acquireBrainLifecycleLock({ ...f.lifecycle, manifestPath: f.manifestPath, operation: "update" });
  try {
    const transaction = await preparePrivateUpdateSchedule(JSON.parse(readFileSync(f.manifestPath)), f.manifestPath,
      { HOME: f.home }, { home: f.home, platform: "darwin", principal: f.identity.principal, adapter: f.adapter,
        brainPath: f.native.brainPath, recoverySchedulerOptions: actor }, f.lifecycle);
    lease.assertOwned();
    assert.ok(readDailyRefreshUpdateTransaction(f.identity, { ...f.lifecycle, manifestPath: f.manifestPath }),
      "the actual package preparation created its pending fence");
    assert.equal(actor.adapter.read(updateRecoveryIdentity(f.identity))?.enabled, true);
    await transaction.restore();
    assert.equal(f.state().exists, false);
    assert.equal(readBrainRecoveryFence({ ...f.lifecycle, manifestPath: f.manifestPath }), null);
  } finally { lease.release(); }
}));
